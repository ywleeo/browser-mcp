/** Verify capacity, ownership and lifecycle in the Chrome worker's session registry. */

import { createTaskScheduler } from "../../extension/core/task_scheduler.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createTabManager } from "../../extension/core/tab_manager.js";

const page = "https://example.com/";

/** Run the real worker registry against a fake browser with persistent session storage. */
function makeRegistry(browser = { tabs: new Map(), stored: {}, nextId: 0, windows: 0 }) {
  const scheduler = createTaskScheduler();
  const interactionDebuggers = new Map();
  const manager = createTabManager({
    scheduler, debuggers: { sessions: interactionDebuggers, close: async () => {} },
    logBrowserTab: () => {}, onForget: async () => {},
    browser: {
      storage: { session: {
        get: async () => browser.stored,
        set: async (value) => { browser.stored = value; },
      } },
      tabs: {
        get: async (id) => {
          if (!browser.tabs.has(id)) throw new Error("tab closed");
          return browser.tabs.get(id);
        },
        query: async () => [...browser.tabs.values()].filter((tab) => tab.active),
        create: async ({ windowId }) => {
          const tab = { id: ++browser.nextId, windowId, url: page };
          browser.tabs.set(tab.id, tab);
          return tab;
        },
        move: async (id, { windowId }) => {
          const tab = { ...browser.tabs.get(id), windowId };
          browser.tabs.set(id, tab);
          return tab;
        },
        remove: async (id) => { browser.tabs.delete(id); },
      },
      windows: {
        create: async () => {
          const id = ++browser.windows;
          const tab = { id: ++browser.nextId, windowId: id, url: page };
          browser.tabs.set(tab.id, tab);
          return { id, tabs: [tab] };
        },
      },
    },
  });
  return {
    browser, scheduler, interactionDebuggers, interactionTab: manager.resolve,
    forgetTab: manager.forget,
    interactionHydration: manager.ready, closeManagedInteractionTab: manager.close,
    cleanupBridgeSessionsForPort: manager.closePort,
  };
}

/** Open or refresh one session as a snapshot would. */
async function snapshot(registry, name, { port = 7, url = page, keepOpen } = {}) {
  return (await registry.interactionTab({ port }, name, "snapshot", url, keepOpen)).tab;
}

test("concurrent opens respect capacity and preserve pinned, busy and dialog sessions", async () => {
  const registry = makeRegistry();
  const [pinned, busy, dialog, oldest, recent] = await Promise.all([
    snapshot(registry, "pinned", { keepOpen: true }),
    snapshot(registry, "busy"),
    snapshot(registry, "dialog"),
    snapshot(registry, "oldest"),
    snapshot(registry, "recent"),
  ]);
  assert.equal(registry.browser.windows, 1);
  const gate = Promise.withResolvers();
  const inFlight = registry.scheduler.session({ port: 7, socket: { readyState: 1 } }, "busy", () => gate.promise);
  registry.interactionDebuggers.set("7:dialog", { dialog: {} });
  const opened = await snapshot(registry, "new");
  assert.equal(opened.windowId, pinned.windowId);
  assert.deepEqual([...registry.browser.tabs.keys()], [pinned.id, busy.id, dialog.id, recent.id, opened.id]);
  assert.equal(registry.browser.tabs.has(oldest.id), false);
  await assert.rejects(registry.interactionTab({ port: 7 }, "oldest", "scroll"), /not open/);
  const replacement = await snapshot(registry, "oldest");
  assert.notEqual(replacement.id, oldest.id);
  gate.resolve();
  await inFlight;
});

test("pin changes survive a worker restart and a full retained window stays intact", async () => {
  const registry = makeRegistry();
  const names = ["a", "b", "c", "d", "e"];
  for (const name of names) await snapshot(registry, name, { keepOpen: true });
  const restarted = makeRegistry(registry.browser);
  await assert.rejects(snapshot(restarted, "f"), /kept open or busy; sessions in this connection: a, b, c, d, e/);
  const { tab: a } = await restarted.interactionTab({ port: 7 }, "a", "snapshot", undefined, false);
  const f = await snapshot(restarted, "f");
  assert.equal(a.windowId, f.windowId);
  assert.equal(restarted.browser.tabs.has(a.id), false);
  assert.equal(restarted.browser.tabs.size, 5);
});

test("explicit close never removes a borrowed user tab and cleanup stays within its port", async () => {
  const registry = makeRegistry();
  const user = { id: 1000, active: true, windowId: 50, url: page };
  registry.browser.tabs.set(user.id, user);
  await registry.interactionTab({ port: 7 }, undefined, "snapshot");
  assert.equal(await registry.closeManagedInteractionTab("7:default", { requireOwned: true }), false);
  const mine = await snapshot(registry, "mine");
  const other = await snapshot(registry, "other", { port: 8 });
  assert.equal(await registry.closeManagedInteractionTab("7:mine", { requireOwned: true }), true);
  assert.equal(await registry.closeManagedInteractionTab("7:mine", { requireOwned: true }), false);
  assert.equal(registry.browser.tabs.has(mine.id), false);
  await snapshot(registry, "new");
  await registry.cleanupBridgeSessionsForPort(7);
  assert.deepEqual([...registry.browser.tabs.keys()], [user.id, other.id]);
});


test("different ports open in one window and share the capacity without exposing session names", async () => {
  const registry = makeRegistry();
  const [first, second, ...rest] = await Promise.all([
    snapshot(registry, "oldest", { port: 8 }),
    snapshot(registry, "same-name", { port: 7, keepOpen: true }),
    ...["c", "d", "e"].map((name) => snapshot(registry, name, { port: 9, keepOpen: true })),
  ]);
  assert.equal(registry.browser.windows, 1);
  assert.notEqual(first.id, second.id);
  assert.ok(rest.every((tab) => tab.windowId === first.windowId));
  const added = await snapshot(registry, "same-name", { port: 10, keepOpen: true });
  assert.equal(added.windowId, first.windowId);
  assert.equal(registry.browser.tabs.has(first.id), false);
  assert.equal(registry.browser.tabs.has(second.id), true);
  await assert.rejects(snapshot(registry, "overflow"), (error) => {
    assert.match(error.message, /kept open or busy/);
    assert.match(error.message, /sessions in this connection: same-name$/);
    return true;
  });
  await registry.cleanupBridgeSessionsForPort(7);
  assert.equal(registry.browser.tabs.has(second.id), false);
  assert.equal(registry.browser.tabs.has(added.id), true);
});

test("startup consolidates existing managed tabs without moving user tabs", async () => {
  const entries = {
    "7:default": { tabId: 21, windowId: 1, keepOpen: true },
    "8:default": { tabId: 22, windowId: 2, keepOpen: true },
    "9:default": { tabId: 23, windowId: 3, keepOpen: true },
  };
  const browser = {
    tabs: new Map([
      [21, { id: 21, windowId: 1, url: page }],
      [22, { id: 22, windowId: 2, url: page }],
      [23, { id: 23, windowId: 9, url: page }],
      [24, { id: 24, windowId: 2, url: page }],
    ]),
    stored: { browserMcpInteractionState: entries },
    nextId: 25,
    windows: 9,
  };
  const registry = makeRegistry(browser);
  await registry.interactionHydration;
  assert.equal(browser.tabs.get(22).windowId, 1);
  assert.equal(browser.tabs.get(23).windowId, 9);
  assert.equal(browser.tabs.get(24).windowId, 2);
  assert.equal(browser.stored.browserMcpInteractionState["8:default"].windowId, 1);
});

test("a moved managed tab cannot return as a borrowed session after worker restart", async () => {
  const registry = makeRegistry();
  const moved = await snapshot(registry, "form");
  registry.browser.tabs.get(moved.id).windowId = 77;
  const restarted = makeRegistry(registry.browser);
  await restarted.interactionHydration;
  await assert.rejects(restarted.interactionTab({ port: 7 }, "form", "scroll"), /not open/);
  assert.equal(registry.browser.stored.browserMcpInteractionState["7:form"], undefined);
  const fresh = await snapshot(restarted, "form");
  assert.notEqual(fresh.id, moved.id);
  assert.equal(registry.browser.tabs.get(moved.id).windowId, 77);
});

test("a delayed detach from the old window cannot drop a migrated session", async () => {
  const registry = makeRegistry();
  const tab = await snapshot(registry, "form", { keepOpen: true });
  const oldWindow = tab.windowId;
  await registry.forgetTab(tab.id, oldWindow + 1);
  const { tab: live } = await registry.interactionTab({ port: 7 }, "form", "read");
  assert.equal(live.id, tab.id);
  registry.browser.tabs.get(tab.id).windowId = 77;
  await registry.forgetTab(tab.id, oldWindow);
  assert.equal(registry.browser.stored.browserMcpInteractionState["7:form"], undefined);
  assert.equal(registry.browser.tabs.get(tab.id).windowId, 77);
});

test("a moved pinned tab frees capacity even before its detach event is delivered", async () => {
  const registry = makeRegistry();
  const names = ["a", "b", "c", "d", "e"];
  const opened = await Promise.all(names.map((name) => snapshot(registry, name, { keepOpen: true })));
  const moved = opened.at(-1);
  const oldWindow = moved.windowId;
  registry.browser.tabs.get(moved.id).windowId = 88;
  const next = await snapshot(registry, "f", { keepOpen: true });
  assert.equal(next.windowId, oldWindow);
  assert.equal(registry.browser.stored.browserMcpInteractionState["7:e"], undefined);
  await registry.forgetTab(moved.id, oldWindow);
  assert.equal(registry.browser.tabs.size, 6);
  await registry.cleanupBridgeSessionsForPort(7);
  assert.deepEqual([...registry.browser.tabs.keys()], [moved.id]);
});
