/** Detect comment obstructions and return one ephemeral viewport image to the calling agent. */

import { OperationBudget } from "./core/operation_budget.js";
import { acquireDebugger, releaseDebugger } from "./core/debugger_lifecycle.js";

/** Run in the tab's isolated world. Ignore embedded media and dialogs hosting the post itself. */
export function commentPanelObscured(panelSelector) {
  const panel = document.querySelector(panelSelector);
  const bounds = panel?.getBoundingClientRect();
  const x = bounds ? (Math.max(0, bounds.left) + Math.min(innerWidth, bounds.right)) / 2 : innerWidth / 2;
  const y = bounds ? (Math.max(0, bounds.top) + Math.min(innerHeight, bounds.bottom)) / 2 : innerHeight / 2;
  const center = document.elementFromPoint(x, y);
  for (const node of document.querySelectorAll(
    'iframe, dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
  )) {
    if (panel && node.contains(panel)) continue;
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight
        || rect.right <= 0 || rect.left >= innerWidth) continue;
    const style = getComputedStyle(node);
    if (style.visibility !== "visible" || style.opacity === "0") continue;
    const hit = document.elementFromPoint(
      (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2,
      (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2,
    );
    if (!hit || !node.contains(hit)) continue;
    if (node.tagName !== "IFRAME") return true;
    // An ordinary inline frame is not a blocker. A modal frame can be inside a fixed backdrop.
    if (panel?.contains(node) && style.position !== "fixed") continue;
    if (node === center || (panel && center && !panel.contains(center)
        && (style.position === "fixed" || getComputedStyle(node.parentElement).position === "fixed"))) {
      return true;
    }
  }
  return false;
}

/** Bind evidence to the exact tab, window and post. Never fall back to the user's active tab. */
async function captureOverlay(session, expected, capture, debuggerAttached, deadline, budget) {
  const target = { tabId: session.tabId };
  /** Check again after capture so a concurrent navigation cannot leak a different page. */
  async function samePost() {
    const tab = await budget.run("comment tab lookup", () => chrome.tabs.get(session.tabId));
    const url = new URL(tab.url);
    return tab.windowId === session.windowId && !tab.pendingUrl
      && url.origin === expected.origin && url.pathname.replace(/\/$/, "") === expected.pathname;
  }
  let attachedHere = false;
  try {
    if (!await samePost()) return null;
    if (!debuggerAttached) {
      await acquireDebugger(target, { timeout: deadline - Date.now() });
      attachedHere = true;
    }
    const shot = await capture(target, Math.min(5000, deadline - Date.now()));
    return await samePost() ? shot.data : null;
  } catch {
    // Preserve the cursor and partial batch even if Chrome refuses to capture this surface.
    return null;
  } finally {
    if (attachedHere) await releaseDebugger(target);
  }
}

/** Keep evidence local to one call, outside the persisted session and the normal scroll path. */
export function commentOverlayGuard(session, {
  expected, panel, capture, debuggerAttached, deadline, budget = new OperationBudget(deadline + 5000),
}) {
  let overlay = null;

  /** Check the current document without scrolling, navigating or replaying a previous click. */
  async function obscured() {
    const [frame] = await budget.run("comment overlay check", () => chrome.scripting.executeScript({
      target: { tabId: session.tabId }, func: commentPanelObscured, args: [panel],
    }));
    return frame.result === true;
  }

  /** Save the incident before waiting briefly for transient overlays to disappear on their own. */
  async function check(detected = false) {
    if (!detected && !await obscured()) return false;
    const data = await captureOverlay(session, expected, capture, debuggerAttached, deadline, budget);
    overlay = { status: "blocked", screenshot_data: data };
    const wait = Math.min(1200, deadline - Date.now());
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (!await obscured().catch(() => true)) overlay.status = "cleared";
    console.info("[browser-mcp-extension] comment overlay", {
      platform: session.platform, status: overlay.status, captured: Boolean(data),
    });
    return overlay.status === "blocked";
  }

  /** Include only the last incident, giving any persistent obstruction priority. */
  function result() {
    if (!overlay) return {};
    return overlay.status === "blocked" ? { blocked_reason: "page_overlay", overlay } : { overlay };
  }
  return { check, result };
}
