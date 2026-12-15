/** Exercise the production worker queue, disconnect handler and debugger owner with Chrome stubs. */

import { boundedChrome } from "../../extension/core/operation_budget.js";
import { createTaskScheduler } from "../../extension/core/task_scheduler.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createInteractionDebuggers, sendDebuggerCommand } from "../../extension/core/debugger_lifecycle.js";

const worker = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");

/** Extract the same functions the socket invokes without starting the worker's network connections. */
function section(start, end) {
  return worker.slice(worker.indexOf(start), worker.indexOf(end, worker.indexOf(start)));
}

const handlers = [
  section("async function releaseBridgeDebuggersForPort", "/** Give a dropped connection"),
  section("async function captureInteractionScreenshot", "/** Return a screenshot-only"),
].join("\n");

/** Model one attachment per tab and expose command gates to force specific interleavings. */
function fixture(t) {
  const listeners = new Set();
  const attached = new Set();
  const calls = [];
  const stalled = new Map();
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let detached;
  globalThis.chrome = { debugger: {
    onEvent: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
    onDetach: { addListener: (listener) => { detached = listener; } },
    /** Chrome refuses a second debugger until the previous one has actually detached. */
    async attach({ tabId }) {
      calls.push([tabId, "attach"]);
      if (attached.has(tabId)) throw new Error("Already attached");
      await stalled.get("attach")?.promise;
      attached.add(tabId);
    },
    /** Keep the native detach pending separately from the optional Fetch.disable step. */
    async detach({ tabId }) {
      calls.push([tabId, "detach"]);
      await stalled.get("detach")?.promise;
      attached.delete(tabId);
    },
    /** Verify actual command delivery, including after reconnection. */
    async sendCommand({ tabId }, method) {
      if (!attached.has(tabId)) throw new Error("not attached");
      calls.push([tabId, method]);
      return stalled.get(method)?.promise;
    },
  } };
  const manager = createInteractionDebuggers(
    async () => stalled.get("approve")?.promise || { allowed: true }, () => {},
  );
  const state = { port: 7, socket: { readyState: 1 } };
  const { releaseBridgeDebuggersForPort, captureInteractionScreenshot } =
    runInNewContext(handlers + "\n({releaseBridgeDebuggersForPort, captureInteractionScreenshot})", {
      performance, chrome, boundedChrome, sendDebuggerCommand, debuggerManager: manager,

    });
  const scheduler = createTaskScheduler();
  return {
    manager, attached, calls, state, listeners, detached,
    capture: captureInteractionScreenshot,
    enqueue: (task, name = "a") => scheduler.session(state, name, task),
    release: () => releaseBridgeDebuggersForPort(7),
    open: (name = "7:a", id = 1) => manager.open(state, name, id),
    /** Hold a specific command until the test chooses to finish it. */
    hold(method) {
      const gate = Promise.withResolvers();
      stalled.set(method, gate);
      return gate;
    },
  };
}

test("disconnect while capturing cannot detach a replacement on the same tab", async (t) => {
  const env = fixture(t);
  const capture = env.hold("Page.captureScreenshot");
  const disable = env.hold("Fetch.disable");
  let old;
  const first = env.enqueue(async () => {
    old = await env.open();
    await assert.rejects(env.capture(old.target), /disconnected/);
    await env.manager.close(old.session, old);
  });
  await flush();
  env.state.socket = null;
  const cleanup = env.release();
  await flush();
  capture.reject(new Error("disconnected"));
  await first;
  env.state.socket = { readyState: 1 };
  let next;
  const reconnect = env.enqueue(async () => { next = await env.open(); });
  await flush();
  assert.equal(next, undefined);
  assert.deepEqual(env.calls.at(-1), [1, "Fetch.disable"]);
  disable.resolve();
  await Promise.all([cleanup, reconnect]);
  await env.manager.close(old.session, old);
  assert.equal(env.manager.sessions.get("7:a"), next);
  await assert.rejects(sendDebuggerCommand(old.target, "Input.insertText", {}), /disconnected/);
  await sendDebuggerCommand(next.target, "Page.getLayoutMetrics", {});
  assert.deepEqual(env.calls.slice(-5).map(([, op]) => op),
    ["detach", "attach", "Page.enable", "Fetch.enable", "Page.getLayoutMetrics"]);
  assert.equal(env.listeners.size, 1);
});

test("a stuck disable releases the queue after one second and never holds another tab", async (t) => {
  const env = fixture(t);
  const disable = env.hold("Fetch.disable");
  await env.open();
  const cleanup = env.enqueue(() => env.manager.close("7:a"));
  const later = env.enqueue(() => env.open());
  await env.enqueue(() => env.open("7:b", 2), "b");
  assert.deepEqual([...env.attached], [1, 2]);
  t.mock.timers.tick(1000);
  await flush();
  await Promise.all([cleanup, later]);
  disable.resolve();
  await flush();
  assert.equal(env.manager.sessions.size, 2);
  assert.equal(env.calls.filter(([, op]) => op === "detach").length, 1);
  await chrome.debugger.sendCommand({ tabId: 1 }, "Page.getLayoutMetrics");
});

test("native detach timeout frees the caller but keeps later attaches behind the native operation", async (t) => {
  const env = fixture(t);
  const gate = env.hold("detach");
  await env.open();
  const closing = env.manager.close("7:a");
  await flush();
  t.mock.timers.tick(2000);
  await closing;
  const next = env.open();
  await flush();
  assert.deepEqual(env.calls.at(-1), [1, "detach"]);
  gate.resolve();
  await next;
  assert(env.attached.has(1));
});

test("sweep respects recent use, native dialogs and port boundaries", async (t) => {
  const env = fixture(t);
  const old = await env.open();
  const dialog = await env.open("7:b", 2);
  const recent = await env.open("8:c", 3);
  dialog.listener(dialog.target, "Page.javascriptDialogOpening", { type: "alert" });
  t.mock.timers.tick(181_000);
  assert.equal(await env.open("8:c", 3), recent);
  await env.manager.sweep();
  assert.deepEqual([...env.attached], [2, 3]);
  assert(!env.listeners.has(old.listener));
  dialog.listener(dialog.target, "Page.javascriptDialogClosed", {});
  await env.release();
  assert.deepEqual([...env.attached], [3]);
  env.detached(recent.target);
  assert.equal(env.manager.sessions.size, 0);
  assert.equal(env.listeners.size, 0);
});

test("a delayed approval cannot continue a request on a replacement debugger", async (t) => {
  const env = fixture(t);
  const approval = env.hold("approve");
  const old = await env.open();
  old.listener(old.target, "Fetch.requestPaused", { requestId: "old" });
  await env.release();
  await env.open();
  approval.resolve({ allowed: true });
  await flush();
  assert(!env.calls.some(([, op]) => op === "Fetch.continueRequest"));
});

test("a stalled screenshot times out and normal cleanup pays no grace delay", async (t) => {
  const env = fixture(t);
  env.hold("Page.captureScreenshot");
  const owner = await env.open();
  const error = assert.rejects(env.capture(owner.target, 250), /screenshot capture timed out/);
  t.mock.timers.tick(250);
  await error;
  await env.manager.close(owner.session, owner);
  assert.equal(env.attached.size, 0);
  assert.equal(Date.now(), 1250);
});

test("a late attach is reclaimed before its timed-out caller can be replaced", async (t) => {
  const env = fixture(t);
  const gate = env.hold("attach");
  const first = assert.rejects(env.open(), /timed out/);
  await flush();
  t.mock.timers.tick(5000);
  await first;
  const next = env.open();
  gate.resolve();
  await next;
  assert.deepEqual(env.calls.map(([, op]) => op), ["attach", "detach", "attach", "Page.enable", "Fetch.enable"]);
});

test("a command cannot outlive its request deadline or send input after expiry", async (t) => {
  const env = fixture(t);
  const owner = await env.manager.open(env.state, "7:a", 1, Date.now() + 400);
  env.hold("Page.getLayoutMetrics");
  const pending = assert.rejects(
    sendDebuggerCommand(owner.target, "Page.getLayoutMetrics", {}), /timed out/,
  );
  t.mock.timers.tick(400);
  await pending;
  await assert.rejects(sendDebuggerCommand(owner.target, "Input.insertText", {}), /expired/);
  assert.deepEqual(env.calls.at(-1), [1, "Page.getLayoutMetrics"]);
  await env.manager.close(owner.session, owner);
  assert.equal(env.attached.size, 0);
});

test("a canceled interactive attachment cannot retry or enable commands over its replacement", async (t) => {
  const env = fixture(t);
  const gate = env.hold("attach");
  const controller = new AbortController();
  env.state.budget = { signal: controller.signal };
  const canceled = assert.rejects(env.open(), /attachment canceled/);
  await flush();
  controller.abort(new Error("attachment canceled"));
  await canceled;
  delete env.state.budget;
  const fresh = env.open();
  gate.resolve();
  const owner = await fresh;
  assert.deepEqual(env.calls.map(([, op]) => op), ["attach", "detach", "attach", "Page.enable", "Fetch.enable"]);
  await env.manager.close(owner.session, owner);
});
