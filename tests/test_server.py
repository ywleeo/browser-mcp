"""In-process tests for MCP tool registration and result conversion."""

import json
from pathlib import Path
from typing import cast

import pytest
from mcp.server.mcpserver.exceptions import ToolError
from mcp_types import CallToolResult, ImageContent, TextContent

from browser_mcp.application import BrowserService
from browser_mcp.bridge import BridgeRequestError
from browser_mcp.config import AppSettings, parse_toolsets
from browser_mcp.mcp.server import create_server
from browser_mcp.models import BrowserActionStatus, BrowserFetchPayload, BrowserVisualResult
from tests.helpers import FakeBridge, allow_public_url_policy


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("url", "tool", "payload", "identity"),
    [
        (
            "https://x.com/alice/status/123",
            "x_post",
            {
                "html": '<article data-testid="tweet"><a href="/alice/status/123">'
                '<time datetime="2026-12-11">Dec 11</time></a>'
                '<div data-testid="tweetText">Structured post</div></article>'
            },
            {"post_id": "123"},
        ),
        (
            "https://www.xiaohongshu.com/explore/n1?xsec_token=fixture",
            "xhs_note",
            {
                "html": "",
                "site_data": {"note": {"noteDetailMap": {"n1": {"note": {"title": "Note"}}}}},
            },
            {"note_id": "n1"},
        ),
        (
            "https://www.zhihu.com/question/123/answer/456",
            "zhihu_content",
            {
                "html": '<script id="js-initialData">{"initialState":{"entities":'
                '{"questions":{"123":{"title":"问题"}},'
                '"answers":{"456":{"content":"<p>回答正文</p>"}}}}}</script>'
            },
            {"platform": "zhihu", "kind": "answer", "title": "问题"},
        ),
        (
            "https://www.reddit.com/r/python/comments/abc123/topic/",
            "reddit_post",
            {
                "html": '<shreddit-post id="t3_abc123" post-title="Title" '
                'permalink="/r/python/comments/abc123/topic/">'
                '<p slot="text-body">Body</p></shreddit-post>'
                '<shreddit-comment thingid="t1_c1">'
                '<p slot="comment">First comment</p></shreddit-comment>'
            },
            {"post_id": "abc123", "body": "Body"},
        ),
    ],
)
async def test_structured_browser_read_reuses_legacy_parsers_and_session(
    tmp_path: Path, url: str, tool: str, payload: dict[str, object], identity: dict[str, str]
) -> None:
    """A core-only client can extract a post; the old name uses the same session and fields."""
    settings = AppSettings(data_dir=tmp_path)
    bridge = FakeBridge(
        tmp_path / "extension", BrowserFetchPayload.model_validate({"final_url": url, **payload})
    )
    service = BrowserService(settings, bridge=bridge, url_policy=allow_public_url_policy())
    core = create_server(AppSettings(data_dir=tmp_path, toolsets=frozenset({"core"})), service)
    browser_result = cast(
        CallToolResult,
        await core.call_tool("browser_read", {"session": "post", "extract": "structured"}),
    )
    legacy = cast(
        CallToolResult,
        await create_server(settings, service).call_tool(tool, {"url": url, "session": "post"}),
    )
    assert tool not in {entry.name for entry in await core.list_tools()}
    assert browser_result.structured_content is not None
    rendered = json.loads(str(browser_result.structured_content["content"]))
    assert legacy.structured_content is not None
    if tool == "zhihu_content":
        assert rendered == {
            field: legacy.structured_content[field]
            for field in ("platform", "kind", "url", "title", "content")
        }
        assert "回答正文" in rendered["content"]
    else:
        assert rendered == legacy.structured_content
    assert all(rendered[key] == value for key, value in identity.items())
    assert len(bridge.fetches) == 2
    assert all(request.url is None and request.session == "post" for request in bridge.fetches)


@pytest.mark.asyncio
async def test_browser_click_preserves_receipt_when_no_screenshot_is_available(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The action receipt remains machine-readable when observation fails after input."""
    settings = AppSettings(data_dir=tmp_path)
    bridge = FakeBridge(tmp_path / "extension")
    condition = {"kind": "text_visible", "value": "Order received"}

    async def fail_observation(action: str, args: dict[str, object]) -> BrowserVisualResult:
        """Simulate a screenshot failure after Chrome acknowledged the click."""
        assert action == "click"
        assert args["wait_for"] == condition
        assert args["action_id"] == "submit-order"
        raise BridgeRequestError(
            "screenshot failed",
            BrowserActionStatus(input="sent", condition="not_checked", action_id="submit-order"),
        )

    monkeypatch.setattr(bridge, "interact", fail_observation)
    app = BrowserService(settings, bridge=bridge, url_policy=allow_public_url_policy())
    result = cast(
        CallToolResult,
        await create_server(settings, app).call_tool(
            "browser_click",
            {"element_id": "e1", "action_id": "submit-order", "wait_for": condition},
        ),
    )
    assert result.is_error
    assert result.structured_content is not None
    assert result.structured_content["action_status"] == {
        "input": "sent",
        "condition": "not_checked",
        "replayed": False,
        "action_id": "submit-order",
    }


@pytest.mark.asyncio
async def test_server_exposes_completed_read_and_interaction_tools(tmp_path: Path) -> None:
    """The public tool surface should describe read and interaction risk accurately."""
    settings = AppSettings(data_dir=tmp_path, toolsets=parse_toolsets("legacy"))
    service = BrowserService(
        settings,
        bridge=FakeBridge(tmp_path / "extension"),
        url_policy=allow_public_url_policy(),
    )
    server = create_server(settings, service)

    tools = await server.list_tools()
    names = [tool.name for tool in tools]

    assert names == [
        "browser_status",
        "browser_read",
        "browser_read_page",
        "browser_snapshot",
        "browser_close_session",
        "browser_click",
        "browser_dialog",
        "browser_tabs",
        "browser_scroll",
        "browser_type",
        "browser_press",
        "browser_select",
        "browser_upload",
        "site_login_status",
        "zhihu_search",
        "zhihu_content",
        "zhihu_invitations",
        "bilibili_search",
        "bilibili_video",
        "bilibili_download_video",
        "bilibili_download_audio",
        "xhs_search",
        "xhs_note",
        "xhs_like",
        "xhs_collect",
        "xhs_download",
        "xhs_comments",
        "xhs_user_notes",
        "douyin_search",
        "douyin_video",
        "douyin_like",
        "douyin_collect",
        "douyin_download",
        "douyin_comments",
        "x_search",
        "x_post",
        "reddit_search",
        "reddit_post",
        "google_search",
        "bing_search",
        "sogou_search",
        "site_read_page",
    ]
    assert all(tool.annotations is not None for tool in tools)
    annotations = {tool.name: tool.annotations for tool in tools}
    snapshot_annotations = annotations["browser_snapshot"]
    scroll_annotations = annotations["browser_scroll"]
    click_annotations = annotations["browser_click"]
    dialog_annotations = annotations["browser_dialog"]
    type_annotations = annotations["browser_type"]
    press_annotations = annotations["browser_press"]
    xhs_download_annotations = annotations["xhs_download"]
    douyin_download_annotations = annotations["douyin_download"]
    bilibili_video_download_annotations = annotations["bilibili_download_video"]
    xhs_like_annotations = annotations["xhs_like"]
    douyin_collect_annotations = annotations["douyin_collect"]
    assert snapshot_annotations is not None and snapshot_annotations.read_only_hint is True
    assert scroll_annotations is not None and scroll_annotations.read_only_hint is True
    assert click_annotations is not None and click_annotations.read_only_hint is False
    assert click_annotations.destructive_hint is True
    assert dialog_annotations is not None and dialog_annotations.destructive_hint is True
    assert type_annotations is not None and type_annotations.read_only_hint is False
    assert press_annotations is not None and press_annotations.destructive_hint is True
    assert xhs_download_annotations is not None
    assert xhs_download_annotations.read_only_hint is False
    assert xhs_download_annotations.destructive_hint is False
    assert douyin_download_annotations is not None
    assert douyin_download_annotations.idempotent_hint is False
    assert bilibili_video_download_annotations is not None
    assert bilibili_video_download_annotations.read_only_hint is False
    assert bilibili_video_download_annotations.destructive_hint is False
    assert xhs_like_annotations is not None
    assert xhs_like_annotations.read_only_hint is False
    assert xhs_like_annotations.destructive_hint is True
    assert xhs_like_annotations.idempotent_hint is True
    assert douyin_collect_annotations is not None
    assert douyin_collect_annotations.destructive_hint is True
    assert tools[0].annotations is not None
    assert tools[0].annotations.open_world_hint is False
    assert tools[1].annotations is not None
    assert tools[1].annotations.open_world_hint is True


@pytest.mark.asyncio
async def test_browser_snapshot_returns_native_image_elements_and_structured_state(
    tmp_path: Path,
) -> None:
    """Visual state must be directly visible to agents without base64 in the JSON text."""
    settings = AppSettings(data_dir=tmp_path)
    bridge = FakeBridge(tmp_path / "extension")
    service = BrowserService(
        settings,
        bridge=bridge,
        url_policy=allow_public_url_policy(),
    )

    result = cast(
        CallToolResult,
        await create_server(settings, service).call_tool(
            "browser_snapshot",
            {"url": "https://example.com/form"},
        ),
    )

    assert result.is_error is False
    assert isinstance(result.content[0], ImageContent)
    assert result.content[0].mime_type == "image/jpeg"
    assert isinstance(result.content[1], TextContent)
    assert "/9j/2Q==" not in result.content[1].text
    assert result.structured_content is not None
    state = cast(dict[str, object], result.structured_content)
    assert state["action"] == "snapshot"
    viewport = cast(dict[str, object], state["viewport"])
    assert viewport["screenshot_width"] == 2560
    assert viewport["screenshot_height"] == 1440
    assert cast(list[dict[str, object]], state["elements"])[0]["element_id"] == "e1"
    assert bridge.interactions == [
        ("snapshot", {"wait_ms": 500, "url": "https://example.com/form"})
    ]


@pytest.mark.asyncio
async def test_named_visual_sessions_are_exposed_and_forwarded(tmp_path: Path) -> None:
    """Agents can open, target and close a session directly through the MCP tool surface."""
    settings = AppSettings(data_dir=tmp_path)
    bridge = FakeBridge(tmp_path / "extension")
    server = create_server(
        settings,
        BrowserService(settings, bridge=bridge, url_policy=allow_public_url_policy()),
    )
    tools = {tool.name: tool for tool in await server.list_tools()}
    for action in ("snapshot", "click", "dialog", "scroll", "type", "press", "select", "upload"):
        assert "session" in tools[f"browser_{action}"].input_schema["properties"]

    snapshot = await server.call_tool(
        "browser_snapshot", {"url": "https://example.com/", "session": "form", "keep_open": True}
    )
    assert isinstance(snapshot, CallToolResult) and not snapshot.is_error
    scroll = await server.call_tool("browser_scroll", {"session": "form"})
    assert isinstance(scroll, CallToolResult) and not scroll.is_error
    closed = await server.call_tool("browser_close_session", {"session": "form"})
    assert isinstance(closed, CallToolResult) and not closed.is_error
    assert closed.structured_content == {"session": "form", "closed": True}
    assert bridge.interactions[0][1]["keep_open"] is True
    assert [args["session"] for _, args in bridge.interactions] == ["form"] * 3


@pytest.mark.asyncio
async def test_browser_status_has_structured_and_text_content(tmp_path: Path) -> None:
    """Structured output should remain usable by clients that only render text."""
    settings = AppSettings(data_dir=tmp_path)
    service = BrowserService(
        settings,
        bridge=FakeBridge(tmp_path / "extension"),
        url_policy=allow_public_url_policy(),
    )
    result = cast(
        CallToolResult,
        await create_server(settings, service).call_tool("browser_status", {}),
    )

    assert result.is_error is False
    assert result.structured_content is not None
    structured = cast(dict[str, object], result.structured_content)
    assert structured["state"] == "disconnected"
    assert result.content
    first_content = result.content[0]
    assert isinstance(first_content, TextContent)
    rendered = cast(dict[str, object], json.loads(first_content.text))
    assert rendered["bridge_port_pool"] == [17_880, 17_889]


@pytest.mark.asyncio
async def test_browser_read_returns_a_structured_snapshot_without_stopping_server(
    tmp_path: Path,
) -> None:
    """Fetch MVP should return structured content and leave later status calls healthy."""
    settings = AppSettings(data_dir=tmp_path)
    service = BrowserService(
        settings,
        bridge=FakeBridge(tmp_path / "extension"),
        url_policy=allow_public_url_policy(),
    )
    server = create_server(settings, service)

    result = cast(
        CallToolResult,
        await server.call_tool(
            "browser_read",
            {"url": "https://example.com", "extract": "text"},
        ),
    )
    healthy = cast(CallToolResult, await server.call_tool("browser_status", {}))

    assert result.is_error is False
    assert result.structured_content is not None
    assert healthy.is_error is False


@pytest.mark.asyncio
async def test_browser_read_accepts_a_session_as_its_only_source(tmp_path: Path) -> None:
    """The public tool reads the session and uses its current URL for immutable pagination."""
    settings = AppSettings(data_dir=tmp_path)
    bridge = FakeBridge(tmp_path / "extension")
    service = BrowserService(settings, bridge=bridge, url_policy=allow_public_url_policy())
    server = create_server(settings, service)

    result = cast(
        CallToolResult,
        await server.call_tool("browser_read", {"session": "research", "extract": "text"}),
    )
    assert result.is_error is False
    assert result.structured_content is not None
    assert result.structured_content["url"] == bridge.payload.final_url
    assert bridge.fetches[0].session == "research"
    assert bridge.fetches[0].url is None
    assert bridge.fetches[0].wait_ms == 0

    for invalid in ({}, {"url": "https://example.com/", "session": "research"}):
        with pytest.raises(ToolError, match="exactly one of url or session"):
            await server.call_tool("browser_read", invalid)
    with pytest.raises(ToolError, match="XHR capture requires a URL"):
        await server.call_tool("browser_read", {"session": "research", "extract": "xhr"})
    assert len(bridge.fetches) == 1


@pytest.mark.asyncio
async def test_platform_tool_returns_login_prompt_without_executing_task(tmp_path: Path) -> None:
    """MCP callers should receive an actionable error when the platform is logged out."""
    settings = AppSettings(data_dir=tmp_path)
    bridge = FakeBridge(tmp_path / "extension")
    bridge.logged_in_sites["x"] = False
    service = BrowserService(
        settings,
        bridge=bridge,
        url_policy=allow_public_url_policy(),
    )

    with pytest.raises(ToolError, match="本次任务未执行"):
        await create_server(settings, service).call_tool(
            "x_search",
            {"keyword": "不应执行"},
        )

    assert len(bridge.fetches) == 1
