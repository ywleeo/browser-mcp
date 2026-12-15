/** Verify queued session reads and the independent URL reader against Chrome API stubs. */

import { createTaskScheduler } from "../../extension/core/task_scheduler.js";
import { OperationBudget } from "../../extension/core/operation_budget.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
const readPath = source.slice(
  source.indexOf("function startBrowserOperation"),
  source.indexOf("/** Collect bounded textual XHR"),
);
const pageUrl = "https://example.com/";

/** Load the real fetch dispatcher and queue with a small tab model and a captured log. */
function makeReader() {
  const calls = [];
  const replies = [];
  const logs = [];
  const state = { port: 7, socket: { readyState: 1 } };
  const scheduler = createTaskScheduler();
  const dispatchBrowserFetch = runInNewContext(
    `${readPath}\ndispatchBrowserFetch`,
    {
      performance, setTimeout, clearTimeout,
      console: { info: (label, fields) => logs.push({ label, ...fields }) },
      WebSocket: { OPEN: 1 },
      interactionDebuggers: new Map(),
      PAGE_LOAD_TIMEOUT_MS: 14_000,
      URL_CHECK_TIMEOUT_MS: 20_000,
      HTML_SMALL_LIMIT: 1000, HTML_LARGE_LIMIT: 1000, TEXT_LIMIT: 1000,
      chrome: {
        tabs: {
          get: async () => ({ url: pageUrl, status: "complete" }),
          onUpdated: { addListener() {}, removeListener() {} },
        },
        scripting: {
          async executeScript({ target, args }) {
            calls.push(["extract", target.tabId, args[3]]);
            return [{ result: { html: "<html></html>", final_url: pageUrl, warnings: [] } }];
          },
        },
      },
      sendJson: (_state, response) => replies.push(response),
      requestUrlApproval: async () => ({ allowed: true }),
      interactionTab: async (_state, session, action) => {
        calls.push(["resolve", session, action]);
        return { tab: { id: 42 }, created: false };
      },
      openBackgroundTab: async ({ url }) => {
        calls.push(["create", url]);
        return { id: 99 };
      },
      closeBackgroundTab: async (id) => {
        calls.push(["close", id]);
        return true;
      },
    },
  );
  return {
    calls, replies, logs,
    enqueue: (name, task) => scheduler.session(state, name, task),
    read: (args, queuedAt, deadline_ms) =>
      dispatchBrowserFetch({ ...state, budget: new OperationBudget(deadline_ms) }, { id: "read-id", args: { wait_ms: 0, ...args }, deadline_ms }, queuedAt),
  };
}

test("session reads wait for earlier input and extract from its tab without opening or closing", async () => {
  const reader = makeReader();
  let releaseInput;
  const held = new Promise((resolve) => { releaseInput = resolve; });
  const input = reader.enqueue("story", () => held);
  const read = reader.enqueue("story", (queuedAt) => reader.read({ session: "story" }, queuedAt));
  await reader.enqueue("other", () => reader.calls.push(["other session"]));
  assert.deepEqual(reader.calls, [["other session"]]);
  releaseInput();
  await Promise.all([input, read]);
  assert.deepEqual(reader.calls, [
    ["other session"], ["resolve", "story", "read"], ["extract", 42, pageUrl],
  ]);
  assert.equal(reader.replies[0].ok, true);
  const [log] = reader.logs;
  assert.equal(log.tabId, 42);
  assert.equal(log.requestId, "read-id");
  assert.deepEqual(Object.keys(log.durations_ms), [
    "queue", "resolve_tab", "wait", "url_policy", "extract", "cleanup",
  ]);
});

test("an expired session read skips the tab and releases the queue", async () => {
  const reader = makeReader();
  await reader.enqueue("story", (queuedAt) => reader.read({ session: "story" }, queuedAt, 0));
  assert.deepEqual(reader.calls, []);
  assert.match(reader.replies[0].error, /expired/);
  await reader.enqueue("story", (queuedAt) => reader.read({ session: "story" }, queuedAt));
  assert.equal(reader.replies[1].ok, true);
});

test("URL reads still create and close their temporary tab", async () => {
  const reader = makeReader();
  await reader.read({ url: pageUrl });
  assert.deepEqual(reader.calls, [["create", pageUrl], ["extract", 99, null], ["close", 99]]);
  assert.equal(reader.replies[0].ok, true);
  assert.deepEqual(reader.logs.map(({ event }) => event).filter(Boolean), [
    "created", "navigation_started", "closed",
  ]);
});
