// Browser MCP Bridge — authenticated fetch and visual-interaction worker.
//
// Read adapters use short-lived inactive tabs. Visual tools reuse one isolated background window,
// capture its active tab without focusing the window, and guard every navigation.

import { boundedChrome, createRequestBudgets } from "./core/operation_budget.js";
import { BUNDLE_BUILD_ID } from "./build-info.js";
import { createTabManager } from "./core/tab_manager.js";
import { createTaskScheduler } from "./core/task_scheduler.js";
import { collectComments, recordCommentResponse } from "./comment_collector.js";
import {
  acquireDebugger, createInteractionDebuggers, releaseDebugger,
  resetInteractionDialogSignal, sendDebuggerCommand,
} from "./core/debugger_lifecycle.js";
import { douyinComments } from "./douyin_comments.js";
import { xhsComments } from "./xhs_comments.js";
import { executeUpload } from "./interaction_upload.js";
import { createXhsSearch } from "./xhs_search.js";
import { readXhsNote, xhsNoteId, xhsNoteUrl } from "./xhs_note.js";
import {
  clickReceipt,
  forgetClickReceipts,
  observePage,
  observePageCondition,
  validatePageCondition,
} from "./interaction_confirmation.js";
import {
  ZHIHU_FETCH_ATTEMPTS,
  ZHIHU_RETRY_BACKOFF_MS,
  nextInvitationsPage,
  zhihuApiFetch,
} from "./zhihu_api.js";
import {
  SWEEP_ALARM_NAME,
  closeCommentSessionsForPort,
  forgetCommentSessionByTab,
  sweepCommentSessions,
} from "./comment_sessions.js";

const DEFAULT_BASE_PORT = 17880;
const DEFAULT_POOL_SIZE = 10;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15000;
// A dropped socket is usually a sleeping service worker, so an interaction window is
// only reclaimed after the port has stayed unreachable for this long.
const ORPHAN_ALARM_PREFIX = "browser-mcp-orphan-";
const ORPHAN_GRACE_MINUTES = 5;
// Public-DNS verification can use two proxy-safe DoH fallbacks before approval.
const URL_CHECK_TIMEOUT_MS = 20000;
const PAGE_LOAD_TIMEOUT_MS = 14_000;
const HTML_LARGE_LIMIT = 4_000_000;
const HTML_SMALL_LIMIT = 256_000;
const TEXT_LIMIT = 4_000_000;
const XHR_BODY_LIMIT = 1_000_000;
const XHR_TOTAL_LIMIT = 2_500_000;
const SITE_ACTION_TIMEOUT_MS = 25000;
const INTERACTION_TEXT_LIMIT = 12000;
const INTERACTION_ELEMENT_LIMIT = 200;
const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const sockets = new Map();
const pendingUrlChecks = new Map();
const pendingXhsSearches = new Map();
const pendingXhsUserNotes = new Map();
const pendingDouyinReads = new Map();
const INTERACTION_INPUT_TIMEOUT_MS = 20_000;
const lastInteractionScreenshots = new Map();
const observedDocumentCommits = new Map();

/** Report actual Chrome navigation activity for a bridge diagnostic session. */
async function interactionDocumentTrace(tabId) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  return { tabId, documentId: frame?.documentId ?? null, commits: observedDocumentCommits.get(tabId) };
}

/** Reuse the worker's URL policy and invalidate coordinates when a native dialog closes. */
const debuggerManager = createInteractionDebuggers(
  requestUrlApproval, (session) => lastInteractionScreenshots.delete(session),
);
const {
  sessions: interactionDebuggers, open: interactionDebuggerSession, close: closeInteractionDebugger,
} = debuggerManager;

const scheduler = createTaskScheduler();
const { session: scheduleBrowserSessionTask } = scheduler;
const tabs = createTabManager({
  scheduler, debuggers: debuggerManager, logBrowserTab,
  /** Discard only caches belonging to the removed binding. */
  async onForget(session, tabId) {
    lastInteractionScreenshots.delete(session);
    observedDocumentCommits.delete(tabId);
    await forgetClickReceipts(tabId).catch(() => {});
  },
});
const { resolve: interactionTab, closePort: cleanupBridgeSessionsForPort } = tabs;
const { temporaryTabs } = tabs;
const {
  open: openBackgroundTab, close: closeBackgroundTab, closePort: closeBackgroundTabsForPort,
} = temporaryTabs;

/** Load server-generated pairing data embedded in the unpacked directory. */
async function loadPairingConfig() {
  try {
    const response = await fetch(chrome.runtime.getURL("pairing.json"), { cache: "no-store" });
    if (!response.ok) throw new Error(`pairing config returned ${response.status}`);
    const config = await response.json();
    return {
      token: String(config.token || ""),
      buildId: String(config.build_id || ""),
      basePort: Number(config.base_port) || DEFAULT_BASE_PORT,
      poolSize: Number(config.pool_size) || DEFAULT_POOL_SIZE,
      path: String(config.path || "/browser-mcp-extension"),
    };
  } catch (error) {
    console.warn("[browser-mcp-extension] pairing config unavailable", error);
    return null;
  }
}

/** Reload only when pairing metadata points at a different on-disk bundle. */
async function reloadIfBundleChanged() {
  const config = await loadPairingConfig();
  if (config?.buildId && config.buildId !== BUNDLE_BUILD_ID) chrome.runtime.reload();
}

/** Return the inclusive local port set this extension should probe. */
function portsFor(config) {
  return Array.from({ length: config.poolSize }, (_, index) => config.basePort + index).filter(
    (port) => port > 0 && port <= 65535,
  );
}

/** Get or initialize the reconnect state associated with one local port. */
function stateFor(port) {
  let state = sockets.get(port);
  if (!state) {
    state = { port, socket: null, timer: null, delay: RECONNECT_MIN_MS, disabled: false };
    sockets.set(port, state);
  }
  return state;
}

/** Send JSON only while the socket remains open. */
function sendJson(state, value) {
  if (state.budget?.signal?.aborted || state.socket?.readyState !== WebSocket.OPEN) return;
  try {
    state.socket.send(JSON.stringify(value));
    if (value.type.endsWith(".result")) state.replied = true;
  } catch (error) {
    console.warn("[browser-mcp-extension] websocket send failed", error);
  }
}

/** Ask the Python URL policy to approve one page URL or redirect. */
function requestUrlApproval(state, url, timeoutMs = URL_CHECK_TIMEOUT_MS) {
  timeoutMs = state.budget.remaining(Math.min(timeoutMs, URL_CHECK_TIMEOUT_MS));
  if (!timeoutMs) return Promise.resolve({ allowed: false, error: "URL check expired" });
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const { signal } = state.budget;
    /** Stop the policy timer and remove this request's socket listener on every path. */
    function finish(result) {
      pendingUrlChecks.delete(id);
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve(result);
    }
    const cancel = () => finish({ allowed: false, error: "URL policy check canceled" });
    const timer = setTimeout(() => {
      finish({ allowed: false, error: "URL policy check timed out" });
    }, timeoutMs);
    signal.addEventListener("abort", cancel, { once: true });
    pendingUrlChecks.set(id, { socket: state.socket, finish });
    sendJson(state, { type: "browser.url_check", id, url });
  });
}

/** Resolve a URL-policy callback only on the authenticated socket that requested it. */
function resolveUrlApproval(state, message) {
  const pending = pendingUrlChecks.get(message.id);
  if (!pending || pending.socket !== state.socket) return;
  pending.finish({
    allowed: message.allowed === true,
    error: typeof message.error === "string" ? message.error : null,
  });
}

/** Release only what cannot outlive a dropped socket, keeping the agent's tab and window.
 *
 * A closed socket is not a stopped server. An MV3 service worker sleeps after seconds of
 * inactivity and reconnects on its own, so tearing the interaction window down here
 * destroyed whatever the page was holding -- a half-filled form, an editor with unsaved
 * work -- every time an agent paused to ask the user a question. Debugger attachments
 * cannot be left dangling, so those still go; the tab and window bindings stay and are
 * picked up when the same port serves again.
 */
async function releaseBridgeDebuggersForPort(port) {
  await debuggerManager.releasePort(port);
}

/** Give a dropped connection a grace period to come back before its tabs are reclaimed. */
async function scheduleOrphanCleanup(port) {
  const name = `${ORPHAN_ALARM_PREFIX}${port}`;
  // Failed reconnects must not push the original deadline forward indefinitely.
  if (await chrome.alarms.get(name) || sockets.get(port)?.socket?.readyState === WebSocket.OPEN) return;
  chrome.alarms.create(name, {
    delayInMinutes: ORPHAN_GRACE_MINUTES,
  });
}

/** Cancel the reclaim timer as soon as the same port is serving again. */
function cancelOrphanCleanup(port) {
  void chrome.alarms.clear(`${ORPHAN_ALARM_PREFIX}${port}`);
}

/** Reclaim managed tabs of a port that never came back within its grace period. */
async function reclaimOrphanedPort(port) {
  const disconnected = () => sockets.get(port)?.socket?.readyState !== WebSocket.OPEN;
  if (!disconnected()) return;
  await cleanupBridgeSessionsForPort(port, disconnected);
  if (!disconnected()) return;
  await closeCommentSessionsForPort(port, disconnected);
  if (!disconnected()) return;
  await closeBackgroundTabsForPort(port, disconnected);
}

/** Schedule one bounded exponential-backoff reconnect. */
function scheduleReconnect(port, config, state) {
  if (state.disabled || state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    connectPort(port, config);
  }, state.delay);
  state.delay = Math.min(state.delay * 2, RECONNECT_MAX_MS);
}

/** Bind replies and policy checks to the originating socket, including after a reconnect. */
async function dispatchRequest(socket, port, message, budget) {
  const state = { socket, port, budget };
  try {
    state.budget.check();
    if (message.type === "browser.fetch") {
      if (message.args?.session != null) {
        await scheduleBrowserSessionTask(state, message.args.session, (queuedAt) =>
          dispatchBrowserFetch(state, message, queuedAt));
      } else {
        await dispatchBrowserFetch(state, message);
      }
    } else if (message.type === "browser.interact") {
      await scheduleBrowserSessionTask(state, message.tab_id, (queuedAt) =>
        dispatchBrowserInteraction(state, message, queuedAt));
    } else if (message.type === "browser.tabs") {
      await dispatchBrowserTabs(state, message);
    } else if (message.type === "zhihu.fetch") {
      await dispatchZhihuFetch(state, message);
    } else if (message.type === "bilibili.fetch") {
      await dispatchBilibiliFetch(state, message);
    } else if (message.type === "xhs.fetch") {
      await dispatchXhsFetch(state, message);
    } else if (message.type === "xhs.mutate") {
      await dispatchXhsMutation(state, message);
    } else if (message.type === "douyin.fetch") {
      await dispatchDouyinFetch(state, message);
    } else if (message.type === "douyin.mutate") {
      await dispatchDouyinMutation(state, message);
    }
  } catch (error) {
    // Queue expiry can precede the adapter's own error handling.
    if (!budget.signal.aborted && !state.replied) {
      sendJson(state, {
        type: `${message.type}.result`, id: message.id, ok: false, error: String(error.message || error),
      });
    }
  }
}

/** Connect and authenticate to one Browser MCP process. */
function connectPort(port, config) {
  const state = stateFor(port);
  state.disabled = false;
  if (
    state.socket &&
    (state.socket.readyState === WebSocket.OPEN || state.socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  const socket = new WebSocket(`ws://127.0.0.1:${port}${config.path}`);
  state.socket = socket;
  const requests = createRequestBudgets();

  socket.onopen = () => {
    state.delay = RECONNECT_MIN_MS;
    cancelOrphanCleanup(port);
    sendJson(state, {
      type: "hello",
      token: config.token,
      version: EXTENSION_VERSION,
      buildId: BUNDLE_BUILD_ID,
      extensionId: chrome.runtime.id,
      userAgent: navigator.userAgent,
      port,
    });
  };

  socket.onmessage = (event) => {
    if (state.socket !== socket) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === "ping") {
      sendJson(state, { type: "pong", id: message.id || null });
    } else if (message.type === "browser.url_check.result") {
      resolveUrlApproval(state, message);
    } else if (message.type === "browser.cancel") {
      requests.cancel(message.id);
    } else if (message.type === "bridge.shutdown") {
      requests.close();
      cancelOrphanCleanup(port);
      void cleanupBridgeSessionsForPort(port);
      void closeCommentSessionsForPort(port);
      void closeBackgroundTabsForPort(port);
    } else if (message.type === "reload") {
      void reloadIfBundleChanged();
    } else {
      void requests.run(message, (budget) => dispatchRequest(socket, port, message, budget));
    }
  };

  socket.onclose = () => {
    requests.close();
    if (state.socket !== socket) return;
    state.socket = null;
    void releaseBridgeDebuggersForPort(port);
    void scheduleOrphanCleanup(port);
    scheduleReconnect(port, config, state);
  };
  socket.onerror = () => {};
}

/** Log operation timings with the bridge request ID and tab ID, without page data. */
function startBrowserOperation(state, message, operation, session, queuedAt) {
  const durations = {};
  let phase = "queue";
  let startedAt = queuedAt;

  /** Finish the current phase and begin timing the next phase. */
  function step(next, now = performance.now()) {
    durations[phase] = (durations[phase] || 0) + now - startedAt;
    phase = next;
    startedAt = now;
  }

  return {
    step,
    /** Record the outcome alongside completed phases, including on failure. */
    finish(tabId, outcome) {
      const now = performance.now();
      step(null, now);
      console.info("[browser-mcp-extension] browser operation", {
        operation,
        requestId: message.id,
        port: state.port,
        session,
        tabId,
        outcome,
        total_ms: Math.round(now - queuedAt),
        durations_ms: Object.fromEntries(
          Object.entries(durations).map(([key, value]) => [key, Math.round(value)]),
        ),
      });
    },
  };
}

/** Log lifecycle transitions for temporary reads and managed interaction tabs. */
function logBrowserTab(event, fields) {
  console.info("[browser-mcp-extension] browser tab", { event, ...fields });
}

/** Wait for one tab to reach complete while bounding tracker-heavy pages. */
async function waitForTabComplete(tabId, timeoutMs = PAGE_LOAD_TIMEOUT_MS, signal = null) {
  if (signal?.aborted) return;
  await new Promise((resolve, reject) => {
    let timer;
    let done = false;
    /** Close the observation exactly once, including a late tabs.get result. */
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    }
    const onAbort = () => finish();
    /** Register before querying so a completion during the initial lookup cannot be lost. */
    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") finish();
    }
    chrome.tabs.onUpdated.addListener(listener);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(new Error(`tab load timeout after ${timeoutMs}ms`)), timeoutMs);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") finish();
    }, finish);
  });
}

/** Apply the shared deadline to adapter load waits and stop before subsequent work on disconnect. */
async function waitForSiteTab(tabId, budget) {
  budget.check();
  try {
    await waitForTabComplete(tabId, budget.remaining(PAGE_LOAD_TIMEOUT_MS, 1000), budget.signal);
  } catch (error) {
    if (!String(error.message).includes("tab load timeout")) throw error;
    // A slow image may outlive an otherwise usable document. Never continue on the page before a redirect.
    const tab = await budget.run("site tab lookup", () => chrome.tabs.get(tabId), 2000);
    if (tab.pendingUrl || !/^https?:\/\//i.test(tab.url)) throw error;
    const [frame] = await budget.run("site document readiness", () => chrome.scripting.executeScript({
      target: { tabId }, args: [tab.url],
      func: (url) => location.href === url && document.readyState !== "loading",
    }), 1000);
    if (!frame?.result) throw error;
  }
  budget.check();
}

/** Clip a browser string and record explicit loss instead of overflowing the bridge. */
function clipString(value, limit, label, warnings) {
  const text = typeof value === "string" ? value : "";
  if (text.length <= limit) return text;
  warnings.push(`${label} truncated by extension: ${text.length - limit} characters omitted.`);
  return text.slice(0, limit);
}

/** Extract a fresh URL or read the current document of an already queued session. */
async function dispatchBrowserFetch(state, message, queuedAt = performance.now()) {
  const url = message.args?.url;
  const sessionName = message.args?.session;
  const readsSession = sessionName != null;
  const extract = typeof message.args?.extract === "string" ? message.args.extract : "readability";
  const waitMs = Number.isFinite(message.args?.wait_ms)
    ? Math.max(0, Math.min(30000, Number(message.args.wait_ms)))
    : (readsSession ? 0 : 800);
  const reply = (payload) =>
    sendJson(state, { type: "browser.fetch.result", id: message.id, ...payload });
  if (readsSession && (typeof sessionName !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(sessionName)
    || url != null)) {
    reply({ ok: false, error: "browser.fetch accepts a session name or an absolute http(s) URL" });
    return;
  }
  if (!readsSession && (typeof url !== "string" || !/^https?:\/\//i.test(url))) {
    reply({ ok: false, error: "browser.fetch requires an absolute http(s) URL" });
    return;
  }
  if (!["readability", "text", "raw", "xhr", "structured"].includes(extract)) {
    reply({ ok: false, error: `unsupported extract mode: ${extract}` });
    return;
  }
  if (readsSession && extract === "xhr") {
    reply({ ok: false, error: "XHR capture requires a URL so Chrome can listen before navigation" });
    return;
  }

  const trace = startBrowserOperation(state, message, "read", sessionName ?? null, queuedAt);
  const { budget } = state;
  const capturesXhr = extract === "xhr";
  const structured = extract === "structured";
  const requests = new Map();
  const responses = new Map();
  let tabId = null;
  let outcome = "error";
  let approvedPageUrl = null;
  let debuggerTarget = null;
  let debuggerListener = null;
  try {
    state.budget.check();
    const condition = message.args?.wait_for == null ? null : validatePageCondition(message.args.wait_for);
    if (readsSession) {
      trace.step("resolve_tab");
      const { tab } = await interactionTab(state, sessionName, "read", null, null, message);
      tabId = tab.id;
      if (interactionDebuggers.get(`${state.port}:${sessionName}`)?.dialog) {
        throw new Error("Chrome-native dialog blocks session reads; use browser_dialog first");
      }
    } else {
      trace.step("url_policy");
      const approval = await requestUrlApproval(state, url);
      if (!approval.allowed) throw new Error(approval.error || "navigation blocked by URL policy");

      // XHR capture opens a blank tab so Network events can be enabled before navigation.
      trace.step(capturesXhr ? "create_tab" : "create_tab_and_navigate");
      const tab = await openBackgroundTab({ url: capturesXhr ? "about:blank" : url }, state);
      tabId = tab.id;
      if (tabId != null) {
        logBrowserTab("created", { kind: "read", port: state.port, tabId });
        if (!capturesXhr) logBrowserTab("navigation_started", { port: state.port, tabId });
      }
    }
    if (tabId == null) throw new Error("Chrome did not create a fetch tab");

    if (capturesXhr) {
      trace.step("attach_debugger");
      const target = { tabId };
      await acquireDebugger(target, { timeout: state.budget.remaining() });
      debuggerTarget = target;
      await budget.run("enable XHR capture", () => sendDebuggerCommand(debuggerTarget, "Network.enable", {}));
      debuggerListener = (source, method, params) => {
        if (!source || source.tabId !== tabId) return;
        if (method === "Network.requestWillBeSent") {
          requests.set(params.requestId, {
            url: params.request?.url || "",
            method: params.request?.method || "GET",
          });
        } else if (method === "Network.responseReceived") {
          responses.set(params.requestId, {
            status: params.response?.status || 0,
            mime: params.response?.mimeType || "",
            type: params.type || "",
          });
        }
      };
      chrome.debugger.onEvent.addListener(debuggerListener);
      trace.step("navigate");
      await chrome.tabs.update(tabId, { url });
      logBrowserTab("navigation_started", { port: state.port, tabId });
    }

    trace.step("wait");
    // A queued read only uses the time left in its original bridge request.
    const conditionDeadline = condition ? Date.now() + waitMs : Infinity;
    let loadTimedOut = false;
    let conditionTimedOut = false;
    if (condition) {
      const observed = await observePageCondition(
        tabId, condition, budget.remaining(waitMs, 1000), null, false, budget.signal,
      );
      conditionTimedOut = observed !== "matched";
    } else {
      try {
        state.budget.check();
        await waitForTabComplete(tabId, budget.remaining(PAGE_LOAD_TIMEOUT_MS, 1000), budget.signal);
      } catch (error) {
        if (!String(error?.message || error).includes("tab load timeout")) throw error;
        loadTimedOut = true;
      }
    }
    const delay = condition || structured ? 0 : budget.remaining(waitMs, 1000);
    if (delay > 0) await budget.delay(delay);
    state.budget.check();

    if (readsSession || structured) {
      trace.step("url_policy");
      const { url: currentUrl } = await budget.run("read tab lookup", () => chrome.tabs.get(tabId), 2000);
      const approval = await requestUrlApproval(
        state, String(currentUrl || ""), budget.remaining(URL_CHECK_TIMEOUT_MS),
      );
      if (!approval.allowed) throw new Error(approval.error || "current page blocked by URL policy");
      approvedPageUrl = currentUrl;
      state.budget.check();
    }

    trace.step("extract");
    const noteId = structured ? xhsNoteId(approvedPageUrl) : null;
    if (noteId) {
      const siteData = await readXhsNote(
        tabId, noteId, approvedPageUrl,
        budget.remaining(Math.max(0, Math.min(waitMs, conditionDeadline - Date.now()))),
      );
      const warnings = conditionTimedOut ? ["Page condition timed out before extraction."] : [];
      outcome = conditionTimedOut ? "partial" : "ok";
      reply({ ok: true, data: {
        final_url: approvedPageUrl, html: "", site_data: siteData, warnings, load_timed_out: loadTimedOut,
        ...(message.args?.trace_document === true && readsSession
          ? { document_trace: await interactionDocumentTrace(tabId) } : {}),
      } });
      return;
    }
    const readySelector = structured ? structuredPostSelector(approvedPageUrl) : null;
    if (readySelector && !condition) {
      const observed = await observePageCondition(tabId, {
        kind: "selector_visible",
        value: readySelector,
      }, budget.remaining(waitMs, 1000), null, false, budget.signal);
      conditionTimedOut = observed !== "matched";
    }
    const htmlLimit = extract === "readability" || extract === "raw" || structured
      ? HTML_LARGE_LIMIT
      : HTML_SMALL_LIMIT;
    const [{ result } = {}] = await state.budget.run("page script", () => chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [extract, htmlLimit, TEXT_LIMIT, approvedPageUrl],
      func: (mode, maxHtml, maxText, expectedUrl) => {
        // Discard a document that navigated between the policy check and script injection.
        if (expectedUrl !== null && location.href !== expectedUrl) {
          return { error: "session page changed during read; read the current session again" };
        }
        const warnings = [];
        const clip = (value, limit, label) => {
          const text = typeof value === "string" ? value : "";
          if (text.length <= limit) return text;
          warnings.push(`${label} truncated by extension: ${text.length - limit} characters omitted.`);
          return text.slice(0, limit);
        };
        const output = {
          final_url: location.href,
          html: mode === "readability" || mode === "raw" || mode === "structured"
            ? clip(document.documentElement?.outerHTML || "", maxHtml, "Rendered HTML")
            : (document.documentElement?.outerHTML || "").slice(0, maxHtml),
          load_timed_out: false,
          warnings,
        };
        if (mode === "text") {
          output.text = clip(document.body?.innerText || "", maxText, "Visible text");
        }
        return output;
      },
    }));
    if (result?.error) throw new Error(result.error);
    if (!result || typeof result.html !== "string" || typeof result.final_url !== "string") {
      throw new Error("Chrome script returned no rendered document");
    }
    result.load_timed_out = loadTimedOut;
    if (conditionTimedOut) result.warnings.push("Page condition timed out before extraction.");
    if (extract === "xhr") {
      trace.step("collect_xhr");
      const capture = await collectXhrBodies(debuggerTarget, requests, responses, budget);
      result.xhr = capture.entries;
      result.warnings.push(...capture.warnings);
    }
    outcome = loadTimedOut || conditionTimedOut ? "partial" : "ok";
    if (message.args?.trace_document === true && readsSession) {
      result.document_trace = await interactionDocumentTrace(tabId);
    }
    reply({ ok: true, data: result });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    trace.step("cleanup");
    if (debuggerListener) chrome.debugger.onEvent.removeListener(debuggerListener);
    if (debuggerTarget) await releaseDebugger(debuggerTarget);
    if (!readsSession && await closeBackgroundTab(tabId)) {
      logBrowserTab("closed", { kind: "read", port: state.port, tabId, reason: "read_finished" });
    }
    trace.finish(tabId, outcome);
  }
}

/** Wait for the requested rendered post; Zhihu's initial data arrives in the document itself. */
function structuredPostSelector(url) {
  const { hostname, pathname } = new URL(url);
  if (["zhihu.com", "www.zhihu.com", "zhuanlan.zhihu.com"].includes(hostname)) return null;
  if (["reddit.com", "www.reddit.com", "old.reddit.com"].includes(hostname)) {
    const postId = /^\/(?:r\/[^/]+\/)?comments\/([a-z0-9]+)(?:\/|$)/i.exec(pathname)?.[1];
    return postId ? `shreddit-post[id="t3_${postId.toLowerCase()}" i]` : null;
  }
  if (!/^(www\.)?(x|twitter)\.com$/.test(hostname)) {
    throw new Error("structured reads support X, Xiaohongshu, Zhihu, and Reddit content URLs");
  }
  const statusPath = pathname.replace(/\/$/, "");
  const timestamp = /^\/[A-Za-z0-9_]{1,15}\/status\/\d+$/.test(statusPath)
    ? `article[data-testid="tweet"] a:is([href$="${statusPath}"], [href$="${statusPath}/"], `
      + `[href*="${statusPath}?"], [href$="${statusPath}/history"], `
      + `[href$="${statusPath}/history/"], [href*="${statusPath}/history?"]) time`
    : 'article[data-testid="tweet"] a[href*="/status/"] time';
  return `${timestamp}, [data-testid="loginButton"]`;
}

/** Collect bounded textual XHR/Fetch bodies after the page has settled. */
async function collectXhrBodies(debuggerTarget, requests, responses, budget) {
  const entries = [];
  const warnings = [];
  let totalCharacters = 0;
  for (const [requestId, metadata] of responses) {
    if (!budget.remaining(Infinity, 1000)) {
      warnings.push("XHR capture stopped at the request deadline.");
      break;
    }
    if (metadata.type !== "XHR" && metadata.type !== "Fetch") continue;
    const request = requests.get(requestId) || {};
    const entry = {
      url: request.url || "",
      method: request.method || "GET",
      status: metadata.status,
      mime: metadata.mime,
      type: metadata.type,
      body: null,
    };
    try {
      const response = await budget.run("XHR response body", () =>
        sendDebuggerCommand(debuggerTarget, "Network.getResponseBody", { requestId }),
      budget.remaining(Infinity, 1000));
      if (!response?.base64Encoded) {
        const remaining = Math.max(0, XHR_TOTAL_LIMIT - totalCharacters);
        const limit = Math.min(XHR_BODY_LIMIT, remaining);
        entry.body = clipString(response?.body || "", limit, `XHR ${entry.url}`, warnings);
        totalCharacters += entry.body.length;
      }
    } catch (error) {
      warnings.push(`XHR body unavailable for ${entry.url}: ${error?.message || error}`);
    }
    entries.push(entry);
    if (totalCharacters >= XHR_TOTAL_LIMIT) {
      warnings.push("XHR capture reached the extension total-body limit; later bodies were omitted.");
      break;
    }
  }
  return { entries, warnings };
}

/** Dispatch one allowlisted Bilibili read adapter through the current Chrome session. */
async function dispatchBilibiliFetch(state, message) {
  const reply = (payload) =>
    sendJson(state, { type: "bilibili.fetch.result", id: message.id, ...payload });
  if (message.action === "search") {
    await runBilibiliSearch(state, message.args || {}, reply);
  } else if (message.action === "video") {
    await runBilibiliVideo(state, message.args || {}, false, reply);
  } else if (message.action === "media") {
    await runBilibiliVideo(state, message.args || {}, true, reply);
  } else {
    reply({ ok: false, error: `unsupported bilibili action: ${message.action}` });
  }
}

/** Search Bilibili videos through its public API inside a short-lived Chrome tab. */
async function runBilibiliSearch(state, args, reply) {
  const keyword = String(args.keyword || "").trim();
  if (!keyword) {
    reply({ ok: false, error: "bilibili search keyword is required" });
    return;
  }
  const page = Math.max(1, Math.min(50, Number(args.page) || 1));
  const supportedOrders = new Set(["totalrank", "click", "pubdate", "dm", "stow"]);
  const order = supportedOrders.has(String(args.order || ""))
    ? String(args.order)
    : "totalrank";
  const apiTarget = new URL("https://api.bilibili.com/x/web-interface/search/type");
  apiTarget.searchParams.set("search_type", "video");
  apiTarget.searchParams.set("keyword", keyword);
  apiTarget.searchParams.set("page", String(page));
  apiTarget.searchParams.set("order", order);
  const pageTarget = new URL("https://search.bilibili.com/video");
  pageTarget.searchParams.set("keyword", keyword);
  pageTarget.searchParams.set("page", String(page));
  pageTarget.searchParams.set("order", order);
  const [apiApproval, pageApproval] = await Promise.all([
    requestUrlApproval(state, apiTarget.toString()),
    requestUrlApproval(state, pageTarget.toString()),
  ]);
  if (!apiApproval.allowed || !pageApproval.allowed) {
    const detail = apiApproval.error || pageApproval.error || "URL policy";
    reply({ ok: false, error: `navigation blocked: ${detail}` });
    return;
  }

  let tabId = null;
  try {
    const tab = await openBackgroundTab({ url: apiTarget.toString() }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create a Bilibili search tab");
    await waitForSiteTab(tabId, state.budget);
    let result = await state.budget.run("Bilibili API", () => readBilibiliSearchApiTab(tabId));
    if (!result?.data || result.data.code !== 0) {
      await chrome.tabs.update(tabId, { url: pageTarget.toString() });
      await waitForSiteTab(tabId, state.budget);
      await state.budget.delay(1200);
      result = await state.budget.run("Bilibili results", () => readBilibiliSearchPageTab(tabId, page));
    }
    if (!result?.data) throw new Error(result?.error || "Bilibili search returned no data");
    reply({ ok: true, data: result.data });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    await closeBackgroundTab(tabId);
  }
}

/** Decode one direct Bilibili search API tab without trusting non-JSON error pages. */
async function readBilibiliSearchApiTab(tabId) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      const text = document.querySelector("pre")?.textContent || document.body?.innerText || "";
      try {
        return { data: JSON.parse(text) };
      } catch (error) {
        return { error: `Bilibili search JSON could not be decoded: ${error?.message || error}` };
      }
    },
  });
  return result || { error: "Bilibili search API returned no script result" };
}

/** Normalize rendered Bilibili search cards when the public API applies HTTP 412 throttling. */
async function readBilibiliSearchPageTab(tabId, page) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [page],
    func: (selectedPage) => {
      /** Parse one compact rendered statistic such as 17.1万 without locale globals. */
      const count = (value) => {
        const normalized = String(value || "").replace(/[,\s]/g, "");
        const match = normalized.match(/([0-9]+(?:\.[0-9]+)?)(万|亿)?/);
        if (!match) return 0;
        const multiplier = match[2] === "亿" ? 100000000 : match[2] === "万" ? 10000 : 1;
        return Math.round(Number(match[1]) * multiplier);
      };
      const cards = [...document.querySelectorAll(".bili-video-card")];
      const items = cards.flatMap((card) => {
        const anchor = card.querySelector('a[href*="/video/BV"]');
        const href = anchor instanceof HTMLAnchorElement ? anchor.href : "";
        const identity = href.match(/\/video\/(BV[0-9A-Za-z]{10})/);
        if (!identity) return [];
        const titleNode = card.querySelector(".bili-video-card__info--tit, h3[title]");
        const authorNode = card.querySelector(
          ".bili-video-card__info--author, .bili-video-card__info--owner",
        );
        const authorLink = authorNode?.closest("a[href]") || authorNode?.querySelector("a[href]");
        const authorHref = authorLink instanceof HTMLAnchorElement ? authorLink.href : "";
        const authorId = Number(authorHref.match(/space\.bilibili\.com\/(\d+)/)?.[1] || 0);
        const statNodes = [...card.querySelectorAll(".bili-video-card__stats--item")];
        const image = card.querySelector("img");
        const imageUrl = image instanceof HTMLImageElement
          ? image.currentSrc || image.src || image.getAttribute("data-src") || ""
          : "";
        return [{
          bvid: identity[1],
          aid: 0,
          title: titleNode?.getAttribute("title") || titleNode?.textContent?.trim() || "",
          description: "",
          author: authorNode?.textContent?.replace(/\s*[·•].*$/, "").trim() || "",
          mid: authorId,
          typename: "",
          duration: card.querySelector(".bili-video-card__stats__duration")?.textContent?.trim() || "",
          pubdate: 0,
          play: count(statNodes[0]?.textContent),
          danmaku: count(statNodes[1]?.textContent),
          favorites: 0,
          review: 0,
          like: 0,
          pic: imageUrl.replace(/^http:/, "https:").split("@")[0],
          tag: "",
        }];
      });
      const pageNumbers = [...document.querySelectorAll(".vui_pagenation--btn-num")]
        .map((node) => Number(node.textContent?.trim()))
        .filter((value) => Number.isFinite(value));
      const totalPages = Math.max(selectedPage, ...pageNumbers);
      if (!items.length) return { error: "Bilibili rendered search page exposed no video cards" };
      return {
        data: {
          code: 0,
          message: "rendered fallback",
          data: {
            numResults: (selectedPage - 1) * 20 + items.length,
            numPages: totalPages,
            result: items,
          },
        },
      };
    },
  });
  return result || { error: "Bilibili rendered search returned no script result" };
}

/** Read Bilibili metadata and optional DASH playinfo for one selected multipart page. */
async function runBilibiliVideo(state, args, includePlayinfo, reply) {
  const videoId = String(args.videoId || "").trim();
  if (!/^(?:BV[0-9A-Za-z]{10}|av\d+)$/.test(videoId)) {
    reply({ ok: false, error: "bilibili videoId must be one canonical BV or AV id" });
    return;
  }
  const page = Math.max(1, Math.min(1000, Number(args.page) || 1));
  const target = new URL(`https://www.bilibili.com/video/${videoId}/`);
  if (page > 1) target.searchParams.set("p", String(page));
  const approval = await requestUrlApproval(state, target.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `navigation blocked: ${approval.error || "URL policy"}` });
    return;
  }

  let tabId = null;
  try {
    const tab = await openBackgroundTab({ url: target.toString() }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create a Bilibili video tab");
    await waitForSiteTab(tabId, state.budget);
    await state.budget.delay(800);
    const [{ result } = {}] = await state.budget.run("page script", () => chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [videoId, includePlayinfo],
      func: async (requestedId, wantsPlayinfo) => {
        const query = requestedId.startsWith("BV")
          ? `bvid=${encodeURIComponent(requestedId)}`
          : `aid=${encodeURIComponent(requestedId.slice(2))}`;
        const fetchJson = async (url) => {
          const response = await fetch(url, { credentials: "include" });
          if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
          return response.json();
        };
        try {
          const [view, tags] = await Promise.all([
            fetchJson(`https://api.bilibili.com/x/web-interface/view?${query}`),
            fetchJson(`https://api.bilibili.com/x/tag/archive/tags?${query}`).catch(() => ({
              code: -1,
              data: [],
            })),
          ]);
          let playinfo = null;
          if (wantsPlayinfo) {
            for (let attempt = 0; attempt < 20; attempt += 1) {
              playinfo = window.__playinfo__ || null;
              if (playinfo?.data?.dash || playinfo?.data?.durl) break;
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            if (!playinfo?.data?.dash && !playinfo?.data?.durl) {
              throw new Error("Bilibili page exposed no downloadable playinfo");
            }
          }
          return { data: { view, tags, ...(wantsPlayinfo ? { playinfo } : {}) } };
        } catch (error) {
          return { error: String(error?.message || error) };
        }
      },
    }));
    if (!result || result.error || !result.data) {
      throw new Error(result?.error || "Bilibili video returned no data");
    }
    reply({ ok: true, data: result.data });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    await closeBackgroundTab(tabId);
  }
}

/** Report the open webpage tabs so an agent can find work it left in another tab.
 *
 * Only http(s) tabs are listed. Browser pages, extension pages and local files say
 * more about the person than about the task, so they never leave the extension.
 */
async function dispatchBrowserTabs(state, message) {
  const reply = (payload) => sendJson(
    state,
    { type: "browser.tabs.result", id: message.id, ...payload },
  );
  try {
    const tabs = await chrome.tabs.query({});
    const pages = [];
    for (const tab of tabs || []) {
      if (!/^https?:/i.test(String(tab.url || ""))) continue;
      pages.push({
        tab_id: Number(tab.id),
        window_id: Number(tab.windowId),
        url: String(tab.url || ""),
        title: String(tab.title || ""),
        active: Boolean(tab.active),
      });
    }
    reply({ ok: true, data: { tabs: pages } });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  }
}

/** Visual actions this worker accepts; kept in sync with INTERACTION_ACTIONS server-side. */
const INTERACTION_ACTIONS = [
  "snapshot", "click", "dialog", "scroll", "type", "press", "select", "upload", "close_session",
];

/** Execute one visual action and always return the resulting screenshot and element map. */
async function dispatchBrowserInteraction(state, message, queuedAt = performance.now()) {
  const action = String(message.action || "");
  const args = message.args || {};
  const sessionName = String(message.tab_id || "default");
  const session = `${state.port}:${sessionName}`;
  const reply = (payload) =>
    sendJson(state, { type: "browser.interact.result", id: message.id, ...payload });
  if (!INTERACTION_ACTIONS.includes(action)) {
    reply({ ok: false, error: `unsupported browser interaction action: ${action}` });
    return;
  }

  const trace = startBrowserOperation(state, message, action, sessionName, queuedAt);
  const socket = state.socket;
  let tabId = null;
  let outcome = "error";
  let debuggerSession = null;
  let stage = "resolve tab";
  let navigated = false;
  let openedBlank = false;
  let condition = null;
  let receipt = null;
  const actionStatus = {
    input: "not_sent",
    condition: "not_requested",
    replayed: false,
    action_id: action === "click" ? args.action_id ?? null : null,
  };

  /** Include delivery and confirmation separately, including when a dialog blocks the page. */
  const reportActionStatus = (pageState) => {
    if (action === "snapshot" && !condition) return;
    pageState.action_status = { ...actionStatus };
    const warnings = [];
    if (actionStatus.condition === "timed_out") {
      warnings.push("Page condition timed out. Continue observing with browser_snapshot and the same wait_for.");
      if (actionStatus.input !== "not_sent") warnings.push("Do not repeat input.");
    }
    if (actionStatus.condition === "already_matched") {
      warnings.push("The page condition was already true before the click. Click skipped.");
    }
    if (actionStatus.replayed) warnings.push("This click was already attempted. No new input was sent.");
    if (warnings.length) pageState.warnings = [...warnings, ...(pageState.warnings || [])];
  };

  /** Report a native dialog without losing any input receipt from this request. */
  const replyOpenDialog = async (tabId, screenshotState, dialog) => {
    const visual = interactionDialogVisualState(
      await state.budget.run("dialog tab lookup", () => chrome.tabs.get(tabId), 2000),
      screenshotState,
      dialog,
    );
    // The session stored in interactionDebuggers must stay attached until the dialog closes.
    debuggerSession = null;
    outcome = "dialog";
    if (actionStatus.condition === "not_checked") actionStatus.condition = "interrupted";
    reportActionStatus(visual.state);
    reply({
      ok: true,
      data: { state: visual.state, screenshot_data: visual.screenshot_data },
    });
  };
  try {
    trace.step("resolve_tab");
    state.budget.check();
    if (args.wait_for != null) {
      condition = validatePageCondition(args.wait_for);
      actionStatus.condition = "not_checked";
    }
    if (action === "close_session") {
      tabId = tabs.tabId(session) ?? null;
      const closed = await tabs.close(session, {
        requireOwned: true, reason: "explicit_close",
      }, state.budget);
      outcome = "ok";
      reply({ ok: true, data: { session: String(message.tab_id || "default"), closed } });
      return;
    }
    const { tab } = await interactionTab(state, message.tab_id, action, args.url, args.keep_open, message);
    tabId = tab.id;
    if (tabId == null) throw new Error("interactive Chrome tab has no id");
    if (action === "snapshot" && args.trace_document === true && !observedDocumentCommits.has(tabId)) {
      observedDocumentCommits.set(tabId, 0);
    }
    if (action === "click" && (condition || args.action_id != null)) {
      receipt = await clickReceipt(tabId, args, condition);
      if (receipt?.previous) {
        actionStatus.input = receipt.previous.input;
        actionStatus.replayed = true;
      }
    }
    const pendingDebugger = interactionDebuggers.get(session) || null;
    if (pendingDebugger?.dialog && action !== "dialog") {
      stage = "report pending native dialog";
      await replyOpenDialog(
        tabId,
        lastInteractionScreenshots.get(session) || null,
        pendingDebugger.dialog,
      );
      return;
    }
    trace.step("prepare_page");
    const currentUrl = String(tab.url || "");
    openedBlank = action === "snapshot" && !!args.url && (!currentUrl || currentUrl === "about:blank");
    if (
      currentUrl
      && currentUrl !== "about:blank"
    ) {
      const currentApproval = await requestUrlApproval(
        state, currentUrl, state.budget.remaining(URL_CHECK_TIMEOUT_MS),
      );
      if (!currentApproval.allowed) {
        throw new Error(`current page blocked: ${currentApproval.error || "URL policy"}`);
      }
    }

    // Coordinate clicks are deliberately frame-agnostic: the screenshot point is the
    // authority, so clicking must not inspect or mutate iframe DOM. Other semantic actions
    // still remove only inaccessible extension-owned frames before their targeted scripts.
    if (action !== "click" && action !== "dialog") await removeForeignExtensionFrames(tabId, state.budget);

    const screenshotState = lastInteractionScreenshots.get(session) || null;
    let refreshReason = null;
    let clickPoint = null;
    if (action === "click" && !actionStatus.replayed) {
      try {
        clickPoint = interactionClickPoint(args, screenshotState);
      } catch (error) {
        if (!isStaleInteractionReferenceError(error)) throw error;
        refreshReason = `${error?.message || error}; click skipped and visual state refreshed`;
        console.debug("[browser-mcp-extension] stale click state detected; refreshing", {
          session,
          reason: String(error?.message || error),
        });
      }
    }
    const navigationTarget = action === "click" || action === "dialog"
      ? null
      : await interactionNavigationTarget(tabId, action, args, clickPoint);
    if (navigationTarget) {
      const approval = await requestUrlApproval(
        state, navigationTarget, state.budget.remaining(URL_CHECK_TIMEOUT_MS),
      );
      if (!approval.allowed) {
        throw new Error(`action target blocked: ${approval.error || "URL policy"}`);
      }
    }
    // Keep one debugger session across the action and state capture. Besides guarding
    // navigations, CDP is required for trusted keyboard input and for resolving element
    // boxes inside cross-origin frames without violating the same-origin boundary.
    stage = "attach debugger";
    trace.step("attach_debugger");
    debuggerSession = await interactionDebuggerSession(state, session, tabId, state.budget.deadline);
    debuggerSession.policyFailure = null;

    /** A queued click can outlive both the requested condition and its original document. */
    const clickFrame = () => state.budget.run("click document lookup",
      () => chrome.webNavigation.getFrame({ tabId, frameId: 0 }), 2000);

    /** Skip satisfied conditions without recording a receipt. Never click on an uncertain result. */
    const shouldSkipClick = async () => {
      state.budget.check();
      trace.step("check_condition_before_click");
      const before = await observePageCondition(
        tabId, condition, state.budget.remaining(500), debuggerSession, true, state.budget.signal,
      );
      if (before === "matched") {
        actionStatus.condition = "already_matched";
        return true;
      }
      if (before === "interrupted" && debuggerSession.dialog) return true;
      if (before !== "not_matched") {
        throw new Error("could not check the page condition before clicking; observe the page first");
      }
      return false;
    };

    let skipClick = actionStatus.replayed;
    let originalFrame;
    if (action === "click" && condition && !skipClick && !refreshReason) {
      originalFrame = await clickFrame();
      skipClick = await shouldSkipClick();
      if (debuggerSession.dialog) {
        await replyOpenDialog(tabId, screenshotState, debuggerSession.dialog);
        return;
      }
    }

    const trustedMouseInput = (action === "click" && !refreshReason && !skipClick)
      || (action === "scroll" && !args.element_id);
    const forceFocus = message.focus_before_input === true && trustedMouseInput;
    const needsActiveTab = trustedMouseInput || ["dialog", "type", "press"].includes(action);

    /** Apply input while the target tab owns focus, then let the page settle outside the queue. */
    const applyAction = async () => {
      let restoreFocusedWindowId = null;
      let inputExpired = false;
      let timer;
      try {
        trace.step("action");
        if (state.socket !== socket) throw new Error("browser bridge disconnected during interaction");
        state.budget.check();
        if (needsActiveTab) {
          stage = "activate managed interaction tab";
          restoreFocusedWindowId = await focusManagedInteractionWindow(
            session, tab, forceFocus, action === "click" || action === "dialog", state.budget,
          );
        }
        state.budget.check();
        if (action === "click" && condition && !skipClick && !refreshReason) {
          stage = "recheck queued click";
          if (await shouldSkipClick()) return;
          const frame = await clickFrame();
          if (!originalFrame?.documentId || frame?.documentId !== originalFrame.documentId
            || frame.url !== currentUrl || frame.errorOccurred) {
            throw new Error("click target changed while waiting; take a fresh snapshot");
          }
          state.budget.check();
        }
        if (needsActiveTab) {
          // Cancel stalled CDP input without replaying it or abandoning a pending URL check.
          timer = setTimeout(() => {
            inputExpired = true;
            if (!debuggerSession.dialog && debuggerSession.guardTasks.size === 0) {
              void closeInteractionDebugger(session, debuggerSession, true);
            }
          }, state.budget.remaining(INTERACTION_INPUT_TIMEOUT_MS));
        }
        if (action === "dialog") {
          stage = "handle native dialog";
          const handled = await executeNativeDialog(debuggerSession, args);
          if (handled) actionStatus.input = "sent";
          if (!handled) refreshReason = "No Chrome-native dialog is open; visual state refreshed";
        } else if (!refreshReason && !skipClick) {
          stage = "execute action";
          /** Persist an attempted click before mouse down and record acknowledgement after release. */
          const recordClickInput = async (input) => {
            if (input === "sent") actionStatus.input = "sent";
            if (input === "unknown") state.budget.check();
            await receipt?.record(input);
            if (input === "unknown") {
              state.budget.check();
              if (inputExpired || state.socket !== socket) {
                throw new Error("click input expired before dispatch");
              }
            }
            actionStatus.input = input;
          };
          navigated = await executeInteractionAction(
            tabId, action, args, debuggerSession.target, clickPoint, trace, recordClickInput, state.budget,
          );
          if (action !== "snapshot") actionStatus.input = "sent";
        }
      } catch (error) {
        if (inputExpired) throw new Error("Chrome input timed out; verify the page before retrying");
        if (stage !== "execute action" || (!debuggerSession.dialog
          && (actionStatus.input !== "not_sent" || !isStaleInteractionReferenceError(error)))) {
          throw error;
        }
        if (!debuggerSession.dialog) {
          refreshReason = `${error?.message || error}; action skipped and visual state refreshed`;
          console.debug("[browser-mcp-extension] stale action state detected; refreshing", {
            session,
            action,
            reason: String(error?.message || error),
          });
        }
      } finally {
        if (timer != null) clearTimeout(timer);
        if (restoreFocusedWindowId != null) {
          await restoreInteractionWindowFocus(restoreFocusedWindowId);
        }
      }
      if (inputExpired) throw new Error("Chrome input timed out; verify the page before retrying");
    };
    if (needsActiveTab) {
      trace.step("input_queue");
      await scheduler.input(applyAction, state.budget);
    } else {
      await applyAction();
    }
    if (!refreshReason && actionStatus.condition !== "already_matched") {
      stage = "wait for page";
      trace.step("wait");
      let settleResult;
      const waitMs = boundedWait(args.wait_ms, action === "snapshot" ? 500 : 300);
      if (condition) {
        // Reserve part of the bridge budget for the resulting screenshot and response.
        const observed = await observePageCondition(
          tabId, condition, state.budget.remaining(waitMs, 1000), debuggerSession,
        );
        actionStatus.condition = observed === "not_matched" ? "timed_out" : observed;
        settleResult = observed === "interrupted" ? "dialog" : "settled";
      } else {
        settleResult = await settleInteractionTabOrDialog(
          tabId, waitMs, debuggerSession, state.budget, navigated,
        );
      }
      if (settleResult === "dialog" && debuggerSession.dialog) {
        await replyOpenDialog(
          tabId,
          screenshotState,
          debuggerSession.dialog,
        );
        return;
      }
    }
    if (debuggerSession.guardTasks.size) {
      await boundedChrome(Promise.all([...debuggerSession.guardTasks]),
        state.budget.remaining(URL_CHECK_TIMEOUT_MS), "navigation approval");
    }
    if (debuggerSession?.policyFailure) {
      throw new Error(`navigation blocked: ${debuggerSession.policyFailure}`);
    }
    if (debuggerSession?.dialog) {
      stage = "report native dialog";
      await replyOpenDialog(
        tabId,
        screenshotState,
        debuggerSession.dialog,
      );
      return;
    }

    stage = "validate resulting page";
    trace.step("url_policy");
    const latestTab = await state.budget.run("result tab lookup", () => chrome.tabs.get(tabId), 2000);
    const finalUrl = String(latestTab.url || "");
    const finalApproval = await requestUrlApproval(
      state, finalUrl, state.budget.remaining(URL_CHECK_TIMEOUT_MS),
    );
    if (!finalApproval.allowed) {
      throw new Error(`resulting page blocked: ${finalApproval.error || "URL policy"}`);
    }
    stage = "capture resulting state";
    trace.step("screenshot");
    let screenshot;
    try {
      screenshot = await captureInteractionScreenshot(
        debuggerSession.target, state.budget.remaining(15_000),
      );
    } catch (error) {
      if (debuggerSession?.dialog) {
        await replyOpenDialog(tabId, screenshotState, debuggerSession.dialog);
        return;
      }
      throw new Error(`screenshot capture: ${error?.message || error}`);
    }
    let visual;
    try {
      trace.step("extract");
      visual = action === "click" && !refreshReason && !skipClick
        ? await captureVisualClickState(
          tabId,
          screenshot,
          debuggerSession?.target || null,
          state.budget,
        )
        : await captureInteractionState(
          tabId,
          action,
          screenshot,
          debuggerSession?.target || null,
        );
      if (refreshReason) {
        visual.state.action = action;
        visual.state.warnings = [refreshReason, ...(visual.state.warnings || [])];
      }
      reportActionStatus(visual.state);
    } catch (error) {
      if (debuggerSession?.dialog) {
        await replyOpenDialog(tabId, screenshotState, debuggerSession.dialog);
        return;
      }
      throw new Error(`page-state capture: ${error?.message || error}`);
    }
    trace.step("cleanup");
    if (debuggerSession) {
      await closeInteractionDebugger(session, debuggerSession);
      debuggerSession = null;
    }
    lastInteractionScreenshots.set(session, {
      width: screenshot.width,
      height: screenshot.height,
      viewportWidth: visual.state.viewport.width,
      viewportHeight: visual.state.viewport.height,
      elements: visual.state.elements,
      targets: visual.clickTargets,
      screenshotData: screenshot.data,
      state: visual.state,
    });
    outcome = refreshReason ? "refreshed" : actionStatus.condition === "timed_out" ? "timeout" : "ok";
    reply({
      ok: true,
      data: {
        state: visual.state,
        screenshot_data: visual.screenshot_data,
        ...(args.trace_document === true ? { document_trace: await interactionDocumentTrace(tabId) } : {}),
      },
    });
  } catch (error) {
    if (debuggerSession && !debuggerSession.dialog) {
      trace.step("cleanup");
      await closeInteractionDebugger(session, debuggerSession);
    }
    if (openedBlank && !navigated && !debuggerSession?.dialog) {
      await tabs.discardBlank(session, tabId).catch((failure) => {
        console.warn("[browser-mcp-extension] abandoned tab cleanup failed", tabId, failure.message);
      });
    }
    reply({
      ok: false,
      error: `${action} failed during ${stage}: ${error?.message || error}`,
      ...(action === "click" ? { action_status: actionStatus } : {}),
    });
  } finally {
    trace.finish(tabId, outcome);
  }
}

/** Activate an owned tab inside its window and optionally bring that window to the foreground. */
async function focusManagedInteractionWindow(session, tab, force, focusWindow, budget) {
  const managedWindowId = tabs.windowId(session);
  if (managedWindowId == null || managedWindowId !== tab.windowId) return null;
  // A queued action may start after another session activated a different tab.
  const current = await budget.run("focus tab lookup", () => chrome.tabs.get(tab.id), 2000);
  budget.check();
  if (current.windowId !== managedWindowId) throw new Error("managed tab changed windows; reopen it");
  if (!current.active) {
    await budget.run("tab activation", () => chrome.tabs.update(tab.id, { active: true }), 2000);
  }
  let restore = null;
  if (force || focusWindow) {
    const previous = await budget.run("focused window lookup",
      () => chrome.windows.getLastFocused({ windowTypes: ["normal"] }), 2000);
    // Chrome can report this window as last focused while another application covers it.
    if (force || previous?.id !== managedWindowId) {
      await budget.run("window focus",
        () => chrome.windows.update(managedWindowId, { focused: true }), 2000);
      await new Promise((resolve) => setTimeout(resolve, force ? 150 : 80));
      if (previous?.id !== managedWindowId && (!force || previous?.focused)) restore = previous?.id;
    }
  }
  // Native focus changes cannot be canceled. Reject stale input even if an earlier update arrived late.
  if (!current.active || force || focusWindow) {
    const [live, focused] = await budget.run("verify input focus", () => Promise.all([
      chrome.tabs.get(tab.id),
      force || focusWindow ? chrome.windows.getLastFocused({ windowTypes: ["normal"] }) : null,
    ]), 2000);
    if (!live.active || live.windowId !== managedWindowId
      || ((force || focusWindow) && focused?.id !== managedWindowId)) {
      throw new Error("input focus changed while waiting; take a fresh snapshot");
    }
  }
  return restore;
}

/** Give cleanup its own short deadline even when the original request has expired. */
async function restoreInteractionWindowFocus(windowId) {
  if (windowId == null) return;
  await boundedChrome(chrome.windows.update(windowId, { focused: true }), 1000,
    "restore window focus").catch(() => {});
}

/** Resolve an element reference or screenshot coordinate to one CSS viewport point. */
function interactionClickPoint(args, screenshotState) {
  if (typeof args.element_id === "string") {
    if (!screenshotState || !Array.isArray(screenshotState.elements)) {
      throw new Error("element clicks require a fresh browser_snapshot");
    }
    const element = screenshotState.elements.find(
      (candidate) => candidate.element_id === args.element_id,
    );
    if (!element) {
      throw new Error(`element reference is stale: ${args.element_id}; take a new snapshot`);
    }
    if (element.disabled) throw new Error(`element is disabled: ${args.element_id}`);
    const x = Number(element.x) + Number(element.width) / 2;
    const y = Number(element.y) + Number(element.height) / 2;
    if (
      !Number.isFinite(x)
      || !Number.isFinite(y)
      || x < 0
      || y < 0
      || x >= screenshotState.viewportWidth
      || y >= screenshotState.viewportHeight
    ) {
      throw new Error(`element is outside the current screenshot: ${args.element_id}`);
    }
    return {
      x,
      y,
    };
  }
  const x = Number(args.x);
  const y = Number(args.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error("browser_click requires finite x and y coordinates");
  }
  const coordinateSpace = String(args.coordinate_space || "screenshot");
  if (!screenshotState) {
    throw new Error("click coordinates require a fresh browser_snapshot");
  }
  if (coordinateSpace === "viewport") return { x, y };
  if (coordinateSpace !== "screenshot") {
    throw new Error(`unsupported click coordinate space: ${coordinateSpace}`);
  }
  if (
    !screenshotState
    || screenshotState.width <= 0
    || screenshotState.height <= 0
    || screenshotState.viewportWidth <= 0
    || screenshotState.viewportHeight <= 0
  ) {
    throw new Error("screenshot coordinates require a fresh browser_snapshot");
  }
  if (x < 0 || y < 0 || x >= screenshotState.width || y >= screenshotState.height) {
    throw new Error(
      `click coordinate is outside screenshot ${screenshotState.width}x${screenshotState.height}`,
    );
  }
  const scaleX = screenshotState.width / screenshotState.viewportWidth;
  const scaleY = screenshotState.height / screenshotState.viewportHeight;
  const scaleDifference = Math.abs(scaleX - scaleY) / Math.max(scaleX, scaleY);
  if (!Number.isFinite(scaleDifference) || scaleDifference > 0.01) {
    throw new Error("screenshot and viewport coordinate systems are not aligned; take a new snapshot");
  }
  return {
    x: x / scaleX,
    y: y / scaleY,
  };
}

/** Return whether one failed action is safe to replace with a fresh visual snapshot. */
function isStaleInteractionReferenceError(error) {
  const message = String(error?.message || error).toLowerCase();
  return message.includes("require a fresh browser_snapshot")
    || message.includes("requires a fresh browser_snapshot")
    || message.includes("element reference is stale")
    || message.includes("element not found");
}

/** Return the explicit anchor or form destination associated with one interaction. */
async function interactionNavigationTarget(tabId, action, args, clickPoint = null) {
  if (action === "snapshot" && typeof args.url === "string") return args.url;
  const maySubmit = action === "click"
    || (action === "type" && args.submit === true)
    || (action === "press" && args.key === "Enter");
  if (!maySubmit) return null;
  const elementId = typeof args.element_id === "string" ? args.element_id : null;
  const x = clickPoint && Number.isFinite(clickPoint.x) ? Number(clickPoint.x) : null;
  const y = clickPoint && Number.isFinite(clickPoint.y) ? Number(clickPoint.y) : null;
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [elementId, x, y, action],
    func: (targetId, clickX, clickY, actionName) => {
      const escaped = targetId ? CSS.escape(targetId) : null;
      const element = escaped
        ? document.querySelector(`[data-browser-mcp-ref="${escaped}"]`)
        : Number.isFinite(clickX) && Number.isFinite(clickY)
          ? document.elementFromPoint(clickX, clickY)
          : null;
      if (!(element instanceof Element)) return null;
      const anchor = element.closest("a[href]");
      if (anchor instanceof HTMLAnchorElement && /^https?:/i.test(anchor.href)) return anchor.href;
      const submitsForm = actionName !== "click"
        || element instanceof HTMLButtonElement && element.type === "submit"
        || element instanceof HTMLInputElement && ["submit", "image"].includes(element.type);
      if (!submitsForm) return null;
      const form = element.closest("form");
      if (form instanceof HTMLFormElement && /^https?:/i.test(form.action)) return form.action;
      return null;
    },
  });
  return typeof result === "string" ? result : null;
}

/** Accept or dismiss the currently open Chrome-native dialog exactly once. */
async function executeNativeDialog(debuggerSession, args) {
  if (!debuggerSession?.dialog) return false;
  const action = String(args.action || "");
  if (!["accept", "dismiss"].includes(action)) {
    throw new Error(`unsupported native dialog action: ${action}`);
  }
  const parameters = { accept: action === "accept" };
  if (action === "accept" && typeof args.prompt_text === "string") {
    parameters.promptText = args.prompt_text;
  }
  await sendDebuggerCommand(
    debuggerSession.target,
    "Page.handleJavaScriptDialog",
    parameters,
  );
  debuggerSession.dialog = null;
  lastInteractionScreenshots.delete(debuggerSession.session);
  resetInteractionDialogSignal(debuggerSession);
  return true;
}

/** Return the last page surface plus metadata for one blocking browser-native dialog. */
function interactionDialogVisualState(tab, screenshotState, dialog) {
  if (!screenshotState?.screenshotData || !screenshotState?.state) {
    throw new Error(
      "Chrome-native dialog opened before a visual state was saved; use browser_dialog to handle it",
    );
  }
  const state = structuredClone(screenshotState.state);
  state.action = "dialog";
  state.url = String(tab.url || state.url || "");
  state.title = String(tab.title || state.title || "");
  state.elements = [];
  delete state.action_status;
  state.dialog = dialog;
  state.warnings = [
    "Chrome-native dialog blocks page input; use browser_dialog before another page action.",
    ...(state.warnings || []),
  ];
  return { state, screenshot_data: screenshotState.screenshotData };
}

/** Execute the requested action while the debugger guards navigation. Return true for a new load. */
async function executeInteractionAction(tabId, action, args, debuggerTarget, clickPoint, trace, recordClickInput, budget) {
  if (action === "snapshot") {
    if (args.url != null) {
      const url = String(args.url);
      if (!/^https?:\/\//i.test(url)) throw new Error("browser_snapshot requires an http(s) URL");
      const current = await budget.run("navigation tab lookup", () => chrome.tabs.get(tabId), 2000);
      budget.check();
      if (String(current.url || "") !== url) {
        trace.step("navigate");
        await chrome.tabs.update(tabId, { url });
        logBrowserTab("navigation_started", { tabId });
        return true;
      }
    }
    return false;
  }
  if (action === "click") {
    await executeTrustedClick(debuggerTarget, clickPoint, budget, recordClickInput);
    return;
  }
  if (action === "scroll") {
    await executeScroll(tabId, args, debuggerTarget);
    return;
  }
  if (action === "type") {
    try {
      await enterText(
        tabId,
        String(args.element_id || ""),
        typeof args.text === "string" ? args.text : "",
        args.clear !== false,
        debuggerTarget,
      );
    } catch (error) {
      throw new Error(`enter text: ${error?.message || error}`);
    }
    if (args.submit === true) {
      try {
        await executeTrustedPress(tabId, "Enter", String(args.element_id || ""), debuggerTarget);
      } catch (error) {
        throw new Error(`submit text: ${error?.message || error}`);
      }
    }
    return;
  }
  if (action === "press") {
    await executeTrustedPress(tabId, String(args.key || ""), args.element_id || null, debuggerTarget);
    return;
  }
  if (action === "upload") {
    const frames = await listInjectableInteractionFrames(debuggerTarget);
    await executeUpload(debuggerTarget, args, frames, budget);
    return;
  }
  if (action === "select") {
    await executeSelect(tabId, String(args.element_id || ""), String(args.value || ""));
  }
}

/** List the webpage frames an interaction script may enter, browser-owned ones excluded. */
async function listInjectableInteractionFrames(debuggerTarget) {
  if (!debuggerTarget) return [];
  const { frameTree } = await sendDebuggerCommand(
    debuggerTarget,
    "Page.getFrameTree",
    {},
  );
  return flattenInteractionFrameTree(frameTree).filter(interactionFrameIsInjectable);
}

/** Return whether one frame is a webpage rather than a browser or password-manager extension. */
function interactionFrameIsInjectable(frame) {
  const locations = [frame?.url, frame?.securityOrigin, frame?.unreachableUrl]
    .map((value) => String(value || ""));
  return !locations.some((location) => (
    /^(chrome-extension|moz-extension|safari-web-extension|chrome|devtools|edge|extension):/i
      .test(location)
  ));
}

/** Return whether Chrome rejected traversal because another extension owns one child frame. */
function isForeignExtensionFrameError(error) {
  const message = String(error?.message || error).toLowerCase();
  return message.includes("chrome-extension://") && message.includes("different extension");
}

/** Remove foreign-extension iframe containers while preserving every ordinary webpage frame. */
async function removeForeignExtensionFrames(tabId, budget) {
  const tab = await budget.run("frame tab lookup", () => chrome.tabs.get(tabId), 2000);
  budget.check();
  if (!/^https?:\/\//i.test(String(tab.url || ""))) return;
  await executeInteractionFrames(tabId, {
    world: "MAIN",
    func: () => {
      const roots = [document];
      for (let index = 0; index < roots.length; index += 1) {
        for (const element of roots[index].querySelectorAll("*")) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      let removed = 0;
      for (const root of roots) {
        for (const frame of root.querySelectorAll("iframe[src],frame[src]")) {
          const source = String(frame.getAttribute("src") || frame.src || "");
          if (!/^(chrome-extension|moz-extension|safari-web-extension):/i.test(source)) continue;
          frame.remove();
          removed += 1;
        }
      }
      return { removed };
    },
  }, true);
}

/** Execute one page function in each accessible frame without one foreign extension aborting all. */
async function executeInteractionFrames(tabId, injection, allFrames) {
  if (!allFrames) {
    return chrome.scripting.executeScript({
      ...injection,
      target: { tabId },
    });
  }
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const orderedFrames = [...(frames || [])].sort(
    (left, right) => Number(left.frameId !== 0) - Number(right.frameId !== 0),
  );
  const executions = [];
  for (const frame of orderedFrames) {
    if (!interactionFrameIsInjectable(frame)) continue;
    try {
      const frameExecutions = await chrome.scripting.executeScript({
        ...injection,
        target: { tabId, frameIds: [frame.frameId] },
      });
      executions.push(...frameExecutions);
    } catch (error) {
      if (frame.frameId === 0) throw error;
    }
  }
  return executions;
}

/** Flatten one CDP frame tree in top-frame-first order. */
function flattenInteractionFrameTree(frameTree) {
  const frames = [];
  const queue = frameTree ? [frameTree] : [];
  while (queue.length) {
    const current = queue.shift();
    if (current?.frame) frames.push(current.frame);
    if (Array.isArray(current?.childFrames)) queue.push(...current.childFrames);
  }
  return frames;
}

/** Resolve snapshot references in isolated contexts without piercing foreign extension frames. */
async function readInteractionBackendNodes(debuggerTarget) {
  const references = new Map();
  if (!debuggerTarget) return { references };
  const { frameTree } = await sendDebuggerCommand(debuggerTarget, "Page.getFrameTree", {});
  const expression = `(() => {
    const roots = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of roots[index].querySelectorAll("*")) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return roots.flatMap((root) => [
      ...root.querySelectorAll("[data-browser-mcp-ref]"),
    ]);
  })()`;
  for (const frame of flattenInteractionFrameTree(frameTree)) {
    if (!interactionFrameIsInjectable(frame)) continue;
    try {
      const world = await sendDebuggerCommand(debuggerTarget, "Page.createIsolatedWorld", {
        frameId: frame.id,
        worldName: "browser-mcp-interaction",
      });
      const evaluation = await sendDebuggerCommand(debuggerTarget, "Runtime.evaluate", {
        expression,
        contextId: world.executionContextId,
        returnByValue: false,
      });
      const arrayObjectId = evaluation?.result?.objectId;
      if (!arrayObjectId) continue;
      const properties = await sendDebuggerCommand(debuggerTarget, "Runtime.getProperties", {
        objectId: arrayObjectId,
        ownProperties: true,
      });
      for (const property of properties?.result || []) {
        const objectId = property?.value?.objectId;
        if (!objectId || !/^\d+$/.test(String(property.name || ""))) continue;
        const description = await sendDebuggerCommand(debuggerTarget, "DOM.describeNode", {
          objectId,
          depth: 0,
        });
        const node = description?.node;
        const attributes = Array.isArray(node?.attributes) ? node.attributes : [];
        const referenceIndex = attributes.indexOf("data-browser-mcp-ref");
        if (referenceIndex < 0 || node?.backendNodeId == null) continue;
        references.set(String(attributes[referenceIndex + 1]), {
          backendNodeId: node.backendNodeId,
          executionContextId: world.executionContextId,
          objectId,
        });
      }
    } catch {
      // Sandboxed and browser-owned frames are intentionally absent from the element map.
    }
  }
  return { references };
}

/** Return the viewport box CDP reports in main-frame CSS coordinates. */
async function interactionBackendBox(debuggerTarget, target) {
  const { model } = await sendDebuggerCommand(debuggerTarget, "DOM.getBoxModel", {
    objectId: target.objectId,
  });
  const quad = model?.border || model?.content;
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number);
  const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  if (![left, right, top, bottom].every(Number.isFinite)) return null;
  return { left, top, right, bottom };
}

/** Send one trusted Chrome mouse click to a point captured in the latest screenshot. */
async function executeTrustedClick(debuggerTarget, clickPoint, budget, recordClickInput) {
  if (!debuggerTarget) throw new Error("trusted click requires an attached Chrome debugger");
  if (!clickPoint || !Number.isFinite(clickPoint.x) || !Number.isFinite(clickPoint.y)) {
    throw new Error("trusted click requires a point from the latest screenshot");
  }
  budget.check();
  await dispatchTrustedPointerMove(debuggerTarget, clickPoint);
  const hoverNode = await readInteractionHoverNode(debuggerTarget, clickPoint);
  console.debug("[browser-mcp-extension] trusted visual click", {
    x: clickPoint.x,
    y: clickPoint.y,
    hoverBackendNodeId: hoverNode?.backendNodeId ?? null,
  });
  budget.check();
  await recordClickInput?.("unknown");
  await dispatchTrustedPointClick(debuggerTarget, clickPoint, budget);
  await recordClickInput?.("sent");
}

/** Read only the first topmost hover node at one screenshot-derived coordinate. */
async function readInteractionHoverNode(debuggerTarget, point) {
  // Mouse input uses viewport CSS pixels, but the DOM hit test uses document CSS pixels.
  // Read the live viewport origin after pointer movement so scroll offsets stay current.
  const { cssVisualViewport } = await sendDebuggerCommand(
    debuggerTarget, "Page.getLayoutMetrics", {},
  );
  if (!Number.isFinite(cssVisualViewport?.pageX) || !Number.isFinite(cssVisualViewport?.pageY)) {
    throw new Error("Chrome returned no CSS visual viewport origin for click hit testing");
  }
  const hit = await sendDebuggerCommand(debuggerTarget, "DOM.getNodeForLocation", {
    x: Math.round(cssVisualViewport.pageX + point.x),
    y: Math.round(cssVisualViewport.pageY + point.y),
    includeUserAgentShadowDOM: true,
  });
  const hitBackendNodeId = Number(hit?.backendNodeId);
  return Number.isInteger(hitBackendNodeId) && hitBackendNodeId > 0
    ? { backendNodeId: hitBackendNodeId }
    : null;
}

/** CDP definitions for the bounded key set agents may press. */
const TRUSTED_KEY_DEFINITIONS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", keyCode: 27 },
  Tab: { code: "Tab", keyCode: 9, text: "\t" },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  " ": { code: "Space", keyCode: 32, text: " " },
};

/** Focus one referenced element, in any frame, before a trusted key reaches the page. */
async function focusInteractionTarget(tabId, elementId) {
  const executions = await executeInteractionFrames(tabId, {
    world: "MAIN",
    args: [elementId],
    func: (targetId) => {
      const roots = [document];
      for (let index = 0; index < roots.length; index += 1) {
        for (const candidate of roots[index].querySelectorAll("*")) {
          if (candidate.shadowRoot) roots.push(candidate.shadowRoot);
        }
      }
      const escaped = CSS.escape(targetId);
      let element = null;
      for (const root of roots) {
        element = root.querySelector(`[data-browser-mcp-ref="${escaped}"]`);
        if (element) break;
      }
      if (!(element instanceof HTMLElement)) return { skipped: true };
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      element.focus();
      return { ok: true };
    },
  }, true);
  const result = executions.map((execution) => execution.result).find(
    (candidate) => candidate && !candidate.skipped,
  );
  if (!result || result.error) {
    throw new Error(
      result?.error || `element reference is stale: ${elementId}; take a new snapshot`,
    );
  }
}

/** Press one bounded key through Chrome's trusted input pipeline.
 *
 * Synthetic KeyboardEvents cannot move focus, submit a form or commit an edited
 * value: the browser ignores `isTrusted: false` for its own default actions, so a
 * framework-controlled field keeps the value the page last rendered. Dispatching
 * through CDP makes Tab a real Tab, which is what fires `change` on blur.
 */
async function executeTrustedPress(tabId, key, elementId, debuggerTarget) {
  const definition = TRUSTED_KEY_DEFINITIONS[key];
  if (!definition) throw new Error(`unsupported browser key: ${key}`);
  if (!debuggerTarget) throw new Error("trusted key input requires an attached Chrome debugger");
  if (elementId) await focusInteractionTarget(tabId, elementId);
  const shared = {
    key,
    code: definition.code,
    windowsVirtualKeyCode: definition.keyCode,
    nativeVirtualKeyCode: definition.keyCode,
  };
  await sendDebuggerCommand(debuggerTarget, "Input.dispatchKeyEvent", {
    type: definition.text ? "keyDown" : "rawKeyDown",
    ...shared,
    ...(definition.text ? { text: definition.text, unmodifiedText: definition.text } : {}),
  });
  await sendDebuggerCommand(debuggerTarget, "Input.dispatchKeyEvent", {
    type: "keyUp",
    ...shared,
  });
}

/** Bring one referenced element into view, scrolling whichever container holds it. */
async function scrollReferencedElementIntoView(tabId, elementId) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [elementId],
    func: (targetId) => {
      const escaped = CSS.escape(targetId);
      const element = document.querySelector(`[data-browser-mcp-ref="${escaped}"]`);
      if (!element) {
        return { error: `element reference is stale: ${targetId}; take a new snapshot` };
      }
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return { ok: true };
    },
  });
  if (!result || result.error) throw new Error(result?.error || "scroll failed");
}

/** Resolve the viewport point whose scroll container should receive the wheel. */
async function resolveScrollPoint(tabId, args) {
  const requestedX = Number(args.x);
  const requestedY = Number(args.y);
  if (Number.isFinite(requestedX) && Number.isFinite(requestedY)) {
    return { x: requestedX, y: requestedY };
  }
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({
      x: Math.round(Math.max(1, innerWidth) / 2),
      y: Math.round(Math.max(1, innerHeight) / 2),
    }),
  });
  return result && Number.isFinite(result.x) ? result : { x: 1, y: 1 };
}

/** Scroll the container under one point, or bring a referenced element into view.
 *
 * `window.scrollBy` only ever moves the document, so any page that scrolls inside
 * an element -- an editor canvas, a settings panel, a virtualized list -- stayed
 * frozen. A CDP wheel event is delivered at a point, so Chrome routes it to the
 * scroll container actually under that point, exactly like a real wheel.
 */
async function executeScroll(tabId, args, debuggerTarget) {
  if (args.element_id) {
    await scrollReferencedElementIntoView(tabId, String(args.element_id));
    return;
  }
  if (!debuggerTarget) throw new Error("trusted scrolling requires an attached Chrome debugger");
  const amount = Number(args.amount) || 600;
  const deltas = {
    up: [0, -amount],
    down: [0, amount],
    left: [-amount, 0],
    right: [amount, 0],
  };
  const [deltaX, deltaY] = deltas[String(args.direction || "down")] || deltas.down;
  const point = await resolveScrollPoint(tabId, args);
  await dispatchTrustedPointerMove(debuggerTarget, point);
  await sendDebuggerCommand(debuggerTarget, "Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: point.x,
    y: point.y,
    deltaX,
    deltaY,
    button: "none",
    buttons: 0,
  });
}

/** Enter text through Chrome's trusted input pipeline after selecting the live editor range. */
async function enterText(tabId, elementId, text, clear, debuggerTarget) {
  if (!debuggerTarget) throw new Error("trusted text input requires an attached Chrome debugger");
  const executions = await executeInteractionFrames(tabId, {
    world: "MAIN",
    args: [elementId, clear],
    func: (targetId, shouldClear) => {
      const roots = [document];
      for (let index = 0; index < roots.length; index += 1) {
        for (const candidate of roots[index].querySelectorAll("*")) {
          if (candidate.shadowRoot) roots.push(candidate.shadowRoot);
        }
      }
      const escaped = CSS.escape(targetId);
      let element = null;
      for (const root of roots) {
        element = root.querySelector(`[data-browser-mcp-ref="${escaped}"]`);
        if (element) break;
      }
      if (!(element instanceof HTMLElement)) return { skipped: true };
      const editable = element instanceof HTMLInputElement
        || element instanceof HTMLTextAreaElement
        || element.isContentEditable;
      if (!editable) return { error: `element is not editable: ${targetId}` };
      if (element instanceof HTMLInputElement && element.disabled) {
        return { error: `element is disabled: ${targetId}` };
      }
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      element.focus();
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        if (shouldClear) {
          element.select();
        } else {
          try {
            element.setSelectionRange(element.value.length, element.value.length);
          } catch {
            // Email, number and other textual controls can reject setSelectionRange.
          }
        }
      } else {
        const selection = getSelection();
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(!shouldClear);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      return { ok: true };
    },
  }, true);
  const result = executions.map((execution) => execution.result).find(
    (candidate) => candidate && !candidate.skipped,
  );
  if (!result || result.error) throw new Error(result?.error || "text target unavailable");
  try {
    await sendDebuggerCommand(debuggerTarget, "Input.insertText", { text });
  } catch (error) {
    if (!String(error?.message || error).toLowerCase().includes("method")) throw error;
    await sendDebuggerCommand(debuggerTarget, "Input.dispatchKeyEvent", {
      type: "char",
      text,
      unmodifiedText: text,
    });
  }
}

/** Select a native option by exact value first, then by visible label. */
async function executeSelect(tabId, elementId, requestedValue) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [elementId, requestedValue],
    func: (targetId, desired) => {
      const escaped = CSS.escape(targetId);
      const element = document.querySelector(`[data-browser-mcp-ref="${escaped}"]`);
      if (!(element instanceof HTMLSelectElement)) {
        return { error: `element is not a select: ${targetId}` };
      }
      const option = [...element.options].find(
        (candidate) => candidate.value === desired || candidate.text.trim() === desired,
      );
      if (!option) return { error: `select option not found: ${desired}` };
      element.value = option.value;
      element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return { ok: true };
    },
  });
  if (!result || result.error) throw new Error(result?.error || "select failed");
}

/** Wait for top-level navigation when present, then allow bounded SPA rendering time. */
async function settleInteractionTab(tabId, waitMs, budget, navigating, signal = null) {
  const loadMs = budget.remaining(navigating ? PAGE_LOAD_TIMEOUT_MS : 4000, 1000);
  if (!loadMs) return;
  try {
    await waitForTabComplete(tabId, loadMs, signal);
  } catch (error) {
    if (!String(error?.message || error).includes("tab load timeout")) throw error;
  }
  waitMs = budget.remaining(waitMs, 1000);
  if (waitMs > 0 && !signal?.aborted) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}

/** Settle page rendering unless a Chrome-native dialog starts blocking the tab. */
async function settleInteractionTabOrDialog(tabId, waitMs, debuggerSession, budget, navigating) {
  if (debuggerSession?.dialog) return "dialog";
  if (!debuggerSession?.dialogOpened) {
    await settleInteractionTab(tabId, waitMs, budget, navigating, budget.signal);
    return "settled";
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  budget.signal?.addEventListener("abort", cancel, { once: true });
  try {
    budget.check();
    return await Promise.race([
      settleInteractionTab(tabId, waitMs, budget, navigating, controller.signal).then(() => "settled"),
      debuggerSession.dialogOpened,
    ]);
  } finally {
    controller.abort();
    budget.signal?.removeEventListener("abort", cancel);
  }
}

/** Clamp agent-controlled rendering waits to the documented interaction limit. */
function boundedWait(value, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(30000, Number(value)));
}

/** Capture the page surface that shares coordinates with trusted CDP mouse input. */
async function captureInteractionScreenshot(debuggerTarget, timeout = 15_000) {
  if (timeout <= 0) throw new Error("screenshot deadline expired");
  return boundedChrome(capturePageSurface(debuggerTarget), timeout, "screenshot capture");
}

/** Decode the captured surface without issuing additional debugger commands. */
async function capturePageSurface(debuggerTarget) {
  if (!debuggerTarget) throw new Error("page-surface screenshot requires an attached Chrome debugger");
  const captured = await sendDebuggerCommand(debuggerTarget, "Page.captureScreenshot", {
    format: "jpeg",
    quality: 80,
    fromSurface: true,
    captureBeyondViewport: false,
  });
  const screenshotData = String(captured?.data || "");
  if (!screenshotData) throw new Error("Chrome returned no screenshot data");
  const dataUrl = `data:image/jpeg;base64,${screenshotData}`;
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const width = bitmap.width;
  const height = bitmap.height;
  bitmap.close();
  if (width <= 0 || height <= 0) throw new Error("Chrome returned an invalid screenshot size");
  return { data: screenshotData, width, height };
}

/** Return a screenshot-only click result using layout metrics without page DOM traversal. */
async function captureVisualClickState(tabId, screenshot, debuggerTarget, budget) {
  if (!debuggerTarget) throw new Error("visual click capture requires an attached Chrome debugger");
  const [tab, metrics] = await Promise.all([
    budget.run("click tab lookup", () => chrome.tabs.get(tabId), 2000),
    sendDebuggerCommand(debuggerTarget, "Page.getLayoutMetrics", {}),
  ]);
  const viewport = metrics?.cssVisualViewport || metrics?.visualViewport || {};
  const content = metrics?.cssContentSize || metrics?.contentSize || {};
  const cssWidth = Math.max(1, Number(viewport.clientWidth) || screenshot.width);
  const cssHeight = Math.max(1, Number(viewport.clientHeight) || screenshot.height);
  const width = Math.round(cssWidth);
  const height = Math.round(cssHeight);
  return {
    state: {
      action: "click",
      url: String(tab.url || ""),
      title: String(tab.title || ""),
      screenshot_mime_type: "image/jpeg",
      viewport: {
        width,
        height,
        screenshot_width: screenshot.width,
        screenshot_height: screenshot.height,
        device_scale_factor: Math.max(0.1, screenshot.width / cssWidth),
        scroll_x: Math.max(0, Math.round(Number(viewport.pageX) || 0)),
        scroll_y: Math.max(0, Math.round(Number(viewport.pageY) || 0)),
        document_width: Math.max(width, Math.round(Number(content.width) || width)),
        document_height: Math.max(height, Math.round(Number(content.height) || height)),
      },
      elements: [],
      visible_text: "",
      warnings: ["Visual click result omits DOM metadata; take a new snapshot before a semantic action."],
    },
    screenshot_data: screenshot.data,
    clickTargets: {},
  };
}

/** Extract a fresh, frame-aware element map after the screenshot has completed. */
async function captureInteractionState(tabId, action, screenshot, debuggerTarget) {
  let executions;
  try {
    executions = await executeInteractionFrames(tabId, {
      world: "MAIN",
      args: [INTERACTION_ELEMENT_LIMIT, INTERACTION_TEXT_LIMIT],
      func: (elementLimit, textLimit) => {
      const referenceAttribute = "data-browser-mcp-ref";
      const referencePrefix = crypto.randomUUID().slice(0, 8);
      const roots = [document];
      for (let index = 0; index < roots.length; index += 1) {
        for (const element of roots[index].querySelectorAll("*")) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      for (const root of roots) {
        for (const previous of root.querySelectorAll(`[${referenceAttribute}]`)) {
          previous.removeAttribute(referenceAttribute);
        }
      }
      const selectors = [
        "a[href]", "button", "input:not([type='hidden'])", "textarea", "select", "summary",
        "[contenteditable='true']", "[role='button']", "[role='link']", "[role='checkbox']",
        "[role='radio']", "[role='tab']", "[role='menuitem']", "[role='option']",
        "[role='switch']", "[onclick]",
      ].join(",");
      const visible = (element, rect) => {
        const style = getComputedStyle(element);
        return rect.width > 2 && rect.height > 2
          && style.visibility !== "hidden" && style.display !== "none"
          && Number(style.opacity || "1") > 0
          && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
      };
      const implicitRole = (element) => {
        if (element instanceof HTMLAnchorElement) return "link";
        if (element instanceof HTMLButtonElement) return "button";
        if (element instanceof HTMLSelectElement) return "combobox";
        if (element instanceof HTMLTextAreaElement) return "textbox";
        if (element instanceof HTMLInputElement) {
          if (["checkbox", "radio", "button", "submit", "reset"].includes(element.type)) {
            return element.type === "submit" || element.type === "reset" ? "button" : element.type;
          }
          return "textbox";
        }
        return element.isContentEditable ? "textbox" : element.tagName.toLowerCase();
      };
      const accessibleName = (element) => {
        const labelledBy = element.getAttribute("aria-labelledby");
        const nameRoot = element.getRootNode();
        const labelled = labelledBy
          ? labelledBy.split(/\s+/).map(
            (id) => nameRoot.getElementById?.(id)?.innerText || document.getElementById(id)?.innerText || "",
          ).join(" ")
          : "";
        const label = element instanceof HTMLElement && "labels" in element
          ? [...(element.labels || [])].map((item) => item.innerText || "").join(" ")
          : "";
        const valueLabel = element instanceof HTMLInputElement
          && ["button", "submit", "reset"].includes(element.type) ? element.value : "";
        return String(
          element.getAttribute("aria-label") || labelled || label
          || element.getAttribute("placeholder") || element.getAttribute("alt")
          || element.getAttribute("title") || valueLabel || element.innerText || "",
        ).replace(/\s+/g, " ").trim().slice(0, 240);
      };
      const candidates = roots.flatMap((root) => [...root.querySelectorAll(selectors)]);
      const elements = [];
      for (const element of candidates) {
        if (elements.length >= elementLimit) break;
        const rect = element.getBoundingClientRect();
        if (!visible(element, rect)) continue;
        const elementId = `${referencePrefix}-e${elements.length + 1}`;
        element.setAttribute(referenceAttribute, elementId);
        const href = element instanceof HTMLAnchorElement && /^https?:/i.test(element.href)
          ? element.href : null;
        const checkable = element instanceof HTMLInputElement
          && (element.type === "checkbox" || element.type === "radio");
        const selectable = element instanceof HTMLOptionElement;
        const value = element instanceof HTMLInputElement && element.type !== "password"
          ? element.value
          : element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
            ? element.value
            : element.isContentEditable ? (element.innerText || "").slice(0, 1000) : null;
        elements.push({
          element_id: elementId,
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") || implicitRole(element),
          name: accessibleName(element),
          input_type: element instanceof HTMLInputElement ? element.type : null,
          value,
          href,
          disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
          checked: checkable ? element.checked : null,
          selected: selectable ? element.selected : null,
          x: Math.round(rect.left * 10) / 10,
          y: Math.round(rect.top * 10) / 10,
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        });
      }
      const allVisibleCount = candidates.reduce((count, element) => {
        const rect = element.getBoundingClientRect();
        return count + (visible(element, rect) ? 1 : 0);
      }, 0);
      const warnings = allVisibleCount > elementLimit
        ? [`Visible element list limited to ${elementLimit} of ${allVisibleCount}; scroll to inspect more.`]
        : [];
      return {
        url: location.href,
        title: document.title || "",
        viewport: {
          width: Math.max(1, Math.round(innerWidth)),
          height: Math.max(1, Math.round(innerHeight)),
          device_scale_factor: Math.max(0.1, devicePixelRatio || 1),
          scroll_x: Math.max(0, Math.round(scrollX)),
          scroll_y: Math.max(0, Math.round(scrollY)),
          document_width: Math.max(1, Math.round(document.documentElement?.scrollWidth || innerWidth)),
          document_height: Math.max(1, Math.round(document.documentElement?.scrollHeight || innerHeight)),
        },
        elements,
        visible_text: String(document.body?.innerText || "").slice(0, textLimit),
        warnings,
      };
      },
    }, true);
  } catch (error) {
    const tab = await boundedChrome(chrome.tabs.get(tabId), 2000, "failed capture lookup").catch(() => null);
    throw new Error(
      `page-state script failed at ${String(tab?.url || "closed")}: ${error?.message || error}`,
    );
  }
  const mainExecution = executions.find((execution) => execution.frameId === 0) || executions[0];
  const page = mainExecution?.result;
  if (!page || typeof page.url !== "string") throw new Error("page snapshot script returned no data");
  if (!debuggerTarget) throw new Error("page snapshot requires an attached Chrome debugger");

  let backendNodes;
  let skippedForeignExtensionFrames = false;
  try {
    backendNodes = await readInteractionBackendNodes(debuggerTarget);
  } catch (error) {
    if (!isForeignExtensionFrameError(error)) throw error;
    backendNodes = { references: new Map() };
    skippedForeignExtensionFrames = true;
  }
  const resolvedElements = [];
  const clickTargets = {};
  let unresolvedCount = 0;
  const orderedExecutions = [
    mainExecution,
    ...executions.filter((execution) => execution !== mainExecution),
  ];
  for (const execution of orderedExecutions) {
    if (skippedForeignExtensionFrames && execution !== mainExecution) continue;
    for (const element of execution?.result?.elements || []) {
      if (resolvedElements.length >= INTERACTION_ELEMENT_LIMIT) break;
      if (skippedForeignExtensionFrames) {
        resolvedElements.push(element);
        continue;
      }
      const target = backendNodes.references.get(String(element.element_id));
      if (!target) {
        unresolvedCount += 1;
        continue;
      }
      let box = null;
      try {
        box = await interactionBackendBox(debuggerTarget, target);
      } catch {
        unresolvedCount += 1;
        continue;
      }
      if (
        !box
        || box.right <= 0
        || box.bottom <= 0
        || box.left >= page.viewport.width
        || box.top >= page.viewport.height
      ) continue;
      resolvedElements.push({
        ...element,
        x: Math.round(box.left * 10) / 10,
        y: Math.round(box.top * 10) / 10,
        width: Math.round((box.right - box.left) * 10) / 10,
        height: Math.round((box.bottom - box.top) * 10) / 10,
      });
      clickTargets[element.element_id] = target.backendNodeId;
    }
    if (resolvedElements.length >= INTERACTION_ELEMENT_LIMIT) break;
  }

  const frameText = orderedExecutions
    .map((execution) => String(execution?.result?.visible_text || ""))
    .filter(Boolean)
    .join("\n")
    .slice(0, INTERACTION_TEXT_LIMIT);
  const frameWarnings = orderedExecutions.flatMap(
    (execution) => execution?.result?.warnings || [],
  );
  if (skippedForeignExtensionFrames) {
    frameWarnings.push(
      "Child frames were skipped because a browser extension owns an inaccessible frame.",
    );
  }
  if (unresolvedCount > 0) {
    frameWarnings.push(
      `${unresolvedCount} frame or shadow-root elements could not be mapped to the screenshot.`,
    );
  }
  if (resolvedElements.length >= INTERACTION_ELEMENT_LIMIT) {
    frameWarnings.push(`Visible element list limited to ${INTERACTION_ELEMENT_LIMIT} across all frames.`);
  }
  page.elements = resolvedElements;
  page.visible_text = frameText;
  page.warnings = [...new Set(frameWarnings)];
  page.viewport.screenshot_width = screenshot.width;
  page.viewport.screenshot_height = screenshot.height;
  return {
    state: {
      action,
      ...page,
      screenshot_mime_type: "image/jpeg",
    },
    screenshot_data: screenshot.data,
    clickTargets,
  };
}

/** Dispatch one Zhihu read adapter without exposing arbitrary page-context fetches. */
async function dispatchZhihuFetch(state, message) {
  const reply = (payload) =>
    sendJson(state, { type: "zhihu.fetch.result", id: message.id, ...payload });
  if (message.action === "search") {
    await runZhihuSearch(state, message.args || {}, reply);
  } else if (message.action === "invitations") {
    await runZhihuInvitations(state, message.args || {}, reply);
  } else {
    reply({ ok: false, error: `unsupported zhihu action: ${message.action}` });
  }
}

/** Execute Zhihu search_v3 inside an authenticated www.zhihu.com tab. */
async function runZhihuSearch(state, args, reply) {
  const keyword = String(args.keyword || "").trim();
  if (!keyword) {
    reply({ ok: false, error: "zhihu search keyword is required" });
    return;
  }
  const searchType = String(args.type || "general");
  const offset = Math.max(0, Number(args.offset) || 0);
  const endpoint = new URL("https://www.zhihu.com/api/v4/search_v3");
  endpoint.searchParams.set("t", searchType);
  endpoint.searchParams.set("q", keyword);
  endpoint.searchParams.set("correction", "1");
  endpoint.searchParams.set("offset", String(offset));
  endpoint.searchParams.set("limit", "20");
  const approval = await requestUrlApproval(state, endpoint.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `request blocked: ${approval.error || "URL policy"}` });
    return;
  }

  let tabId = null;
  try {
    const tab = await openBackgroundTab({ url: "https://www.zhihu.com/" }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create a Zhihu search tab");
    await waitForSiteTab(tabId, state.budget);
    const [{ result } = {}] = await state.budget.run("page script", () => chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [endpoint.toString(), ZHIHU_FETCH_ATTEMPTS, ZHIHU_RETRY_BACKOFF_MS],
      func: zhihuApiFetch,
    }));
    if (!result || result.error) {
      throw new Error(result?.error || "Zhihu search script returned no data");
    }
    if (Number(result.attempts) > 1) {
      console.debug("[browser-mcp-extension] zhihu search recovered by retry", {
        attempts: result.attempts,
      });
    }
    reply({ ok: true, data: result.data });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    await closeBackgroundTab(tabId);
  }
}

/** Read paged answer invitations through Zhihu's current authenticated notification API. */
async function runZhihuInvitations(state, args, reply) {
  const startTimestamp = Math.max(0, Number(args.startTimestamp) || 0);
  const maxPages = Math.max(1, Math.min(10, Number(args.maxPages) || 5));
  const endpoint = new URL("https://www.zhihu.com/api/v4/notifications/v2/recent");
  endpoint.searchParams.set("entry_name", "invite");
  endpoint.searchParams.set("limit", "20");
  const approval = await requestUrlApproval(state, endpoint.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `request blocked: ${approval.error || "URL policy"}` });
    return;
  }

  let tabId = null;
  try {
    const tab = await openBackgroundTab({ url: "https://www.zhihu.com/" }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create a Zhihu invitations tab");
    await waitForSiteTab(tabId, state.budget);
    // One injected fetch per page, so every page gets its own retry budget rather than the
    // whole walk dying on a single transient rejection.
    const initialUrl = endpoint.toString();
    const pages = [];
    let currentUrl = initialUrl;
    let complete = false;
    let nextOffset = null;
    for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
      const [{ result } = {}] = await state.budget.run("page script", () => chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        args: [currentUrl, ZHIHU_FETCH_ATTEMPTS, ZHIHU_RETRY_BACKOFF_MS],
        func: zhihuApiFetch,
      }));
      if (!result || result.error) {
        throw new Error(result?.error || "Zhihu invitations script returned no data");
      }
      if (Number(result.attempts) > 1) {
        console.debug("[browser-mcp-extension] zhihu invitations page recovered by retry", {
          page: pageNumber,
          attempts: result.attempts,
        });
      }
      pages.push(result.data);
      const step = nextInvitationsPage(result.data, initialUrl, startTimestamp);
      if (step.done) {
        complete = step.complete;
        break;
      }
      nextOffset = step.offset;
      currentUrl = step.url;
    }
    reply({ ok: true, data: { pages, complete, next_offset: nextOffset } });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    await closeBackgroundTab(tabId);
  }
}

/** Move Chrome's trusted mouse pointer to one CSS viewport point. */
async function dispatchTrustedPointerMove(debugTarget, point) {
  const position = { x: Number(point.x), y: Number(point.y) };
  await sendDebuggerCommand(debugTarget, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    button: "none",
    buttons: 0,
    ...position,
  });
}

/** Press and release once after the caller has hovered and validated the target. */
async function dispatchTrustedPointClick(debugTarget, point, budget) {
  const position = { x: Number(point.x), y: Number(point.y) };
  // A hover or receipt write may have outlived the request. Once pressed, always attempt release.
  budget.check();
  await sendDebuggerCommand(debugTarget, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    buttons: 1,
    clickCount: 1,
    ...position,
  });
  await sendDebuggerCommand(debugTarget, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    buttons: 0,
    clickCount: 1,
    ...position,
  });
}

/** Read one site control in the page's MAIN world and retain its marker diagnostics. */
async function readEngagementControl(tabId, reader, action, extraArgs = []) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [action, ...extraArgs],
    func: reader,
  });
  return result || { error: "engagement control script returned no data" };
}

/** Wait until hydration exposes the same valid engagement state twice in succession. */
async function waitForStableEngagementControl(read, action, platform, budget) {
  let previous = null;
  let last = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    last = await read();
    if (!last.error && previous && previous.active === last.active
      && previous.stateMarker === last.stateMarker) return last;
    previous = last.error ? null : last;
    await budget.delay(400);
  }
  throw new Error(last?.error || `${platform} ${action} control did not stabilize`);
}

/** Poll only for verification after one click; never resend a mutation. */
async function waitForEngagementState(read, action, expected, platform, budget) {
  let last = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    last = await read();
    if (!last.error && last.active === expected) return last;
    await budget.delay(500);
  }
  const marker = last?.stateMarker || last?.error || "unknown";
  throw new Error(
    `${platform} ${action} click was sent once but final state was not verified (${marker}); `
      + "the click was not retried",
  );
}

/** Dispatch one Xiaohongshu read adapter without exposing generic page mutation. */
async function dispatchXhsFetch(state, message) {
  const reply = (payload) =>
    sendJson(state, { type: "xhs.fetch.result", id: message.id, ...payload });
  if (message.action === "search") {
    await runXhsSearch(state, message.args || {}, reply);
  } else if (message.action === "note") {
    await runXhsNote(state, message.args || {}, reply);
  } else if (message.action === "comments") {
    await collectComments(xhsComments, state, message.args || {}, reply, {
      approve: requestUrlApproval, capture: captureInteractionScreenshot,
    });
  } else if (message.action === "user_notes") {
    await runXhsUserNotes(state, message.args || {}, reply);
  } else {
    reply({ ok: false, error: `unsupported xhs action: ${message.action}` });
  }
}

/** Return one visible XHS note-level engagement control and its semantic icon state. */
function readXhsEngagementControl(action, noteId, moveIntoView) {
  if (!["xiaohongshu.com", "www.xiaohongshu.com"].includes(location.hostname)
    || location.pathname.replace(/\/$/, "") !== `/explore/${noteId}`) {
    return { error: "XHS engagement page changed" };
  }
  const contract = action === "like"
    ? { selector: ".like-wrapper", inactive: "#like", active: "#liked" }
    : action === "collect"
      ? { selector: ".collect-wrapper", inactive: "#collect", active: "#collected" }
      : null;
  if (!contract) return { error: `unsupported XHS engagement action: ${action}` };
  const candidates = Array.from(document.querySelectorAll(
    `.interact-container .buttons.engage-bar-style ${contract.selector}`,
  )).filter((element) => {
    if (!(element instanceof HTMLElement) || element.offsetParent === null) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  const control = candidates.at(-1);
  if (!(control instanceof HTMLElement)) {
    return { error: `XHS note-level ${action} control was not found` };
  }
  if (moveIntoView) {
    control.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }
  const iconUse = control.querySelector("svg use");
  const marker = iconUse?.getAttribute("href") || iconUse?.getAttribute("xlink:href") || "";
  if (marker !== contract.inactive && marker !== contract.active) {
    return { error: `XHS ${action} control exposed an unknown state marker: ${marker || "empty"}` };
  }
  const rect = control.getBoundingClientRect();
  return {
    action,
    active: marker === contract.active,
    stateMarker: marker,
    point: {
      x: Math.max(1, Math.min(innerWidth - 1, Math.round(rect.left + rect.width / 2))),
      y: Math.max(1, Math.min(innerHeight - 1, Math.round(rect.top + rect.height / 2))),
    },
  };
}

/** Dispatch one allowlisted XHS account mutation through a dedicated namespace. */
async function dispatchXhsMutation(state, message) {
  const reply = (payload) =>
    sendJson(state, { type: "xhs.mutate.result", id: message.id, ...payload });
  if (message.action !== "like" && message.action !== "collect") {
    reply({ ok: false, error: `unsupported xhs mutation: ${message.action}` });
    return;
  }
  // A stable internal session lets a legacy retry observe an unresolved action in its original tab.
  let name = message.args?.session;
  if (!name) {
    const key = JSON.stringify([message.args?.noteId, message.action, message.args?.enabled !== false]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const suffix = Array.from(new Uint8Array(digest).slice(0, 16), (byte) =>
      byte.toString(16).padStart(2, "0")).join("");
    name = `xhs-${suffix}`;
  }
  await scheduleBrowserSessionTask(state, name, (queuedAt) =>
    runXhsMutation(state, name, message, reply, queuedAt));
}

/** Set one XHS engagement control to its requested state with at most one trusted click. */
async function runXhsMutation(state, name, message, reply, queuedAt) {
  const action = message.action;
  const args = message.args || {};
  const noteId = String(args.noteId || "").trim();
  if (!noteId) {
    reply({ ok: false, error: "xhs noteId is required" });
    return;
  }
  const enabled = args.enabled !== false;
  const target = xhsNoteUrl(noteId, args);
  const temporary = !args.session;
  const session = `${state.port}:${name}`;
  const trace = startBrowserOperation(state, message, `xhs_${action}`, name, queuedAt);
  const actionStatus = { input: "not_sent", condition: "not_checked", replayed: false };
  let created = false;
  let verified = false;
  let debuggerSession = null;
  let tabId = null;
  try {
    trace.step("resolve_tab");
    state.budget.check();
    const targetUrl = target.toString();
    const approval = await requestUrlApproval(
      state, targetUrl, state.budget.remaining(URL_CHECK_TIMEOUT_MS),
    );
    if (!approval.allowed) throw new Error(approval.error || "XHS note URL blocked");

    const { tab, created: opened } = await interactionTab(
      state, name, temporary ? "resume" : "read", temporary ? targetUrl : null, null, message,
    );
    created = opened;
    tabId = tab.id;
    debuggerSession = await interactionDebuggerSession(state, session, tabId, state.budget.deadline);
    if (debuggerSession.dialog) throw new Error("close the native dialog before observing XHS");
    if (created) {
      trace.step("navigate");
      state.budget.check();
      await chrome.tabs.update(tabId, { url: targetUrl });
      logBrowserTab("navigation_started", { tabId, session });
      await waitForSiteTab(tabId, state.budget);
    }
    const { url } = await state.budget.run("site tab lookup", () => chrome.tabs.get(tabId), 2000);
    if (!url || xhsNoteId(url) !== noteId) throw new Error("open the requested XHS note in this session first");
    const pageApproval = await requestUrlApproval(
      state, url, state.budget.remaining(URL_CHECK_TIMEOUT_MS),
    );
    if (!pageApproval.allowed) throw new Error(pageApproval.error || "current XHS page blocked");

    // Keep an unresolved desired-state click in the same tab from being sent a second time.
    const receipt = await clickReceipt(tabId, { element_id: noteId }, {
      kind: "selector_visible", value: `xhs:${action}:${enabled}`,
    });
    if (receipt.previous) {
      actionStatus.input = receipt.previous.input;
      actionStatus.replayed = true;
    }
    let current = null;
    let previous = null;
    trace.step("wait");
    const ready = await observePage(async () => {
      const result = await readEngagementControl(tabId, readXhsEngagementControl, action, [noteId, false]);
      const stable = !result.error && previous?.stateMarker === result.stateMarker;
      previous = result.error ? null : result;
      if (stable) current = result;
      return stable;
    }, state.budget.remaining(5000), debuggerSession);
    if (ready !== "matched") throw new Error("XHS engagement control did not stabilize");

    let changed = false;
    if (current.active === enabled) {
      actionStatus.condition = actionStatus.replayed ? "matched" : "already_matched";
    } else {
      if (!actionStatus.replayed) {
        trace.step("input_queue");
        await scheduler.input(async () => {
          trace.step("action");
          state.budget.check();
          const restore = await focusManagedInteractionWindow(session, tab, false, true, state.budget);
          try {
            const live = await readEngagementControl(
              tabId, readXhsEngagementControl, action, [noteId, true],
            );
            if (live.error) throw new Error(live.error);
            if (live.active === enabled) return;
            state.budget.check();
            await executeTrustedClick(debuggerSession.target, live.point, state.budget, async (input) => {
              if (input === "sent") actionStatus.input = input;
              await receipt.record(input);
              actionStatus.input = input;
            });
            changed = true;
          } finally {
            await restoreInteractionWindowFocus(restore);
          }
        }, state.budget);
      }
      trace.step("confirm");
      const observed = await observePage(async () => {
        const result = await readEngagementControl(tabId, readXhsEngagementControl, action, [noteId, false]);
        return !result.error && result.active === enabled;
      }, state.budget.remaining(6000), debuggerSession);
      actionStatus.condition = observed === "matched" && actionStatus.input === "not_sent"
        ? "already_matched" : observed;
      if (observed !== "matched") {
        throw new Error("XHS state was not confirmed; observe the current note before retrying");
      }
    }
    await receipt.clear();
    verified = true;
    reply({ ok: true, data: {
      platform: "xhs", post_id: noteId, action, requested_state: enabled,
      active: enabled, changed, url, action_status: actionStatus,
    } });
  } catch (error) {
    const guidance = actionStatus.input !== "not_sent"
      ? `; observe with browser_snapshot(session="${name}") before further input` : "";
    const status = `input=${actionStatus.input}, condition=${actionStatus.condition}`;
    reply({
      ok: false, error: `${error?.message || error} (${status})${guidance}`, action_status: actionStatus,
    });
  } finally {
    trace.step("cleanup");
    if (debuggerSession && !debuggerSession.dialog) await closeInteractionDebugger(session, debuggerSession);
    if (temporary && tabId != null && (verified || (created && actionStatus.input === "not_sent"))) {
      await tabs.close(session, { reason: "site_action_finished" });
    }
    trace.finish(tabId, verified ? "ok" : "error");
  }
}

/** Navigate the real XHS search UI and capture its own signed search response. */
async function runXhsSearch(state, args, reply) {
  const keyword = String(args.keyword || "").trim();
  if (!keyword) {
    reply({ ok: false, error: "xhs search keyword is required" });
    return;
  }
  const page = Math.max(1, Number(args.page) || 1);
  const sort = String(args.sort || "general");
  const url = new URL("https://www.xiaohongshu.com/search_result");
  url.searchParams.set("keyword", keyword);
  url.searchParams.set("source", "web_explore_feed");
  url.searchParams.set("type", "0");
  url.searchParams.set("page", String(page));
  url.searchParams.set("sort", sort);

  const approval = await requestUrlApproval(state, url.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `navigation blocked: ${approval.error || "URL policy"}` });
    return;
  }
  let tabId = null;
  try {
    // Install the response waiter before the search document issues its signed request.
    // A hidden tab receives the first page, but the feed virtualizer pauses while hidden.
    const tab = page > 1
      ? await temporaryTabs.rendered({ width: 1280, height: 900 }, state)
      : await openBackgroundTab({ url: "about:blank" }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create an XHS search tab");
    const search = createXhsSearch(page);
    pendingXhsSearches.set(tabId, search);
    await chrome.tabs.update(tabId, { url: url.toString() });
    const data = await search.read(tabId, state.budget.remaining(SITE_ACTION_TIMEOUT_MS), state.budget.signal);
    reply({ ok: true, data });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    pendingXhsSearches.delete(tabId);
    await closeBackgroundTab(tabId);
  }
}

/** Resolve an in-flight XHS search from the page's own signed response. */
function handleObservedXhsResponse(message, sender) {
  if (message?.type !== "xhs-response") return false;
  const tabId = sender?.tab?.id;
  const url = String(message.url || "");
  const pendingSearch = tabId == null ? null : pendingXhsSearches.get(tabId);
  if (pendingSearch && /\/api\/sns\/web\/v[12]\/search\/notes(?:\?|$)/.test(url)) {
    pendingSearch.accept(message);
  }

  const pendingUserNotes = tabId == null ? null : pendingXhsUserNotes.get(tabId);
  if (
    pendingUserNotes &&
    /\/api\/sns\/web\/v1\/user_posted(?:\?|$)/.test(url)
  ) {
    if (message.truncated === true) {
      pendingUserNotes.errors.push("XHS user-posted response exceeded the 4 MiB safety limit");
    } else if (Number(message.status) < 200 || Number(message.status) >= 300) {
      pendingUserNotes.errors.push(`XHS user-posted request returned HTTP ${message.status || 0}`);
    } else {
      pendingUserNotes.responses.push({ url, body: String(message.body || "") });
    }
  }

  recordCommentResponse(tabId, "xhs", message);
  return false;
}

/** Read a captured signed user-posted response for one requested cursor. */
function consumeXhsUserNotesResponse(pending, cursor) {
  const index = pending.responses.findIndex((response) => {
    try {
      return new URL(response.url, "https://edith.xiaohongshu.com").searchParams.get("cursor") === cursor;
    } catch {
      return false;
    }
  });
  if (index < 0) return null;
  const [response] = pending.responses.splice(index, 1);
  const parsed = JSON.parse(response.body);
  const data = parsed?.data && typeof parsed.data === "object" ? parsed.data : parsed;
  if (!Array.isArray(data?.notes)) throw new Error("XHS user-posted response has no notes array");
  return {
    notes: data.notes,
    cursor: String(data.cursor || ""),
    has_more: data.has_more === true,
  };
}

/** Wait briefly for the page's own signed user-posted request to finish. */
async function waitForXhsUserNotesResponse(pending, cursor, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pending.errors.length) throw new Error(pending.errors.shift());
    const response = consumeXhsUserNotesResponse(pending, cursor);
    if (response) return response;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

/** Read SSR notes and signed pagination responses for one Xiaohongshu account. */
async function runXhsUserNotes(state, args, reply) {
  let userId = String(args.userId || "").trim();
  const maxPages = Math.max(1, Math.min(10, Number(args.maxPages) || 5));
  if (userId && !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
    reply({ ok: false, error: "xhs userId contains unsupported characters" });
    return;
  }

  let tabId = null;
  try {
    const tab = await openBackgroundTab({
      url: userId ? "about:blank" : "https://www.xiaohongshu.com/explore",
    }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create an XHS profile tab");

    if (!userId) {
      await waitForSiteTab(tabId, state.budget);
      const [{ result: currentUser } = {}] = await state.budget.run("page script", () => chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => {
          const user = window.__INITIAL_STATE__?.user;
          const info = user?.userInfo || {};
          const profileLink = Array.from(
            document.querySelectorAll('a[href^="/user/profile/"]'),
          ).find((element) => element.textContent?.trim() === "我");
          const profileMatch = profileLink
            ?.getAttribute("href")
            ?.match(/^\/user\/profile\/([^/?#]+)/);
          return {
            userId: String(info.userId || info.user_id || profileMatch?.[1] || ""),
          };
        },
      }));
      if (!currentUser?.userId) {
        throw new Error("XHS logged-in account was not found in the current Chrome profile");
      }
      userId = currentUser.userId;
    }

    const target = new URL(
      `https://www.xiaohongshu.com/user/profile/${encodeURIComponent(userId)}`,
    );
    const approval = await requestUrlApproval(state, target.toString());
    if (!approval.allowed) {
      throw new Error(`navigation blocked: ${approval.error || "URL policy"}`);
    }

    const [{ result: profile } = {}] = await state.budget.run("page script", () => chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [target.toString()],
      func: async (url) => {
        try {
          const response = await fetch(url, { credentials: "include" });
          if (!response.ok) return { error: `HTTP ${response.status}` };
          const html = await response.text();
          const match = html.match(
            /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]+?\})\s*;?\s*(?:<\/script>|\n)/,
          );
          if (!match) return { error: "profile SSR state not found" };
          const state = JSON.parse(match[1].replace(/:\s*undefined/g, ": null"));
          const store = state?.user || {};
          const query = Array.isArray(store.noteQueries) ? store.noteQueries[0] || {} : {};
          const noteTabs = Array.isArray(store.notes) ? store.notes : [];
          const notes = Array.isArray(noteTabs[0]) ? noteTabs[0] : [];
          const basic = store.userPageData?.basicInfo || {};
          return {
            userId: String(query.userId || ""),
            nickname: String(basic.nickname || ""),
            redId: String(basic.redId || basic.red_id || ""),
            notes,
            cursor: String(query.cursor || ""),
            hasMore: query.hasMore === true,
          };
        } catch (error) {
          return { error: String(error?.message || error) };
        }
      },
    }));
    if (!profile || profile.error || !Array.isArray(profile.notes)) {
      throw new Error(
        profile?.error || "XHS profile SSR state did not contain a published-note list",
      );
    }

    const pending = { responses: [], errors: [] };
    pendingXhsUserNotes.set(tabId, pending);
    await chrome.tabs.update(tabId, { url: target.toString() });
    await waitForSiteTab(tabId, state.budget);

    const pages = [
      {
        notes: profile.notes,
        cursor: profile.cursor,
        has_more: profile.hasMore,
      },
    ];
    let cursor = profile.cursor;
    let hasMore = profile.hasMore;

    while (pages.length < maxPages && hasMore) {
      state.budget.check();
      let nextPage = await waitForXhsUserNotesResponse(pending, cursor, state.budget.remaining(1500));
      if (!nextPage) {
        await state.budget.run("page script", () => chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: () => window.scrollTo(0, document.documentElement.scrollHeight),
        }));
        nextPage = await waitForXhsUserNotesResponse(pending, cursor, state.budget.remaining(8000));
      }
      if (!nextPage) break;
      pages.push(nextPage);
      const previousCursor = cursor;
      cursor = nextPage.cursor;
      hasMore = nextPage.has_more;
      if (hasMore && cursor === previousCursor) break;
    }

    reply({
      ok: true,
      data: {
        user_id: profile.userId || userId,
        nickname: profile.nickname,
        red_id: profile.redId,
        complete: !hasMore,
        pages_fetched: pages.length,
        pages,
      },
    });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    if (tabId != null) pendingXhsUserNotes.delete(tabId);
    await closeBackgroundTab(tabId);
  }
}

/** Navigate an authenticated XHS tab and read its evaluated note state. */
async function runXhsNote(state, args, reply) {
  const noteId = String(args.noteId || "").trim();
  if (!noteId) {
    reply({ ok: false, error: "xhs noteId is required" });
    return;
  }
  const target = xhsNoteUrl(noteId, args);
  const approval = await requestUrlApproval(state, target.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `navigation blocked: ${approval.error || "URL policy"}` });
    return;
  }

  let tabId = null;
  try {
    const tab = await openBackgroundTab({ url: target.toString() }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create an XHS note tab");
    await observePageCondition(tabId, {
      kind: "url_contains", value: target.pathname,
    }, state.budget.remaining(5000), null, false, state.budget.signal);
    const { url } = await state.budget.run("site tab lookup", () => chrome.tabs.get(tabId), 2000);
    if (!url || xhsNoteId(url) !== noteId) throw new Error("XHS redirected away from the requested note");
    const finalApproval = await requestUrlApproval(state, url);
    if (!finalApproval.allowed) throw new Error(finalApproval.error || "XHS note URL blocked");
    reply({ ok: true, data: await readXhsNote(tabId, noteId, url, state.budget.remaining(5000)) });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    await closeBackgroundTab(tabId);
  }
}

/** Dispatch one Douyin read adapter while leaving signing and transport to the page. */
async function dispatchDouyinFetch(state, message) {
  const reply = (payload) =>
    sendJson(state, { type: "douyin.fetch.result", id: message.id, ...payload });
  if (message.action === "search") {
    await runDouyinSearch(state, message.args || {}, reply);
  } else if (message.action === "video") {
    await runDouyinVideo(state, message.args || {}, reply);
  } else if (message.action === "comments") {
    await collectComments(douyinComments, state, message.args || {}, reply, {
      approve: requestUrlApproval, capture: captureInteractionScreenshot,
    });
  } else {
    reply({ ok: false, error: `unsupported douyin action: ${message.action}` });
  }
}

/** Validate the post in the same document that supplies the control state and click point. */
function readDouyinEngagementControl(action, awemeId, requested = null) {
  const path = location.pathname.replace(/\/$/, "");
  if (location.origin !== "https://www.douyin.com"
    || ![`/video/${awemeId}`, `/note/${awemeId}`].includes(path)) {
    return { error: "Douyin engagement document changed" };
  }
  const contract = action === "like"
    ? { selector: '[data-e2e="video-player-digg"]', inactive: "video-player-no-digged" }
    : action === "collect"
      ? { selector: '[data-e2e="video-player-collect"]', inactive: "video-player-no-collect" }
      : null;
  if (!contract) return { error: `unsupported Douyin engagement action: ${action}` };
  /** Return whether a candidate can receive a trusted click in the current viewport. */
  const isVisible = (element) => {
    if (!(element instanceof HTMLElement) || element.offsetParent === null) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const semanticCandidates = Array.from(document.querySelectorAll(contract.selector));
  const visibleSemantic = semanticCandidates.filter(isVisible);
  let control = visibleSemantic.find((element) => {
    const rect = element.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
  }) || visibleSemantic.at(-1);
  if (!(control instanceof HTMLElement)) {
    const compactShare = Array.from(document.querySelectorAll(
      '[data-e2e="detail-video-info"] [data-e2e="video-share-icon-container"]',
    )).find(isVisible);
    const compactGroup = compactShare?.parentElement;
    const compactControls = compactGroup instanceof HTMLElement
      ? Array.from(compactGroup.children).filter(isVisible)
      : [];
    const shareIndex = compactShare instanceof HTMLElement
      ? compactControls.indexOf(compactShare)
      : -1;
    const compactIndex = action === "like" ? 0 : 2;
    if (shareIndex >= 3 && compactIndex < shareIndex) {
      control = compactControls[compactIndex];
    }
  }
  if (!(control instanceof HTMLElement)) {
    return { error: `Douyin post-level ${action} control was not found` };
  }
  // Read the selected control's own state. Compact layouts can expose a separate semantic marker.
  const stateControl = visibleSemantic.length ? control : semanticCandidates.find((element) =>
    element.getAttribute("data-e2e-state"));
  const marker = String(stateControl?.getAttribute("data-e2e-state") || "");
  const activeMarker = action === "like" ? /digged/.test(marker) : /collect/.test(marker);
  if (!marker || (marker !== contract.inactive && !activeMarker)) {
    return {
      error: `Douyin ${action} control exposed an unknown state marker: ${marker || "empty"}`,
    };
  }
  const state = { action, active: marker !== contract.inactive, stateMarker: marker };
  if (requested == null || state.active === requested) return state;

  control.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const rect = control.getBoundingClientRect();
  const x = Math.round((Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2);
  const y = Math.round((Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2);
  if (!control.contains(document.elementFromPoint(x, y))) {
    return { error: `Douyin ${action} control is obscured or outside the viewport` };
  }
  return { ...state, point: { x, y } };
}

/** Dispatch one allowlisted Douyin account mutation through a dedicated namespace. */
async function dispatchDouyinMutation(state, message) {
  const reply = (payload) =>
    sendJson(state, { type: "douyin.mutate.result", id: message.id, ...payload });
  if (message.action !== "like" && message.action !== "collect") {
    reply({ ok: false, error: `unsupported douyin mutation: ${message.action}` });
    return;
  }
  await runDouyinMutation(state, message.action, message.args || {}, reply);
}

/** Set one Douyin engagement control to its requested state with at most one trusted click. */
async function runDouyinMutation(state, action, args, reply) {
  const awemeId = String(args.awemeId || "").trim();
  const pageKind = String(args.pageKind || "video") === "note" ? "note" : "video";
  if (!/^\d+$/.test(awemeId)) {
    reply({ ok: false, error: "douyin awemeId must contain digits only" });
    return;
  }
  const enabled = args.enabled !== false;
  const target = new URL(`https://www.douyin.com/${pageKind}/${awemeId}`);
  const approval = await requestUrlApproval(state, target.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `navigation blocked: ${approval.error || "URL policy"}` });
    return;
  }

  let tabId = null;
  try {
    const tab = await temporaryTabs.rendered({
      url: "https://www.douyin.com/", width: 1512, height: 900,
    }, state);
    tabId = tab.id;
    await waitForSiteTab(tabId, state.budget);
    await chrome.tabs.update(tabId, { url: target.toString() });
    await waitForSiteTab(tabId, state.budget);
    await state.budget.delay(1500);
    const { budget } = state;
    /** Every probe checks the requested post, including verification after the single click. */
    const read = (requested = null) => budget.run("Douyin engagement control", () =>
      readEngagementControl(tabId, readDouyinEngagementControl, action, [awemeId, requested]), 2000);
    /** Validate ownership after queueing and again if hover causes a navigation or overlay. */
    async function liveControl() {
      const current = await budget.run("Douyin tab lookup", () => chrome.tabs.get(tabId), 2000);
      if (current.windowId !== tab.windowId || current.pendingUrl) {
        throw new Error("Douyin tab moved or started navigating");
      }
      const live = await read(enabled);
      if (live.error) throw new Error(live.error);
      budget.check();
      return live;
    }

    const before = await waitForStableEngagementControl(read, action, "Douyin", budget);
    let changed = false;
    if (before.active !== enabled) {
      changed = await scheduler.input(async () => {
        const debugTarget = { tabId };
        await acquireDebugger(debugTarget, { timeout: budget.remaining(), signal: budget.signal });
        try {
          const live = await liveControl();
          if (live.active === enabled) return false;
          await dispatchTrustedPointerMove(debugTarget, live.point);
          const hovered = await liveControl();
          if (hovered.active === enabled) return false;
          if (hovered.point.x !== live.point.x || hovered.point.y !== live.point.y) {
            throw new Error("Douyin control moved on hover. No click was sent.");
          }
          await dispatchTrustedPointClick(debugTarget, hovered.point, budget);
          return true;
        } finally {
          await releaseDebugger(debugTarget);
        }
      }, budget);
    }
    budget.check();
    if (changed) await waitForEngagementState(read, action, enabled, "Douyin", budget);
    reply({
      ok: true,
      data: {
        platform: "douyin", post_id: awemeId, action, requested_state: enabled,
        active: enabled, changed, url: target.toString(),
      },
    });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    await closeBackgroundTab(tabId);
  }
}

/** Return whether one observed response is the signed endpoint required by a read action. */
function matchesDouyinRead(kind, url) {
  if (kind === "search") {
    return /\/aweme\/v1\/web\/general\/search\/stream\/(?:\?|$)/.test(url);
  }
  return /\/aweme\/v1\/web\/aweme\/detail\/(?:\?|$)/.test(url);
}

/** Wait for one page-signed Douyin response while retaining useful timeout diagnostics. */
function waitForDouyinRead(tabId, kind, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = pendingDouyinReads.get(tabId);
      pendingDouyinReads.delete(tabId);
      const seen = pending?.seenUrls?.slice(-20) || [];
      reject(
        new Error(
          `timeout waiting for Douyin ${kind} response; URLs seen: ${
            seen.join(" | ") || "(none)"
          }`,
        ),
      );
    }, timeoutMs);
    pendingDouyinReads.set(tabId, { kind, resolve, reject, timer, seenUrls: [] });
  });
}

/** Navigate the real Douyin search UI and capture its signed streaming response. */
async function runDouyinSearch(state, args, reply) {
  const keyword = String(args.keyword || "").trim();
  if (!keyword) {
    reply({ ok: false, error: "douyin search keyword is required" });
    return;
  }
  const target = new URL(`https://www.douyin.com/search/${encodeURIComponent(keyword)}`);
  target.searchParams.set("type", "general");
  await runDouyinObservedRead(state, target, "search", reply);
}

/** Navigate one canonical Douyin post and capture its signed aweme-detail response. */
async function runDouyinVideo(state, args, reply) {
  const awemeId = String(args.awemeId || "").trim();
  const pageKind = String(args.pageKind || "video") === "note" ? "note" : "video";
  if (!/^\d+$/.test(awemeId)) {
    reply({ ok: false, error: "douyin awemeId must contain digits only" });
    return;
  }
  const target = new URL(`https://www.douyin.com/${pageKind}/${awemeId}`);
  if (pageKind === "note") {
    await runDouyinNoteRead(state, target, awemeId, reply);
    return;
  }
  await runDouyinObservedRead(state, target, "video", reply);
}

/** Read one Douyin image post from its server-rendered RENDER_DATA payload. */
async function runDouyinNoteRead(state, target, awemeId, reply) {
  const approval = await requestUrlApproval(state, target.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `navigation blocked: ${approval.error || "URL policy"}` });
    return;
  }
  let tabId = null;
  try {
    // Note metadata is embedded in the document, so a completed target is sufficient.
    const tab = await openBackgroundTab({ url: target.toString() }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error("Chrome did not create a Douyin note tab");
    await waitForSiteTab(tabId, state.budget);
    const [{ result } = {}] = await state.budget.run("page script", () => chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [awemeId],
      func: (expectedId) => {
        const findAweme = (root) => {
          const queue = [root];
          const visited = new Set();
          while (queue.length) {
            const current = queue.shift();
            if (!current || typeof current !== "object" || visited.has(current)) continue;
            visited.add(current);
            if (
              String(current.aweme_id || current.awemeId || "") === expectedId
              && (Array.isArray(current.images) || current.video || current.desc)
            ) {
              return current;
            }
            if (visited.size > 50_000) break;
            for (const value of Object.values(current)) {
              if (value && typeof value === "object") queue.push(value);
            }
          }
          return null;
        };
        const script = document.querySelector("script#RENDER_DATA");
        const encoded = script?.textContent || "";
        let aweme = null;
        if (encoded) {
          let renderState = null;
          try {
            renderState = JSON.parse(decodeURIComponent(encoded));
          } catch {
            try {
              renderState = JSON.parse(encoded);
            } catch {
              // Current note routes keep post data in React Flight scripts instead.
            }
          }
          if (renderState) aweme = findAweme(renderState);
        }

        if (!aweme) {
          for (const flightScript of document.scripts) {
            const source = flightScript.textContent || "";
            if (!source.includes("self.__pace_f.push") || !source.includes(expectedId)) continue;
            const match = source.match(/self\.__pace_f\.push\(([\s\S]+)\)\s*;?\s*$/);
            if (!match) continue;
            try {
              const pushed = JSON.parse(match[1]);
              const flight = Array.isArray(pushed) ? pushed[1] : null;
              if (typeof flight !== "string") continue;
              const separator = flight.indexOf(":");
              if (separator < 0) continue;
              aweme = findAweme(JSON.parse(flight.slice(separator + 1).trim()));
              if (aweme) break;
            } catch {
              // Flight scripts also carry module records; only JSON data records are relevant.
            }
          }
        }
        if (!aweme) return { error: "Douyin note aweme was not found in page state" };
        const selected = {
          aweme_id: aweme.aweme_id || aweme.awemeId,
          aweme_type: aweme.aweme_type ?? aweme.awemeType,
          desc: aweme.desc,
          create_time: aweme.create_time ?? aweme.createTime,
          duration: aweme.duration,
          author: aweme.author || aweme.authorInfo,
          statistics: aweme.statistics || aweme.stats,
          images: aweme.images,
          video: aweme.video,
          music: aweme.music,
        };
        try {
          return { aweme_detail: JSON.parse(JSON.stringify(selected)) };
        } catch (error) {
          return { error: `Douyin note serialization failed: ${error?.message || error}` };
        }
      },
    }));
    if (!result || result.error) {
      throw new Error(result?.error || "Douyin note script returned no data");
    }
    reply({ ok: true, data: { body: JSON.stringify(result) } });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    await closeBackgroundTab(tabId);
  }
}

/** Run one isolated Douyin navigation and return the observed bounded response body. */
async function runDouyinObservedRead(state, target, kind, reply) {
  const approval = await requestUrlApproval(state, target.toString());
  if (!approval.allowed) {
    reply({ ok: false, error: `navigation blocked: ${approval.error || "URL policy"}` });
    return;
  }
  let tabId = null;
  try {
    // Install the observer before the only site navigation. A homepage load can also
    // emit unrelated detail responses and must never win the race with this target.
    const tab = await openBackgroundTab({ url: "about:blank" }, state);
    tabId = tab.id;
    if (tabId == null) throw new Error(`Chrome did not create a Douyin ${kind} tab`);
    const [body] = await state.budget.run("Douyin response", () => Promise.all([
      waitForDouyinRead(tabId, kind, state.budget.remaining(SITE_ACTION_TIMEOUT_MS)),
      chrome.tabs.update(tabId, { url: target.toString() }),
    ]));
    reply({ ok: true, data: { body } });
  } catch (error) {
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    const pending = tabId == null ? null : pendingDouyinReads.get(tabId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingDouyinReads.delete(tabId);
    }
    await closeBackgroundTab(tabId);
  }
}

/** Resolve pending Douyin reads and retain signed comment pages for active collectors. */
function handleObservedDouyinResponse(message, sender) {
  if (message?.type !== "douyin-response") return false;
  const tabId = sender?.tab?.id;
  const url = String(message.url || "");
  const pendingRead = tabId == null ? null : pendingDouyinReads.get(tabId);
  if (pendingRead) {
    pendingRead.seenUrls.push(url);
    if (matchesDouyinRead(pendingRead.kind, url)) {
      clearTimeout(pendingRead.timer);
      pendingDouyinReads.delete(tabId);
      if (message.truncated === true) {
        pendingRead.reject(new Error("Douyin response exceeded the 4 MiB safety limit"));
      } else if (Number(message.status) < 200 || Number(message.status) >= 300) {
        pendingRead.reject(new Error(`Douyin request returned HTTP ${message.status || 0}`));
      } else {
        pendingRead.resolve(String(message.body || ""));
      }
    }
  }

  recordCommentResponse(tabId, "douyin", message);
  return false;
}

/** Reconcile live sockets with the latest generated pairing configuration. */
async function connectAll() {
  const config = await loadPairingConfig();
  if (!config?.token) return;
  const wanted = new Set(portsFor(config));

  for (const [port, state] of sockets.entries()) {
    if (wanted.has(port)) continue;
    state.disabled = true;
    if (state.timer) clearTimeout(state.timer);
    state.socket?.close();
    sockets.delete(port);
  }
  for (const port of wanted) connectPort(port, config);
}

chrome.alarms.create("browser-mcp-keepalive", { periodInMinutes: 1 });
chrome.alarms.create(SWEEP_ALARM_NAME, { periodInMinutes: 1 });
// Expired cursors can survive worker eviction. Reclaim them without waiting for the next alarm.
void sweepCommentSessions();
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "browser-mcp-keepalive") connectAll();
  else if (alarm.name === SWEEP_ALARM_NAME) {
    void sweepCommentSessions();
    void debuggerManager.sweep();
    void temporaryTabs.sweep();
  } else if (alarm.name.startsWith(ORPHAN_ALARM_PREFIX)) {
    const port = Number(alarm.name.slice(ORPHAN_ALARM_PREFIX.length));
    if (Number.isInteger(port)) void reclaimOrphanedPort(port);
  }
});
chrome.runtime.onInstalled.addListener(connectAll);
chrome.runtime.onStartup.addListener(connectAll);
chrome.runtime.onMessage.addListener(handleObservedXhsResponse);
chrome.runtime.onMessage.addListener(handleObservedDouyinResponse);
/** Count committed main-frame web navigations on explicitly traced tabs. */
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  if (frameId === 0 && /^https?:\/\//i.test(url) && observedDocumentCommits.has(tabId)) {
    observedDocumentCommits.set(tabId, observedDocumentCommits.get(tabId) + 1);
  }
});

/** Release the old window's binding without closing a tab the user moved elsewhere. */
chrome.tabs.onDetached.addListener((tabId, { oldWindowId }) => {
  void tabs.forget(tabId, oldWindowId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  observedDocumentCommits.delete(tabId);
  void temporaryTabs.forget(tabId);
  void forgetCommentSessionByTab(tabId);
  void tabs.forget(tabId);
});
void connectAll();
