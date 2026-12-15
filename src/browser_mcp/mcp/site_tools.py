"""Bind typed site adapters to operation-based tools and compatible direct calls."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from mcp.server.mcpserver.context import Context
from mcp_types import CallToolResult, ImageContent, TextContent, ToolAnnotations
from pydantic import BaseModel

from browser_mcp.mcp.catalog import BrowserServer
from browser_mcp.models import BrowserSessionName
from browser_mcp.sites import SiteService
from browser_mcp.sites.media import ProgressCallback
from browser_mcp.sites.models import (
    DEFAULT_COMMENT_BUDGET_SECONDS,
    DEFAULT_REDDIT_MAX_COMMENTS,
    BilibiliDownloadRequest,
    BilibiliDownloadResult,
    BilibiliSearchOrder,
    BilibiliSearchRequest,
    BilibiliSearchResult,
    BilibiliVideoRequest,
    BilibiliVideoResult,
    DouyinCommentsRequest,
    DouyinCommentsResult,
    DouyinDownloadRequest,
    DouyinSearchRequest,
    DouyinSearchResult,
    DouyinVideoRequest,
    DouyinVideoResult,
    MediaDownloadResult,
    MediaSelection,
    RedditPostRequest,
    RedditPostResult,
    RedditSearchRequest,
    RedditSearchResult,
    RedditSearchSort,
    SiteDocumentResult,
    SiteEngagementAction,
    SiteEngagementRequest,
    SiteEngagementResult,
    SiteLoginStatus,
    SitePageRequest,
    SitePlatform,
    WebSearchRequest,
    WebSearchResult,
    XhsCommentsRequest,
    XhsCommentsResult,
    XhsDownloadRequest,
    XhsNoteRequest,
    XhsNoteResult,
    XhsSearchRequest,
    XhsSearchResult,
    XhsSort,
    XhsUserNotesRequest,
    XhsUserNotesResult,
    XPostRequest,
    XPostResult,
    XSearchRequest,
    XSearchResult,
    XSearchSort,
    ZhihuContentRequest,
    ZhihuInvitationsRequest,
    ZhihuInvitationsResult,
    ZhihuSearchRequest,
    ZhihuSearchResult,
    ZhihuSearchType,
)


def _comment_result(batch: XhsCommentsResult | DouyinCommentsResult) -> CallToolResult:
    """Send the viewport as a native MCP image before the possibly long comment batch."""
    result = CallToolResult(
        content=[TextContent(text=batch.model_dump_json())],
        structured_content=batch.model_dump(mode="json"),
    )
    if batch.overlay and batch.overlay.image:
        result.content.insert(0, ImageContent(data=batch.overlay.image, mime_type="image/jpeg"))
    return result


def register_site_tools(
    server: BrowserServer, websites: SiteService, exposed: frozenset[str] | None
) -> None:
    """Register shared operations by default and respect explicit legacy group filters."""

    def _progress(ctx: Context) -> ProgressCallback:
        """Build a download-progress reporter bound to one MCP request context.

        `report_progress` is a no-op for callers that did not negotiate a progress
        token, so plain tool calls are unaffected. The reporter is best-effort:
        the downloader never propagates a reporting failure.
        """

        async def report(bytes_done: int, bytes_total: int | None) -> None:
            """Report a bounded download or progress with an unknown total."""
            if bytes_total is not None:
                await ctx.report_progress(
                    float(bytes_done),
                    float(bytes_total),
                    f"downloaded {bytes_done:,} of {bytes_total:,} bytes",
                )
            else:
                await ctx.report_progress(
                    float(bytes_done), None, f"downloaded {bytes_done:,} bytes"
                )

        return report

    async def _site_login_status(platform: SitePlatform) -> SiteLoginStatus:
        """Check one platform login state without executing the requested platform task."""
        return await websites.login_status(platform)

    async def _zhihu_search(
        keyword: str,
        search_type: ZhihuSearchType = ZhihuSearchType.CONTENT,
        offset: int = 0,
    ) -> ZhihuSearchResult:
        """Search Zhihu and return normalized questions, answers, and articles."""
        request = ZhihuSearchRequest(
            keyword=keyword,
            search_type=search_type,
            offset=offset,
        )
        return await websites.zhihu_search(request)

    async def _zhihu_content(
        url: str, max_chars: int = 10_000, session: BrowserSessionName | None = None
    ) -> SiteDocumentResult:
        """Read one Zhihu question, answer, or article into an immutable snapshot."""
        request = ZhihuContentRequest.model_validate({"url": url, "max_chars": max_chars})
        return await websites.zhihu_content(request, session)

    async def _zhihu_invitations(
        day: str | None = None,
        max_pages: int = 5,
    ) -> ZhihuInvitationsResult:
        """Read answer invitations for one China-calendar day from the logged-in account."""
        resolved_day = day or datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
        request = ZhihuInvitationsRequest.model_validate(
            {"day": resolved_day, "max_pages": max_pages}
        )
        return await websites.zhihu_invitations(request)

    async def _bilibili_search(
        keyword: str,
        page: int = 1,
        order: BilibiliSearchOrder = BilibiliSearchOrder.RELEVANCE,
    ) -> BilibiliSearchResult:
        """Search Bilibili videos and return normalized metadata."""
        request = BilibiliSearchRequest(keyword=keyword, page=page, order=order)
        return await websites.bilibili_search(request)

    async def _bilibili_video(url: str) -> BilibiliVideoResult:
        """Read one Bilibili BV/AV video and its selected multipart page metadata."""
        request = BilibiliVideoRequest.model_validate({"url": url})
        return await websites.bilibili_video(request)

    async def _bilibili_download_video(
        ctx: Context,
        url: str,
        output_dir: str | None = None,
        overwrite: bool = False,
        max_file_mb: int = 2_048,
    ) -> BilibiliDownloadResult:
        """Download one Bilibili page's video and companion audio tracks."""
        request = BilibiliDownloadRequest.model_validate(
            {
                "url": url,
                "output_dir": output_dir,
                "overwrite": overwrite,
                "max_file_mb": max_file_mb,
            }
        )
        return await websites.bilibili_download_video(request, _progress(ctx))

    async def _bilibili_download_audio(
        ctx: Context,
        url: str,
        output_dir: str | None = None,
        overwrite: bool = False,
        max_file_mb: int = 2_048,
    ) -> BilibiliDownloadResult:
        """Download only one Bilibili page's best compatible audio track."""
        request = BilibiliDownloadRequest.model_validate(
            {
                "url": url,
                "output_dir": output_dir,
                "overwrite": overwrite,
                "max_file_mb": max_file_mb,
            }
        )
        return await websites.bilibili_download_audio(request, _progress(ctx))

    async def _xhs_search(
        keyword: str,
        page: int = 1,
        sort: XhsSort = XhsSort.GENERAL,
    ) -> XhsSearchResult:
        """Search Xiaohongshu through its signed web UI request."""
        request = XhsSearchRequest(keyword=keyword, page=page, sort=sort)
        return await websites.xhs_search(request)

    async def _xhs_note(url: str, session: BrowserSessionName | None = None) -> XhsNoteResult:
        """Read one Xiaohongshu note URL returned by search or copied from Chrome."""
        request = XhsNoteRequest.model_validate({"url": url})
        return await websites.xhs_note(request, session)

    async def _xhs_like(
        url: str, enabled: bool = True, session: BrowserSessionName | None = None
    ) -> SiteEngagementResult:
        """Set one Xiaohongshu note's desired like state and verify the result."""
        request = SiteEngagementRequest.model_validate({"url": url, "enabled": enabled})
        return await websites.xhs_like(request, session)

    async def _xhs_collect(
        url: str, enabled: bool = True, session: BrowserSessionName | None = None
    ) -> SiteEngagementResult:
        """Set one Xiaohongshu note's desired collection state and verify the result."""
        request = SiteEngagementRequest.model_validate({"url": url, "enabled": enabled})
        return await websites.xhs_collect(request, session)

    async def _xhs_download(
        url: str,
        media: MediaSelection = MediaSelection.ALL,
        output_dir: str | None = None,
        overwrite: bool = False,
        max_file_mb: int = 1_024,
    ) -> MediaDownloadResult:
        """Download selected images or video from one Xiaohongshu note."""
        request = XhsDownloadRequest.model_validate(
            {
                "url": url,
                "media": media,
                "output_dir": output_dir,
                "overwrite": overwrite,
                "max_file_mb": max_file_mb,
            }
        )
        return await websites.xhs_download(request)

    async def _collect_comments(
        host: Literal["xhs", "douyin"],
        url: str,
        max_comments: int,
        session_id: str | None,
        time_budget_seconds: float,
        expand_replies: bool = True,
    ) -> CallToolResult:
        """Route compact and compatibility calls through the same multimodal response."""
        args = {
            "url": url,
            "max_comments": max_comments,
            "session_id": session_id,
            "time_budget_seconds": time_budget_seconds,
            "expand_replies": expand_replies,
        }
        if host == "xhs":
            result = await websites.xhs_comments(XhsCommentsRequest.model_validate(args))
        else:
            result = await websites.douyin_comments(DouyinCommentsRequest.model_validate(args))
        return _comment_result(result)

    async def _xhs_comments(
        url: str,
        max_comments: int = 500,
        session_id: str | None = None,
        time_budget_seconds: float = DEFAULT_COMMENT_BUDGET_SECONDS,
    ) -> Annotated[CallToolResult, XhsCommentsResult]:
        """Collect top-level comments and replies from one Xiaohongshu note."""
        return await _collect_comments("xhs", url, max_comments, session_id, time_budget_seconds)

    async def _xhs_user_notes(
        user_id: str | None = None,
        max_pages: int = 5,
    ) -> XhsUserNotesResult:
        """Read notes published by an account, defaulting to the logged-in account."""
        request = XhsUserNotesRequest(user_id=user_id, max_pages=max_pages)
        return await websites.xhs_user_notes(request)

    async def _douyin_search(keyword: str, limit: int = 20) -> DouyinSearchResult:
        """Search Douyin posts through the page's own signed streaming request."""
        return await websites.douyin_search(DouyinSearchRequest(keyword=keyword, limit=limit))

    async def _douyin_video(url: str) -> DouyinVideoResult:
        """Read one canonical Douyin video or image-post URL."""
        request = DouyinVideoRequest.model_validate({"url": url})
        return await websites.douyin_video(request)

    async def _douyin_like(url: str, enabled: bool = True) -> SiteEngagementResult:
        """Set one Douyin post's desired like state and verify the result."""
        request = SiteEngagementRequest.model_validate({"url": url, "enabled": enabled})
        return await websites.douyin_like(request)

    async def _douyin_collect(url: str, enabled: bool = True) -> SiteEngagementResult:
        """Set one Douyin post's desired collection state and verify the result."""
        request = SiteEngagementRequest.model_validate({"url": url, "enabled": enabled})
        return await websites.douyin_collect(request)

    async def _douyin_download(
        url: str,
        media: MediaSelection = MediaSelection.ALL,
        output_dir: str | None = None,
        overwrite: bool = False,
        max_file_mb: int = 1_024,
    ) -> MediaDownloadResult:
        """Download selected images or video from one Douyin post."""
        request = DouyinDownloadRequest.model_validate(
            {
                "url": url,
                "media": media,
                "output_dir": output_dir,
                "overwrite": overwrite,
                "max_file_mb": max_file_mb,
            }
        )
        return await websites.douyin_download(request)

    async def _douyin_comments(
        url: str,
        max_comments: int = 500,
        session_id: str | None = None,
        time_budget_seconds: float = DEFAULT_COMMENT_BUDGET_SECONDS,
    ) -> Annotated[CallToolResult, DouyinCommentsResult]:
        """Collect root comments and expanded replies from one Douyin post."""
        return await _collect_comments("douyin", url, max_comments, session_id, time_budget_seconds)

    async def _google_search(keyword: str, limit: int = 10) -> WebSearchResult:
        """Search Google and return normalized organic web results."""
        return await websites.google_search(WebSearchRequest(keyword=keyword, limit=limit))

    async def _bing_search(keyword: str, limit: int = 10) -> WebSearchResult:
        """Search Bing and return normalized organic web results."""
        return await websites.bing_search(WebSearchRequest(keyword=keyword, limit=limit))

    async def _sogou_search(keyword: str, limit: int = 10) -> WebSearchResult:
        """Search Sogou and return normalized web results."""
        return await websites.sogou_search(WebSearchRequest(keyword=keyword, limit=limit))

    async def _x_search(
        keyword: str,
        sort: XSearchSort = XSearchSort.TOP,
        limit: int = 10,
    ) -> XSearchResult:
        """Search X posts through the current Chrome session."""
        return await websites.x_search(XSearchRequest(keyword=keyword, sort=sort, limit=limit))

    async def _x_post(url: str, session: BrowserSessionName | None = None) -> XPostResult:
        """Read one X status URL from the rendered conversation page."""
        return await websites.x_post(XPostRequest.model_validate({"url": url}), session)

    async def _reddit_search(
        keyword: str,
        sort: RedditSearchSort = RedditSearchSort.RELEVANCE,
        limit: int = 10,
    ) -> RedditSearchResult:
        """Search Reddit posts through the rendered web interface."""
        request = RedditSearchRequest(keyword=keyword, sort=sort, limit=limit)
        return await websites.reddit_search(request)

    async def _reddit_post(
        url: str,
        max_comments: int = DEFAULT_REDDIT_MAX_COMMENTS,
        session: BrowserSessionName | None = None,
    ) -> RedditPostResult:
        """Read one Reddit post plus a bounded set of rendered comments."""
        request = RedditPostRequest.model_validate({"url": url, "max_comments": max_comments})
        return await websites.reddit_post(request, session)

    async def _site_read_page(
        snapshot_id: str,
        offset: int = 0,
        max_chars: int = 10_000,
    ) -> SiteDocumentResult:
        """Read a later page from an immutable website-specific document snapshot."""
        request = SitePageRequest(
            snapshot_id=snapshot_id,
            offset=offset,
            max_chars=max_chars,
        )
        return await websites.read_page(request)

    read = ToolAnnotations(
        read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=True
    )
    download = ToolAnnotations(
        read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=True
    )
    engagement = ToolAnnotations(
        read_only_hint=False, destructive_hint=True, idempotent_hint=True, open_world_hint=True
    )
    comments = read.model_copy(update={"idempotent_hint": False})
    local = read.model_copy(update={"open_world_hint": False})

    def bind(
        fn: Callable[..., Any], annotations: ToolAnnotations = read, *, shared: bool = False
    ) -> None:
        """Preserve original names, schemas, and effect annotations for old clients."""
        name = fn.__name__.removeprefix("_")
        if exposed is not None and name not in exposed:
            return
        register = server.add_alias if exposed is None and not shared else server.add_tool
        description = fn.__doc__
        if annotations is engagement and name != "site_engagement":
            description = f"{description} Obtain explicit user confirmation immediately before use."
        register(
            fn, name=name, description=description, annotations=annotations, structured_output=True
        )

    bind(_site_login_status, shared=True)
    bind(_zhihu_search)
    bind(_zhihu_content)
    bind(_zhihu_invitations, shared=True)
    bind(_bilibili_search)
    bind(_bilibili_video)
    bind(_bilibili_download_video, download)
    bind(_bilibili_download_audio, download)
    bind(_xhs_search)
    bind(_xhs_note)
    bind(_xhs_like, engagement)
    bind(_xhs_collect, engagement)
    bind(_xhs_download, download)
    bind(_xhs_comments, comments)
    bind(_xhs_user_notes, shared=True)
    bind(_douyin_search)
    bind(_douyin_video)
    bind(_douyin_like, engagement)
    bind(_douyin_collect, engagement)
    bind(_douyin_download, download)
    bind(_douyin_comments, comments)
    bind(_x_search)
    bind(_x_post)
    bind(_reddit_search)
    bind(_reddit_post)
    bind(_google_search)
    bind(_bing_search)
    bind(_sogou_search)
    bind(_site_read_page, local)

    if exposed is not None:
        return

    async def browser_search(
        source: Literal[
            "google", "bing", "sogou", "zhihu", "xhs", "douyin", "bilibili", "x", "reddit"
        ],
        keyword: str,
        limit: int | None = None,
        page: int | None = None,
        sort: XSearchSort | RedditSearchSort | XhsSort | None = None,
        search_type: ZhihuSearchType | None = None,
        offset: int | None = None,
        order: BilibiliSearchOrder | None = None,
    ) -> dict[str, Any]:
        """Search one source and return its items and native pagination fields.

        Google/Bing/Sogou/Douyin accept limit. X and Reddit accept limit and sort.
        XHS uses page and sort. Bilibili uses page and order. Zhihu uses search_type
        and offset. Zhihu answer filters one general page of 20 entries, so advance
        offset by 20 when has_more is true. Omit options to keep the source's defaults.
        """
        options = {
            "keyword": keyword,
            "limit": limit,
            "page": page,
            "sort": sort,
            "search_type": search_type,
            "offset": offset,
            "order": order,
        }
        args = {key: value for key, value in options.items() if value is not None}
        # Reject mismatched filters before opening a tab, using the adapter's own bounds.
        result: BaseModel
        if source == "zhihu":
            result = await websites.zhihu_search(
                ZhihuSearchRequest.model_validate(args, extra="forbid")
            )
        elif source == "xhs":
            result = await websites.xhs_search(
                XhsSearchRequest.model_validate(args, extra="forbid")
            )
        elif source == "bilibili":
            result = await websites.bilibili_search(
                BilibiliSearchRequest.model_validate(args, extra="forbid")
            )
        elif source == "douyin":
            result = await websites.douyin_search(
                DouyinSearchRequest.model_validate(args, extra="forbid")
            )
        elif source == "x":
            result = await websites.x_search(XSearchRequest.model_validate(args, extra="forbid"))
        elif source == "reddit":
            result = await websites.reddit_search(
                RedditSearchRequest.model_validate(args, extra="forbid")
            )
        else:
            engine = {
                "google": websites.google_search,
                "bing": websites.bing_search,
                "sogou": websites.sogou_search,
            }
            result = await engine[source](WebSearchRequest.model_validate(args, extra="forbid"))
        # A union return annotation would wrap the SDK result in an extra "result" object.
        return result.model_dump(mode="json")

    async def site_video(url: str) -> dict[str, Any]:
        """Read Douyin video/image post or Bilibili BV/AV metadata (use ?p=N for a part)."""
        host = _media_site(url)
        if host == "bilibili":
            return (await _bilibili_video(url)).model_dump(mode="json")
        if host == "douyin":
            return (await _douyin_video(url)).model_dump(mode="json")
        raise ValueError("For Xiaohongshu use browser_read with extract=structured")

    async def site_comments(
        url: str,
        max_comments: int = 500,
        session_id: str | None = None,
        time_budget_seconds: float = DEFAULT_COMMENT_BUDGET_SECONDS,
        expand_replies: bool = True,
    ) -> Annotated[CallToolResult, dict[str, Any]]:
        """Collect Xiaohongshu or Douyin comments and replies within a time budget.

        Set expand_replies=false to scroll without opening nested threads. Inline replies
        can still be returned. Resume within five minutes with the same URL and options only
        when session_id is present. An empty timeout without an overlay closes the tab.
        For an overlay, inspect the attached screenshot, report the visible
        issue to the user and follow overlay.guidance. Continue unaffected work. Resume a
        blocked thread after clearance without replaying the triggering click.
        Each call returns new items and the cumulative collected_total.
        """
        host = _media_site(url)
        if host == "bilibili":
            raise ValueError("site_comments supports Xiaohongshu and Douyin")
        return await _collect_comments(
            host, url, max_comments, session_id, time_budget_seconds, expand_replies
        )

    async def site_download(
        ctx: Context,
        url: str,
        media: Literal["all", "images", "video", "audio"] = "all",
        output_dir: str | None = None,
        overwrite: bool = False,
        max_file_mb: int | None = None,
    ) -> dict[str, Any]:
        """Download media to a local absolute directory or the default downloads folder.

        Xiaohongshu/Douyin support all, images or video (default 1024 MB per file).
        Bilibili supports audio or video with audio (all/video, default 2048 MB).
        """
        host = _media_site(url)
        if host == "bilibili":
            if media == "images":
                raise ValueError("Bilibili supports video or audio")
            tracks = _bilibili_download_audio if media == "audio" else _bilibili_download_video
            result = await tracks(
                ctx, url, output_dir, overwrite, 2048 if max_file_mb is None else max_file_mb
            )
        else:
            if media == "audio":
                raise ValueError("audio is only available for Bilibili")
            files = _xhs_download if host == "xhs" else _douyin_download
            result = await files(
                url,
                MediaSelection(media),
                output_dir,
                overwrite,
                1024 if max_file_mb is None else max_file_mb,
            )
        return result.model_dump(mode="json")

    async def site_engagement(
        url: str,
        action: SiteEngagementAction,
        enabled: bool,
        session: BrowserSessionName | None = None,
    ) -> SiteEngagementResult:
        """Set a Xiaohongshu or Douyin like or collection state after explicit user confirmation.

        Changes external account state. Only Xiaohongshu supports reusing a session.
        An already matching state sends no input. Never repeat an unconfirmed action.
        """
        host = _media_site(url)
        if host == "xhs":
            engage = _xhs_like if action is SiteEngagementAction.LIKE else _xhs_collect
            return await engage(url, enabled, session)
        if host != "douyin" or session is not None:
            raise ValueError(
                "Use a Xiaohongshu session or a Xiaohongshu/Douyin URL without session"
            )
        mutate = _douyin_like if action is SiteEngagementAction.LIKE else _douyin_collect
        return await mutate(url, enabled)

    bind(browser_search, shared=True)
    bind(site_video, shared=True)
    bind(site_comments, comments, shared=True)
    bind(site_download, download, shared=True)
    bind(site_engagement, engagement, shared=True)


def _media_site(url: str) -> Literal["xhs", "douyin", "bilibili"]:
    """Select by exact hostname and leave path and identity checks to the typed adapter."""
    host = urlsplit(url.strip()).hostname
    if host in {"xiaohongshu.com", "www.xiaohongshu.com"}:
        return "xhs"
    if host in {"douyin.com", "www.douyin.com"}:
        return "douyin"
    if host in {"bilibili.com", "www.bilibili.com"}:
        return "bilibili"
    raise ValueError("Expected a canonical Xiaohongshu, Douyin or Bilibili URL")
