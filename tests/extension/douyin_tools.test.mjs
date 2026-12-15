/** Verify one target navigation and deterministic cleanup for Douyin detail and search reads. */

import { OperationBudget } from "../../extension/core/operation_budget.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { advanceDouyinComments } from "../../extension/douyin_comments.js";

const worker = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
const reads = worker.slice(
  worker.indexOf("function waitForDouyinRead("),
  worker.indexOf("/** Resolve pending Douyin reads"),
);

/** Run the worker's actual read functions against a tab that responds during navigation. */
function fixture(failNavigation = false) {
  const pendingDouyinReads = new Map();
  const calls = [];
  const runtime = runInNewContext(`${reads}\n({runDouyinVideo, runDouyinSearch})`, {
    pendingDouyinReads, URL, setTimeout, clearTimeout, SITE_ACTION_TIMEOUT_MS: 1000, PAGE_LOAD_TIMEOUT_MS: 14_000,
    requestUrlApproval: async () => ({ allowed: true }),
    openBackgroundTab: async ({ url }) => {
      calls.push(["open", url]);
      return { id: 7 };
    },
    waitForSiteTab: async (id) => calls.push(["complete", id]),
    closeBackgroundTab: async (id) => calls.push(["close", id]),
    chrome: {
      scripting: { executeScript: async () => [{ result: { aweme_detail: { aweme_id: "123" } } }] },
      tabs: {
        /** Deliver a result immediately to catch late listener installation. */
        async update(id, { url }) {
          const pending = pendingDouyinReads.get(id);
          calls.push([pending.kind, new URL(url).pathname]);
          if (failNavigation) throw new Error("navigation failed");
          clearTimeout(pending.timer);
          pendingDouyinReads.delete(id);
          pending.resolve("fixture");
        },
      },
    },
  });
  return { ...runtime, pendingDouyinReads, calls };
}

for (const kind of ["search", "video"]) {
  test(`Douyin ${kind} installs the observer before navigating directly to the target`, async () => {
    const env = fixture();
    const read = kind === "video" ? env.runDouyinVideo : env.runDouyinSearch;
    const path = kind === "video" ? "/video/123" : "/search/test";
    const replies = [];
    await read({ port: 7, budget: new OperationBudget() }, { keyword: "test", awemeId: "123" }, (reply) => replies.push(reply));
    assert.deepEqual(env.calls, [["open", "about:blank"], [kind, path], ["close", 7]]);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].data.body, "fixture");
    assert.equal(env.pendingDouyinReads.size, 0);
  });
}

test("Douyin closes the tab and cancels the observer if navigation fails", async () => {
  const env = fixture(true);
  const replies = [];
  await env.runDouyinSearch({ port: 7, budget: new OperationBudget() }, { keyword: "test" }, (reply) => replies.push(reply));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].error, "navigation failed");
  assert.deepEqual(env.calls.at(-1), ["close", 7]);
  assert.equal(env.pendingDouyinReads.size, 0);
});

test("Douyin image posts read the completed target document directly", async () => {
  const env = fixture();
  const replies = [];
  await env.runDouyinVideo(
    { port: 7, budget: new OperationBudget() }, { pageKind: "note", awemeId: "123" }, (reply) => replies.push(reply),
  );
  assert.deepEqual(env.calls, [
    ["open", "https://www.douyin.com/note/123"], ["complete", 7], ["close", 7],
  ]);
  assert.equal(replies[0].ok, true);
});

/** Simulate a single reply expander, its clickable child, and an optional modal layer. */
function commentPanel(blocked = false) {
  const calls = [];
  class Element {
    /** Define the minimal layout properties used to locate a visible control. */
    constructor() {
      this.offsetParent = {};
      this.clientHeight = 600;
      this.scrollHeight = 1500;
      this.scrollTop = 0;
    }
    /** Return the rendered bounds shared by the panel and test controls. */
    getBoundingClientRect() {
      return { top: 0, bottom: 600, height: 600, left: 0, right: 500, width: 500 };
    }
  }
  const child = Object.assign(new Element(), { click: () => calls.push("expand") });
  const button = Object.assign(new Element(), {
    textContent: "展开 10 条回复", contains: (node) => node === child,
  });
  const panel = Object.assign(new Element(), {
    querySelectorAll: () => [button], contains: (node) => node === child,
    scrollBy: ({ top }) => calls.push(top),
  });
  const document = {
    querySelector: () => panel,
    querySelectorAll: (query) => query.startsWith("iframe") ? [new Element()] : [],
    elementFromPoint: () => blocked ? new Element() : child,
  };
  const source = advanceDouyinComments.toString();
  const advance = runInNewContext(`${source}\nadvanceDouyinComments`, {
    HTMLElement: Element, document, location: { hostname: "www.douyin.com", pathname: "/video/123" },
    innerHeight: 800, getComputedStyle: () => ({ overflowY: "auto", visibility: "visible" }),
  });
  return { advance, calls };
}

test("Douyin stops all panel input when an iframe obscures the thread", () => {
  const { advance, calls } = commentPanel(true);
  assert.equal(advance("123", 1, [], true).blocked, true);
  assert.equal(advance("123", 1, [], false).blocked, true);
  assert.deepEqual(calls, []);
});

test("Douyin skips repeated reply targets and supports scrolling without expansion", () => {
  const { advance, calls } = commentPanel();
  assert.match(advance("456", 1, [], true).error, /changed/);
  const step = advance("123", 1, [], true);
  assert.equal(step.clicked, 1);
  advance("123", 1, step.keys, true);
  advance("123", -1, [], false);
  assert.deepEqual(calls, ["expand", 360, -360]);
});
