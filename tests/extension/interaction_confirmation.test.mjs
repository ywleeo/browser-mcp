/** Verify bounded condition polling and persistent click receipts. */

import assert from "node:assert/strict";
import test from "node:test";
import {
  clickReceipt,
  forgetClickReceipts,
  observePageCondition,
  validatePageCondition,
} from "../../extension/interaction_confirmation.js";

/** Install a Chrome API stub for one isolated test. */
function stubChrome(context, chrome) {
  globalThis.chrome = chrome;
  context.after(() => { delete globalThis.chrome; });
}

test("URL conditions wait for a committed main-frame URL", async (context) => {
  const target = "https://example.com/confirmed";
  let probes = 0;
  stubChrome(context, { tabs: {
    async get() {
      probes += 1;
      return probes === 1
        ? { url: "https://example.com/starting", pendingUrl: target }
        : { url: target };
    },
  } });
  const condition = validatePageCondition({ kind: "url_contains", value: "/confirmed" });
  assert.equal(await observePageCondition(42, condition, 1000), "matched");
  assert.equal(probes, 2);
  assert.throws(() => validatePageCondition({ kind: "selector_visible", value: "   " }), /wait_for/);
});

test("condition observation expires even when an in-flight Chrome probe stalls", async (context) => {
  let finishProbe;
  let probes = 0;
  stubChrome(context, {
    tabs: { get: async () => ({ url: "https://example.com/" }) },
    scripting: {
      async executeScript() {
        probes += 1;
        return new Promise((resolve) => { finishProbe = resolve; });
      },
    },
  });
  const condition = validatePageCondition({ kind: "text_visible", value: "Done" });
  assert.equal(await observePageCondition(42, condition, 25), "timed_out");
  finishProbe([{ result: false }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(probes, 1);
});

test("a persisted click attempt survives an unacknowledged release and changing wait budgets", async (context) => {
  const storage = {};
  stubChrome(context, { storage: { session: {
    get: async (key) => ({ [key]: structuredClone(storage[key]) }),
    set: async (fields) => Object.assign(storage, structuredClone(fields)),
    remove: async (key) => { delete storage[key]; },
  } } });
  const condition = validatePageCondition({ kind: "text_visible", value: "Done" });
  const args = { element_id: "old-e1", action_id: "submit", wait_ms: 100 };
  const pending = await clickReceipt(42, args, condition);
  assert.equal(pending.previous, undefined);
  await pending.record("unknown");
  const retry = await clickReceipt(42, { ...args, element_id: "new-e1", wait_ms: 300 }, condition);
  assert.equal(retry.previous.input, "unknown");
  await pending.record("sent");
  assert.equal((await clickReceipt(42, args, condition)).previous.input, "sent");
  assert.equal((await clickReceipt(84, args, condition)).previous, undefined);
  await forgetClickReceipts(42);
  assert.equal((await clickReceipt(42, args, condition)).previous, undefined);
});
