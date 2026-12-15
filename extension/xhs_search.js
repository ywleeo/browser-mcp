/** Advance the real Xiaohongshu results list until the requested response arrives. */

import { trackBackgroundTab } from "./background_tabs.js";
import { observePage } from "./interaction_confirmation.js";

/** Give visibility-dependent feeds an active tab without focusing the user's window. */
export async function openXhsSearchWindow(port) {
  const created = await chrome.windows.create({
    url: "about:blank", focused: false, type: "normal", width: 1280, height: 900,
  });
  const tab = created.tabs?.[0];
  if (tab?.id == null) {
    if (created.id != null) await chrome.windows.remove(created.id).catch(() => {});
    throw new Error("Chrome did not create a rendered background tab");
  }
  trackBackgroundTab(tab.id, port);
  return tab;
}

/** Scroll only the search feed on the approved document. Executed in the isolated world. */
function advanceSearchFeed() {
  const url = new URL(location.href);
  if (url.origin !== "https://www.xiaohongshu.com" || !/^\/search_result\/?$/.test(url.pathname)) {
    return false;
  }
  const card = document.querySelector(".note-item, .feeds-container a[href*='/search_result/']");
  if (!card) return false;
  let container = card.parentElement;
  while (container && container !== document.body) {
    if (/(auto|scroll)/.test(getComputedStyle(container).overflowY)
        && container.scrollHeight > container.clientHeight) break;
    container = container.parentElement;
  }
  const feed = !container || container === document.body ? document.scrollingElement : container;
  if (!feed) return false;
  feed.scrollTo({ top: feed.scrollHeight, behavior: "instant" });
  return true;
}

/** Match response page numbers from the site's own requests, never the navigation URL. */
export function createXhsSearch(page) {
  let lastPage = 0;
  let result = null;
  let error = null;
  let nextScroll = 0;
  return {
    /** Capture only this tab's bounded search responses. No request bodies are retained. */
    accept(message) {
      if (result || error) return;
      if (message.truncated) {
        error = "XHS signed search response exceeded the 4 MiB safety limit";
        return;
      }
      if (!(message.status >= 200 && message.status < 300)) {
        error = `XHS signed search returned HTTP ${message.status || 0}`;
        return;
      }
      const observed = message.searchPage ?? (page === 1 ? 1 : null);
      if (!Number.isInteger(observed) || observed < 1 || observed > page) {
        error = `XHS could not confirm requested page ${page} (observed ${observed})`;
        return;
      }
      if (observed <= lastPage) return;
      lastPage = observed;
      let payload;
      try {
        payload = JSON.parse(message.body);
      } catch {
        error = "Invalid Xiaohongshu search response";
        return;
      }
      if (observed === page) {
        result = payload;
      } else if (payload?.data?.has_more === false) {
        result = { data: { items: [], has_more: false } };
      }
    },

    /** Keep one tab and one deadline for all intermediate pages. */
    async read(tabId, timeoutMs) {
      const status = await observePage(async () => {
        if (error) throw new Error(error);
        if (result) return true;
        if (lastPage && Date.now() >= nextScroll) {
          nextScroll = Date.now() + 500;
          await chrome.scripting.executeScript({
            target: { tabId }, func: advanceSearchFeed,
          });
        }
        return false;
      }, timeoutMs, null);
      if (status !== "matched") {
        throw new Error(`XHS search timed out waiting for page ${page}, last page ${lastPage}`);
      }
      return result;
    },
  };
}
