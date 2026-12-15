/** Douyin thread adapter for signed response decoding, panel input and completeness. */

/** Keep only fields required by the public comment contract before bridge serialization. */
function compactDouyinComment(rawComment) {
  const comment = rawComment && typeof rawComment === "object" ? rawComment : {};
  const user = comment.user && typeof comment.user === "object" ? comment.user : {};
  const replies = Array.isArray(comment.reply_comment)
    ? comment.reply_comment.map(compactDouyinComment)
    : [];
  return {
    cid: String(comment.cid || comment.comment_id || ""),
    reply_id: String(comment.reply_id || ""),
    reply_comment_id: String(comment.reply_comment_id || ""),
    reply_to_user_name: String(comment.reply_to_user_name || ""),
    text: String(comment.text || ""),
    create_time: Number(comment.create_time) || 0,
    ip_label: String(comment.ip_label || ""),
    digg_count: Number(comment.digg_count) || 0,
    reply_comment_total: Number(comment.reply_comment_total) || 0,
    user: {
      uid: String(user.uid || ""),
      nickname: String(user.nickname || ""),
    },
    reply_comment: replies,
  };
}

/** Add one compact comment and its inline replies to the collector's id set. */
function trackDouyinCommentRecord(rawComment, seenIds) {
  if (!rawComment || typeof rawComment !== "object") return;
  const commentId = String(rawComment.cid || rawComment.comment_id || "");
  if (commentId) seenIds.add(commentId);
  const replies = Array.isArray(rawComment.reply_comment) ? rawComment.reply_comment : [];
  for (const reply of replies) trackDouyinCommentRecord(reply, seenIds);
}

/** Parse newly observed root and reply responses into bounded normalized pages. */
function drainDouyinCommentResponses(pending, awemeId, pages, seenIds, progress) {
  while (pending.responses.length) {
    const response = pending.responses.shift();
    const responseUrl = new URL(response.url, "https://www.douyin.com");
    const responseAwemeId = responseUrl.searchParams.get("aweme_id");
    if (responseAwemeId && responseAwemeId !== awemeId) continue;
    const body = String(response.body || "").trim();
    if (!body) continue;
    let payload;
    try {
      payload = JSON.parse(body);
    } catch (error) {
      throw new Error(
        `Douyin comment JSON parse failed (${body.length} chars, ${responseUrl.pathname}): ${
          error?.message || error
        }`,
      );
    }
    const comments = Array.isArray(payload?.comments) ? payload.comments : [];
    const compactComments = comments.map(compactDouyinComment);
    const kind = /\/comment\/list\/reply\/(?:\?|$)/.test(responseUrl.pathname)
      ? "reply"
      : "root";
    const rootCommentId = responseUrl.searchParams.get("comment_id") || "";
    pages.push({
      kind,
      root_comment_id: rootCommentId,
      payload: {
        comments: compactComments,
        total: Number.isFinite(Number(payload?.total)) ? Number(payload.total) : null,
        cursor: Number(payload?.cursor) || 0,
        has_more: payload?.has_more === true || payload?.has_more === 1,
      },
    });
    for (const comment of compactComments) trackDouyinCommentRecord(comment, seenIds);
    if (kind === "root") {
      progress.sawRootPage = true;
      for (const comment of compactComments) {
        const commentId = String(comment.cid || "");
        if (commentId && Number(comment.reply_comment_total) > 0) {
          progress.replyRoots.add(commentId);
        }
      }
      if (Number.isFinite(Number(payload?.total))) {
        progress.expectedCount = Math.max(progress.expectedCount || 0, Number(payload.total));
      }
      if (payload?.has_more === false || payload?.has_more === 0) progress.rootComplete = true;
    } else if (
      rootCommentId
      && (payload?.has_more === false || payload?.has_more === 0)
    ) {
      progress.completedReplyRoots.add(rootCommentId);
    }
  }
}

/** Return whether every discovered reply stream has reached its signed terminal page. */
function douyinReplyStreamsComplete(progress) {
  return Array.from(progress.replyRoots).every((rootId) => (
    progress.completedReplyRoots.has(rootId)
  ));
}

/** Advance only the current post's comment panel without relying on a debugger connection. */
export function advanceDouyinComments(awemeId, direction, attempted, expandReplies) {
  if (location.hostname !== "www.douyin.com"
      || ![`/video/${awemeId}`, `/note/${awemeId}`].includes(location.pathname.replace(/\/$/, ""))) {
    return { error: "Douyin comment document changed" };
  }
  const marker = document.querySelector('[data-scroll="comment"]');
  let scopedScroller = marker;
  while (scopedScroller instanceof HTMLElement && scopedScroller !== document.body) {
    const style = getComputedStyle(scopedScroller);
    if (
      /(auto|scroll)/.test(style.overflowY)
      && scopedScroller.scrollHeight > scopedScroller.clientHeight + 40
    ) break;
    scopedScroller = scopedScroller.parentElement;
  }
  let scroller = scopedScroller;
  // The common case needs only the marker's ancestors. Scan the document for alternate layouts.
  if (!(scroller instanceof HTMLElement) || scroller === document.body) {
    const candidates = Array.from(document.querySelectorAll("div, main, section"))
      .filter((element) => {
        if (!(element instanceof HTMLElement) || element.offsetParent === null) return false;
        const style = getComputedStyle(element);
        return /(auto|scroll)/.test(style.overflowY)
          && element.clientHeight >= 160
          && element.scrollHeight > element.clientHeight + 40;
      })
      .map((element) => {
        const text = element.textContent || "";
        let score = 0;
        if (text.includes("全部评论")) score += 200;
        if (text.includes("留下你的精彩评论")) score += 100;
        score += Math.min(50, (text.match(/回复/g) || []).length * 2);
        return { element, score };
      })
      .sort((left, right) => right.score - left.score);
    scroller = candidates[0]?.score > 0 ? candidates[0].element : null;
  }
  if (!(scroller instanceof HTMLElement)) {
    return { error: "Douyin rendered comment stream was not found" };
  }
  const scrollerRect = scroller.getBoundingClientRect();
  // A dialog can obscure the stream after an expansion. Stop instead of scrolling behind it.
  const region = marker instanceof HTMLElement ? marker : scroller;
  const center = document.elementFromPoint(
    (scrollerRect.left + scrollerRect.right) / 2, (scrollerRect.top + scrollerRect.bottom) / 2,
  );
  if (center && !scroller.contains(center)) {
    const overlay = Array.from(document.querySelectorAll('iframe, [role="dialog"]')).some((node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight
        && getComputedStyle(node).visibility === "visible";
    });
    if (overlay) return { blocked: true };
  }
  let key = null;
  let control = null;
  const expander = expandReplies && Array.from(region.querySelectorAll(
    ".comment-reply-expand-btn, button, [role='button']",
  )).find((element) => {
    if (!(element instanceof HTMLElement) || element.offsetParent === null) return false;
    const text = (element.textContent || "").replace(/\s/g, "");
    if (!/^(展开|查看|更多).*回复/.test(text) || text.includes("收起")) return false;
    const rect = element.getBoundingClientRect();
    const y = rect.top + rect.height / 2;
    if (!rect.height || y <= scrollerRect.top || y >= scrollerRect.bottom) return false;
    const hit = document.elementFromPoint(rect.left + rect.width / 2, y);
    if (!(hit instanceof HTMLElement) || !element.contains(hit)) return false;
    const id = Math.round(rect.top - scrollerRect.top + scroller.scrollTop);
    if (attempted.includes(id)) return false;
    key = id;
    control = hit;
    return true;
  });
  if (expander) {
    control.click();
  } else {
    const step = Math.max(320, Math.min(500, Math.floor(scroller.clientHeight * 0.6)));
    scroller.scrollBy({ top: direction * step, behavior: "instant" });
  }
  return {
    keys: expander ? [key] : [],
    clicked: expander ? 1 : 0,
    scrollHeight: scroller.scrollHeight,
    atTop: scroller.scrollTop <= 4,
    atBottom: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4,
    endText: /(暂时没有更多了|没有更多了|到底了)/.test(scroller.textContent || ""),
  };
}

/** Bind a validated Douyin post to the shared comment collector. */
export function douyinComments(args, maxComments) {
  const id = String(args.awemeId || "").trim();
  if (!/^\d+$/.test(id)) throw new Error("douyin awemeId must contain digits only");
  const kind = args.pageKind === "note" ? "note" : "video";
  return {
    platform: "douyin", id,
    target: new URL(`https://www.douyin.com/${kind}/${id}`),
    panel: "[data-scroll=comment]",
    ready: '[data-scroll=comment], .comment-reply-expand-btn, [data-e2e="comment-item"]',
    response: /\/aweme\/v1\/web\/comment\/(?:list|list\/reply)\/(?:\?|$)/,
    progress: { replyRoots: new Set(), completedReplyRoots: new Set() },
    maxScrolls: Math.max(80, Math.min(320, Math.ceil(maxComments * 0.75))),
    drain: drainDouyinCommentResponses,
    advance: advanceDouyinComments,
    /** A terminal root page can still have unfinished reply streams. */
    repliesPending({ progress }) {
      return !douyinReplyStreamsComplete(progress);
    },
    /** Signed terminal pages confirm completion even near the time budget boundary. */
    complete({ progress }, expand) {
      return progress.rootComplete && (!expand || douyinReplyStreamsComplete(progress));
    },
  };
}
