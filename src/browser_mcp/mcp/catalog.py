"""Per-connection tool discovery and backward-compatible MCP dispatch."""

from __future__ import annotations

from collections.abc import Callable
from functools import partial
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.context import Context
from mcp_types import CallToolResult, InputRequiredResult, Tool

# Explicit group selections retain the original names and never admit implicit aliases.
TOOL_GROUP_BY_NAME: dict[str, str] = {
    "browser_click": "core",
    "browser_close_session": "core",
    "browser_dialog": "core",
    "browser_press": "core",
    "browser_read": "core",
    "browser_read_page": "core",
    "browser_scroll": "core",
    "browser_select": "core",
    "browser_snapshot": "core",
    "browser_status": "core",
    "browser_tabs": "core",
    "browser_type": "core",
    "browser_upload": "core",
    "site_login_status": "site",
    "site_read_page": "site",
    "google_search": "search",
    "bing_search": "search",
    "sogou_search": "search",
    "zhihu_search": "zhihu",
    "zhihu_content": "zhihu",
    "zhihu_invitations": "zhihu",
    "xhs_search": "xhs",
    "xhs_note": "xhs",
    "xhs_comments": "xhs",
    "xhs_download": "xhs",
    "xhs_like": "xhs",
    "xhs_collect": "xhs",
    "xhs_user_notes": "xhs",
    "douyin_search": "douyin",
    "douyin_video": "douyin",
    "douyin_comments": "douyin",
    "douyin_download": "douyin",
    "douyin_like": "douyin",
    "douyin_collect": "douyin",
    "bilibili_search": "bilibili",
    "bilibili_video": "bilibili",
    "bilibili_download_audio": "bilibili",
    "bilibili_download_video": "bilibili",
    "reddit_search": "reddit",
    "reddit_post": "reddit",
    "x_search": "x",
    "x_post": "x",
}


def exposed_tool_names(toolsets: frozenset[str] | None) -> frozenset[str] | None:
    """Return the tool names the selected groups expose, or None for compact discovery."""
    if toolsets is None:
        return None
    return frozenset(name for name, group in TOOL_GROUP_BY_NAME.items() if group in toolsets)


class BrowserServer(MCPServer[None]):
    """Keep old direct calls working without building their schemas at startup."""

    def __init__(self, **kwargs: Any) -> None:
        """Give each connection its own set of deferred registrations."""
        super().__init__(**kwargs)
        self._compatibility: dict[str, Callable[[], None]] = {}
        self._loaded: set[str] = set()

    def add_alias(self, fn: Callable[..., Any], *, name: str, **kwargs: Any) -> None:
        """Remember a typed legacy binding without advertising it to new clients."""
        self._compatibility[name] = partial(self.add_tool, fn, name=name, **kwargs)

    async def list_tools(self) -> list[Tool]:
        """Keep discovery stable even after a cached client invokes an old name."""
        return [tool for tool in await super().list_tools() if tool.name not in self._compatibility]

    async def call_tool(
        self, name: str, arguments: dict[str, Any], context: Context[None, Any] | None = None
    ) -> CallToolResult | InputRequiredResult:
        """Compile a legacy schema once and let the SDK handle validation and context."""
        if name in self._compatibility and name not in self._loaded:
            # Registration is synchronous, so concurrent requests cannot race this block.
            self._compatibility[name]()
            self._loaded.add(name)
        return await super().call_tool(name, arguments, context)
