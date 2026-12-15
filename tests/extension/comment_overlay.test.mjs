/** Guard against replay, screenshot leakage and losing the cursor when a modal blocks comments. */

import assert from "node:assert/strict";
import test from "node:test";
import { commentOverlayGuard, commentPanelObscured } from "../../extension/comment_overlay.js";

/** Provide only the scoped APIs required to observe the collector's own window. */
function fixture(t, { observations, attached = false, fail = false, navigate = false }) {
  const original = globalThis.chrome;
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  t.after(() => { globalThis.chrome = original; });
  const session = { tabId: 42, windowId: 7, platform: "test" };
  const expected = new URL("https://example.org/post/123");
  const events = [];
  const tab = { url: expected.href, windowId: 7 };
  globalThis.chrome = {
    tabs: { get: async (id) => { assert.equal(id, 42); return tab; } },
    debugger: {
      attach: async ({ tabId }) => events.push(["attach", tabId]),
      detach: async ({ tabId }) => events.push(["detach", tabId]),
    },
    scripting: {
      /** Count observations independently of image requests. */
      async executeScript({ target, func }) {
        assert.equal(target.tabId, 42);
        assert.equal(func, commentPanelObscured);
        assert.ok(observations.length);
        return [{ result: observations.shift() }];
      },
    },
  };
  const guard = commentOverlayGuard(session, {
    expected, panel: ".stream", deadline: Date.now() + 500, debuggerAttached: attached,
    /** Simulate a capture failure or navigation between the two ownership checks. */
    async capture({ tabId }) {
      events.push(["capture", tabId]);
      t.mock.timers.tick(500);
      if (fail) throw new Error("detached");
      if (navigate) tab.url = "https://example.org/post/456";
      return { data: "jpeg" };
    },
  });
  return { guard, session, events };
}

test("the clear path takes no screenshot and transient evidence survives continuation", async (t) => {
  const { guard, events, session } = fixture(t, { observations: [false, true, false, false] });
  assert.equal(await guard.check(), false);
  assert.deepEqual(guard.result(), {});
  assert.deepEqual(events, []);
  assert.equal(await guard.check(), false);
  assert.equal(await guard.check(), false);
  assert.deepEqual(guard.result(), { overlay: { status: "cleared", screenshot_data: "jpeg" } });
  assert.deepEqual(events, [["attach", 42], ["capture", 42], ["detach", 42]]);
  assert.doesNotMatch(JSON.stringify(session), /jpeg/);
});

test("a persistent dialog reuses the current debugger without detaching it", async (t) => {
  const { guard, events } = fixture(t, { observations: [true, true], attached: true });
  assert.equal(await guard.check(), true);
  assert.deepEqual(guard.result(), {
    blocked_reason: "page_overlay", overlay: { status: "blocked", screenshot_data: "jpeg" },
  });
  assert.deepEqual(events, [["capture", 42]]);
});

for (const reason of ["navigate", "fail"]) {
  test(`preserve a blocked result without unsafe or unavailable pixels on ${reason}`, async (t) => {
    const { guard, events } = fixture(t, { observations: [true], [reason]: true });
    assert.equal(await guard.check(true), true);
    assert.equal(guard.result().blocked_reason, "page_overlay");
    assert.equal(guard.result().overlay.screenshot_data, null);
    assert.deepEqual(events.at(-1), ["detach", 42]);
  });
}
