/** Own the lifecycle and input ordering of one bounded, resumable comment collection. */

import { OperationBudget } from "./core/operation_budget.js";
import { createIsolatedTab } from "./core/tab_manager.js";
import { commentOverlayGuard } from "./comment_overlay.js";
import {
  closeCommentSession, commentSessionHydration, createCommentSession, ensureDebuggerAttached,
  resumeCommentSession, suspendCommentSession,
} from "./comment_sessions.js";
import { observePage, observePageCondition } from "./interaction_confirmation.js";

const DEFAULT_COMMENT_BUDGET_MS = 40000;
const buffers = new Map();

/** Accept only observer responses belonging to the adapter registered before navigation. */
export function recordCommentResponse(tabId, platform, message) {
  const pending = buffers.get(tabId);
  const url = String(message.url || "");
  if (pending?.platform !== platform || !pending.response.test(url)) return;
  if (message.truncated) pending.errors.push("comment response exceeded the 4 MiB safety limit");
  else if (!(message.status >= 200 && message.status < 300)) {
    pending.errors.push(`comment request returned HTTP ${message.status || 0}`);
  } else pending.responses.push({ url, body: String(message.body || "") });
}

/** Open only a blank tab until the observer buffer and cleanup callback are installed. */
async function openSession(adapter, state, approve, deadline) {
  const approval = await approve(state, adapter.target.href, Math.max(1, deadline - Date.now()));
  if (!approval.allowed) throw new Error(`navigation blocked: ${approval.error || "URL policy"}`);
  const { id: tabId, windowId } = await createIsolatedTab();
  return createCommentSession({
    platform: adapter.platform, fingerprint: adapter.id, port: state.port, tabId, windowId,
    progress: { rootComplete: false, expectedCount: null, ...adapter.progress },
    loop: {
      scrolls: 0, stableRounds: 0, previousHeight: -1, previousCount: -1,
      scrollDirection: 1, sweepTurns: 0, attempted: [],
    },
  });
}

/** Reverse at a boundary only while a completed root stream has undiscovered replies. */
function turnAtBoundary(adapter, session, ui, expand) {
  const { loop, progress } = session;
  if (!expand || ui.clicked || !progress.rootComplete || loop.sweepTurns >= 4
      || !adapter.repliesPending(session)) return false;
  if (!(loop.scrollDirection > 0 ? ui.atBottom : ui.atTop)) return false;
  loop.scrollDirection *= -1;
  loop.sweepTurns += 1;
  return true;
}

/** A stationary boundary alone cannot prove that all reply pages were observed. */
function trackProgress(session, ui, turned) {
  const { loop, seen } = session;
  const unchanged = loop.previousCount === seen.size && loop.previousHeight === ui.scrollHeight;
  const boundary = loop.scrollDirection > 0 ? ui.atBottom : ui.atTop;
  loop.stableRounds = unchanged && !ui.clicked && boundary && !turned ? loop.stableRounds + 1 : 0;
  loop.previousCount = seen.size;
  loop.previousHeight = ui.scrollHeight;
}

/** Keep valid pages even if a challenge also replaced a response with an HTTP error or HTML. */
function drainBatch(adapter, session, pending, pages, blocked) {
  const { progress, seen } = session;
  while (pending.responses.length) {
    try {
      adapter.drain(pending, adapter.id, pages, seen, progress);
    } catch (error) {
      if (!blocked) throw error;
      // Both decoders consume each response before parsing it.
      pending.errors.push("unreadable comment response during overlay");
    }
  }
  if (!pending.errors.length) return;
  if (!blocked) throw new Error(pending.errors.shift());
  console.warn("[browser-mcp-extension] interrupted comment responses", {
    platform: adapter.platform, count: pending.errors.length,
  });
  pending.errors.length = 0;
}

/** Process one batch without navigating again or reissuing an unresolved expansion. */
async function readBatch(adapter, session, pending, options) {
  const { tabId, progress, loop, seen } = session;
  const { capture, deadline, expand, maxComments, budget } = options;
  const { signal } = budget;
  signal?.throwIfAborted();
  const pages = [];
  const previousCount = seen.size;
  const ready = await observePageCondition(tabId, {
    kind: "selector_visible",
    value: adapter.ready + ', dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], iframe',
  }, Math.max(0, deadline - Date.now()), null, false, signal);
  const readyAt = Date.now();
  const target = { tabId };
  let exhausted = ready !== "matched";
  if (!exhausted && adapter.scroll) {
    try {
      await ensureDebuggerAttached(target, deadline, signal);
      session.debuggerAttached = true;
    } catch (error) {
      if (error.name !== "TimeoutError" || Date.now() < deadline) throw error;
      exhausted = true;
    }
  }
  const guard = commentOverlayGuard(session, {
    expected: adapter.target, panel: adapter.panel, deadline, capture, budget,
    debuggerAttached: Boolean(session.debuggerAttached),
  });
  let blocked = !exhausted && await guard.check();
  let limited = false;
  let ui;
  let clicks = 0;
  loop.attempted ??= [];
  drainBatch(adapter, session, pending, pages, blocked);
  const stopAfter = loop.scrolls + adapter.maxScrolls;
  while (!blocked && !exhausted && loop.scrolls < stopAfter) {
    const reached = progress.expectedCount > 0 && seen.size >= progress.expectedCount;
    if (seen.size >= maxComments && !reached) {
      limited = true;
      break;
    }
    if (reached || adapter.complete(session, expand, ui) || loop.stableRounds >= 10) break;
    if (Date.now() >= deadline) {
      exhausted = true;
      break;
    }

    const [frame] = await budget.run("advance comment stream", () => chrome.scripting.executeScript({
      target, func: adapter.advance, args: [adapter.id, loop.scrollDirection, loop.attempted, expand],
    }));
    signal?.throwIfAborted();
    ui = frame?.result;
    if (!ui || ui.error) throw new Error(ui?.error || "Comment stream returned no state");
    loop.scrolls += 1;
    if (ui.blocked) {
      blocked = await guard.check(true);
      continue;
    }
    if (Number.isFinite(ui.expectedCount)) progress.expectedCount = ui.expectedCount;
    if (ui.clicked) {
      clicks += ui.clicked;
      loop.attempted.push(...ui.keys);
    }
    const turned = turnAtBoundary(adapter, session, ui, expand);
    if (!ui.clicked && adapter.scroll) {
      try {
        if (Date.now() < deadline) await adapter.scroll(target, ui, loop, deadline, signal);
      } catch (error) {
        // Keep earlier pages if the last wheel or its reconnect used the remaining budget.
        if (error.name !== "TimeoutError" || Date.now() < deadline) throw error;
      }
      exhausted = Date.now() >= deadline;
    }

    // Yield for painting and let actual responses end a scroll wait early. Give expansions
    // their full settle interval so a delayed overlay wins over an empty reply response.
    const started = Date.now();
    const settleMs = Math.max(0, Math.min(800, deadline - started));
    if (ui.clicked) {
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } else {
      await observePage(
        async () => Date.now() - started >= 350 && Boolean(pending.responses.length || pending.errors.length),
        settleMs, null, false, signal,
      );
    }
    blocked = await guard.check();
    drainBatch(adapter, session, pending, pages, blocked);
    if (!blocked) trackProgress(session, ui, turned);
  }

  const complete = !blocked && !limited && (adapter.complete(session, expand, ui)
    || (progress.expectedCount > 0 && seen.size >= progress.expectedCount));
  // A login or verification prompt needs the original tab even before the first response.
  const suspended = !complete && !limited && (blocked || (exhausted && seen.size > 0));
  console.info("[browser-mcp-extension] comment batch", {
    platform: adapter.platform, resumed: options.resumed, readyMs: readyAt - options.start,
    elapsedMs: Date.now() - options.start, clicks, pages: pages.length, collected: seen.size,
    blocked, exhausted, complete,
  });
  return {
    complete, limit_reached: limited, budget_exhausted: exhausted && !complete, ...guard.result(),
    session_id: suspended ? session.id : null, collected_total: seen.size,
    expected_count: progress.expectedCount, scrolls: loop.scrolls, pages,
    // A repeated root page may contain new inline replies. Filter after flattening in Python.
    ...(previousCount ? { new_ids: Array.from(seen).slice(previousCount) } : {}),
  };
}

/** Dispatch both sites through one session owner. Reject a concurrent resume before any input. */
export async function collectComments(factory, state, args, reply, { approve, capture }) {
  const start = Date.now();
  const budget = Math.max(5000, Math.min(170000, Number(args.budgetMs) || DEFAULT_COMMENT_BUDGET_MS));
  const deadline = Math.min(start + budget, state.budget?.deadline ?? Infinity);
  const maxComments = Math.max(1, Math.min(5000, Number(args.maxComments) || 500));
  const cursor = String(args.sessionId || "").trim();
  let session;
  try {
    const adapter = factory(args, maxComments);
    // Leave space after the collection deadline for final observations and partial results.
    const request = state.budget ?? new OperationBudget(deadline + 5000);
    await commentSessionHydration;
    request.check();
    if (cursor) {
      session = await resumeCommentSession(cursor, {
        platform: adapter.platform, fingerprint: adapter.id, port: state.port,
      }, request);
    } else {
      session = await openSession(adapter, state, approve, deadline);
      session.busy = true;
    }
    const { tabId } = session;
    // Worker restarts restore the cursor, but buffers and callbacks are process-local.
    session.release = () => buffers.delete(tabId);
    const pending = buffers.get(tabId) || {
      platform: adapter.platform, response: adapter.response, responses: [], errors: [],
    };
    buffers.set(tabId, pending);
    if (!cursor) {
      await request.run("comment navigation", () => chrome.tabs.update(tabId, { url: adapter.target.href }));
    }
    const data = await readBatch(adapter, session, pending, {
      start, deadline, maxComments, capture, budget: request,
      expand: args.expandReplies !== false, resumed: !!cursor,
    });
    request.signal?.throwIfAborted();
    if (data.session_id) await suspendCommentSession(session);
    else await closeCommentSession(session);
    reply({ ok: true, data });
  } catch (error) {
    if (session) await closeCommentSession(session);
    reply({ ok: false, error: String(error?.message || error) });
  } finally {
    if (session) session.busy = false;
  }
}
