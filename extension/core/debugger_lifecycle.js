/** Coordinate debugger ownership across interaction queues, socket changes and idle alarms. */

import { boundedChrome } from "./operation_budget.js";

const DISABLE_MS = 1000;
const DETACH_MS = 1000;
const ATTACH_MS = 5000;
const IDLE_MS = 3 * 60 * 1000;
const transitions = new Map();
// Targets have one identity per attachment, even when Chrome reuses the same tab ID.
const owners = new WeakMap();

/** Stop waiting on retired attachments and reject any later steps of the old action. */
export async function sendDebuggerCommand(target, method, params) {
  const owner = owners.get(target);
  const signal = owner?.controller.signal;
  signal?.throwIfAborted();
  const now = Date.now();
  const remaining = owner ? owner.deadline - now : Infinity;
  if (remaining <= 0) throw new Error(`browser interaction expired before ${method}`);
  if (owner) owner.touchedAt = now;
  return boundedChrome(chrome.debugger.sendCommand(target, method, params),
    Math.min(20_000, remaining), method, signal);
}

/** Serialize changes to one Chrome attachment. A timed-out caller cannot cancel a native detach,
 * so keep the tab reserved until Chrome settles it. Other tabs have independent queues. */
async function transition(tabId, task, timeout, signal) {
  const previous = transitions.get(tabId);
  let expired = false;
  const current = (previous || Promise.resolve()).then(async () => {
    if (!expired && !signal?.aborted) return task(() => expired || signal?.aborted);
  });
  const done = current.catch(() => {}).finally(() => {
    if (transitions.get(tabId) === done) transitions.delete(tabId);
  });
  transitions.set(tabId, done);
  try {
    return await boundedChrome(current, timeout, "Chrome debugger transition", signal);
  } finally {
    expired = true;
  }
}

/** Give Fetch.disable a short grace period, then detach even if the command stalled. */
export async function releaseDebugger(target, disableFetch = false) {
  try {
    await transition(target.tabId, async () => {
      if (disableFetch) {
        try {
          await boundedChrome(chrome.debugger.sendCommand(target, "Fetch.disable", {}),
            DISABLE_MS, "Fetch.disable");
        } catch (error) {
          console.warn("[browser-mcp-extension] continuing debugger teardown", target.tabId, error.message);
        }
      }
      await chrome.debugger.detach(target).catch(() => {});
    }, (disableFetch ? DISABLE_MS : 0) + DETACH_MS);
  } catch (error) {
    console.warn("[browser-mcp-extension] debugger teardown pending", target.tabId, error.message);
  }
}

/** Attach after prior teardown. A late successful attachment must be undone before reuse. */
export async function acquireDebugger(target, { interactive = false, timeout = ATTACH_MS, signal } = {}) {
  signal?.throwIfAborted();
  if (timeout <= 0) throw new DOMException("Debugger attachment deadline expired", "TimeoutError");
  return transition(target.tabId, async (expired) => {
    const attempts = interactive ? 3 : 1;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (expired()) return;
      let attached = false;
      try {
        await chrome.debugger.attach(target, "1.3");
        attached = true;
        if (interactive && !expired()) {
          await boundedChrome(chrome.debugger.sendCommand(target, "Page.enable", {}),
            ATTACH_MS, "Page.enable");
          if (!expired()) await boundedChrome(chrome.debugger.sendCommand(target, "Fetch.enable", {
            patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
          }), ATTACH_MS, "Fetch.enable");
        }
        if (!expired()) return;
      } catch (error) {
        if (attached) await chrome.debugger.detach(target).catch(() => {});
        if (attempt === attempts || expired()) throw error;
        // Never detach a debugger we failed to acquire, including one owned by DevTools.
        await new Promise((resolve) => setTimeout(resolve, attempt * 150));
        continue;
      }
      await chrome.debugger.detach(target).catch(() => {});
      return;
    }
  }, Math.min(ATTACH_MS, timeout), signal);
}

/** Create a fresh one-shot notification after a native dialog closes. */
export function resetInteractionDialogSignal(owner) {
  owner.dialogOpened = new Promise((resolve) => { owner.resolveDialogOpened = resolve; });
}

/** Keep the navigation guard and dialog state scoped to a single debugger attachment. */
export function createInteractionDebuggers(approve, invalidate) {
  const sessions = new Map();

  /** Retire an exact owner so stale callbacks cannot affect its successor. */
  function forget(owner) {
    if (!owner || sessions.get(owner.session) !== owner) return false;
    sessions.delete(owner.session);
    owner.state.budget?.signal?.removeEventListener("abort", owner.cancel);
    chrome.debugger.onEvent.removeListener(owner.listener);
    owner.controller.abort(new Error("Chrome debugger disconnected"));
    return true;
  }

  /** Remove the listener synchronously and reserve the tab before any asynchronous cleanup. */
  async function close(session, owner = sessions.get(session), force = false) {
    if (owner?.session !== session || !forget(owner)) return;
    await releaseDebugger(owner.target, !force);
  }

  /** Never answer an old paused navigation through a newly attached debugger. */
  async function guard(owner, state, params) {
    const approval = await approve(state, params.request?.url || "",
      Math.max(0, Math.min(20_000, owner.deadline - Date.now())));
    if (sessions.get(owner.session) !== owner) return;
    const requestId = params.requestId;
    if (approval.allowed) {
      await sendDebuggerCommand(owner.target, "Fetch.continueRequest", { requestId });
    } else {
      owner.policyFailure = approval.error || "navigation blocked by URL policy";
      await sendDebuggerCommand(owner.target, "Fetch.failRequest", {
        requestId, errorReason: "BlockedByClient",
      });
    }
  }

  /** Bind a retained dialog to its latest request. A cancel must not dismiss the prompt. */
  function bind(owner, state, deadline) {
    owner.state?.budget?.signal?.removeEventListener("abort", owner.cancel);
    owner.state = state;
    owner.deadline = deadline;
    owner.touchedAt = Date.now();
    owner.cancel = () => {
      if (!owner.dialog) void close(owner.session, owner);
    };
    state.budget?.signal?.addEventListener("abort", owner.cancel, { once: true });
  }

  /** Claim a tab for the lifetime of an action or a native dialog. */
  async function open(state, session, tabId, deadline = Infinity) {
    const existing = sessions.get(session);
    if (existing?.target.tabId === tabId) {
      bind(existing, state, deadline);
      return existing;
    }
    const socket = state.socket;
    if (existing) await close(session, existing);
    const target = { tabId };
    const timeout = Math.min(ATTACH_MS, deadline - Date.now());
    if (timeout <= 0) throw new Error("browser interaction expired before debugger attachment");
    await acquireDebugger(target, { interactive: true, timeout, signal: state.budget?.signal });
    if (state.socket !== socket || state.budget?.signal?.aborted) {
      await releaseDebugger(target, true);
      throw new Error("browser bridge disconnected during debugger attachment");
    }
    const owner = {
      session, target, controller: new AbortController(),
      guardTasks: new Set(), policyFailure: null, dialog: null,
    };
    resetInteractionDialogSignal(owner);
    /** Observe only events for this attachment and preserve dialogs until explicitly handled. */
    owner.listener = (source, method, params) => {
      if (source?.tabId !== tabId || sessions.get(session) !== owner) return;
      if (method === "Page.javascriptDialogOpening") {
        owner.dialog = {
          type: String(params?.type || "alert"),
          message: String(params?.message || "").slice(0, 10_000),
          default_prompt: String(params?.defaultPrompt || "").slice(0, 10_000),
        };
        owner.resolveDialogOpened("dialog");
      } else if (method === "Page.javascriptDialogClosed") {
        owner.dialog = null;
        invalidate(session);
        resetInteractionDialogSignal(owner);
      } else if (method === "Fetch.requestPaused") {
        const task = guard(owner, owner.state, params).catch((error) => {
          owner.policyFailure = `URL guard failed: ${error?.message || error}`;
        });
        owner.guardTasks.add(task);
        void task.finally(() => owner.guardTasks.delete(task));
      } else return;
      owner.touchedAt = Date.now();
    };
    bind(owner, state, deadline);
    owners.set(target, owner);
    sessions.set(session, owner);
    chrome.debugger.onEvent.addListener(owner.listener);
    return owner;
  }

  /** Clean up a snapshot of owners concurrently so one stalled tab cannot delay another. */
  async function releaseMatching(matches) {
    await Promise.all([...sessions.values()].filter(matches).map((owner) => close(owner.session, owner)));
  }

  /** Chrome can detach on tab close, DevTools takeover or user cancellation. */
  chrome.debugger.onDetach.addListener(({ tabId }) => {
    for (const owner of sessions.values()) {
      if (owner.target.tabId === tabId) forget(owner);
    }
  });

  return {
    sessions, open, close,
    /** Reclaim only this connection's attachments, retaining managed tabs and session ordering. */
    releasePort(port) {
      return releaseMatching((owner) => owner.session.startsWith(`${port}:`));
    },
    /** Recover stalled attachments while protecting native prompts and pending URL approvals. */
    sweep() {
      const cutoff = Date.now() - IDLE_MS;
      return releaseMatching((owner) => !owner.dialog && !owner.guardTasks.size && owner.touchedAt <= cutoff);
    },
  };
}
