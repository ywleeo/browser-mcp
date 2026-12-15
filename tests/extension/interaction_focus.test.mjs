/** Exercise visual action focus ordering with the Chrome window APIs mocked. */

import { createTaskScheduler } from "../../extension/core/task_scheduler.js";
import { setImmediate as flush } from "node:timers/promises";
import { boundedChrome, OperationBudget } from "../../extension/core/operation_budget.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
const queuePath = source.slice(
  source.indexOf("function startBrowserOperation"),
  source.indexOf("/** Wait for one tab to reach complete"),
);
const focusPath = source.slice(
  source.indexOf("const INTERACTION_ACTIONS ="),
  source.indexOf("/** Resolve an element reference or screenshot coordinate"),
);

/** Run the worker's real dispatcher and focus logic with unrelated browser work stubbed. */
async function dispatch(action, {
  optIn, args = {}, previous, managed = true, active = true, stalled = false, deadline,
  scheduler = createTaskScheduler(), page = {}, onUpdate, expectError, onReply, signal,
} = {}) {
  const calls = [];
  let finishCommand;
  const tab = { id: 11, windowId: 21, url: "https://example.com/", active };
  let focused = previous ?? { id: 21, focused: false };
  const captureState = async () => ({ state: { viewport: {}, elements: [] } });
  const run = runInNewContext(`${queuePath}\n${focusPath}\ndispatchBrowserInteraction`, {
    performance, boundedChrome,
    validatePageCondition: (value) => value,
    clickReceipt: async () => ({ record: async () => calls.push("receipt") }),
    observePageCondition: async () => {
      calls.push("check");
      return page.result ?? "not_matched";
    },
    chrome: {
      webNavigation: { getFrame: async () => ({ documentId: page.id ?? "first", url: tab.url }) },
      tabs: {
        get: async () => ({ ...tab }),
        /** Let tests delay or discard the native update independently of its caller. */
        async update(id) {
          calls.push(`activate:${id}`);
          if (await onUpdate?.("activate") !== false) tab.active = true;
        },
      },
      windows: {
        getLastFocused: async () => focused,
        /** Track the actual focus owner separately from the requested window. */
        async update(id) {
          calls.push(`focus:${id}`);
          if (await onUpdate?.(id === 21 ? "focus" : "restore") !== false) focused = { id, focused: true };
        },
      },
    },
    INTERACTION_INPUT_TIMEOUT_MS: 20_000,
    URL_CHECK_TIMEOUT_MS: 20_000,
    setTimeout: (resolve, ms) => {
      if (ms === 20_000) {
        if (stalled) queueMicrotask(resolve);
        return 1;
      }
      calls.push(`wait:${ms}`);
      resolve();
    },
    clearTimeout: () => {},
    scheduler,
    tabs: { windowId: () => managed ? 21 : null },
    interactionDebuggers: new Map(),
    lastInteractionScreenshots: new Map(),
    interactionTab: async () => ({ tab, created: false }),
    requestUrlApproval: async () => ({ allowed: true }),
    removeForeignExtensionFrames: async () => {},
    interactionClickPoint: () => ({ x: 10, y: 10 }),
    interactionNavigationTarget: async () => null,
    interactionDebuggerSession: async () => ({ target: {}, guardTasks: new Set() }),
    executeInteractionAction: async (_tabId, kind) => {
      calls.push(kind);
      if (stalled) await new Promise((resolve) => { finishCommand = resolve; });
    },
    boundedWait: () => 0,
    settleInteractionTabOrDialog: async () => {},
    captureInteractionScreenshot: async () => ({}),
    captureInteractionState: captureState,
    captureVisualClickState: captureState,
    /** Simulate the immediate detach used only to interrupt stalled input. */
    closeInteractionDebugger: async (_session, _owner, force) => {
      if (force) { calls.push("detach"); finishCommand(); }
    },
    sendJson: (_state, reply) => {
      onReply?.(reply);
      if (expectError) {
        assert.equal(reply.ok, false);
        assert.match(reply.error, expectError);
      } else if (stalled || deadline != null) {
        assert.equal(reply.ok, false);
        assert.match(reply.error, stalled ? /Chrome input timed out/ : /interaction expired/);
      } else {
        assert.equal(reply.ok, true, reply.error);
      }
    },
  });
  await run({ port: 17880, budget: new OperationBudget(deadline, signal) }, { action, args, focus_before_input: optIn, deadline_ms: deadline });
  return calls;
}

test("opt-in refocuses the last Chrome window before click and wheel input", async () => {
  for (const action of ["click", "scroll"]) {
    assert.deepEqual(await dispatch(action, { optIn: true }), ["focus:21", "wait:150", action]);
    assert.deepEqual(await dispatch(action), [action]);
  }
});

test("opt-in activates the managed tab and restores the previously focused Chrome window", async () => {
  const options = { optIn: true, previous: { id: 42, focused: true }, active: false };
  assert.deepEqual(await dispatch("scroll", options), [
    "activate:11", "focus:21", "wait:150", "scroll", "focus:42",
  ]);
  assert.deepEqual(await dispatch("scroll", { ...options, previous: { id: 42, focused: false } }), [
    "activate:11", "focus:21", "wait:150", "scroll",
  ]);
});

test("opt-in leaves snapshots, element scrolling and user-owned windows in the background", async () => {
  assert.deepEqual(await dispatch("snapshot", { optIn: true }), ["snapshot"]);
  assert.deepEqual(await dispatch("scroll", { optIn: true, args: { element_id: "e1" } }), ["scroll"]);
  assert.deepEqual(await dispatch("click", { optIn: true, managed: false }), ["click"]);
});

test("visual input activates an inactive tab without foreground opt-in", async () => {
  const options = { active: false };
  for (const action of ["click", "scroll", "press", "type"]) {
    assert.deepEqual(await dispatch(action, options), ["activate:11", action]);
  }
});

test("a stalled Chrome command is cancelled once and reported without replay", async () => {
  assert.deepEqual(await dispatch("scroll", { stalled: true }), ["scroll", "detach"]);
});

test("expired input does not activate a tab or dispatch a command", async () => {
  assert.deepEqual(await dispatch("click", { deadline: 0, active: false }), []);
});

/** Change page state only after the dispatcher reaches the shared input queue. */
async function queuedClick(change, expectError) {
  const scheduler = createTaskScheduler();
  const held = Promise.withResolvers();
  const first = scheduler.input(() => held.promise);
  const page = {};
  let reply;
  const action = dispatch("click", {
    scheduler, page, expectError, args: { wait_for: { kind: "url_contains", value: "success" } },
    onReply: (result) => { reply = result; },
  });
  await flush();
  assert.equal(reply, undefined);
  Object.assign(page, change);
  held.resolve();
  await first;
  const calls = await action;
  return { calls, status: reply.action_status ?? reply.data.state.action_status };
}

test("a condition satisfied in the queue skips input without recording a click", async () => {
  const { calls, status } = await queuedClick({ result: "matched", id: "success" });
  assert.deepEqual(calls, ["check", "check"]);
  assert.equal(status.input, "not_sent");
  assert.equal(status.condition, "already_matched");
});

test("a queued click cannot use old coordinates on a replacement document or uncertain page", async () => {
  const replaced = await queuedClick({ id: "second" }, /target changed/);
  const uncertain = await queuedClick({ result: "timed_out" }, /could not check/);
  for (const { calls, status } of [replaced, uncertain]) {
    assert.deepEqual(calls, ["check", "check"]);
    assert.equal(status.input, "not_sent");
  }
  const live = await queuedClick({});
  assert.deepEqual(live.calls, ["check", "check", "click", "check"]);
  assert.equal(live.status.input, "sent");
});

for (const step of ["activate", "focus", "restore"]) {
  test("a hung " + step + " releases the input queue without replaying input", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const scheduler = createTaskScheduler();
    const late = Promise.withResolvers();
    const first = dispatch("click", {
      scheduler, previous: { id: 42, focused: true }, active: false,
      onUpdate: (kind) => kind === step ? late.promise : true,
      expectError: step === "restore" ? undefined : /timed out/,
    });
    await flush();
    const second = dispatch("press", { scheduler });
    await flush();
    t.mock.timers.tick(step === "restore" ? 1000 : 2000);
    const calls = await first;
    assert.deepEqual(await second, ["press"]);
    late.resolve();
    await flush();
    assert.equal(calls.filter((entry) => entry === "click").length, step === "restore" ? 1 : 0);
  });
}

test("a canceled activation never continues to window focus or input", async () => {
  const controller = new AbortController();
  const late = Promise.withResolvers();
  const task = dispatch("click", {
    signal: controller.signal, active: false, onUpdate: () => late.promise, expectError: /canceled/,
  });
  await flush();
  controller.abort(new Error("canceled"));
  const calls = await task;
  late.resolve();
  await flush();
  assert.deepEqual(calls, ["activate:11"]);
});

test("a successful update reply cannot authorize input on an inactive tab or window", async () => {
  for (const step of ["activate", "focus"]) {
    const calls = await dispatch("click", {
      previous: { id: 42, focused: true }, active: false,
      onUpdate: (kind) => kind !== step, expectError: /focus changed/,
    });
    assert(!calls.includes("click"));
  }
});

/** Run the worker's actual load timer with a never-complete tab and a virtual clock. */
async function loadingTab(t, { navigating = false, remaining, wait = 300, dialog = false } = {}) {
  const delays = [];
  t.mock.method(Date, "now", () => now);
  let now = 0;
  const listeners = new Set();
  const code = [
    source.match(/const PAGE_LOAD_TIMEOUT_MS = [\d_]+;/)[0],
    source.slice(source.indexOf("async function waitForTabComplete"), source.indexOf("/** Clip a browser string")),
    source.slice(source.indexOf("async function settleInteractionTab("), source.indexOf("/** Clamp agent-controlled")),
    "settleInteractionTabOrDialog",
  ].join("\n");
  const settle = runInNewContext(code, {
    AbortController, Date: { now: () => now },
    chrome: { tabs: {
      get: async () => ({ status: "loading" }),
      onUpdated: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
    } },
    /** Advance time by each requested delay to catch duplicate budget spending. */
    setTimeout(fn, ms) {
      delays.push(ms);
      now += ms;
      queueMicrotask(fn);
      return 1;
    },
    clearTimeout: () => {},
  });
  const owner = { dialog, dialogOpened: new Promise(() => {}) };
  const result = await settle(1, wait, owner, new OperationBudget(remaining), navigating);
  assert.equal(listeners.size, 0);
  assert.equal(result, dialog ? "dialog" : "settled");
  return delays;
}

test("post-action settling respects the remaining deadline, navigation and dialogs", async (t) => {
  assert.deepEqual(await loadingTab(t), [4000, 300]);
  assert.deepEqual(await loadingTab(t, { navigating: true }), [14_000, 300]);
  assert.deepEqual(await loadingTab(t, { remaining: 5200 }), [4000, 200]);
  assert.deepEqual(await loadingTab(t, { remaining: 1300 }), [300]);
  assert.deepEqual(await loadingTab(t, { remaining: 800 }), []);
  assert.deepEqual(await loadingTab(t, { dialog: true }), []);
});

test("a slow site can proceed only on a parsed document with no pending navigation", async () => {
  const tab = { url: "https://example.com/" };
  let ready = true;
  const code = source.slice(source.indexOf("async function waitForSiteTab("), source.indexOf("/** Clip a browser string"));
  const wait = runInNewContext(code + "\nwaitForSiteTab", {
    PAGE_LOAD_TIMEOUT_MS: 14_000,
    waitForTabComplete: async () => { throw new Error("tab load timeout"); },
    chrome: {
      tabs: { get: async () => tab },
      scripting: { executeScript: async () => [{ result: ready }] },
    },
  });
  const budget = new OperationBudget();
  await wait(1, budget);
  ready = false;
  await assert.rejects(wait(1, budget), /tab load timeout/);
  ready = true;
  tab.pendingUrl = "https://example.com/next";
  await assert.rejects(wait(1, budget), /tab load timeout/);
});
