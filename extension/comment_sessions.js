// Resumable comment-collection sessions shared by every platform collector.
//
// Collecting a busy comment thread is a wall-clock-bound scroll loop: hundreds of comments plus
// their expanded replies take minutes, which is longer than an MCP client will wait for one tool
// call. Running past the client's own timeout used to discard every comment already collected.
//
// Keep scroll position and deduplication state for partial results or a blocking overlay.
// Suspended sessions release their debugger. An empty timeout closes the tab immediately.
//
// Suspended sessions are a resource, so they expire. An idle session is closed by the sweep alarm
// after SESSION_IDLE_TTL_MS, and mirrored into chrome.storage.session so that a service-worker
// restart can either recover the session or close the window Chrome is still holding open.
//
// Each session also records the bridge port that opened it. Several paired processes can drive one
// Chrome profile at once, and one of them shutting down must not tear down another's suspended
// collection mid-run. A session recovered from an older storage format carries no port, so no
// shutdown claims it — it is reclaimed by the idle sweep instead, which is the safe direction to
// err in.

import { boundedChrome } from "./core/operation_budget.js";
import { lookupTab, removeOwnedTab } from "./core/tab_manager.js";
import { acquireDebugger, releaseDebugger } from "./core/debugger_lifecycle.js";

const SESSION_STATE_KEY = "browserMcpCommentSessions";
const SESSION_IDLE_TTL_MS = 5 * 60 * 1000;
const SWEEP_ALARM_NAME = "browser-mcp-comment-sweep";

const commentSessions = new Map();

/** Encode collector state, preserving the Sets platform collectors track ids in. */
function encodeState(value) {
  if (value instanceof Set) return { __set: [...value] };
  if (Array.isArray(value)) return value.map(encodeState);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, encodeState(entry)]),
    );
  }
  return value;
}

/** Restore state encoded by encodeState, rebuilding Sets from their marker objects. */
function decodeState(value) {
  if (Array.isArray(value)) return value.map(decodeState);
  if (value && typeof value === "object") {
    if (Array.isArray(value.__set)) return new Set(value.__set);
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, decodeState(entry)]),
    );
  }
  return value;
}

/** Mirror every live session to session storage so a worker restart can recover or clean up. */
async function persistCommentSessions() {
  const state = {};
  for (const [id, session] of commentSessions.entries()) {
    state[id] = {
      platform: session.platform,
      fingerprint: session.fingerprint,
      port: session.port ?? null,
      tabId: session.tabId,
      windowId: session.windowId,
      seen: [...session.seen],
      progress: encodeState(session.progress),
      loop: encodeState(session.loop),
      expiresAt: session.expiresAt,
    };
  }
  try {
    await boundedChrome(chrome.storage.session.set({ [SESSION_STATE_KEY]: state }), 2000, "save comment sessions");
  } catch (error) {
    console.warn("[browser-mcp-extension] failed to persist comment sessions", error);
  }
}

/** Recover sessions that outlived the service worker, dropping ones whose tab Chrome closed. */
async function hydrateCommentSessions() {
  try {
    const stored = (await boundedChrome(chrome.storage.session.get(SESSION_STATE_KEY),
      2000, "restore comment sessions"))[SESSION_STATE_KEY];
    if (!stored) return;
    let changed = false;
    for (const [id, entry] of Object.entries(stored)) {
      if (entry?.tabId == null) continue;
      try {
        const tab = await lookupTab(chrome, entry.tabId);
        if (!tab || tab.windowId !== entry.windowId) {
          changed = true;
          continue;
        }
      } catch (error) {
        // A transient lookup failure does not establish that Chrome closed the tab.
        console.warn("[browser-mcp-extension] deferred comment tab lookup", entry.tabId, error.message);
      }
      commentSessions.set(id, {
        id,
        platform: String(entry.platform || ""),
        fingerprint: String(entry.fingerprint || ""),
        port: entry.port ?? null,
        tabId: entry.tabId,
        windowId: entry.windowId ?? null,
        seen: new Set(Array.isArray(entry.seen) ? entry.seen : []),
        progress: decodeState(entry.progress) || {},
        loop: decodeState(entry.loop) || {},
        expiresAt: Number(entry.expiresAt) || 0,
        release: null,
      });
    }
    if (changed) await persistCommentSessions();
  } catch (error) {
    console.warn("[browser-mcp-extension] comment session hydration failed", error);
  }
}

/** Resolved once sessions that survived a worker restart are back in memory. */
export const commentSessionHydration = hydrateCommentSessions();

/**
 * Return the live session for one resume request, or null when it can no longer be resumed.
 *
 * The fingerprint check keeps a session bound to the exact post it was opened for, so a stale
 * id from another note can never silently return that note's comments.
 */
export function findCommentSession(sessionId, { platform, fingerprint, port }) {
  const session = commentSessions.get(sessionId);
  if (!session || session.port !== port || session.expiresAt <= Date.now()) return null;
  if (session.platform !== platform || session.fingerprint !== fingerprint) return null;
  return session;
}

/** Reserve the cursor during lookup, transferring it to the collector only after validation.
 * Failed probes leave the original expiry, buffered responses and deduplication state untouched. */
export async function resumeCommentSession(id, identity, budget) {
  const session = findCommentSession(id, identity);
  if (!session) throw new Error("Comment session expired or belongs to another post or client");
  if (session.busy) throw new Error("Comment session is already collecting");
  session.busy = true;
  try {
    const tab = await lookupTab(chrome, session.tabId, budget);
    if (findCommentSession(id, identity) !== session) {
      throw new Error("Comment session expired during tab lookup");
    }
    if (!tab || tab.windowId !== session.windowId) {
      // Forget the old binding without issuing a second lookup or removing a user-owned tab.
      await forgetCommentSessionByTab(session.tabId);
      throw new Error(tab ? "Comment tab moved to a different window" : "Comment tab closed");
    }
    budget.check();
    return session;
  } catch (error) {
    session.busy = false;
    if (findCommentSession(id, identity) !== session || budget.signal?.aborted) throw error;
    throw new Error(`Could not check the comment tab. Retry with the same session_id. ${error.message}`);
  }
}

/** Register one freshly opened collection window as a resumable session. */
export async function createCommentSession({
  platform,
  fingerprint,
  port,
  tabId,
  windowId,
  seen,
  progress,
  loop,
  release,
}) {
  // seen/progress/loop stay shared by reference with the running collector, so a suspend
  // persists exactly the state the loop was mutating.
  const session = {
    id: crypto.randomUUID(),
    platform,
    fingerprint,
    port: port ?? null,
    tabId,
    windowId: windowId ?? null,
    seen: seen || new Set(),
    progress,
    loop,
    expiresAt: Date.now() + SESSION_IDLE_TTL_MS,
    release: release || null,
  };
  commentSessions.set(session.id, session);
  await persistCommentSessions();
  return session;
}

/** Keep one session's window and collector state alive for the next resuming call. */
export async function suspendCommentSession(session) {
  if (session.debuggerAttached) {
    await releaseDebugger({ tabId: session.tabId });
    session.debuggerAttached = false;
  }
  if (!commentSessions.has(session.id)) return;
  session.expiresAt = Date.now() + SESSION_IDLE_TTL_MS;
  await persistCommentSessions();
}

/** Release one session's debugger, window and platform buffers for good. */
export async function closeCommentSession(session) {
  if (!commentSessions.delete(session.id)) return;
  try {
    session.release?.(session);
  } catch (error) {
    console.warn("[browser-mcp-extension] comment session release failed", error);
  }
  // Chrome closes the window with its last tab. Never close other tabs the user added.
  if (session.debuggerAttached) await releaseDebugger({ tabId: session.tabId });
  try {
    await removeOwnedTab(session.tabId, session.windowId);
  } catch (error) {
    // Keep only an expired cursor for the next sweep. Never replay collector callbacks.
    console.warn("[browser-mcp-extension] retrying comment tab cleanup", session.tabId, error.message);
    session.expiresAt = 0;
    session.release = null;
    session.debuggerAttached = false;
    commentSessions.set(session.id, session);
  }
  await persistCommentSessions();
}

/** Close every session whose idle deadline passed without a resuming call. */
export async function sweepCommentSessions() {
  await commentSessionHydration;
  const now = Date.now();
  for (const session of [...commentSessions.values()]) {
    if (session.busy || session.expiresAt > now) continue;
    await closeCommentSession(session);
  }
}

/** Drop the sessions one bridge port opened, used when that paired process announces shutdown. */
export async function closeCommentSessionsForPort(port, stillOrphaned = () => true) {
  await commentSessionHydration;
  for (const session of [...commentSessions.values()]) {
    if (!stillOrphaned()) return;
    if (session.port !== port) continue;
    await closeCommentSession(session);
  }
}

/** Forget one session whose tab Chrome closed underneath us, without touching Chrome again. */
export async function forgetCommentSessionByTab(tabId) {
  await commentSessionHydration;
  for (const session of commentSessions.values()) {
    if (session.tabId !== tabId) continue;
    commentSessions.delete(session.id);
    try {
      session.release?.(session);
    } catch {
      // The platform buffer is already gone; nothing else to release.
    }
    await persistCommentSessions();
  }
}

/** Attach the debugger unless this tab already carries our attachment from an earlier call. */
export async function ensureDebuggerAttached(target, deadline, signal) {
  try {
    await acquireDebugger(target, { timeout: deadline - Date.now(), signal });
  } catch (error) {
    if (!/already attached/i.test(String(error?.message || error))) throw error;
  }
}

export { SESSION_IDLE_TTL_MS, SWEEP_ALARM_NAME };
