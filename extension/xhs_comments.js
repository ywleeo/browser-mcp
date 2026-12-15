/** Xiaohongshu thread adapter for signed responses, rendered reply buttons and wheel input. */

import { boundedChrome } from "./core/operation_budget.js";
import { acquireDebugger } from "./core/debugger_lifecycle.js";
import { xhsNoteUrl } from "./xhs_note.js";

/** Add comment ids from one API record and its inline replies to the collected set. */
function trackXhsCommentRecord(rawComment, seenIds) {
  if (!rawComment || typeof rawComment !== "object") return;
  const commentId = String(rawComment.id || rawComment.comment_id || "");
  if (commentId) seenIds.add(commentId);
  const replies = Array.isArray(rawComment.sub_comments)
    ? rawComment.sub_comments
    : Array.isArray(rawComment.subComments) ? rawComment.subComments : [];
  for (const reply of replies) trackXhsCommentRecord(reply, seenIds);
}

/** Parse newly observed comment responses and retain their pagination metadata. */
function drainXhsCommentResponses(pending, noteId, pages, seenIds, progress) {
  while (pending.responses.length) {
    const response = pending.responses.shift();
    const responseUrl = new URL(response.url, "https://edith.xiaohongshu.com");
    const responseNoteId = responseUrl.searchParams.get("note_id");
    if (responseNoteId && responseNoteId !== noteId) continue;
    const payload = JSON.parse(response.body);
    const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    const comments = Array.isArray(data?.comments)
      ? data.comments
      : Array.isArray(data?.comment_list) ? data.comment_list : [];
    const kind = /\/comment\/sub\/page(?:\?|$)/.test(responseUrl.pathname) ? "sub" : "root";
    const rootCommentId = responseUrl.searchParams.get("root_comment_id") || "";
    pages.push({
      kind,
      url: responseUrl.toString(),
      root_comment_id: rootCommentId,
      payload,
    });
    for (const comment of comments) trackXhsCommentRecord(comment, seenIds);
    if (kind === "root") {
      progress.sawRootPage = true;
      const hasMore = data?.has_more ?? data?.hasMore;
      if (typeof hasMore === "boolean") progress.rootComplete = !hasMore;
    }
  }
}

/** Read the live panel and expand only visible reply controls not previously attempted. */
function advanceXhsComments(expectedId, _direction, attempted, expandReplies) {
  if (location.origin !== "https://www.xiaohongshu.com"
      || location.pathname.replace(/\/$/, "") !== `/explore/${expectedId}`) {
    return { error: "XHS comment document changed" };
  }
  const scroller = document.querySelector(".note-scroller");
  if (!(scroller instanceof HTMLElement)) {
    return { error: "XHS .note-scroller comment stream was not found" };
  }
  const countMatch = scroller.textContent?.match(/共\s*(\d+)\s*条评论/);
  const scrollerRect = scroller.getBoundingClientRect();
  const expanders = Array.from(scroller.querySelectorAll(".show-more")).filter((element) => {
    if (
      !/展开.*回复/.test(element.textContent || "")
      || !(element instanceof HTMLElement)
      || element.offsetParent === null
    ) return false;
    const rect = element.getBoundingClientRect();
    if (rect.bottom < scrollerRect.top || rect.top > scrollerRect.bottom) return false;
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit && element.contains(hit);
  });
  const keys = [];
  for (const element of expandReplies ? expanders : []) {
    if (keys.length >= 4) break;
    // A preceding expander can synchronously open a modal over the remaining buttons.
    const rect = element.getBoundingClientRect();
    if (!element.contains(document.elementFromPoint(
      rect.left + rect.width / 2, rect.top + rect.height / 2,
    ))) break;
    const row = element.closest('[id^="comment-"]');
    const position = Math.round(rect.top - scrollerRect.top + scroller.scrollTop);
    const key = [row?.id || position, element.textContent.trim().slice(0, 40)].join(":");
    if (attempted.includes(key) || keys.includes(key)) continue;
    keys.push(key);
    element.click();
  }
  return {
    expectedCount: countMatch ? Number(countMatch[1]) : null,
    clicked: keys.length,
    keys,
    wheelX: Math.round(scrollerRect.left + scrollerRect.width / 2),
    wheelY: Math.round(scrollerRect.top + scrollerRect.height / 2),
    clientHeight: scroller.clientHeight,
    scrollHeight: scroller.scrollHeight,
    atTop: scroller.scrollTop <= 4,
    atBottom: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4,
    endText: /(到底了|没有更多)/.test(scroller.textContent || ""),
  };
}

/** Scroll the actual panel through the tab's existing debugger attachment. */
async function scrollXhsComments(debugTarget, ui, loop, deadline = Infinity, signal) {
  const wheelDelta = Math.max(320, Math.floor(Number(ui.clientHeight || 0) * 0.75));
  const wheel = {
    type: "mouseWheel",
    x: Number(ui.wheelX),
    y: Number(ui.wheelY),
    deltaX: 0,
    deltaY: wheelDelta * loop.scrollDirection,
  };
  /** Retry only a detached wheel command. Never repeat an expansion or an ambiguous timeout. */
  async function sendWheel() {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) return;
    await boundedChrome(chrome.debugger.sendCommand(debugTarget, "Input.dispatchMouseEvent", wheel),
      Math.min(5000, deadline - Date.now()), "XHS comment scroll", signal);
  }
  try {
    await sendWheel();
  } catch (error) {
    signal?.throwIfAborted();
    if (!/not attached|detached while handling/i.test(String(error?.message || error))) throw error;
    if (Date.now() >= deadline) return;
    await acquireDebugger(debugTarget, { timeout: deadline - Date.now() });
    await sendWheel();
  }
}

/** Bind a validated note to the shared collector without exposing its access token in logs. */
export function xhsComments(args, maxComments) {
  const id = String(args.noteId || "").trim();
  if (!id) throw new Error("xhs noteId is required");
  return {
    platform: "xhs", id, target: xhsNoteUrl(id, args),
    panel: ".note-scroller", ready: ".note-scroller",
    response: /\/api\/sns\/web\/v[12]\/comment\/(?:page|sub\/page)(?:\?|$)/,
    maxScrolls: Math.max(40, Math.min(220, Math.ceil(maxComments * 0.6))),
    drain: drainXhsCommentResponses,
    advance: advanceXhsComments,
    scroll: scrollXhsComments,
    /** Revisit unloaded threads only when a known total still has a shortfall. */
    repliesPending({ progress, seen }) {
      return progress.expectedCount != null && seen.size < progress.expectedCount;
    },
    /** Inline replies count once. An unknown total requires a stable terminal panel. */
    complete({ progress, seen, loop }, expand, ui) {
      if (progress.expectedCount > 0 && seen.size >= progress.expectedCount) return true;
      if (progress.expectedCount === 0 && progress.rootComplete && !seen.size) return true;
      if (loop.stableRounds < 2) return false;
      return (!expand && progress.rootComplete)
        || (progress.expectedCount == null && (progress.rootComplete || ui?.endText));
    },
  };
}
