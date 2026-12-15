/** Exercise the worker's trusted click path with separate Chrome coordinate spaces. */

import assert from "node:assert/strict";
import { OperationBudget } from "../../extension/core/operation_budget.js";
import { createTaskScheduler } from "../../extension/core/task_scheduler.js";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
const clickPath = source.slice(
  source.indexOf("async function executeTrustedClick"),
  source.indexOf("/** CDP definitions for the bounded key set"),
);
const pointerPath = source.slice(
  source.indexOf("async function dispatchTrustedPointerMove"),
  source.indexOf("\n}", source.indexOf("async function dispatchTrustedPointClick")) + 2,
);

test("trusted click converts only the hit test using the current scrolled viewport origin", async () => {
  const budget = new OperationBudget();
  const target = { tabId: 11 };
  const point = { x: 20.25, y: 30.25 };
  const calls = [];
  let failRelease = false;
  const click = runInNewContext(`${clickPath}\n${pointerPath}\nexecuteTrustedClick`, {
    console: { debug: () => {} },
    // Model Chrome's document-relative hit test and viewport-relative pointer events.
    async sendDebuggerCommand(debuggerTarget, method, params) {
      assert.equal(debuggerTarget, target);
      calls.push(params.type || method);
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { pageX: 200.5, pageY: 900.5 },
          visualViewport: { pageX: 401, pageY: 1801 },
        };
      }
      if (method === "DOM.getNodeForLocation") {
        if (params.x !== 221 || params.y !== 931) {
          throw new Error("No node found at given location");
        }
        return { backendNodeId: 5 };
      }
      assert.equal(method, "Input.dispatchMouseEvent");
      assert.equal(params.x, point.x);
      assert.equal(params.y, point.y);
      if (failRelease && params.type === "mouseReleased") throw new Error("lost release reply");
      return {};
    },
  });

  await click(target, point, budget, (status) => calls.push(status));
  assert.deepEqual(calls, [
    "mouseMoved", "Page.getLayoutMetrics", "DOM.getNodeForLocation",
    "unknown", "mousePressed", "mouseReleased", "sent",
  ]);

  calls.length = 0;
  failRelease = true;
  await assert.rejects(click(target, point, budget, (status) => calls.push(status)), /lost release reply/);
  assert.deepEqual(calls, [
    "mouseMoved", "Page.getLayoutMetrics", "DOM.getNodeForLocation",
    "unknown", "mousePressed", "mouseReleased",
  ]);
});

test("canceling while a click receipt is saved prevents the press", async () => {
  const abort = new AbortController();
  const budget = new OperationBudget(Date.now() + 5000, abort.signal);
  const events = [];
  const click = runInNewContext(`${clickPath}\n${pointerPath}\nexecuteTrustedClick`, {
    console: { debug: () => {} },
    /** Return a valid hover hit, recording only real mouse input. */
    async sendDebuggerCommand(_target, method, params) {
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 5 };
      events.push(params.type);
    },
  });
  await assert.rejects(click({ tabId: 7 }, { x: 10, y: 20 }, budget, async (status) => {
    events.push(status);
    abort.abort(new Error("request canceled"));
  }), /request canceled/);
  assert.deepEqual(events, ["mouseMoved", "unknown"]);
});

/** Run the production Douyin click path against a local control, canceling at one input boundary. */
async function douyinClick(action, cancelAt) {
  const abort = new AbortController();
  const budget = new OperationBudget(Date.now() + 5000, abort.signal);
  budget.delay = async () => budget.check();
  const calls = [];
  const mutation = source.slice(source.indexOf("async function runDouyinMutation("),
    source.indexOf("/** Return whether one observed response"));
  const run = runInNewContext(`${pointerPath}\n${mutation}\nrunDouyinMutation`, {
    URL, scheduler: createTaskScheduler(),
    chrome: { tabs: { update: async () => {}, get: async () => ({ id: 7, windowId: 55 }) } },
    requestUrlApproval: async () => ({ allowed: true }),
    temporaryTabs: { rendered: async () => ({ id: 7, windowId: 55 }) },
    waitForSiteTab: async () => {},
    readDouyinEngagementControl: () => {},
    waitForStableEngagementControl: async () => ({ active: false }),
    readEngagementControl: async () => ({ active: false, point: { x: 10, y: 20 } }),
    acquireDebugger: async () => calls.push("attach"),
    /** Trigger cancellation after sending this command but before the next one starts. */
    async sendDebuggerCommand(_target, _method, { type }) {
      calls.push(type);
      if (type === cancelAt) abort.abort(new Error("request canceled"));
    },
    releaseDebugger: async () => calls.push("detach"),
    waitForEngagementState: async () => { calls.push("verify"); return { active: true }; },
    closeBackgroundTab: async () => calls.push("close"),
  });
  let result;
  await run({ budget }, action, { awemeId: "123" }, (reply) => { result = reply; });
  return { calls, result };
}

for (const action of ["like", "collect"]) {
  test("canceling Douyin " + action + " on hover prevents mouse down and still cleans up", async () => {
    const { calls, result } = await douyinClick(action, "mouseMoved");
    assert.deepEqual(calls, ["attach", "mouseMoved", "detach", "close"]);
    assert.match(result.error, /request canceled/);
  });
}

test("a Douyin mouse press is paired with one release even if canceled after press", async () => {
  const { calls } = await douyinClick("like", "mousePressed");
  assert.deepEqual(calls, ["attach", "mouseMoved", "mousePressed", "mouseReleased", "detach", "close"]);
});

test("a live Douyin click is still verified exactly once", async () => {
  const { calls, result } = await douyinClick("collect");
  assert.deepEqual(calls, ["attach", "mouseMoved", "mousePressed", "mouseReleased", "detach", "verify", "close"]);
  assert(result.ok);
});

/** Hold the real input queue while the local post changes. Run the worker's injected DOM reader. */
async function queuedDouyin(action, enabled, change) {
  const scheduler = createTaskScheduler();
  const gate = Promise.withResolvers();
  const blocker = scheduler.input(() => gate.promise);
  const budget = new OperationBudget(Date.now() + 5000);
  budget.delay = async () => budget.check();
  const location = new URL("https://www.douyin.com/video/123");
  const page = { active: !enabled, x: 20, covered: false, location, windowId: 55 };
  const input = [];
  /** Expose only the marker and geometry the real adapter needs. */
  class Button {
    offsetParent = {};
    /** Model the specific like or collect state that the page exposes. */
    getAttribute(name) {
      if (name !== "data-e2e-state") return null;
      const suffix = action === "like" ? "digged" : "collect";
      return "video-player-" + (page.active ? "" : "no-") + suffix;
    }
    /** Change the hit point independently of the account state. */
    getBoundingClientRect() {
      return { left: page.x - 5, right: page.x + 5, top: 10, bottom: 20, width: 10, height: 10 };
    }
    /** The test button is already visible. */
    scrollIntoView() {}
    /** A modal can take the hit without moving the button. */
    contains(node) { return node === this; }
  }
  const button = new Button();
  const probes = source.slice(source.indexOf("async function readEngagementControl("),
    source.indexOf("/** Dispatch one Xiaohongshu read adapter"));
  const control = source.slice(source.indexOf("function readDouyinEngagementControl("),
    source.indexOf("/** Dispatch one allowlisted Douyin account"));
  const mutation = source.slice(source.indexOf("async function runDouyinMutation("),
    source.indexOf("/** Return whether one observed response"));
  const run = runInNewContext([pointerPath, probes, control, mutation, "runDouyinMutation"].join("\n"), {
    URL, scheduler, location, innerWidth: 900, innerHeight: 600, HTMLElement: Button,
    document: {
      querySelectorAll: () => [button],
      elementFromPoint: () => page.covered ? {} : button,
    },
    chrome: {
      tabs: {
        update: async () => {},
        get: async () => ({ id: 7, windowId: page.windowId, url: location.href, pendingUrl: page.pendingUrl }),
      },
      scripting: { executeScript: async ({ func, args }) => [{ result: func(...args) }] },
    },
    requestUrlApproval: async () => ({ allowed: true }),
    temporaryTabs: { rendered: async () => ({ id: 7, windowId: 55 }) },
    waitForSiteTab: async () => {},
    acquireDebugger: async () => {},
    /** Apply real toggle semantics only for a click that hits the live control. */
    async sendDebuggerCommand(_target, _method, { type, x }) {
      input.push([type, x]);
      if (type === "mouseMoved") page.onHover?.();
      if (type === "mouseReleased" && !page.covered && page.x === x) page.active = !page.active;
    },
    releaseDebugger: async () => {},
    closeBackgroundTab: async () => {},
  });
  let result;
  const task = run({ budget }, action, { awemeId: "123", enabled }, (value) => { result = value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result, undefined);
  change(page);
  gate.resolve();
  await Promise.all([blocker, task]);
  return { input, result, page };
}

for (const action of ["like", "collect"]) {
  for (const enabled of [true, false]) {
    test("queued Douyin " + action + " skips an already satisfied state " + enabled, async () => {
      const { result, input, page } = await queuedDouyin(action, enabled, (post) => { post.active = enabled; });
      assert.deepEqual(input, []);
      assert.equal(page.active, enabled);
      assert.equal(result.data.changed, false);
      assert.equal(result.data.active, enabled);
    });
  }
}

test("queued Douyin input uses only the refreshed coordinates and verifies the change", async () => {
  const { input, result } = await queuedDouyin("like", true, (post) => { post.x = 240; });
  assert.deepEqual(input, [["mouseMoved", 240], ["mousePressed", 240], ["mouseReleased", 240]]);
  assert.equal(result.data.changed, true);
  assert.equal(result.data.active, true);
});

for (const [name, change] of [
  ["post changed", (p) => { p.location.pathname = "/video/456"; }],
  ["tab moved", (p) => { p.windowId++; }],
  ["navigation pending", (p) => { p.pendingUrl = "https://www.douyin.com/video/456"; }],
  ["control covered", (p) => { p.covered = true; }],
]) {
  test("queued Douyin engagement refuses input when " + name, async () => {
    const { input, result } = await queuedDouyin("collect", false, change);
    assert.deepEqual(input, []);
    assert.equal(result.ok, false);
  });
}

test("a Douyin control covered on hover receives no press", async () => {
  const { input, result } = await queuedDouyin("like", true, (page) => {
    page.onHover = () => { page.covered = true; };
  });
  assert.deepEqual(input, [["mouseMoved", 20]]);
  assert.equal(result.ok, false);
});

test("a Douyin state change on hover skips the press and returns changed=false", async () => {
  const { input, result } = await queuedDouyin("collect", true, (page) => {
    page.onHover = () => { page.active = true; };
  });
  assert.deepEqual(input, [["mouseMoved", 20]]);
  assert.equal(result.data.changed, false);
});
