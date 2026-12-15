"""Tests for unpacked extension installation and pairing metadata."""

import json
import os
from pathlib import Path
from typing import cast

from browser_mcp.bridge.bundle import ExtensionBundle
from browser_mcp.bridge.manager import BRIDGE_PATH


def test_bundle_is_refreshed_while_pairing_token_stays_stable(tmp_path: Path) -> None:
    """Repeated starts should update code without invalidating the loaded extension."""
    bundle = ExtensionBundle(tmp_path, tmp_path / "extension", 17_880, 10, BRIDGE_PATH)

    first = bundle.ensure_installed()
    second = bundle.ensure_installed()
    pairing = cast(
        dict[str, object],
        json.loads((first.directory / "pairing.json").read_text(encoding="utf-8")),
    )

    assert first.token == second.token
    assert first.build_id == second.build_id
    assert (first.directory / "manifest.json").is_file()
    assert (first.directory / "background.js").is_file()
    assert (first.directory / "content_inject.js").is_file()
    assert (first.directory / "content_bridge.js").is_file()
    assert (first.directory / "douyin_content_inject.js").is_file()
    assert (first.directory / "core/debugger_lifecycle.js").is_file()
    assert (first.directory / "douyin_comments.js").is_file()
    assert (first.directory / "douyin_content_bridge.js").is_file()
    assert (first.directory / "comment_collector.js").is_file()
    assert (first.directory / "comment_overlay.js").is_file()
    assert (first.directory / "comment_sessions.js").is_file()
    assert (first.directory / "interaction_confirmation.js").is_file()
    assert (first.directory / "xhs_comments.js").is_file()
    assert (first.directory / "xhs_search.js").is_file()
    assert (first.directory / "core/tab_manager.js").is_file()
    assert first.build_id in (first.directory / "build-info.js").read_text(encoding="utf-8")
    assert pairing["base_port"] == 17_880
    assert pairing["pool_size"] == 10
    assert pairing["path"] == BRIDGE_PATH
    assert pairing["token"] == first.token
    background = (first.directory / "background.js").read_text(encoding="utf-8")
    assert "const URL_CHECK_TIMEOUT_MS = 20000;" in background
    assert 'message.type === "browser.interact"' in background
    manifest = json.loads((first.directory / "manifest.json").read_text(encoding="utf-8"))
    assert "webNavigation" in manifest["permissions"]
    assert 'sendDebuggerCommand(debuggerTarget, "Page.captureScreenshot"' in background
    assert "captureBeyondViewport: false" in background
    tabs = (first.directory / "core/tab_manager.js").read_text(encoding="utf-8")
    assert (first.directory / "core/task_scheduler.js").is_file()
    assert (first.directory / "core/operation_budget.js").is_file()
    assert "browser.windows.create" in tabs
    assert "focused: false" in tabs
    assert "chrome.tabs.update(tabId, { url, active: true })" not in background
    assert "chrome.tabs.update(tabId, { url })" in background
    assert "chrome.tabs.captureVisibleTab" not in background
    assert "async function executeTrustedClick" in background
    click_implementation = background.split("async function executeTrustedClick", 1)[1].split(
        "/** CDP definitions for the bounded key set", 1
    )[0]
    assert ".click()" not in click_implementation
    assert "await dispatchTrustedPointerMove(debuggerTarget, clickPoint)" in click_implementation
    assert "await readInteractionHoverNode(debuggerTarget, clickPoint)" in click_implementation
    assert (
        "await dispatchTrustedPointClick(debuggerTarget, clickPoint, budget)"
        in click_implementation
    )
    assert "DOM.resolveNode" not in click_implementation
    assert "querySelector" not in click_implementation
    assert 'sendDebuggerCommand(debuggerTarget, "DOM.getNodeForLocation"' in background
    assert "async function releaseBridgeDebuggersForPort" in background
    release_implementation = background.split("async function releaseBridgeDebuggersForPort", 1)[
        1
    ].split("/** Give a dropped connection", 1)[0]
    assert "chrome.windows.remove" not in release_implementation
    assert "deleteInteractionSession" not in release_implementation
    assert "closeBackgroundTabsForPort" not in release_implementation
    close_handler = background.split("socket.onclose = () => {", 1)[1].split("};", 1)[0]
    assert "void releaseBridgeDebuggersForPort(port);" in close_handler
    assert "scheduleOrphanCleanup(port);" in close_handler
    assert "cleanupBridgeSessionsForPort" not in close_handler
    assert (
        "cancelOrphanCleanup(port);\n      void cleanupBridgeSessionsForPort(port);" in background
    )
    assert "ORPHAN_GRACE_MINUTES" in background
    assert "async function executeTrustedPress" in background
    assert "async function executeDomPress" not in background
    press_implementation = background.split("async function executeTrustedPress", 1)[1].split(
        "/** Bring one referenced element into view", 1
    )[0]
    assert 'sendDebuggerCommand(debuggerTarget, "Input.dispatchKeyEvent"' in (press_implementation)
    assert "new KeyboardEvent" not in press_implementation
    assert "requestSubmit" not in press_implementation
    assert ".click()" not in press_implementation
    assert "TRUSTED_KEY_DEFINITIONS" in background
    scroll_implementation = background.split("async function executeScroll", 1)[1].split(
        "/** Enter text through Chrome", 1
    )[0]
    assert 'type: "mouseWheel"' in scroll_implementation
    assert "window.scrollBy" not in scroll_implementation
    assert "await resolveScrollPoint(tabId, args)" in scroll_implementation
    assert "async function readInteractionHoverNode" in background
    assert "async function captureVisualClickState" in background
    assert 'sendDebuggerCommand(debuggerTarget, "Page.getLayoutMetrics"' in background
    assert (
        'if (action !== "click" && action !== "dialog") '
        "await removeForeignExtensionFrames(tabId, state.budget);" in background
    )
    assert "async function focusManagedInteractionWindow" in background
    assert "chrome.windows.update(managedWindowId, { focused: true })" in background
    assert "async function restoreInteractionWindowFocus" in background
    lifecycle = (first.directory / "core/debugger_lifecycle.js").read_text(encoding="utf-8")
    assert 'method === "Page.javascriptDialogOpening"' in lifecycle
    assert 'method === "Page.javascriptDialogClosed"' in lifecycle
    assert '"Page.handleJavaScriptDialog"' in background
    assert "async function executeNativeDialog" in background
    assert "function interactionDialogVisualState" in background
    assert "function isStaleInteractionReferenceError" in background
    assert "click skipped and visual state refreshed" in background
    assert "targets: visual.clickTargets" in background
    assert "elements: visual.state.elements" in background
    assert (
        "await interactionDebuggerSession(state, session, tabId, state.budget.deadline)"
        in background
    )
    assert "async function executeInteractionFrames" in background
    assert "chrome.webNavigation.getAllFrames({ tabId })" in background
    assert "target: { tabId, frameIds: [frame.frameId] }" in background
    assert "chrome-extension|moz-extension|safari-web-extension" in background
    assert "function isForeignExtensionFrameError" in background
    assert "async function removeForeignExtensionFrames" in background
    assert 'root.querySelectorAll("iframe[src],frame[src]")' in background
    assert "Child frames were skipped because a browser extension owns" in background
    assert 'sendDebuggerCommand(debuggerTarget, "Page.getFrameTree"' in background
    assert 'sendDebuggerCommand(debuggerTarget, "Page.createIsolatedWorld"' in background
    assert 'sendDebuggerCommand(debuggerTarget, "DOM.describeNode"' in background
    assert 'sendDebuggerCommand(debuggerTarget, "Input.insertText"' in background
    assert 'sendDebuggerCommand(debuggerTarget, "Input.dispatchKeyEvent"' in background
    assert 'String(args.coordinate_space || "screenshot")' in background
    assert "const scaleDifference = Math.abs(scaleX - scaleY)" in background
    assert "createImageBitmap(blob)" in background
    assert 'referenceAttribute = "data-browser-mcp-ref"' in background
    assert "crypto.randomUUID().slice(0, 8)" in background
    collector = (first.directory / "comment_collector.js").read_text(encoding="utf-8")
    xhs_comments = (first.directory / "xhs_comments.js").read_text(encoding="utf-8")
    douyin_comments = (first.directory / "douyin_comments.js").read_text(encoding="utf-8")
    assert 'document.querySelector(".note-scroller")' in xhs_comments
    assert 'type: "mouseWheel"' in background
    assert "scrollerRect.left + scrollerRect.width / 2" in xhs_comments
    assert "wheelDelta * loop.scrollDirection" in xhs_comments
    assert "const DEFAULT_COMMENT_BUDGET_MS = 40000;" in collector
    assert 'from "./comment_sessions.js"' in background
    sessions = (first.directory / "comment_sessions.js").read_text(encoding="utf-8")
    assert "export function findCommentSession" in sessions
    assert "export async function suspendCommentSession" in sessions
    # A shutting-down client must reclaim only its own suspended collections.
    assert "export async function closeCommentSessionsForPort" in sessions
    assert "closeCommentSessionsForPort(port)" in background
    # Read tabs go through one entry point so a bridge disconnect can close what an evicted
    # service worker left behind, instead of leaking read tabs into the user's tab strip.
    # Visual sessions may create tabs only in their dedicated managed window.
    assert "chrome.tabs.create(" not in background
    assert "chrome.windows.create(" not in background
    assert 'browser.tabs.create({ windowId, url: "about:blank", active: false })' in tabs
    assert "openBackgroundTab(" in background
    assert "export function createTemporaryTabs" in tabs
    assert "void temporaryTabs.sweep()" in background
    # Several paired processes share one Chrome profile: one shutting down must close only its
    # own read tabs, never another client's in-flight read.
    assert "closeBackgroundTabsForPort(port)" in background
    # Chrome paints its debugging infobar in every window of the profile for as long as any
    # attachment is held, so ordinary reads must never attach: only the xhr capture may.
    assert 'const capturesXhr = extract === "xhr";' in background
    assert 'openBackgroundTab({ url: capturesXhr ? "about:blank" : url }, state)' in background
    assert "if (!ui.clicked && adapter.scroll)" in collector
    assert "scroller.scrollTop = scroller.scrollHeight" not in xhs_comments
    xhs_note = (first.directory / "xhs_note.js").read_text(encoding="utf-8")
    assert "function readXhsNoteRuntimeState" in xhs_note
    assert "window.__INITIAL_STATE__?.note?.noteDetailMap" in xhs_note
    assert "func: readXhsNoteRuntimeState" in xhs_note
    assert 'message.action === "comments"' in background
    assert 'message.type === "douyin.fetch"' in background
    assert 'message.type === "bilibili.fetch"' in background
    assert "async function runBilibiliSearch" in background
    assert "async function readBilibiliSearchPageTab" in background
    assert "Bilibili rendered search page exposed no video cards" in background
    assert "async function runBilibiliVideo" in background
    assert "window.__playinfo__" in background
    assert 'message.type === "bridge.shutdown"' in background
    assert "async function cleanupBridgeSessionsForPort" in tabs
    assert "if (state.socket !== socket) return;" in background
    assert 'message.type === "xhs.mutate"' in background
    assert 'message.type === "douyin.mutate"' in background
    assert "function readXhsEngagementControl" in background
    assert 'inactive: "#collected"' not in background
    assert 'active: "#collected"' in background
    assert "function readDouyinEngagementControl" in background
    assert 'data-e2e="video-player-digg"' in background
    assert 'data-e2e="detail-video-info"' in background
    assert 'data-e2e="video-share-icon-container"' in background
    assert "async function dispatchTrustedPointClick" in background
    assert "the click was not retried" in background
    assert "Chrome did not create an isolated tab" in tabs
    xhs_mutation = background.split("async function runXhsMutation", 1)[1].split(
        "/** Navigate the real XHS search UI", 1
    )[0]
    assert "await executeTrustedClick(debuggerSession.target, live.point" in xhs_mutation
    assert "await interactionTab(" in xhs_mutation
    assert "createEngagementWindow(" not in xhs_mutation
    assert 'url: "https://www.douyin.com/"' in background
    assert "temporaryTabs.rendered(" in background
    assert "width: 1512" in background
    assert "height: 900" in background
    assert "function handleObservedDouyinResponse" in background
    assert "/general\\/search\\/stream" in background
    assert "collectComments(douyinComments," in background
    assert "collectComments(xhsComments," in background
    assert "Douyin rendered comment stream was not found" in douyin_comments

    if os.name != "nt":
        token_mode = (tmp_path / "pairing-token").stat().st_mode & 0o777
        pairing_mode = (first.directory / "pairing.json").stat().st_mode & 0o777
        assert token_mode == 0o600
        assert pairing_mode == 0o600


def test_extension_and_server_gate_the_same_interaction_actions() -> None:
    """Both layers hold their own allowlist, so a new action must be wired into each."""
    import re

    from browser_mcp.bridge.manager import INTERACTION_ACTIONS

    background = Path(__file__).resolve().parents[1] / "extension" / "background.js"
    declaration = re.search(
        r"const INTERACTION_ACTIONS = \[(.*?)\];", background.read_text(encoding="utf-8"), re.DOTALL
    )

    assert declaration is not None, "extension must declare INTERACTION_ACTIONS"
    assert set(re.findall(r'"([a-z_]+)"', declaration.group(1))) == set(INTERACTION_ACTIONS)
