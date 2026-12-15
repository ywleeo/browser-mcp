"""Application orchestration for isolated website-specific read adapters."""

from __future__ import annotations

from datetime import datetime, time
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

from pydantic import HttpUrl

from browser_mcp.application import BrowserService
from browser_mcp.config import DEFAULT_DATA_DIR
from browser_mcp.models import (
    BrowserFetchPayload,
    BrowserPageCondition,
    BrowserReadRequest,
    BrowserReadResult,
    BrowserSessionName,
    ExtractMode,
)
from browser_mcp.sites.auth import (
    login_probe_url,
    parse_site_login_status,
    require_site_login,
)
from browser_mcp.sites.bilibili import (
    BilibiliMediaStreams,
    parse_bilibili_video_url,
    select_bilibili_media_streams,
    shape_bilibili_search,
    shape_bilibili_video,
)
from browser_mcp.sites.bilibili_media import BilibiliMediaDownloader
from browser_mcp.sites.douyin import (
    parse_douyin_aweme_url,
    shape_douyin_comments,
    shape_douyin_search,
    shape_douyin_video,
)
from browser_mcp.sites.media import MediaDownloader, MediaSource, ProgressCallback
from browser_mcp.sites.models import (
    BilibiliDownloadRequest,
    BilibiliDownloadResult,
    BilibiliSearchRequest,
    BilibiliSearchResult,
    BilibiliVideoRequest,
    BilibiliVideoResult,
    CommentRequest,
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
    SiteDocumentContent,
    SiteDocumentResult,
    SiteEngagementAction,
    SiteEngagementRequest,
    SiteEngagementResult,
    SiteLoginState,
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
    XhsUserNotesRequest,
    XhsUserNotesResult,
    XPostRequest,
    XPostResult,
    XSearchRequest,
    XSearchResult,
    ZhihuContentRequest,
    ZhihuInvitationsRequest,
    ZhihuInvitationsResult,
    ZhihuSearchRequest,
    ZhihuSearchResult,
)
from browser_mcp.sites.posts import normalize_post, post_identity
from browser_mcp.sites.reddit import (
    parse_reddit_post_url,
    parse_reddit_search,
)
from browser_mcp.sites.search_engines import (
    parse_bing_search,
    parse_google_search,
    parse_sogou_search,
)
from browser_mcp.sites.snapshot import SiteSnapshotStore
from browser_mcp.sites.x import parse_x_post_url, parse_x_search
from browser_mcp.sites.xhs import (
    parse_xhs_note_url,
    shape_xhs_comments,
    shape_xhs_note,
    shape_xhs_search,
    shape_xhs_user_notes,
)
from browser_mcp.sites.zhihu import (
    classify_zhihu_url,
    map_zhihu_search_type,
    parse_zhihu_invitations,
    parse_zhihu_search,
)

# Headroom over the collector's own budget, which already covers opening the window, navigating
# and suspending the session. Hitting this timeout means the extension is stuck, not that
# collection is slow, so it stays a hard error — and with the default budget it fires at 55s,
# ahead of the 60s request timeout MCP clients default to, so the caller sees the real reason.
COLLECTION_TIMEOUT_HEADROOM_SECONDS = 15.0


def _collection_timeout(time_budget_seconds: float) -> float:
    """Bound one budgeted collection call without racing its own deadline."""
    return time_budget_seconds + COLLECTION_TIMEOUT_HEADROOM_SECONDS


class SiteService:
    """Coordinate Chrome transport, pure parsers, and immutable site pagination."""

    def __init__(
        self,
        browser: BrowserService,
        snapshots: SiteSnapshotStore | None = None,
        media_downloader: MediaDownloader | None = None,
        bilibili_media_downloader: BilibiliMediaDownloader | None = None,
    ) -> None:
        """Bind site use cases to the existing authenticated browser application port."""
        self._browser = browser
        self._snapshots = snapshots or SiteSnapshotStore()
        self._media_downloader = media_downloader or MediaDownloader(DEFAULT_DATA_DIR / "downloads")
        self._bilibili_media_downloader = bilibili_media_downloader or BilibiliMediaDownloader(
            self._media_downloader
        )

    async def zhihu_search(self, request: ZhihuSearchRequest) -> ZhihuSearchResult:
        """Search Zhihu through its authenticated web API and normalize the result."""
        await self._require_login(SitePlatform.ZHIHU)
        raw = await self._browser.gateway.request(
            "zhihu.fetch",
            "search",
            {
                "keyword": request.keyword.strip(),
                "type": map_zhihu_search_type(request.search_type),
                "offset": request.offset,
            },
        )
        return parse_zhihu_search(raw, request)

    async def zhihu_content(
        self, request: ZhihuContentRequest, session: BrowserSessionName | None = None
    ) -> SiteDocumentResult:
        """Read and snapshot a Zhihu question, answer, or article SSR document."""
        url = str(request.url)
        classify_zhihu_url(url)
        payload = await self._post_payload(request.url, session, SitePlatform.ZHIHU)
        document = normalize_post(payload, url)
        assert isinstance(document, SiteDocumentContent)
        return await self._snapshots.create(
            platform=document.platform,
            kind=document.kind,
            url=document.url,
            title=document.title,
            content=document.content,
            max_chars=request.max_chars,
        )

    async def zhihu_invitations(self, request: ZhihuInvitationsRequest) -> ZhihuInvitationsResult:
        """Read answer invitations for one day through the authenticated Zhihu session."""
        await self._require_login(SitePlatform.ZHIHU)
        day_start = datetime.combine(
            request.day,
            time.min,
            tzinfo=ZoneInfo("Asia/Shanghai"),
        )
        raw = await self._browser.gateway.request(
            "zhihu.fetch",
            "invitations",
            {
                "startTimestamp": int(day_start.timestamp()),
                "maxPages": request.max_pages,
            },
            timeout_seconds=45.0,
        )
        return parse_zhihu_invitations(raw, request.day)

    async def bilibili_search(self, request: BilibiliSearchRequest) -> BilibiliSearchResult:
        """Search Bilibili videos through the current Chrome session."""
        raw = await self._browser.gateway.request(
            "bilibili.fetch",
            "search",
            {
                "keyword": request.keyword.strip(),
                "page": request.page,
                "order": request.order.value,
            },
            timeout_seconds=40.0,
        )
        return shape_bilibili_search(raw, request)

    async def bilibili_video(self, request: BilibiliVideoRequest) -> BilibiliVideoResult:
        """Read Bilibili metadata, statistics, tags, and multipart information."""
        identity = parse_bilibili_video_url(str(request.url))
        raw = await self._browser.gateway.request(
            "bilibili.fetch",
            "video",
            {"videoId": identity.video_id, "page": identity.page},
            timeout_seconds=40.0,
        )
        return shape_bilibili_video(raw, identity)

    async def bilibili_download_video(
        self,
        request: BilibiliDownloadRequest,
        progress_callback: ProgressCallback | None = None,
    ) -> BilibiliDownloadResult:
        """Download and losslessly mux one Bilibili page's best compatible tracks."""
        streams = await self._bilibili_media_streams(request)
        return await self._bilibili_media_downloader.download_video(
            streams, request, progress_callback=progress_callback
        )

    async def bilibili_download_audio(
        self,
        request: BilibiliDownloadRequest,
        progress_callback: ProgressCallback | None = None,
    ) -> BilibiliDownloadResult:
        """Download only one Bilibili page's best compatible audio track."""
        streams = await self._bilibili_media_streams(request)
        return await self._bilibili_media_downloader.download_audio(
            streams, request, progress_callback=progress_callback
        )

    async def _bilibili_media_streams(
        self,
        request: BilibiliDownloadRequest,
    ) -> BilibiliMediaStreams:
        """Resolve page-owned DASH media URLs without exposing them as a general fetch API."""
        identity = parse_bilibili_video_url(str(request.url))
        raw = await self._browser.gateway.request(
            "bilibili.fetch",
            "media",
            {"videoId": identity.video_id, "page": identity.page},
            timeout_seconds=45.0,
        )
        return select_bilibili_media_streams(raw, identity)

    async def xhs_search(self, request: XhsSearchRequest) -> XhsSearchResult:
        """Navigate the signed Xiaohongshu search UI and normalize its response."""
        await self._require_login(SitePlatform.XHS)
        raw = await self._browser.gateway.request(
            "xhs.fetch",
            "search",
            {
                "keyword": request.keyword.strip(),
                "page": request.page,
                "sort": request.sort.value,
            },
            timeout_seconds=40.0,
        )
        return shape_xhs_search(raw, request)

    async def xhs_note(
        self, request: XhsNoteRequest, session: BrowserSessionName | None = None
    ) -> XhsNoteResult:
        """Fetch one Xiaohongshu note with its signed URL parameters and normalize it."""
        url = str(request.url)
        identity = parse_xhs_note_url(url)
        if session is not None:
            post = normalize_post(await self._structured_session(session), url)
            assert isinstance(post, XhsNoteResult)
            return post
        await self._require_login(SitePlatform.XHS)
        raw = await self._browser.gateway.request(
            "xhs.fetch",
            "note",
            {
                "noteId": identity.note_id,
                "xsecToken": identity.xsec_token,
                "xsecSource": identity.xsec_source,
            },
            timeout_seconds=40.0,
        )
        return shape_xhs_note(raw, identity)

    async def xhs_like(
        self, request: SiteEngagementRequest, session: BrowserSessionName | None = None
    ) -> SiteEngagementResult:
        """Set and verify the desired like state for one Xiaohongshu note."""
        return await self._xhs_engagement(request, SiteEngagementAction.LIKE, session)

    async def xhs_collect(
        self, request: SiteEngagementRequest, session: BrowserSessionName | None = None
    ) -> SiteEngagementResult:
        """Set and verify the desired collection state for one Xiaohongshu note."""
        return await self._xhs_engagement(request, SiteEngagementAction.COLLECT, session)

    async def _xhs_engagement(
        self,
        request: SiteEngagementRequest,
        action: SiteEngagementAction,
        session: BrowserSessionName | None,
    ) -> SiteEngagementResult:
        """Dispatch one idempotent Xiaohongshu account mutation and validate its identity."""
        identity = parse_xhs_note_url(str(request.url))
        if session is None:
            await self._require_login(SitePlatform.XHS)
        else:
            payload = await self._browser.fetch_payload(
                BrowserReadRequest(session=session, extract=ExtractMode.RAW)
            )
            if post_identity(payload.final_url) != (SitePlatform.XHS, identity.note_id):
                raise ValueError("open the requested Xiaohongshu note in this session first")
            await self._require_rendered_login(SitePlatform.XHS, payload)
        raw = await self._browser.gateway.request(
            "xhs.mutate",
            action.value,
            {
                "noteId": identity.note_id,
                "xsecToken": identity.xsec_token,
                "xsecSource": identity.xsec_source,
                "enabled": request.enabled,
                **({"session": session} if session is not None else {}),
            },
            timeout_seconds=45.0,
        )
        return self._validate_engagement_result(
            raw,
            platform=SitePlatform.XHS,
            post_id=identity.note_id,
            action=action,
            requested_state=request.enabled,
        )

    async def xhs_download(self, request: XhsDownloadRequest) -> MediaDownloadResult:
        """Resolve one XHS note through Chrome and download its selected media files."""
        note = await self.xhs_note(XhsNoteRequest(url=request.url))
        sources: list[MediaSource] = []
        if request.media in {MediaSelection.ALL, MediaSelection.IMAGES}:
            sources.extend(MediaSource(kind="image", url=image.url) for image in note.images)
        if request.media in {MediaSelection.ALL, MediaSelection.VIDEO} and note.video_url:
            sources.append(MediaSource(kind="video", url=note.video_url))
        if not sources:
            raise ValueError(f"XHS note contains no selected {request.media.value} media")
        return await self._media_downloader.download(
            platform="xhs",
            post_id=note.note_id,
            page_url=note.url,
            sources=tuple(sources),
            output_dir=request.output_dir,
            overwrite=request.overwrite,
            max_file_bytes=request.max_file_mb * 1_048_576,
        )

    async def _comment_pages(
        self, platform: SitePlatform, request: CommentRequest, target: dict[str, str]
    ) -> dict[str, object]:
        """Probe login only on open. The extension binds each resume to its port and post."""
        if not request.session_id:
            await self._require_login(platform)
        return await self._browser.gateway.request(
            f"{platform.value}.fetch",
            "comments",
            {
                **target,
                "maxComments": request.max_comments,
                "budgetMs": round(request.time_budget_seconds * 1000),
                "sessionId": request.session_id or "",
                **({} if request.expand_replies else {"expandReplies": False}),
            },
            timeout_seconds=_collection_timeout(request.time_budget_seconds),
        )

    async def xhs_comments(self, request: XhsCommentsRequest) -> XhsCommentsResult:
        """Collect comments by scrolling the note's own stream and expanding replies."""
        identity = parse_xhs_note_url(str(request.url))
        raw = await self._comment_pages(
            SitePlatform.XHS,
            request,
            {
                "noteId": identity.note_id,
                "xsecToken": identity.xsec_token,
                "xsecSource": identity.xsec_source,
            },
        )
        return shape_xhs_comments(raw, identity, request)

    async def xhs_user_notes(self, request: XhsUserNotesRequest) -> XhsUserNotesResult:
        """Read published notes for an account, defaulting to the logged-in account."""
        await self._require_login(SitePlatform.XHS)
        raw = await self._browser.gateway.request(
            "xhs.fetch",
            "user_notes",
            {
                "userId": request.user_id or "",
                "maxPages": request.max_pages,
            },
            timeout_seconds=65.0,
        )
        return shape_xhs_user_notes(raw, request)

    async def douyin_search(self, request: DouyinSearchRequest) -> DouyinSearchResult:
        """Navigate Douyin search and normalize its page-signed streaming response."""
        await self._require_login(SitePlatform.DOUYIN)
        raw = await self._browser.gateway.request(
            "douyin.fetch",
            "search",
            {
                "keyword": request.keyword.strip(),
                "limit": request.limit,
            },
            timeout_seconds=45.0,
        )
        return shape_douyin_search(raw, request)

    async def douyin_video(self, request: DouyinVideoRequest) -> DouyinVideoResult:
        """Read one canonical Douyin video or image post through its signed detail request."""
        identity = parse_douyin_aweme_url(str(request.url))
        await self._require_login(SitePlatform.DOUYIN)
        raw = await self._browser.gateway.request(
            "douyin.fetch",
            "video",
            {
                "awemeId": identity.aweme_id,
                "pageKind": identity.page_kind,
            },
            timeout_seconds=45.0,
        )
        return shape_douyin_video(raw, identity)

    async def douyin_like(self, request: SiteEngagementRequest) -> SiteEngagementResult:
        """Set and verify the desired like state for one Douyin post."""
        return await self._douyin_engagement(request, SiteEngagementAction.LIKE)

    async def douyin_collect(self, request: SiteEngagementRequest) -> SiteEngagementResult:
        """Set and verify the desired collection state for one Douyin post."""
        return await self._douyin_engagement(request, SiteEngagementAction.COLLECT)

    async def _douyin_engagement(
        self,
        request: SiteEngagementRequest,
        action: SiteEngagementAction,
    ) -> SiteEngagementResult:
        """Dispatch one idempotent Douyin account mutation and validate its identity."""
        identity = parse_douyin_aweme_url(str(request.url))
        await self._require_login(SitePlatform.DOUYIN)
        raw = await self._browser.gateway.request(
            "douyin.mutate",
            action.value,
            {
                "awemeId": identity.aweme_id,
                "pageKind": identity.page_kind,
                "enabled": request.enabled,
            },
            timeout_seconds=45.0,
        )
        return self._validate_engagement_result(
            raw,
            platform=SitePlatform.DOUYIN,
            post_id=identity.aweme_id,
            action=action,
            requested_state=request.enabled,
        )

    async def douyin_download(self, request: DouyinDownloadRequest) -> MediaDownloadResult:
        """Resolve one Douyin post through Chrome and download its selected media files."""
        post = await self.douyin_video(DouyinVideoRequest(url=request.url))
        sources: list[MediaSource] = []
        if post.aweme_type == "note" and request.media in {
            MediaSelection.ALL,
            MediaSelection.IMAGES,
        }:
            sources.extend(MediaSource(kind="image", url=url) for url in post.media_urls)
        if post.aweme_type == "video" and request.media in {
            MediaSelection.ALL,
            MediaSelection.VIDEO,
        }:
            sources.extend(MediaSource(kind="video", url=url) for url in post.media_urls[:1])
        if not sources:
            raise ValueError(f"Douyin post contains no selected {request.media.value} media")
        return await self._media_downloader.download(
            platform="douyin",
            post_id=post.aweme_id,
            page_url=post.url,
            sources=tuple(sources),
            output_dir=request.output_dir,
            overwrite=request.overwrite,
            max_file_bytes=request.max_file_mb * 1_048_576,
        )

    async def douyin_comments(self, request: DouyinCommentsRequest) -> DouyinCommentsResult:
        """Collect Douyin root comments and expanded replies from the post comment stream."""
        identity = parse_douyin_aweme_url(str(request.url))
        raw = await self._comment_pages(
            SitePlatform.DOUYIN,
            request,
            {"awemeId": identity.aweme_id, "pageKind": identity.page_kind},
        )
        return shape_douyin_comments(raw, identity, request)

    @staticmethod
    def _validate_engagement_result(
        raw: dict[str, object],
        *,
        platform: SitePlatform,
        post_id: str,
        action: SiteEngagementAction,
        requested_state: bool,
    ) -> SiteEngagementResult:
        """Fail closed when an extension mutation reply does not match its requested target."""
        result = SiteEngagementResult.model_validate(raw)
        expected = (platform, post_id, action, requested_state, requested_state)
        actual = (
            result.platform,
            result.post_id,
            result.action,
            result.requested_state,
            result.active,
        )
        if actual != expected:
            raise ValueError("site engagement reply did not verify the requested final state")
        return result

    async def google_search(self, request: WebSearchRequest) -> WebSearchResult:
        """Search Google through rendered Chrome results."""
        payload = await self._search_payload(
            f"https://www.google.com/search?{urlencode({'q': request.keyword.strip()})}",
            "a[href] h3",
        )
        return parse_google_search(payload.html, request)

    async def bing_search(self, request: WebSearchRequest) -> WebSearchResult:
        """Search Bing through rendered Chrome results."""
        payload = await self._search_payload(
            f"https://cn.bing.com/search?{urlencode({'q': request.keyword.strip()})}",
            "li.b_algo h2 a[href]",
        )
        return parse_bing_search(payload.html, request)

    async def sogou_search(self, request: WebSearchRequest) -> WebSearchResult:
        """Search Sogou through rendered Chrome results."""
        payload = await self._search_payload(
            f"https://www.sogou.com/web?{urlencode({'query': request.keyword.strip()})}",
            ".vrwrap h3 a[href], .rb h3 a[href]",
        )
        return parse_sogou_search(payload.html, request)

    async def x_search(self, request: XSearchRequest) -> XSearchResult:
        """Search the selected X timeline through the current Chrome session."""
        filter_name = "live" if request.sort.value == "latest" else "top"
        query = urlencode(
            {
                "q": request.keyword.strip(),
                "src": "typed_query",
                "f": filter_name,
            }
        )
        payload = await self._search_payload(
            f"https://x.com/search?{query}",
            'article[data-testid="tweet"] time, [data-testid="loginButton"]',
        )
        await self._require_rendered_login(SitePlatform.X, payload)
        return parse_x_search(payload.html, request)

    async def x_post(
        self, request: XPostRequest, session: BrowserSessionName | None = None
    ) -> XPostResult:
        """Read one exact X status page and normalize its requested post."""
        url = str(request.url)
        parse_x_post_url(url)
        payload = await self._post_payload(request.url, session, SitePlatform.X)
        post = normalize_post(payload, url)
        assert isinstance(post, XPostResult)
        return post

    async def _structured_session(self, session: BrowserSessionName) -> BrowserFetchPayload:
        """Read a supported site post from its existing tab without navigation."""
        return await self._browser.fetch_payload(
            BrowserReadRequest(session=session, extract=ExtractMode.STRUCTURED)
        )

    async def _post_payload(
        self, url: HttpUrl, session: BrowserSessionName | None, platform: SitePlatform
    ) -> BrowserFetchPayload:
        """Read the open session or check login on the requested post before probing home."""
        if session is not None:
            return await self._structured_session(session)
        payload = await self._browser.fetch_payload(
            BrowserReadRequest(url=url, extract=ExtractMode.STRUCTURED)
        )
        await self._require_rendered_login(platform, payload)
        return payload

    async def _require_rendered_login(
        self, platform: SitePlatform, payload: BrowserFetchPayload
    ) -> None:
        """Reuse destination evidence before spending a separate request on a login probe."""
        login = parse_site_login_status(platform, payload.html, payload.final_url)
        if login.state is SiteLoginState.UNKNOWN:
            await self._require_login(platform)
        else:
            require_site_login(login)

    async def read_structured_post(
        self, request: BrowserReadRequest, *, max_comments: int | None = None
    ) -> BrowserReadResult:
        """Return compact JSON through the browser_read pagination contract."""
        url = str(request.url) if request.url is not None else None
        if url is not None:
            platform, _ = post_identity(url)
            if max_comments is not None and platform is not SitePlatform.REDDIT:
                raise ValueError("max_comments is only supported for Reddit posts")

        def serialize(payload: BrowserFetchPayload) -> str:
            """Normalize once and avoid spending snapshot pages on indentation."""
            return normalize_post(payload, url, max_comments=max_comments).model_dump_json()

        return await self._browser.read(request, normalize=serialize)

    async def reddit_search(self, request: RedditSearchRequest) -> RedditSearchResult:
        """Search Reddit posts through the rendered web interface."""
        query = urlencode(
            {
                "q": request.keyword.strip(),
                "sort": request.sort.value,
                "type": "posts",
            }
        )
        payload = await self._search_payload(
            f"https://www.reddit.com/search/?{query}",
            '[data-testid="search-post-unit"] a[data-testid="post-title-text"][href]',
        )
        await self._require_rendered_login(SitePlatform.REDDIT, payload)
        return parse_reddit_search(payload.html, request)

    async def reddit_post(
        self, request: RedditPostRequest, session: BrowserSessionName | None = None
    ) -> RedditPostResult:
        """Read one exact Reddit post and a bounded set of rendered comments."""
        url = str(request.url)
        parse_reddit_post_url(url)
        payload = await self._post_payload(request.url, session, SitePlatform.REDDIT)
        post = normalize_post(payload, url, max_comments=request.max_comments)
        assert isinstance(post, RedditPostResult)
        return post

    async def login_status(self, platform: SitePlatform) -> SiteLoginStatus:
        """Inspect one platform session through a harmless rendered home page."""
        url = login_probe_url(platform)
        payload = await self._browser.fetch_payload(
            BrowserReadRequest.model_validate(
                {
                    "url": url,
                    "extract": ExtractMode.RAW,
                    "wait_ms": 1_200,
                    "max_chars": 100_000,
                }
            )
        )
        return parse_site_login_status(platform, payload.html, payload.final_url)

    async def _require_login(self, platform: SitePlatform) -> None:
        """Stop a platform task before its target request unless login is confirmed."""
        require_site_login(await self.login_status(platform))

    async def _search_payload(self, url: str, selector: str) -> BrowserFetchPayload:
        """Load a rendered search or social page through the shared safe browser gateway."""
        return await self._browser.fetch_payload(
            BrowserReadRequest.model_validate(
                {
                    "url": url,
                    "extract": ExtractMode.RAW,
                    "wait_for": BrowserPageCondition(kind="selector_visible", value=selector),
                    "max_chars": 100_000,
                }
            )
        )

    async def read_page(self, request: SitePageRequest) -> SiteDocumentResult:
        """Return a later page from an immutable normalized site document."""
        return await self._snapshots.read(
            request.snapshot_id,
            request.offset,
            request.max_chars,
        )
