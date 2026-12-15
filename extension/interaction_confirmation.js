/** Observe bounded page conditions and persist click delivery receipts for safe retries. */

const CONDITION_KINDS = new Set([
  "text_visible", "selector_visible", "selector_enabled", "url_contains",
]);
const POLL_MS = 100;
const MAX_CLICK_RECEIPTS = 32;

/** Validate the condition at the extension boundary without accepting executable input. */
export function validatePageCondition(condition) {
  if (condition == null) return null;
  if (!CONDITION_KINDS.has(condition.kind) || typeof condition.value !== "string"
    || condition.value.length > 1000 || !condition.value.trim()) {
    throw new Error("wait_for needs a supported kind and a non-empty value of at most 1000 characters");
  }
  return { kind: condition.kind, value: condition.value.trim() };
}

/** Sample the committed URL or rendered top-level document; return null during navigation. */
async function probePageCondition(tabId, condition) {
  const { url, pendingUrl } = await chrome.tabs.get(tabId);
  if (!/^https?:\/\//i.test(url || "") || (pendingUrl && pendingUrl !== url)) return null;
  if (condition.kind === "url_contains") {
    return url.includes(condition.value);
  }
  let execution;
  try {
    [execution] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [condition],
      /** Evaluate only the requested boolean in the isolated extension world. */
      func: ({ kind, value }) => {
        if (kind === "text_visible") {
          const body = document.body;
          if (!body?.getClientRects().length) return false;
          return body.innerText.replace(/\s+/g, " ")
            .includes(value.replace(/\s+/g, " "));
        }
        let candidates;
        try {
          candidates = document.querySelectorAll(value);
        } catch {
          return { error: "wait_for.value must be a valid CSS selector" };
        }
        for (const element of candidates) {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (!rect.width || !rect.height || style.visibility !== "visible"
            || style.opacity === "0"
            || element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) {
            continue;
          }
          if (kind === "selector_visible" || (!element.matches(":disabled")
            && !element.closest('[inert], [aria-disabled="true"]'))) return true;
        }
        return false;
      },
    });
  } catch (error) {
    if (/frame.*removed|no frame|document.*unloaded|cannot access contents/i.test(String(error))) {
      return null;
    }
    throw error;
  }
  if (execution?.result?.error) throw new Error(execution.result.error);
  return typeof execution?.result === "boolean" ? execution.result : null;
}

/** Poll a condition within one budget, stopping on a match, a timeout, or a native dialog. */
export async function observePageCondition(tabId, condition, timeoutMs, debuggerSession, once = false, signal) {
  return observePage(() => probePageCondition(tabId, condition), timeoutMs, debuggerSession, once, signal);
}

/** Reuse the same time budget for internal adapters that observe fixed page state. */
export async function observePage(probe, timeoutMs, debuggerSession, once = false, signal) {
  signal ??= debuggerSession?.controller?.signal;
  signal?.throwIfAborted();
  if (debuggerSession?.dialog) return "interrupted";
  // A zero wait still allows one immediate Chrome round trip.
  const budget = timeoutMs > 0 ? timeoutMs : POLL_MS;
  const deadline = performance.now() + budget;
  let timer;
  let stopped = false;
  let cancel;

  /** Re-probe after a bounded delay so visibility changes and new documents both count. */
  async function poll() {
    while (!stopped) {
      const matched = await probe();
      if (matched === true) return "matched";
      if (matched === false && (once || timeoutMs === 0)) return "not_matched";
      const left = deadline - performance.now();
      if (left <= 0 || stopped) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, left)));
    }
    return "timed_out";
  }

  try {
    const races = [
      poll(),
      new Promise((resolve) => { timer = setTimeout(() => resolve("timed_out"), budget); }),
    ];
    if (signal) {
      races.push(new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
      }));
    }
    if (debuggerSession?.dialogOpened) {
      races.push(debuggerSession.dialogOpened.then(() => "interrupted"));
    }
    return await Promise.race(races);
  } finally {
    stopped = true;
    if (cancel) signal.removeEventListener("abort", cancel);
    clearTimeout(timer);
  }
}

/** Keep receipts across MV3 worker restarts for the lifetime of the Chrome tab. */
function clickStorageKey(tabId) {
  return `browserMcpClickReceipts:${tabId}`;
}

/** Load a receipt for an explicit ID or for an exact retry of a conditional click. */
export async function clickReceipt(tabId, args, condition) {
  if (args.action_id == null && !condition) return null;
  if (args.action_id != null && (typeof args.action_id !== "string"
    || !/^[a-zA-Z0-9_-]{1,64}$/.test(args.action_id))) {
    throw new Error("action_id must contain 1–64 letters, digits, underscores, or hyphens");
  }
  const key = args.action_id ?? JSON.stringify([
    args.element_id ?? null, args.x ?? null, args.y ?? null,
    args.coordinate_space ?? "screenshot", condition,
  ]);
  const storageKey = clickStorageKey(tabId);
  const entries = (await chrome.storage.session.get(storageKey))[storageKey] || [];
  const previous = entries.find((entry) => entry.key === key);
  return {
    previous,
    /** Save uncertainty before input and replace it with sent after Chrome acknowledges release. */
    async record(input) {
      const recent = entries.filter((entry) => entry.key !== key).slice(1 - MAX_CLICK_RECEIPTS);
      await chrome.storage.session.set({ [storageKey]: [...recent, { key, input }] });
    },
    /** Clear a verified desired-state action so a later deliberate toggle can proceed. */
    async clear() {
      const stored = (await chrome.storage.session.get(storageKey))[storageKey] || [];
      await chrome.storage.session.set({ [storageKey]: stored.filter((entry) => entry.key !== key) });
    },
  };
}

/** Release all confirmation receipts when an interaction tab is retired. */
export async function forgetClickReceipts(tabId) {
  await chrome.storage.session.remove(clickStorageKey(tabId));
}
