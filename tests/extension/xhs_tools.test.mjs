/** Verify Xiaohongshu search navigation and mutation session recovery. */

import { createTabManager } from "../../extension/core/tab_manager.js";
import { createTaskScheduler } from "../../extension/core/task_scheduler.js";
import { OperationBudget } from "../../extension/core/operation_budget.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createXhsSearch } from "../../extension/xhs_search.js";
import { xhsNoteId, xhsNoteUrl } from "../../extension/xhs_note.js";

const worker = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
const searchPath = worker.slice(
  worker.indexOf("async function runXhsSearch"),
  worker.indexOf("/** Resolve an in-flight XHS search"),
);

test("XHS attaches the search observer before navigating from a blank tab", async () => {
  const pendingXhsSearches = new Map();
  const calls = [];
  const replies = [];
  const search = runInNewContext(`${searchPath}\nrunXhsSearch`, {
    createXhsSearch, pendingXhsSearches, SITE_ACTION_TIMEOUT_MS: 1000, PAGE_LOAD_TIMEOUT_MS: 14_000, setTimeout, clearTimeout, URL,
    requestUrlApproval: async () => ({ allowed: true }),
    openBackgroundTab: async ({ url }) => {
      calls.push(["open", url]);
      return { id: 7 };
    },
    closeBackgroundTab: async (tabId) => calls.push(["close", tabId]),
    chrome: { tabs: {
      async update(tabId, { url }) {
        const pending = pendingXhsSearches.get(tabId);
        assert.ok(pending);
        calls.push(["navigate", new URL(url).pathname, new URL(url).searchParams.get("keyword")]);
        pending.accept({ status: 200, searchPage: 1, body: '{"data":{"items":[]}}' });
      },
    } },
  });
  await search({ port: 7, budget: new OperationBudget() }, { keyword: "露营" }, (reply) => replies.push(reply));
  assert.deepEqual(calls, [
    ["open", "about:blank"], ["navigate", "/search_result", "露营"], ["close", 7],
  ]);
  assert.equal(replies[0].ok, true);
  assert.equal(pendingXhsSearches.size, 0);
});

test("XHS note links preserve the supplied access parameters and exact host", () => {
  const link = xhsNoteUrl("note-1", { xsecToken: "a+b", xsecSource: "pc_feed" });
  assert.equal(xhsNoteId(link), "note-1");
  assert.equal(link.searchParams.get("xsec_token"), "a+b");
  assert.equal(link.searchParams.get("xsec_source"), "pc_feed");
  assert.equal(xhsNoteId("https://xiaohongshu.com.example.org/explore/note-1"), null);
});

test("XHS advances the same tab until the actual second response arrives", async (t) => {
  const search = createXhsSearch(2);
  const first = { status: 200, searchPage: 1, body: '{"data":{"has_more":true}}' };
  search.accept(first);
  const calls = [];
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  globalThis.chrome = { scripting: {
    /** Simulate a repeated first response before the second page. */
    async executeScript({ target }) {
      calls.push(target.tabId);
      search.accept(first);
      search.accept({ status: 200, searchPage: 2, body: '{"data":{"items":[2]}}' });
    },
  } };
  assert.deepEqual((await search.read(17, 1000)).data.items, [2]);
  assert.deepEqual(calls, [17]);
});

test("XHS never returns an unknown or exhausted page as a populated later page", async () => {
  const unknown = createXhsSearch(2);
  unknown.accept({ status: 200, body: '{"data":{"items":[1]}}' });
  await assert.rejects(unknown.read(17, 500), /could not confirm/);
  const end = createXhsSearch(2);
  end.accept({ status: 200, searchPage: 1, body: '{"data":{"items":[1],"has_more":false}}' });
  assert.deepEqual(await end.read(17, 500), { data: { items: [], has_more: false } });
});

test("XHS observes only the page number from search inputs for both fetch and XHR", async () => {
  const messages = [];
  const url = "https://edith.xiaohongshu.com/api/sns/web/v1/search/notes";
  class Xhr {
    /** Simulate a synchronous transport with a fixed response. */
    open() {}
    /** Store the observer's completion handler. */
    addEventListener(_, handler) { this.done = handler; }
    /** Deliver the unrelated response body. */
    send() { this.responseText = "{}"; this.status = 200; this.done(); }
  }
  const window = {
    XMLHttpRequest: Xhr,
    fetch: async () => ({ status: 200, clone: () => ({ text: async () => "{}" }) }),
    postMessage: (message) => messages.push(message),
  };
  const script = readFileSync(new URL("../../extension/content_inject.js", import.meta.url), "utf8");
  runInNewContext(script, { window });
  await window.fetch(url, { body: '{"keyword":"private","page":2}' });
  await new Promise((resolve) => setImmediate(resolve));
  const xhr = new window.XMLHttpRequest();
  xhr.open("POST", url);
  xhr.send('{"page":3,"other":"private"}');
  xhr.open("POST", "https://example.com/other");
  xhr.send('{"page":4}');
  assert.deepEqual(messages.map((message) => message.searchPage), [2, 3, null]);
  assert.ok(!JSON.stringify(messages).includes("private"));
});

for (const recovered of [true, false]) {
  test("XHS mutation navigates and discards only a newly created tab, recovered=" + recovered, async () => {
    const stored = Promise.withResolvers();
    const events = [];
    const name = "xhs-test";
    const session = "7:" + name;
    const tab = { id: 8, windowId: 4, url: recovered ? "https://www.xiaohongshu.com/explore/123" : "about:blank" };
    const chrome = {
      storage: { session: {
        get: async (key) => key === "browserMcpInteractionState" ? stored.promise : {},
        set: async () => {},
      } },
      windows: { create: async () => ({ id: 4, tabs: [tab] }) },
      tabs: {
        get: async () => tab,
        /** Fail after resolution to exercise cleanup before a click is attempted. */
        async update(id) {
          events.push(["navigate", id]);
          throw new Error("navigation interrupted");
        },
        remove: async (id) => events.push(["remove", id]),
      },
    };
    const tabs = createTabManager({
      browser: chrome, scheduler: createTaskScheduler(),
      debuggers: { sessions: new Map(), close: async () => {} },
      onForget: async () => {}, logBrowserTab: () => {},
    });
    const path = worker.slice(worker.indexOf("async function runXhsMutation("),
      worker.indexOf("/** Navigate the real XHS search UI"));
    const run = runInNewContext(path + "\nrunXhsMutation", {
      chrome, tabs, xhsNoteUrl, xhsNoteId, interactionTab: tabs.resolve,
      URL_CHECK_TIMEOUT_MS: 2000,
      startBrowserOperation: () => ({ step() {}, finish() {} }),
      requestUrlApproval: async () => ({ allowed: true }),
      interactionDebuggerSession: async () => ({}),
      closeInteractionDebugger: async () => {},
      clickReceipt: async () => ({ previous: { input: "unknown" } }),
      observePage: async () => "timed_out",
    });
    let result;
    const task = run({ port: 7, budget: new OperationBudget() }, name,
      { action: "like", args: { noteId: "123" } }, (reply) => { result = reply; }, 0);
    stored.resolve({ browserMcpInteractionState: recovered
      ? { [session]: { tabId: 8, windowId: 4, keepOpen: false, lastUsed: Date.now() } } : {} });
    await task;
    assert.equal(result.ok, false);
    assert.match(result.error, recovered ? /did not stabilize/ : /navigation interrupted/);
    assert.equal(result.action_status.replayed, recovered);
    assert.deepEqual(events, recovered ? [] : [["navigate", 8], ["remove", 8]]);
    assert.equal(tabs.tabId(session), recovered ? 8 : undefined);
  });
}
