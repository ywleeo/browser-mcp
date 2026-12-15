/** Exercise both site adapters through the shared session owner and its real response buffers. */

import assert from "node:assert/strict";
import test from "node:test";
import { OperationBudget } from "../../extension/core/operation_budget.js";
import { douyinComments } from "../../extension/douyin_comments.js";
import { xhsComments } from "../../extension/xhs_comments.js";

/** Simulate Chrome's tab callbacks, page readiness, screenshot and response timing. */
async function setup(t, site) {
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  const events = [];
  const tab = { id: 77, windowId: 12, url: "about:blank" };
  const args = site === "xhs" ? { noteId: "123" } : { awemeId: "123" };
  const factory = site === "xhs" ? xhsComments : douyinComments;
  const adapter = factory(args, 500);
  let blocked = false;
  let persisted;
  const endpoint = site === "xhs"
    ? "/api/sns/web/v2/comment/page?note_id=123"
    : "/aweme/v1/web/comment/list/?aweme_id=123";

  /** Deliver a real adapter payload with a repeated root and optionally a new nested reply. */
  function respond(finished) {
    const children = finished ? [{ cid: "2", id: "2" }] : [];
    recordCommentResponse(tab.id, site, {
      url: endpoint, status: 200,
      body: JSON.stringify({
        total: 2, has_more: !finished,
        comments: [{ id: "1", cid: "1", reply_comment: children, sub_comments: children }],
      }),
    });
  }

  globalThis.chrome = {
    storage: { session: {
      get: async () => ({}),
      set: async (value) => { persisted = JSON.stringify(value); },
    } },
    windows: {
      create: async ({ url }) => {
        events.push(["open", url]);
        return { id: tab.windowId, tabs: [tab] };
      },
    },
    tabs: {
      get: async () => tab,
      remove: async (id) => { assert.equal(id, tab.id); events.push(["close"]); },
      update: async (_id, { url }) => {
        events.push(["navigate", url]);
        tab.url = url;
        respond(false);
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
    },
    scripting: {
      /** Deliver a malformed response alongside a real overlay and one successful page. */
      async executeScript({ func }) {
        if (func.name === "commentPanelObscured") return [{ result: blocked }];
        if (func !== adapter.advance) return [{ result: true }];
        events.push(["expand"]);
        blocked = true;
        recordCommentResponse(tab.id, site, { url: endpoint, status: 403 });
        recordCommentResponse(tab.id, site, { url: endpoint, status: 200, body: "<html>" });
        return [{ result: { keys: ["item-1"], clicked: 1, expectedCount: 2 } }];
      },
    },
  };
  const { collectComments, recordCommentResponse } = await import("../../extension/comment_collector.js");

  /** Call through the same extension dispatch boundary as the real bridge. */
  async function run(sessionId, port = 23, budget) {
    const replies = [];
    await collectComments(factory, { port, budget }, { ...args, sessionId }, (reply) => replies.push(reply), {
      approve: async () => ({ allowed: true }),
      capture: async () => ({ data: "screenshot-bytes" }),
    });
    assert.equal(replies.length, 1);
    return replies[0];
  }

  return {
    run, events, adapter,
    /** Verify that incident pixels never enter session storage, then unblock the original tab. */
    clear() {
      assert.doesNotMatch(persisted, /screenshot-bytes/);
      blocked = false;
      respond(true);
    },
  };
}

for (const site of ["xhs", "douyin"]) {
  test(`${site} preserves a blocked batch and resumes without navigation or repeated input`, async (t) => {
    const env = await setup(t, site);
    const batch = await env.run();
    assert.equal(batch.ok, true);
    assert.equal(batch.data.complete, false);
    assert.equal(batch.data.collected_total, 1);
    assert.equal(batch.data.overlay.screenshot_data, "screenshot-bytes");
    const cursor = batch.data.session_id;
    assert.ok(cursor);
    assert.equal((await env.run(cursor, 24)).ok, false);
    env.clear();
    const final = await env.run(cursor);
    assert.equal(final.data.complete, true);
    assert.deepEqual(final.data.new_ids, ["2"]);
    assert.equal(final.data.collected_total, 2);
    assert.equal(final.data.session_id, null);
    assert.equal(final.data.overlay, undefined);
    assert.equal((await env.run(cursor)).ok, false);
    assert.deepEqual(env.events, [
      ["open", "about:blank"], ["navigate", env.adapter.target.href], ["expand"], ["close"],
    ]);
  });
}

/** Stop after readiness without waiting five real seconds, optionally behind a login overlay. */
async function stopFirstBatch(t, factory, blocked, withComment = false) {
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const args = { noteId: "123", awemeId: "123", budgetMs: 5000 };
  const adapter = factory(args, 500);
  const tab = { id: 84, windowId: 9, url: adapter.target.href };
  const events = [];
  const { collectComments, recordCommentResponse } = await import("../../extension/comment_collector.js");
  const { sweepCommentSessions } = await import("../../extension/comment_sessions.js");
  globalThis.chrome = {
    storage: { session: { set: async () => {} } },
    tabs: {
      get: async () => tab,
      remove: async (id) => { assert.equal(id, tab.id); events.push("close"); },
      /** Deliver an optional first page before expiration. */
      async update() {
        if (withComment) recordCommentResponse(tab.id, "xhs", {
          url: "/api/sns/web/v2/comment/page?note_id=123", status: 200,
          body: JSON.stringify({ comments: [{ id: "1" }], has_more: true }),
        });
      },
    },
    windows: {
      create: async () => ({ id: tab.windowId, tabs: [tab] }),
    },
    scripting: {
      /** Expire after the panel is ready, before any page input can occur. */
      async executeScript({ func }) {
        if (func.name !== "commentPanelObscured") return [{ result: true }];
        t.mock.timers.tick(5100);
        return [{ result: blocked }];
      },
    },
    debugger: {
      attach: async () => events.push("attach"),
      detach: async () => events.push("detach"),
    },
  };
  let result;
  await collectComments(factory, { port: 18 }, args, (reply) => { result = reply; }, {
    approve: async () => ({ allowed: true }), capture: async () => ({ data: "evidence" }),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.collected_total, Number(withComment));
  if (factory === xhsComments) assert.deepEqual(events.slice(0, 2), ["attach", "detach"]);
  if (blocked || withComment) {
    assert(result.data.session_id);
    if (blocked) assert.equal(result.data.blocked_reason, "page_overlay");
    assert(!events.includes("close"));
    t.mock.timers.tick(301_000);
    await sweepCommentSessions();
  } else {
    assert.equal(result.data.budget_exhausted, true);
    assert.equal(result.data.session_id, null);
  }
  assert.equal(events.at(-1), "close");
}

for (const factory of [xhsComments, douyinComments]) {
  test(`${factory.name} releases an empty timeout immediately`,
    (t) => stopFirstBatch(t, factory, false));
  test(`${factory.name} preserves an empty login overlay until idle expiry`,
    (t) => stopFirstBatch(t, factory, true));
}

test("a partial XHS batch retains progress without holding its debugger",
  (t) => stopFirstBatch(t, xhsComments, false, true));

for (const reason of ["Detached while handling command", "Debugger is not attached", "invalid params"]) {
  test(`XHS wheel handles ${reason} without retrying other input`, async (t) => {
    const original = globalThis.chrome;
    t.after(() => { globalThis.chrome = original; });
    const calls = [];
    globalThis.chrome = { debugger: {
      attach: async () => calls.push("attach"),
      /** Both attempts fail so an unbounded retry cannot pass. */
      async sendCommand(_target, method, params) {
        assert.equal(method, "Input.dispatchMouseEvent");
        calls.push(params.type);
        throw new Error(reason);
      },
    } };
    const adapter = xhsComments({ noteId: "123" }, 10);
    await assert.rejects(adapter.scroll({ tabId: 9 }, { clientHeight: 500 }, { scrollDirection: 1 }),
      { message: reason });
    assert.deepEqual(calls, reason === "invalid params" ? ["mouseWheel"] : ["mouseWheel", "attach", "mouseWheel"]);
  });
}

test("a recovered XHS wheel uses the same tab and direction exactly once", async (t) => {
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  const events = [];
  const tab = { tabId: 77 };
  globalThis.chrome = { debugger: {
    attach: async (target) => { assert.equal(target, tab); events.push("attach"); },
    /** Simulate a transient renderer detach, then accept the next wheel. */
    async sendCommand(target, method, params) {
      assert.equal(target, tab);
      events.push(params.deltaY);
      if (events.length === 1) throw new Error("Detached while handling command");
    },
  } };
  await xhsComments({ noteId: "123" }, 10).scroll(tab, { clientHeight: 500 }, { scrollDirection: -1 });
  assert.deepEqual(events, [-375, "attach", -375]);
});

test("canceling a stalled comment expansion releases the collector and retries failed cleanup", async (t) => {
  const env = await setup(t, "xhs");
  const abort = new AbortController();
  const started = Promise.withResolvers();
  const execute = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async (args) => {
    if (args.func !== env.adapter.advance) return execute(args);
    started.resolve();
    return new Promise(() => {});
  };
  const remove = chrome.tabs.remove;
  chrome.tabs.remove = async () => { throw new Error("tab is being dragged"); };
  const collection = env.run(null, 23, new OperationBudget(Date.now() + 5000, abort.signal));
  await started.promise;
  abort.abort(new Error("collector canceled"));
  assert.match((await collection).error, /collector canceled/);
  chrome.tabs.remove = remove;
  const { sweepCommentSessions } = await import("../../extension/comment_sessions.js");
  await sweepCommentSessions();
  await sweepCommentSessions();
  assert.equal(env.events.filter(([event]) => event === "close").length, 1);
});

test("a comment tab moved to a user window is left alone when the collector fails", async (t) => {
  const env = await setup(t, "douyin");
  chrome.tabs.update = async () => { throw new Error("navigation interrupted"); };
  chrome.tabs.get = async () => ({ id: 77, windowId: 99 });
  assert.match((await env.run()).error, /navigation interrupted/);
  assert.deepEqual(env.events, [["open", "about:blank"]]);
});

test("cancel during XHS reattachment prevents a second wheel and releases the tab", async (t) => {
  const env = await setup(t, "xhs");
  const abort = new AbortController();
  const calls = [];
  const execute = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async (args) => args.func === env.adapter.advance
    ? [{ result: { clicked: 0, clientHeight: 500, wheelX: 5, wheelY: 10 } }] : execute(args);
  chrome.debugger.attach = async () => {
    if (calls.length) abort.abort(new Error("canceled during reattach"));
    calls.push("attach");
  };
  chrome.debugger.detach = async () => calls.push("detach");
  chrome.debugger.sendCommand = async () => {
    calls.push("wheel");
    if (!abort.signal.aborted) throw new Error("Detached while handling command");
  };
  const result = await env.run(null, 23, new OperationBudget(Date.now() + 5000, abort.signal));
  assert.match(result.error, /canceled during reattach/);
  assert.deepEqual(calls, ["attach", "wheel", "attach", "detach"]);
  assert.deepEqual(env.events.at(-1), ["close"]);
});

test("a moved suspended comment tab cannot be resumed or closed by its previous collector", async (t) => {
  const env = await setup(t, "douyin");
  const first = await env.run();
  assert(first.data.session_id);
  chrome.tabs.get = async () => ({ id: 77, windowId: 99 });
  const result = await env.run(first.data.session_id);
  assert.match(result.error, /moved/);
  assert.equal(env.events.filter(([op]) => op === "expand").length, 1);
  assert(!env.events.some(([op]) => op === "close"));
});

for (const site of ["xhs", "douyin"]) {
  test(site + " keeps a suspended batch intact through a transient resume lookup failure", async (t) => {
    const env = await setup(t, site);
    const first = await env.run();
    const cursor = first.data.session_id;
    env.clear();
    const get = chrome.tabs.get;
    let attempts = 0;
    chrome.tabs.get = async (id) => {
      if (++attempts === 1) throw new DOMException("tab lookup timed out", "TimeoutError");
      return get(id);
    };
    const failed = await env.run(cursor);
    assert.equal(failed.ok, false);
    assert(!env.events.some(([op]) => op === "close"));
    assert.match(failed.error, /session_id/);
    const final = await env.run(cursor);
    assert.equal(final.data.complete, true);
    assert.deepEqual(final.data.new_ids, ["2"]);
    assert.equal(final.data.collected_total, 2);
    assert.deepEqual(env.events.map(([op]) => op), ["open", "navigate", "expand", "close"]);
  });
}

test("a hung resume lookup times out without extending the cursor or permitting concurrent input", async (t) => {
  const env = await setup(t, "xhs");
  const {
    createCommentSession, findCommentSession, resumeCommentSession, sweepCommentSessions,
  } = await import("../../extension/comment_sessions.js");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const identity = { platform: "xhs", fingerprint: "123", port: 23 };
  const session = await createCommentSession({ ...identity, tabId: 77, windowId: 12 });
  const expiry = session.expiresAt;
  const get = chrome.tabs.get;
  const gate = Promise.withResolvers();
  chrome.tabs.get = () => gate.promise;
  const budget = new OperationBudget();
  const stalled = assert.rejects(resumeCommentSession(session.id, identity, budget), /same session_id/);
  await assert.rejects(resumeCommentSession(session.id, identity, budget), /already collecting/);
  t.mock.timers.tick(2001);
  await stalled;
  assert.equal(session.busy, false);
  assert.equal(session.expiresAt, expiry);
  assert.equal(findCommentSession(session.id, identity), session);
  assert.deepEqual(env.events, []);
  chrome.tabs.get = get;
  gate.resolve({ id: 77, windowId: 12 });
  t.mock.timers.tick(expiry - Date.now() + 1);
  await sweepCommentSessions();
  assert.equal(findCommentSession(session.id, identity), null);
  assert.deepEqual(env.events, [["close"]]);
});

test("a missing comment tab invalidates its cursor without trying to close it again", async (t) => {
  const env = await setup(t, "douyin");
  const { createCommentSession, findCommentSession } = await import("../../extension/comment_sessions.js");
  const identity = { platform: "douyin", fingerprint: "123", port: 23 };
  const session = await createCommentSession({ ...identity, tabId: 77, windowId: 12 });
  chrome.tabs.get = async () => { throw new Error("No tab with id: 77"); };
  const result = await env.run(session.id);
  assert.match(result.error, /tab closed/);
  assert.equal(findCommentSession(session.id, identity), null);
  assert.deepEqual(env.events, []);
});
