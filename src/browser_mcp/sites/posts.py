"""Select and normalize the structured adapters supported by browser_read."""

from __future__ import annotations

from urllib.parse import urlsplit

from browser_mcp.models import BrowserFetchPayload
from browser_mcp.sites.models import (
    DEFAULT_REDDIT_MAX_COMMENTS,
    RedditPostResult,
    SiteDocumentContent,
    SitePlatform,
    XhsNoteResult,
    XPostResult,
)
from browser_mcp.sites.reddit import parse_reddit_post, parse_reddit_post_url
from browser_mcp.sites.x import parse_x_post, parse_x_post_url
from browser_mcp.sites.xhs import parse_xhs_note_url, shape_xhs_note
from browser_mcp.sites.zhihu import classify_zhihu_url, parse_zhihu_content


def post_identity(url: str) -> tuple[SitePlatform, str]:
    """Resolve one supported post URL without navigating or accepting a lookalike host."""
    host = urlsplit(url).hostname
    if host in {"www.xiaohongshu.com", "xiaohongshu.com"}:
        return SitePlatform.XHS, parse_xhs_note_url(url).note_id
    if host in {"x.com", "www.x.com", "twitter.com", "www.twitter.com"}:
        return SitePlatform.X, parse_x_post_url(url).post_id
    if host in {"zhihu.com", "www.zhihu.com", "zhuanlan.zhihu.com"}:
        page = classify_zhihu_url(url)
        return SitePlatform.ZHIHU, f"{page.kind}:{page.question_id or ''}:{page.content_id}"
    if host in {"reddit.com", "www.reddit.com", "old.reddit.com"}:
        return SitePlatform.REDDIT, parse_reddit_post_url(url)
    raise ValueError("structured reads support X, Xiaohongshu, Zhihu, and Reddit content URLs")


def normalize_post(
    payload: BrowserFetchPayload,
    requested_url: str | None = None,
    *,
    max_comments: int | None = None,
) -> XPostResult | XhsNoteResult | SiteDocumentContent | RedditPostResult:
    """Apply the site parser after verifying that the requested identity survived navigation."""
    platform, post_id = post_identity(payload.final_url)
    if requested_url is not None and post_identity(requested_url) != (platform, post_id):
        raise ValueError(f"{platform.value} redirected to a different post identity")
    if max_comments is not None and platform is not SitePlatform.REDDIT:
        raise ValueError("max_comments is only supported for Reddit posts")
    if platform is SitePlatform.XHS:
        if payload.site_data is None:
            raise ValueError("Xiaohongshu note state was unavailable")
        return shape_xhs_note(payload.site_data, parse_xhs_note_url(payload.final_url))
    if platform is SitePlatform.ZHIHU:
        document = parse_zhihu_content(payload.html, classify_zhihu_url(payload.final_url))
        return SiteDocumentContent(
            platform=platform,
            kind=document.kind,
            url=payload.final_url,
            title=document.title,
            content=document.content,
        )
    if platform is SitePlatform.REDDIT:
        limit = DEFAULT_REDDIT_MAX_COMMENTS if max_comments is None else max_comments
        return parse_reddit_post(payload.html, post_id, limit)
    return parse_x_post(payload.html, parse_x_post_url(payload.final_url))
