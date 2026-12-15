/** Manage owned tabs, recover worker state and leave borrowed or moved user tabs alone. */

import { boundedChrome, OperationBudget } from "./operation_budget.js";

const LOOKUP_MS = 2000;
const CREATE_MS = 5000;

/** Missing tabs can be forgotten. A timeout or cancellation must preserve the existing binding. */
export async function lookupTab(browser, id, budget = new OperationBudget()) {
  try {
    return await budget.run("tab lookup", () => browser.tabs.get(id), LOOKUP_MS);
  } catch (error) {
    if (/no tab with id|tab closed/i.test(error.message)) return null;
    throw error;
  }
}

/** Allocate a dedicated rendered surface for a task whose tab must remain visible. */
export async function createIsolatedTab(properties = {}, browser = chrome) {
  const win = await browser.windows.create({
    url: "about:blank", focused: false, type: "normal", ...properties,
  });
  const tab = win.tabs?.[0];
  if (tab?.id == null || win.id == null) {
    if (win.id != null && !win.tabs?.length) await browser.windows.remove(win.id).catch(() => {});
    throw new Error("Chrome did not create an isolated tab");
  }
  return { ...tab, windowId: win.id };
}

/** Return false for a missing or moved tab, null when the caller withdrew permission to close. */
export async function removeOwnedTab(id, windowId, browser = chrome, canClose = () => true) {
  if (windowId == null) return false;
  try {
    const tab = await lookupTab(browser, id);
    if (tab?.windowId !== windowId) return false;
    if (!canClose(tab)) return null;
    await boundedChrome(browser.tabs.remove(id), 2000, "owned tab removal");
    return true;
  } catch (error) {
    if (/no tab with id|tab closed/i.test(error.message)) return false;
    throw error;
  }
}

/** Share one window across named sessions. Only this manager mutates the ownership maps. */
export function createTabManager({ scheduler, debuggers, onForget, logBrowserTab, browser = chrome }) {
  const temporaryTabs = createTemporaryTabs(browser);
  const interactiveTabs = new Map();
  const interactionWindows = new Map();
  const interactionSessionUsage = new Map();
  const MAX_INTERACTION_TABS = 5;
  let lastInteractionUse = 0;

  const INTERACTION_STATE_KEY = "browserMcpInteractionState";

  /** Mirror the in-memory tab/window maps to session storage so a worker restart can recover them. */
  async function persistInteractionState() {
    const state = {};
    for (const [session, tabId] of interactiveTabs.entries()) {
      state[session] = {
        tabId,
        windowId: interactionWindows.get(session) ?? null,
        ...interactionSessionUsage.get(session),
      };
    }
    try {
      await boundedChrome(browser.storage.session.set({ [INTERACTION_STATE_KEY]: state }),
        LOOKUP_MS, "save interaction sessions");
    } catch (error) {
      console.warn("[browser-mcp-extension] failed to persist interaction state", error);
    }
  }

  /** Record one session's managed tab/window in memory and in session storage together. */
  async function setInteractionSession(session, tabId, windowId, keepOpen) {
    interactiveTabs.set(session, tabId);
    if (windowId != null) interactionWindows.set(session, windowId);
    else interactionWindows.delete(session);
    lastInteractionUse = Math.max(Date.now(), lastInteractionUse + 1);
    interactionSessionUsage.set(session, {
      lastUsed: lastInteractionUse,
      keepOpen: keepOpen ?? interactionSessionUsage.get(session)?.keepOpen ?? session.endsWith(":default"),
    });
    await persistInteractionState();
  }

  /** Forget one session's managed tab/window in memory and in session storage together. */
  async function deleteInteractionSession(session) {
    if (!interactiveTabs.has(session) && !interactionWindows.has(session)) return;
    interactiveTabs.delete(session);
    interactionWindows.delete(session);
    interactionSessionUsage.delete(session);
    await persistInteractionState();
  }

  /** Recover tab/window bindings that survived a service-worker restart, dropping any Chrome already closed. */
  async function hydrateInteractionState() {
    try {
      const stored = (await boundedChrome(browser.storage.session.get(INTERACTION_STATE_KEY),
        LOOKUP_MS, "restore interaction sessions"))[INTERACTION_STATE_KEY];
      if (!stored) return;
      let sharedWindowId = null;
      let changed = false;
      for (const [session, entry] of Object.entries(stored)) {
        const tabId = entry?.tabId;
        if (tabId == null) continue;
        const borrowed = entry.windowId === null && session.endsWith(":default");
        let windowId = entry.windowId;
        let tab;
        try {
          tab = await lookupTab(browser, tabId);
        } catch (error) {
          // Preserve the recorded owner for verification on next use. Never move an unverified tab.
          console.warn("[browser-mcp-extension] deferred session lookup", tabId, error.message);
        }
        if (tab === null || (!borrowed && (!Number.isInteger(windowId)
          || (tab && tab.windowId !== windowId)))) {
          changed = true;
          continue;
        }
        if (tab && !borrowed) {
          sharedWindowId ??= windowId;
          // Older builds used a separate window for each bridge. Move only known owned tabs.
          if (windowId !== sharedWindowId) {
            try {
              const moved = await boundedChrome(
                browser.tabs.move(tabId, { windowId: sharedWindowId, index: -1 }),
                LOOKUP_MS, "consolidate managed tabs",
              );
              if (moved?.windowId === sharedWindowId) {
                windowId = sharedWindowId;
                changed = true;
              }
            } catch (error) {
              console.warn("[browser-mcp-extension] could not move managed tab", tabId, error);
            }
          }
        }
        interactiveTabs.set(session, tabId);
        if (!borrowed) interactionWindows.set(session, windowId);
        lastInteractionUse = Math.max(lastInteractionUse, entry.lastUsed ?? 0);
        interactionSessionUsage.set(session, {
          lastUsed: entry.lastUsed ?? 0,
          keepOpen: entry.keepOpen ?? session.endsWith(":default"),
        });
      }
      if (changed) await persistInteractionState();
    } catch (error) {
      console.warn("[browser-mcp-extension] interaction state hydration failed", error);
    }
  }

  /** Resolved once recovered tab/window bindings are back in memory; awaited before first use. */
  const interactionHydration = hydrateInteractionState();

  /** Reclaim a stopped bridge's tabs without closing any other tabs in their window. */
  async function cleanupBridgeSessionsForPort(port, stillOrphaned = () => true) {
    await scheduler.registry(async () => {
      await interactionHydration;
      for (const session of interactiveTabs.keys()) {
        if (!stillOrphaned()) return;
        if (!session.startsWith(`${port}:`)) continue;
        try {
          await closeOwned(session, { reason: "bridge_cleanup", canClose: stillOrphaned });
        } catch (error) {
          console.warn("[browser-mcp-extension] failed to reclaim session", session, error);
        }
      }
    });
  }

  /** Limit cache cleanup so stalled session storage cannot hold the registry indefinitely. */
  async function forgetCaches(session, tabId) {
    try {
      await boundedChrome(onForget(session, tabId), LOOKUP_MS, "forget tab caches");
    } catch (error) {
      console.warn("[browser-mcp-extension] cache cleanup failed", tabId, error.message);
    }
    await debuggers.close(session);
  }

  /** Close an allocated tab and clear its cached screenshot and debugger state. */
  async function closeOwned(session, { requireOwned = false, reason, canClose = () => true } = {}) {
    const tabId = interactiveTabs.get(session);
    if (tabId == null) return false;
    const windowId = interactionWindows.get(session);
    if (windowId == null && requireOwned) return false;
    const owned = await removeOwnedTab(tabId, windowId, browser, canClose);
    if (owned === null) return false;
    if (owned) {
      logBrowserTab("closed", { kind: "interaction", session, tabId, reason });
    }
    await deleteInteractionSession(session);
    await forgetCaches(session, tabId);
    return owned;
  }

  /** Drop a binding under the registry lock without acting on the tab in its new window. */
  async function forgetBinding(session, tabId, reason) {
    logBrowserTab("removed", { kind: "interaction", session, tabId, reason });
    await deleteInteractionSession(session);
    await forgetCaches(session, tabId);
  }

  /** Check the small set of managed tabs before evicting one or reporting a full window.
   * Chrome may still be delivering a detach event. A failed lookup never proves a move. */
  async function reconcileCapacity(budget) {
    const bindings = [...interactionWindows].map(([session, windowId]) => ({
      session, windowId, tabId: interactiveTabs.get(session),
    }));
    const live = await Promise.all(bindings.map(({ tabId }) => lookupTab(browser, tabId, budget)));
    for (const [index, { session, windowId, tabId }] of bindings.entries()) {
      budget.check();
      const tab = live[index];
      if (tab?.windowId !== windowId) {
        await forgetBinding(session, tabId, tab ? "window_changed" : "chrome_removed");
      }
    }
  }

  /** Reclaim idle temporary tabs when the shared window reaches capacity. */
  async function reserveInteractionTab(port, budget) {
    if (interactionWindows.size < MAX_INTERACTION_TABS) return;
    await reconcileCapacity(budget);
    const prefix = `${port}:`;
    const sessions = [...interactionWindows.keys()];
    if (sessions.length < MAX_INTERACTION_TABS) return;
    const candidates = sessions.filter((key) =>
      !interactionSessionUsage.get(key)?.keepOpen
      && !scheduler.busy(key)
      && !debuggers.sessions.get(key)?.dialog);
    candidates.sort((a, b) =>
      interactionSessionUsage.get(a).lastUsed - interactionSessionUsage.get(b).lastUsed);
    // Upgrades can inherit more than five tabs from the old per-connection windows.
    const needed = sessions.length - MAX_INTERACTION_TABS + 1;
    if (candidates.length < needed) {
      const ownSessions = sessions.filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
      const detail = ownSessions.length ? `; sessions in this connection: ${ownSessions.join(", ")}` : "";
      throw new Error(`no room in the shared window: managed sessions are kept open or busy${detail}`);
    }
    for (const key of candidates.slice(0, needed)) {
      budget.check();
      await closeOwned(key, { reason: "capacity", canClose: () => budget.remaining() > 0 });
    }
  }

  /** Find a verified sibling before creating a tab. Never start a creation after cancellation. */
  async function openManagedInteractionTab(port, budget) {
    let windowId;
    for (const [key, id] of interactionWindows) {
      const sibling = await lookupTab(browser, interactiveTabs.get(key), budget);
      if (sibling?.windowId === id) {
        windowId = id;
        break;
      }
    }
    budget.check();
    const pending = windowId == null ? createIsolatedTab({}, browser)
      : browser.tabs.create({ windowId, url: "about:blank", active: false });
    try {
      const tab = await boundedChrome(pending, budget.remaining(CREATE_MS), "create managed tab", budget.signal);
      budget.check();
      if (tab?.id == null) throw new Error("Chrome did not create an isolated interaction tab");
      return tab;
    } catch (error) {
      // Native creation cannot be canceled. Discard its exact result even after a replacement opens.
      void pending.then((tab) => temporaryTabs.discard(tab, port), () => {});
      throw error;
    }
  }

  /** Decide ownership after hydration under the registry lock. Only the creator may navigate a new tab. */
  async function interactionTab(state, requestedSession, action, requestedUrl, keepOpen, message = {}) {
    const name = String(requestedSession || "default");
    const session = `${state.port}:${name}`;
    const budget = state.budget ?? new OperationBudget();
    return scheduler.registry(async () => {
      await budget.run("restore sessions", () => interactionHydration);
      budget.check();
      const existingId = interactiveTabs.get(session);
      // A retry may open a missing session, but must never replace a recovered one.
      const canOpen = (action === "snapshot" || (action === "resume" && existingId == null))
        && typeof requestedUrl === "string"
        && /^https?:\/\//i.test(requestedUrl);
      if (existingId != null) {
        const existing = await lookupTab(browser, existingId, budget);
        budget.check();
        const windowId = interactionWindows.get(session);
        if (existing && /^https?:\/\//i.test(String(existing.url || ""))
          && (windowId === existing.windowId || windowId == null && !canOpen)) {
          await setInteractionSession(session, existingId, windowId, keepOpen);
          budget.check();
          logBrowserTab("reused", {
            kind: "interaction", session, tabId: existingId, requestId: message.id,
          });
          return { tab: existing, created: false };
        }
        if (existing && !canOpen) {
          throw new Error("managed tab is no longer on a public webpage or moved; reopen with browser_snapshot and url");
        }
        await closeOwned(session, { reason: "replaced", canClose: () => budget.remaining() > 0 });
      }
      if (canOpen) {
        await reserveInteractionTab(state.port, budget);
        const tab = await openManagedInteractionTab(state.port, budget);
        try {
          budget.check();
          await setInteractionSession(session, tab.id, tab.windowId, keepOpen);
          budget.check();
        } catch (error) {
          void temporaryTabs.discard(tab, state.port);
          await deleteInteractionSession(session);
          throw error;
        }
        logBrowserTab("created", {
          kind: "interaction", session, tabId: tab.id, requestId: message.id,
        });
        return { tab, created: true };
      }
      if (action !== "snapshot" || name !== "default") {
        throw new Error(`managed session "${name}" is not open; call browser_snapshot with url and this session`);
      }
      const [active] = await budget.run("active tab lookup",
        () => browser.tabs.query({ active: true, lastFocusedWindow: true }), LOOKUP_MS);
      budget.check();
      if (active?.id == null || !/^https?:\/\//i.test(String(active.url || ""))
        || [...interactiveTabs.values()].includes(active.id)) {
        throw new Error("no unmanaged public webpage is active; provide url to browser_snapshot");
      }
      await setInteractionSession(session, active.id, null, keepOpen);
      logBrowserTab("borrowed", {
        kind: "interaction", session, tabId: active.id, requestId: message.id,
      });
      return { tab: active, created: false };
    }, state.budget);
  }

  /** Ignore stale detach events from a previously owned window, including startup consolidation. */
  async function forgetInteractionTab(tabId, oldWindowId) {
    await interactionHydration;
    for (const [session, managedTabId] of interactiveTabs) {
      if (managedTabId !== tabId) continue;
      await scheduler.registry(async () => {
        // A replacement may already have been registered under this name.
        if (interactiveTabs.get(session) !== tabId) return;
        if (oldWindowId != null && interactionWindows.get(session) !== oldWindowId) return;
        await forgetBinding(session, tabId, oldWindowId == null ? "chrome_removed" : "window_changed");
      });
    }
  }

  return {
    ready: interactionHydration, temporaryTabs,
    resolve: interactionTab,
    tabId: (session) => interactiveTabs.get(session),
    windowId: (session) => interactionWindows.get(session),
    forget: forgetInteractionTab,
    closePort: cleanupBridgeSessionsForPort,
    /** Roll back an interrupted first navigation only while its original tab is still blank. */
    discardBlank(session, tabId) {
      return scheduler.registry(async () => {
        if (interactiveTabs.get(session) !== tabId) return false;
        return closeOwned(session, {
          requireOwned: true, reason: "navigation_abandoned",
          canClose: (tab) => tab?.url === "about:blank" && !tab.pendingUrl,
        });
      });
    },
    /** Hold the same registry lock for explicit close and site-action cleanup. */
    close(session, options, budget) {
      return scheduler.registry(async () => {
        await interactionHydration;
        budget?.check();
        return closeOwned(session, { ...options, canClose: () => !budget || budget.remaining() > 0 });
      }, budget);
    },
  };
}

/** Remember only the owner and lifetime of temporary reads and rendered site tasks.
 * After a worker restart none of these tasks can resume. Comment cursors live separately. */
export function createTemporaryTabs(browser = chrome) {
  const key = "browserMcpTemporaryTabs";
  const entries = new Map();

  /** Persist identifiers only, never URLs or captured page data. */
  async function persist() {
    const records = Array.from(entries, ([id, { port, windowId }]) => ({ id, port, windowId }));
    try {
      await boundedChrome(browser.storage.session.set({ [key]: records }), LOOKUP_MS, "save temporary tabs");
    } catch (error) {
      console.warn("[browser-mcp-extension] temporary tab storage unavailable", error);
    }
  }

  /** Remove only a verified tab. Failed removals stay registered for the next alarm. */
  async function remove(id, entry) {
    try {
      return await removeOwnedTab(id, entry.windowId, browser, () => entries.get(id) === entry);
    } catch (error) {
      entry.expiresAt = 0;
      entry.closing = null;
      console.warn("[browser-mcp-extension] retrying temporary tab cleanup", id, error.message);
      return false;
    } finally {
      if (entry.closing && entries.get(id) === entry) {
        entries.delete(id);
        await persist();
      }
    }
  }

  /** Coalesce concurrent shutdown, finally and alarm attempts. */
  function close(id) {
    const entry = entries.get(id);
    if (!entry) return Promise.resolve(false);
    entry.closing ??= Promise.resolve().then(() => remove(id, entry));
    return entry.closing;
  }

  /** Restore interrupted reads before accepting new work for this worker. */
  async function recover() {
    try {
      const stored = (await boundedChrome(browser.storage.session.get(key), LOOKUP_MS, "restore temporary tabs"))[key] || [];
      for (const { id, port, windowId } of stored) {
        if (Number.isInteger(id) && Number.isInteger(windowId)) {
          entries.set(id, { port, windowId, expiresAt: 0 });
        }
      }
      await Promise.all([...entries.keys()].map(close));
    } catch (error) {
      console.warn("[browser-mcp-extension] temporary tab recovery failed", error);
    }
  }
  const ready = recover();

  /** Register before handing the tab to its adapter, even when creation finishes late. */
  async function allocate(create, { port, budget }) {
    await ready;
    budget.check();
    const tab = await create();
    if (tab?.id == null) throw new Error("Chrome did not create a temporary tab");
    entries.set(tab.id, {
      windowId: tab.windowId, port, expiresAt: budget.deadline, signal: budget.signal,
    });
    await persist();
    if (!budget.remaining()) {
      await close(tab.id);
      budget.check();
    }
    return tab;
  }

  /** Sweep a snapshot so replacement tasks cannot enter an older cleanup pass. */
  async function release(matches) {
    await ready;
    await Promise.all([...entries].filter(([, entry]) => matches(entry)).map(([id]) => close(id)));
  }

  return {
    ready, close,
    /** Give a late allocation the same ownership checks and retry policy as an expired read. */
    async discard(tab, port) {
      if (tab?.id == null || tab.windowId == null) return;
      await ready;
      entries.set(tab.id, { port, windowId: tab.windowId, expiresAt: 0 });
      await persist();
      await close(tab.id);
    },
    /** Use inactive tabs for ordinary reads. */
    open(properties, state) {
      return allocate(() => browser.tabs.create({ ...properties, active: false }), state);
    },
    /** Reserve a separate visible surface only for adapters that need one. */
    rendered(properties, state) {
      return allocate(() => createIsolatedTab(properties, browser), state);
    },
    /** Stop tracking Chrome-closed tabs without issuing another close. */
    async forget(id) {
      await ready;
      if (entries.delete(id)) await persist();
    },
    closePort: (port, stillOrphaned = () => true) =>
      release((entry) => entry.port === port && stillOrphaned()),
    sweep: () => release((entry) => entry.signal?.aborted || entry.expiresAt <= Date.now()),
  };
}
