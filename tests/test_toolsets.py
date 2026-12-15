"""Tool-group selection: one connection must not have to expose all registered tools."""

from __future__ import annotations

import asyncio

import pytest

from browser_mcp.config import TOOL_GROUP_NAMES, AppSettings, parse_toolsets
from browser_mcp.mcp.server import TOOL_GROUP_BY_NAME, create_server, exposed_tool_names


def _names(settings: AppSettings) -> list[str]:
    """Return the sorted discovery surface for an isolated connection."""
    server = create_server(settings)

    async def list_names() -> list[str]:
        """Collect discovery names through the public SDK."""
        tools = await server.list_tools()
        return sorted(tool.name for tool in tools)

    return asyncio.run(list_names())


def test_every_group_covers_every_registered_tool() -> None:
    """The group table must stay in step with the tools the server registers."""
    assert set(_names(AppSettings(toolsets=parse_toolsets("legacy")))) == set(TOOL_GROUP_BY_NAME)
    assert len(TOOL_GROUP_BY_NAME) == 42
    assert set(TOOL_GROUP_NAMES) == set(TOOL_GROUP_BY_NAME.values())


def test_default_exposes_compact_catalog() -> None:
    """Default discovery exposes distinct operations without per-platform aliases."""
    names = _names(AppSettings())
    assert len(names) == 21
    assert set(names) - TOOL_GROUP_BY_NAME.keys() == {
        "browser_search",
        "site_comments",
        "site_download",
        "site_engagement",
        "site_video",
    }
    assert not any(name.endswith("_search") and name != "browser_search" for name in names)
    with pytest.raises(ValueError, match="unknown group"):
        parse_toolsets("legacy,core")


def test_core_and_search_are_the_small_default_set() -> None:
    """The two everyday groups stay well under half of the full surface."""
    names = _names(AppSettings(toolsets=frozenset({"core", "search"})))

    assert len(names) == 16
    assert "browser_read" in names
    assert "google_search" in names
    assert "xhs_search" not in names
    assert "zhihu_content" not in names


def test_platform_groups_are_isolated() -> None:
    """Selecting one platform must not drag in another platform's tools."""
    names = _names(AppSettings(toolsets=frozenset({"zhihu", "xhs"})))

    assert "zhihu_content" in names
    assert "xhs_note" in names
    assert "douyin_video" not in names
    assert "browser_read" not in names


def test_environment_selection_is_parsed(monkeypatch: pytest.MonkeyPatch) -> None:
    """The documented variable selects groups with the same validation."""
    monkeypatch.setenv("BROWSER_MCP_TOOLSETS", "core, search")

    settings = AppSettings.from_env()

    assert settings.toolsets == frozenset({"core", "search"})
    assert exposed_tool_names(settings.toolsets) is not None


def test_unknown_group_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    """A typo fails at startup and lists the valid groups."""
    monkeypatch.setenv("BROWSER_MCP_TOOLSETS", "core,bogus")

    with pytest.raises(ValueError, match="unknown group"):
        AppSettings.from_env()
