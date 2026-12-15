/** Read only the selected note from Xiaohongshu's rendered page state. */

import { observePage } from "./interaction_confirmation.js";

/** Preserve the access parameters supplied by the note link. */
export function xhsNoteUrl(noteId, args) {
  const target = new URL(`https://www.xiaohongshu.com/explore/${encodeURIComponent(noteId)}`);
  if (args.xsecToken) target.searchParams.set("xsec_token", String(args.xsecToken));
  target.searchParams.set("xsec_source", String(args.xsecSource || "pc_search"));
  return target;
}

/** Match a canonical note path on a Xiaohongshu web host. */
export function xhsNoteId(url) {
  const target = new URL(url);
  if (!["www.xiaohongshu.com", "xiaohongshu.com"].includes(target.hostname)) return null;
  const match = /^\/explore\/([^/]+)\/?$/.exec(target.pathname);
  return match ? match[1] : null;
}

/** Read one JSON-safe note snapshot from XHS's already evaluated runtime state. */
function readXhsNoteRuntimeState(noteId, expectedUrl) {
  if (location.href !== expectedUrl) {
    return { error: "XHS page changed before the note could be read" };
  }
  const detailMap = window.__INITIAL_STATE__?.note?.noteDetailMap;
  const detail = detailMap instanceof Map ? detailMap.get(noteId) : detailMap?.[noteId];
  const note = detail?.note;
  if (!note || typeof note !== "object") {
    return { pending: true };
  }
  const selected = {
    type: note.type,
    title: note.title,
    desc: note.desc,
    time: note.time,
    user: note.user,
    interactInfo: note.interactInfo,
    imageList: note.imageList,
    video: note.video,
  };
  try {
    const safeNote = JSON.parse(JSON.stringify(selected, (_key, value) => {
      if (value instanceof Map) return Object.fromEntries(value);
      if (value instanceof Set) return Array.from(value);
      if (typeof value === "bigint") return String(value);
      return value;
    }));
    return {
      state: {
        note: {
          noteDetailMap: {
            [noteId]: { note: safeNote },
          },
        },
      },
    };
  } catch (error) {
    return { error: `unable to serialize XHS note state: ${error?.message || error}` };
  }
}

/** Wait for the runtime note in an already resolved and approved document. */
export async function readXhsNote(tabId, noteId, url, waitMs) {
  let note = null;
  const outcome = await observePage(async () => {
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [noteId, url],
      func: readXhsNoteRuntimeState,
    });
    if (result?.error) throw new Error(result.error);
    note = result?.state || null;
    return Boolean(note);
  }, waitMs);
  if (outcome !== "matched") throw new Error("XHS note state did not become available on this page");
  return note;
}
