"""Check compact MCP routing, legacy compatibility and side-effect boundaries."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp_types import CallToolResult, ImageContent, TextContent

from browser_mcp.application import BrowserService
from browser_mcp.config import AppSettings
from browser_mcp.mcp.server import create_server
from browser_mcp.models import BrowserFetchPayload
from browser_mcp.sites.models import MediaDownloadResult
from tests.helpers import FakeBridge, allow_public_url_policy

XHS_URL = "https://www.xiaohongshu.com/explore/n1?xsec_token=a%2Bb"
DOUYIN_URL = "https://www.douyin.com/video/123"
BILIBILI_URL = "https://www.bilibili.com/video/BV1eaMH6gEDx/?p=2"


@pytest.fixture
def bridge(tmp_path: Path) -> FakeBridge:
    """Use deterministic local responses, including for account actions."""
    return FakeBridge(tmp_path / "extension")


@pytest.fixture
def server(tmp_path: Path, bridge: FakeBridge) -> MCPServer[None]:
    """Create a fresh default catalog bound to the test bridge."""
    settings = AppSettings(data_dir=tmp_path)
    service = BrowserService(settings, bridge=bridge, url_policy=allow_public_url_policy())
    return create_server(settings, service)


async def _call(server: MCPServer[None], name: str, **args: Any) -> dict[str, Any]:
    """Require successful unwrapped MCP structured content."""
    result = await server.call_tool(name, args)
    assert isinstance(result, CallToolResult) and not result.is_error
    assert result.structured_content is not None
    return result.structured_content


async def test_effect_hints_and_explicit_group_isolation(server: MCPServer[None]) -> None:
    """A restricted connection must never gain either a combined tool or an alias."""
    entries = {tool.name: tool for tool in await server.list_tools()}
    for name in ("browser_search", "site_video", "site_comments"):
        hints = entries[name].annotations
        assert hints and hints.read_only_hint
    download = entries["site_download"].annotations
    assert download and not download.read_only_hint and not download.destructive_hint
    change = entries["site_engagement"].annotations
    assert (
        change and not change.read_only_hint and change.destructive_hint and change.idempotent_hint
    )
    assert "enabled" in entries["site_engagement"].input_schema["required"]
    restricted = create_server(AppSettings(toolsets=frozenset({"core"})))
    for name in ("browser_search", "site_engagement", "xhs_like", "x_post"):
        with pytest.raises(ToolError, match="Unknown tool"):
            await restricted.call_tool(name, {})


@pytest.mark.parametrize(
    ("source", "options"),
    [
        ("google", {"limit": 2}),
        ("bing", {}),
        ("sogou", {}),
        ("reddit", {"sort": "top"}),
        ("x", {"sort": "latest"}),
        ("zhihu", {"search_type": "answer", "offset": 20}),
        ("bilibili", {"page": 3, "order": "pubdate"}),
        ("xhs", {"page": 2, "sort": "time_descending"}),
        ("douyin", {}),
    ],
)
async def test_search_adapters_match_direct_calls(
    server: MCPServer[None], bridge: FakeBridge, source: str, options: dict[str, object]
) -> None:
    """One source dispatch must preserve filters, native defaults, fields and readiness."""
    bridge.payload = BrowserFetchPayload(
        final_url="https://www.reddit.com/search/",
        html="""
        <shreddit-app user-logged-in="true"></shreddit-app>
        <div data-testid="search-post-unit">
          <a data-testid="post-title-text" href="/r/a/comments/abc/title/">Title</a>
        </div>
        <a data-testid="AppTabBar_Profile_Link" href="/test"></a>
        <article data-testid="tweet"><a href="/test/status/123"><time>now</time></a>
          <div data-testid="tweetText">Example</div></article>
        <a href="https://example.com/"><h3>Google</h3></a>
        <li class="b_algo"><h2><a href="https://example.com/">Bing</a></h2></li>
        <div class="rb"><h3><a href="https://example.com/">Sogou</a></h3></div>
        """,
    )
    bridge.site_responses[("zhihu.fetch", "search")] = {
        "data": [
            {"type": "search_result", "object": {"type": "article", "id": 5}},
            {"type": "search_result", "object": {"type": "answer", "id": 2, "question": {"id": 1}}},
        ],
        "paging": {"is_end": False},
    }
    bridge.site_responses[("bilibili.fetch", "search")] = {
        "code": 0,
        "data": {"numResults": 0, "numPages": 0, "result": []},
    }
    bridge.site_responses[("xhs.fetch", "search")] = {"data": {"items": [], "has_more": False}}
    bridge.site_responses[("douyin.fetch", "search")] = {
        "chunks": [
            {
                "data": [
                    {
                        "aweme_info": {
                            "aweme_id": "123",
                            "desc": "Example",
                            "author": {},
                            "statistics": {},
                        }
                    }
                ]
            }
        ]
    }
    before = await server.list_tools()
    new = await _call(server, "browser_search", source=source, keyword="test", **options)
    if source in {"google", "bing", "sogou", "reddit", "x"}:
        assert len(bridge.fetches) == 1 and bridge.fetches[0].wait_for is not None
    else:
        assert len(bridge.site_requests) == 1
    if source == "zhihu":
        assert bridge.site_requests[0][2] == {"keyword": "test", "type": "general", "offset": 20}
        assert [item["kind"] for item in new["items"]] == ["answer"]
        assert new["has_more"] and new["offset"] == 20
    if source == "douyin":
        assert bridge.site_requests[0][2]["limit"] == 20
    old = await _call(server, f"{source}_search", keyword="test", **options)
    assert new == old and "items" in new
    assert await server.list_tools() == before


@pytest.mark.parametrize(
    ("tool", "args"),
    [
        ("browser_search", {"source": "google", "keyword": "test", "page": 1}),
        ("browser_search", {"source": "x", "keyword": "test", "sort": "comments"}),
        ("browser_search", {"source": "xhs", "keyword": "test", "page": 0}),
        ("browser_read", {"extract": "structured", "url": XHS_URL, "max_comments": 2}),
        ("browser_read", {"session": "s", "extract": "structured", "max_comments": 101}),
        ("site_comments", {"url": BILIBILI_URL}),
        ("site_download", {"url": DOUYIN_URL, "media": "audio"}),
        ("site_download", {"url": BILIBILI_URL, "media": "images"}),
        ("site_download", {"url": XHS_URL, "max_file_mb": 0}),
        ("site_engagement", {"url": XHS_URL, "action": "like"}),
        ("site_engagement", {"url": DOUYIN_URL, "session": "s", "action": "like", "enabled": True}),
        (
            "site_engagement",
            {"url": "https://douyin.com.evil.org/video/123", "action": "like", "enabled": True},
        ),
    ],
)
async def test_invalid_combinations_never_dispatch(
    server: MCPServer[None], bridge: FakeBridge, tool: str, args: dict[str, object]
) -> None:
    """A wrong input cannot silently switch sites, open a tab or cause an action."""
    with pytest.raises(ToolError):
        await server.call_tool(tool, args)
    assert not bridge.site_requests and not bridge.fetches and not bridge.interactions


async def test_reddit_zero_comments_and_paging(server: MCPServer[None], bridge: FakeBridge) -> None:
    """A zero comment budget and all snapshot pages reuse the same fetched document."""
    url = "https://www.reddit.com/r/a/comments/abc/topic/"
    bridge.payload = BrowserFetchPayload(
        final_url=url,
        html='<shreddit-app user-logged-in="true"></shreddit-app>'
        '<shreddit-post id="t3_abc" permalink="/r/a/comments/abc/topic/" post-title="Hello">'
        '<p slot="text-body">body</p></shreddit-post>'
        '<shreddit-comment thingid="t1_c"><p slot="comment">Skip</p></shreddit-comment>',
    )
    page = await _call(
        server, "browser_read", session="s", extract="structured", max_comments=0, max_chars=24
    )
    content = page["content"]
    assert not page["complete"]
    while (offset := page["next_offset"]) is not None:
        page = await _call(
            server, "browser_read_page", snapshot_id=page["snapshot_id"], offset=offset
        )
        content += page["content"]
    assert len(bridge.fetches) == 1 and bridge.fetches[0].url is None
    old = await _call(server, "reddit_post", url=url, max_comments=0)
    assert len(bridge.fetches) == 2 and str(bridge.fetches[-1].url) == url
    assert json.loads(content) == old and old["comments"] == []


@pytest.mark.parametrize(("site", "url"), [("xhs", XHS_URL), ("douyin", DOUYIN_URL)])
async def test_resumable_comments_and_explicit_state(
    server: MCPServer[None], bridge: FakeBridge, site: str, url: str
) -> None:
    """Preserve the collector cursor and explicit false input on both fake sites."""
    bridge.site_responses[(site + ".fetch", "comments")] = {
        "complete": False,
        "session_id": "cursor",
        "pages": [],
        "scrolls": 1,
        "collected_total": 7,
        "budget_exhausted": True,
    }
    result = await _call(
        server, "site_comments", url=url, session_id="cursor", time_budget_seconds=7
    )
    assert result["session_id"] == "cursor" and result["collected_total"] == 7
    assert bridge.site_requests[0][2]["budgetMs"] == 7000
    assert bridge.site_requests[0][2]["sessionId"] == "cursor"
    for action in ("like", "collect"):
        bridge.site_responses[(site + ".mutate", action)] = {
            "platform": site,
            "action": action,
            "requested_state": False,
            "active": False,
            "changed": False,
            "post_id": "n1" if site == "xhs" else "123",
            "url": url,
        }
        receipt = await _call(server, "site_engagement", action=action, enabled=False, url=url)
        assert receipt["active"] is False and receipt["action"] == action
        assert bridge.site_requests[-1][2]["enabled"] is False
    assert len(bridge.site_requests) == 3


@pytest.mark.parametrize(
    ("url", "media", "method", "size"),
    [
        (BILIBILI_URL, "audio", "bilibili_download_audio", 2048),
        (BILIBILI_URL, "all", "bilibili_download_video", 2048),
        (XHS_URL, "images", "xhs_download", 1024),
        (DOUYIN_URL, "video", "douyin_download", 1024),
    ],
)
async def test_download_routing(
    server: MCPServer[None],
    monkeypatch: pytest.MonkeyPatch,
    url: str,
    media: str,
    method: str,
    size: int,
) -> None:
    """Check per-site defaults and Bilibili progress forwarding without downloading."""
    mocked = AsyncMock(
        return_value=MediaDownloadResult(
            platform="test", post_id="123", output_dir="/tmp", downloaded=0, total_bytes=0, items=()
        )
    )
    monkeypatch.setattr("browser_mcp.sites.SiteService." + method, mocked)
    result = await _call(server, "site_download", url=url, media=media)
    assert result["downloaded"] == 0
    mocked.assert_awaited_once()
    assert mocked.await_args and mocked.await_args.args[0].max_file_mb == size
    if url == BILIBILI_URL:
        assert callable(mocked.await_args.args[1])


async def test_douyin_blocked_batch_is_partial_and_keeps_thread_total(
    server: MCPServer[None], bridge: FakeBridge
) -> None:
    """A reply-page count must not replace the thread total during a blocked resume."""
    bridge.site_responses[("douyin.fetch", "comments")] = {
        "complete": False,
        "blocked_reason": "page_overlay",
        "session_id": "existing",
        "expected_count": 250,
        "collected_total": 12,
        "pages": [{"kind": "reply", "payload": {"total": 3, "comments": [{"cid": "2"}]}}],
    }
    result = await _call(
        server, "site_comments", url=DOUYIN_URL, session_id="existing", expand_replies=False
    )
    assert result["blocked_reason"] == "page_overlay" and not result["complete"]
    assert not result["overlay"]["screenshot_available"]
    assert "without guessing" in result["overlay"]["guidance"]
    assert result["total"] == 250 and result["session_id"] == "existing"
    assert result["fetched"] == 1 and not result["budget_exhausted"]
    assert bridge.site_requests[0][2]["expandReplies"] is False


@pytest.mark.parametrize(("site", "url"), [("xhs", XHS_URL), ("douyin", DOUYIN_URL)])
@pytest.mark.parametrize("legacy", [False, True])
async def test_overlay_image_and_resume(
    server: MCPServer[None], bridge: FakeBridge, site: str, url: str, legacy: bool
) -> None:
    """Return one image beside a partial batch and resume without a fresh login navigation."""
    name = site + "_comments" if legacy else "site_comments"
    key = (site + ".fetch", "comments")
    bridge.site_responses[key] = {
        "overlay": {"status": "blocked", "screenshot_data": "anBlZw=="},
        "blocked_reason": "page_overlay",
        "session_id": "cursor",
        "pages": [{"payload": {"comments": [{"cid": "1", "id": "1"}]}}],
        "complete": True,
    }
    result = await server.call_tool(name, {"url": url})
    assert isinstance(result, CallToolResult) and not result.is_error
    picture, text = result.content
    assert isinstance(picture, ImageContent) and picture.mime_type == "image/jpeg"
    assert picture.data == "anBlZw==" and isinstance(text, TextContent)
    data = result.structured_content
    assert data and json.loads(text.text) == data and picture.data not in text.text
    assert data["session_id"] == "cursor" and not data["complete"] and data["fetched"] == 1
    assert data["overlay"]["screenshot_available"] and "Report" in data["overlay"]["guidance"]
    assert len(bridge.fetches) == 1
    bridge.site_responses[key] = {"pages": [], "complete": True}
    resumed = await server.call_tool(name, {"url": url, "session_id": "cursor"})
    assert isinstance(resumed, CallToolResult) and resumed.structured_content
    assert len(resumed.content) == 1 and isinstance(resumed.content[0], TextContent)
    assert "overlay" not in resumed.structured_content and resumed.structured_content["complete"]
    assert len(bridge.fetches) == 1 and bridge.site_requests[-1][2]["sessionId"] == "cursor"


async def test_cleared_overlay_keeps_image_without_blocking_completion(
    server: MCPServer[None], bridge: FakeBridge
) -> None:
    """Keep transient evidence even when automatic continuation finishes the job."""
    bridge.site_responses[("douyin.fetch", "comments")] = {
        "overlay": {"status": "cleared", "screenshot_data": "anBlZw=="},
        "pages": [],
        "complete": True,
    }
    result = await server.call_tool("site_comments", {"url": DOUYIN_URL})
    assert isinstance(result, CallToolResult) and isinstance(result.content[0], ImageContent)
    data = result.structured_content
    assert data and data["complete"] and "blocked_reason" not in data
    assert data["overlay"]["status"] == "cleared"


@pytest.mark.parametrize(("site", "url"), [("xhs", XHS_URL), ("douyin", DOUYIN_URL)])
async def test_repeated_root_retains_new_inline_reply(
    server: MCPServer[None], bridge: FakeBridge, site: str, url: str
) -> None:
    """A resumed page can return a known root containing a previously unseen child."""
    reply = {"id": "new", "cid": "new"}
    root = {"id": "old", "cid": "old", "sub_comments": [reply], "reply_comment": [reply]}
    bridge.site_responses[(site + ".fetch", "comments")] = {
        "pages": [{"payload": {"comments": [root]}}],
        "new_ids": ["new"],
        "collected_total": 2,
        "complete": True,
    }
    result = await _call(server, "site_comments", url=url, session_id="resume")
    assert result["fetched"] == 1 and result["collected_total"] == 2
    assert result["items"][0]["comment_id"] == "new"
    assert result["items"][0]["root_comment_id"] == "old"
