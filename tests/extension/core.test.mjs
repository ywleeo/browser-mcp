/** Fault injection for request deadlines, shared input, worker recovery and periodic cleanup. */

import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { OperationBudget, createRequestBudgets } from "../../extension/core/operation_budget.js";
import { createTabManager, createTemporaryTabs } from "../../extension/core/tab_manager.js";
import { createTaskScheduler } from "../../extension/core/task_scheduler.js";

/** Emulate the state scoped to one bridge request. */
function request(port, ms = 65_000, signal) {
  return { port, socket: { readyState: 1 }, budget: new OperationBudget(Date.now() + ms, signal) };
}

test("queue expiry reports promptly without allowing a later input to overtake an active one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const scheduler = createTaskScheduler();
  const held = Promise.withResolvers();
  const calls = [];
  const first = scheduler.input(() => held.promise);
  const expired = assert.rejects(scheduler.input(() => calls.push("expired"), request(7, 100).budget),
    /queue wait timed out/);
  t.mock.timers.tick(100);
  await expired;
  const last = scheduler.input(() => calls.push("last"));
  await flush();
  assert.deepEqual(calls, []);
  held.resolve();
  await Promise.all([first, last]);
  assert.deepEqual(calls, ["last"]);
});

test("one deadline covers queued time, canceled probes and remaining work", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const abort = new AbortController();
  const budget = request(1, 1000, abort.signal).budget;
  const delay = budget.delay(400);
  t.mock.timers.tick(400);
  await delay;
  assert.equal(budget.remaining(1000, 100), 500);
  const probe = assert.rejects(budget.run("probe", () => new Promise(() => {})), /lost socket/);
  abort.abort(new Error("lost socket"));
  await probe;
  assert.equal(budget.remaining(), 0);
  await assert.rejects(budget.run("do not run", () => assert.fail("sent stale input")), /lost socket/);
});

test("disconnect drops a queued action but a fresh socket can reuse the session", async () => {
  const scheduler = createTaskScheduler();
  const gate = Promise.withResolvers();
  const abort = new AbortController();
  const state = request(1, 1500, abort.signal);
  const running = scheduler.session(state, "a", () => gate.promise);
  const stale = assert.rejects(scheduler.session(state, "a", () => assert.fail("replayed")), /stopped/);
  abort.abort(new Error("stopped"));
  await stale;
  const fresh = scheduler.session(request(1), "a", () => "new");
  gate.resolve();
  await running;
  assert.equal(await fresh, "new");
});

test("500 requests preserve per-port FIFO, parallel observation and exclusive input after faults", async () => {
  const scheduler = createTaskScheduler();
  const counts = new Map();
  let input = 0;
  let observing = 0;
  let peak = 0;
  const tasks = Array.from({ length: 500 }, (_, i) => {
    const state = request(1 + i % 2);
    const name = String(Math.floor(i / 2) % 5);
    const key = `${state.port}:${name}`;
    return scheduler.session(state, name, async () => {
      assert.equal(counts.get(key) ?? 0, Math.floor(i / 10));
      counts.set(key, (counts.get(key) || 0) + 1);
      await scheduler.input(async () => {
        assert.equal(++input, 1);
        await flush();
        input--;
      }, state.budget);
      peak = Math.max(++observing, peak);
      // Keep observation in flight longer than one input slot.
      await flush();
      await flush();
      observing--;
      if (i % 31 === 0) throw new Error("simulated command failure");
    });
  });
  const results = await Promise.allSettled(tasks);
  for (const [i, result] of results.entries()) {
    if (i % 31 === 0) assert.equal(result.reason.message, "simulated command failure");
    else assert.equal(result.status, "fulfilled", result.reason?.stack);
  }
  assert(peak > 1);
  await flush();
  for (const key of counts.keys()) assert(!scheduler.busy(key));
});

/** Maintain Chrome storage and actual tabs separately to simulate service-worker eviction. */
function fakeBrowser() {
  const stored = {};
  const tabs = new Map();
  const removed = [];
  let serial = 0;
  const browser = {
    storage: { session: {
      get: async () => structuredClone(stored),
      set: async (value) => Object.assign(stored, structuredClone(value)),
    } },
    tabs: {
      /** Give each allocation a stable browser-session ID. */
      async create({ url, windowId = 5 }) {
        const tab = { id: ++serial, windowId, url };
        tabs.set(tab.id, tab);
        return tab;
      },
      /** Fail exactly as Chrome would for a previously closed tab. */
      async get(id) {
        if (!tabs.has(id)) throw new Error("No tab with id: " + id);
        return tabs.get(id);
      },
      remove: async (id) => { removed.push(id); tabs.delete(id); },
    },
    windows: {
      /** Include a second tab to ensure the manager never closes entire windows. */
      async create({ url }) {
        const tab = await browser.tabs.create({ url });
        await browser.tabs.create({ url: "user" });
        return { id: tab.windowId, tabs: [tab] };
      },
    },
  };
  return { browser, stored, tabs, removed };
}

test("worker restart removes interrupted reads but preserves moved and unregistered tabs", async () => {
  const { browser, stored, tabs, removed } = fakeBrowser();
  const first = createTemporaryTabs(browser);
  const rendered = await first.rendered({ url: "private-site" }, request(7));
  const moved = await first.open({ url: "private-site" }, request(8));
  moved.windowId = 10;
  assert(!JSON.stringify(stored).includes("private-site"));
  await createTemporaryTabs(browser).ready;
  assert.deepEqual(removed, [rendered.id]);
  assert.deepEqual([...tabs.values()].map((tab) => tab.url), ["user", "private-site"]);
  assert.deepEqual(stored.browserMcpTemporaryTabs, []);
});

test("temporary cleanup retries a failed close and coalesces overlapping alarm and shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { browser, removed, tabs } = fakeBrowser();
  const manager = createTemporaryTabs(browser);
  const short = await manager.open({}, request(1, 200));
  const long = await manager.open({}, request(2));
  const remove = browser.tabs.remove;
  browser.tabs.remove = async () => { throw new Error("tab is being dragged"); };
  t.mock.timers.tick(201);
  await manager.sweep();
  browser.tabs.remove = remove;
  await Promise.all([manager.sweep(), manager.closePort(1), manager.close(short.id)]);
  assert.deepEqual(removed, [short.id]);
  assert(tabs.has(long.id));
  await manager.closePort(2);
  assert.equal(tabs.size, 0);
});

test("a late temporary allocation is reclaimed when its socket has gone away", async () => {
  const { browser, tabs } = fakeBrowser();
  const manager = createTemporaryTabs(browser);
  const abort = new AbortController();
  const created = Promise.withResolvers();
  const create = browser.tabs.create;
  browser.tabs.create = async (properties) => {
    await created.promise;
    return create(properties);
  };
  const opening = manager.open({}, request(1, 1000, abort.signal));
  await flush();
  abort.abort(new Error("lost bridge"));
  created.resolve();
  await assert.rejects(opening, /lost bridge/);
  assert.equal(tabs.size, 0);
});

test("an old orphan alarm cannot close a session that reconnected while waiting for the registry", async () => {
  const { browser, tabs, removed } = fakeBrowser();
  const scheduler = createTaskScheduler();
  const manager = createTabManager({
    scheduler, browser, debuggers: { sessions: new Map(), close: async () => {} },
    onForget: async () => {}, logBrowserTab: () => {},
  });
  const { tab } = await manager.resolve(request(7), "a", "snapshot", "https://example.com");
  const held = Promise.withResolvers();
  const running = scheduler.registry(() => held.promise);
  let disconnected = true;
  const cleanup = manager.closePort(7, () => disconnected);
  disconnected = false;
  held.resolve();
  await Promise.all([running, cleanup]);
  assert(tabs.has(tab.id));
  // Another reconnect occurs after cleanup takes the lock but before lookup returns.
  const get = browser.tabs.get;
  browser.tabs.get = async (id) => {
    disconnected = false;
    return get(id);
  };
  disconnected = true;
  await manager.closePort(7, () => disconnected);
  assert.equal(manager.tabId("7:a"), tab.id);
  tabs.get(tab.id).windowId = 42;
  await manager.closePort(7);
  assert.deepEqual(removed, []);
});

test("canceling one read leaves another running and a replacement socket independent", async () => {
  const old = createRequestBudgets();
  const fresh = createRequestBudgets();
  const held = Promise.withResolvers();
  const probe = (budget) => budget.run("read", () => held.promise);
  const first = assert.rejects(old.run({ id: "a" }, probe), /canceled/);
  const second = assert.rejects(old.run({ id: "b" }, probe), /disconnected/);
  const replacement = fresh.run({ id: "a" }, probe);
  old.cancel("a");
  await first;
  old.close();
  await second;
  held.resolve();
  await replacement;
});

test("failed reconnects preserve the original orphan alarm until the port returns", async () => {
  const source = await readFile(new URL("../../extension/background.js", import.meta.url), "utf8");
  const timers = new Map();
  const sockets = new Map();
  const alarms = {
    get: async (key) => timers.get(key),
    create: (key, config) => timers.set(key, config),
    clear: (key) => timers.delete(key),
  };
  const { schedule, cancel } = runInNewContext(
    source.slice(source.indexOf("async function scheduleOrphanCleanup"), source.indexOf("async function reclaimOrphanedPort"))
      + "({ schedule: scheduleOrphanCleanup, cancel: cancelOrphanCleanup })",
    { sockets, chrome: { alarms }, WebSocket, ORPHAN_ALARM_PREFIX: "orphan-", ORPHAN_GRACE_MINUTES: 5 },
  );
  await schedule(7);
  const first = timers.get("orphan-7");
  assert.equal(first.delayInMinutes, 5);
  await schedule(7);
  assert.equal(timers.get("orphan-7"), first);
  cancel(7);
  sockets.set(7, { socket: { readyState: WebSocket.OPEN } });
  await schedule(7);
  assert.equal(timers.size, 0);
});

/** Run session management with a browser that can suspend just one native operation. */
function managedBrowser() {
  const env = fakeBrowser();
  const manager = createTabManager({
    browser: env.browser, scheduler: createTaskScheduler(),
    debuggers: { sessions: new Map(), close: async () => {} },
    onForget: async () => {}, logBrowserTab: () => {},
  });
  return { ...env, manager };
}

test("a canceled tab query releases the registry and cannot overwrite a newer session", async () => {
  const { manager, browser, stored } = managedBrowser();
  const { tab } = await manager.resolve(request(7), "a", "snapshot", "https://example.com");
  browser.tabs.get = async () => ({ ...tab, url: "https://example.com" });
  const lookup = Promise.withResolvers();
  const get = browser.tabs.get;
  browser.tabs.get = () => lookup.promise;
  const abort = new AbortController();
  const stale = assert.rejects(manager.resolve(request(7, 3000, abort.signal), "a", "read", null, true),
    /lookup canceled/);
  await flush();
  browser.tabs.get = get;
  abort.abort(new Error("lookup canceled"));
  try {
    const { tab: next } = await manager.resolve(request(8, 300), "b", "snapshot", "https://example.com");
    assert.equal(next.windowId, tab.windowId);
  } finally {
    lookup.resolve(await get(tab.id));
    await stale;
  }
  assert.equal(stored.browserMcpInteractionState["7:a"].keepOpen, false);
});

test("a stalled lookup times out without evicting its tab or blocking the next port", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, browser, removed } = managedBrowser();
  const { tab } = await manager.resolve(request(7), "a", "snapshot", "https://example.com");
  const get = browser.tabs.get;
  browser.tabs.get = () => new Promise(() => {});
  const stalled = assert.rejects(manager.resolve(request(7), "a", "snapshot", "https://example.com"),
    /timed out/);
  await flush();
  browser.tabs.get = get;
  const other = manager.resolve(request(8), "b", "snapshot", "https://example.com");
  t.mock.timers.tick(2500);
  await stalled;
  assert.equal((await other).tab.windowId, tab.windowId);
  assert.equal(manager.tabId("7:a"), tab.id);
  assert.deepEqual(removed, []);
});

for (const kind of ["windows", "tabs"]) {
  test("late " + kind + ".create cannot pin a canceled session or close its replacement", async () => {
    const { manager, browser, stored, removed, tabs } = managedBrowser();
    const url = "https://example.com";
    if (kind === "tabs") await manager.resolve(request(9), "other", "snapshot", url);
    const allocated = Promise.withResolvers();
    const start = browser[kind].create;
    browser[kind].create = () => allocated.promise;
    const abort = new AbortController();
    const canceled = assert.rejects(manager.resolve(request(7, 5000, abort.signal), "default", "snapshot", url),
      /create canceled/);
    await flush();
    browser[kind].create = start;
    abort.abort(new Error("create canceled"));
    const replacement = manager.resolve(request(7, 300), "default", "snapshot", url);
    let current;
    try {
      current = (await replacement).tab;
    } finally {
      const late = { id: 90, windowId: kind === "windows" ? 20 : 5, url: "about:blank" };
      tabs.set(late.id, late);
      allocated.resolve(kind === "windows" ? { id: late.windowId, tabs: [late] } : late);
      await canceled;
      await flush();
    }
    assert.deepEqual(removed, [90]);
    assert.equal(stored.browserMcpInteractionState["7:default"].tabId, current.id);
    assert(tabs.has(current.id));
  });
}

test("failed navigation discards only a blank tab and preserves pending or replacement pages", async () => {
  const { manager, tabs, removed } = managedBrowser();
  const url = "https://example.com";
  const { tab: first } = await manager.resolve(request(7), "default", "snapshot", url);
  tabs.get(first.id).pendingUrl = url;
  assert.equal(await manager.discardBlank("7:default", first.id), false);
  assert.equal(manager.tabId("7:default"), first.id);
  delete tabs.get(first.id).pendingUrl;
  assert.equal(await manager.discardBlank("7:default", first.id), true);
  const { tab: fresh } = await manager.resolve(request(7), "default", "snapshot", url);
  assert.equal(await manager.discardBlank("7:default", first.id), false);
  tabs.get(fresh.id).url = url;
  assert.equal(await manager.discardBlank("7:default", fresh.id), false);
  assert.equal(manager.tabId("7:default"), fresh.id);
  assert.deepEqual(removed, [first.id]);
});
