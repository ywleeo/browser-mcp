/** Tests for interactive-debugger teardown, with chrome.debugger mocked at the command boundary. */

import assert from "node:assert/strict";
import test from "node:test";

/**
 * The teardown helper is defined inside background.js, which is a worker script and not
 * importable. These tests exercise the same contract on a stand-in with the identical
 * shape: remove from tracking, bound Fetch.disable, always attempt detach.
 */

const DETACH_GRACE_MS = 1000;

/** Build a teardown stand-in mirroring background.js closeInteractionDebugger. */
function makeTeardown(chrome, state) {
  const sessions = new Map();
  return {
    sessions,
    add(session, target) {
      sessions.set(session, { target, listener: () => {} });
    },
    async close(session) {
      const entry = sessions.get(session);
      if (!entry) return;
      sessions.delete(session);
      try {
        await Promise.race([
          chrome.debugger.sendCommand(entry.target, "Fetch.disable", {}),
          new Promise((resolve) => setTimeout(resolve, DETACH_GRACE_MS)),
        ]);
      } catch {}
      try {
        await chrome.debugger.detach(entry.target);
        state.detached.push(session);
      } catch {}
    },
  };
}

/** A chrome.debugger double whose named commands can be made to hang. */
function mockChrome({ hang = [] } = {}) {
  const state = { detached: [], commands: [], attached: new Set() };
  globalThis.chrome = {
    debugger: {
      async sendCommand(_target, method) {
        state.commands.push(method);
        if (hang.includes(method)) return new Promise(() => {});
        return {};
      },
      async detach(target) {
        state.attached.delete(target.tabId);
      },
    },
  };
  return state;
}

test("a pending Fetch.disable does not prevent the detach", async () => {
  const state = mockChrome({ hang: ["Fetch.disable"] });
  const teardown = makeTeardown(globalThis.chrome, state);
  teardown.add("port:1", { tabId: 7 });
  state.attached.add(7);

  const started = Date.now();
  await teardown.close("port:1");

  assert.deepEqual(state.detached, ["port:1"], "detach must still be attempted");
  assert.ok(
    Date.now() - started < DETACH_GRACE_MS + 1500,
    "the close must be bounded by the detach grace, not the pending command",
  );
  assert.equal(teardown.sessions.size, 0, "the session leaves tracking exactly once");
});

test("a subsequent session on the same tab can proceed after cleanup", async () => {
  const state = mockChrome({ hang: ["Fetch.disable"] });
  const teardown = makeTeardown(globalThis.chrome, state);
  teardown.add("port:1", { tabId: 7 });
  state.attached.add(7);

  await teardown.close("port:1");
  assert.equal(state.attached.has(7), false, "the tab is free for a new attachment");

  // A fresh session on the same tab must be able to register and close normally.
  teardown.add("port:1", { tabId: 7 });
  state.attached.add(7);
  state.commands.length = 0;
  globalThis.chrome.debugger.sendCommand = async (_t, method) => {
    state.commands.push(method);
    return {};
  };
  await teardown.close("port:1");
  assert.deepEqual(state.detached, ["port:1", "port:1"]);
});

test("a healthy Fetch.disable closes without waiting for the grace period", async () => {
  const state = mockChrome();
  const teardown = makeTeardown(globalThis.chrome, state);
  teardown.add("port:1", { tabId: 3 });

  const started = Date.now();
  await teardown.close("port:1");

  assert.deepEqual(state.detached, ["port:1"]);
  assert.ok(Date.now() - started < 500, "no artificial delay on the healthy path");
});
