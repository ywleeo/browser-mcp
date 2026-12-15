"""Run concise opt-in smoke tests against real browser-backed website adapters."""

from __future__ import annotations

import argparse
import asyncio
import json
import re
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, cast
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from mcp import ClientSession, StdioServerParameters, stdio_client
from mcp.types import CallToolResult

PROJECT_ROOT = Path(__file__).resolve().parents[1]


def _display_url(value: object) -> object:
    """Redact transient site access parameters from smoke-test console output."""
    if not isinstance(value, str):
        return value
    parsed = urlsplit(value)
    if not parsed.scheme or not parsed.netloc:
        return value
    query = urlencode(
        [
            (key, "[redacted]" if key.lower() == "xsec_token" else query_value)
            for key, query_value in parse_qsl(parsed.query, keep_blank_values=True)
        ]
    )
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, parsed.fragment))


def _bilibili_duration_seconds(value: object) -> int:
    """Convert a Bilibili search duration such as 1:02:03 into seconds."""
    try:
        parts = [int(part) for part in str(value).split(":")]
    except ValueError:
        return 1_000_000_000
    if not 1 <= len(parts) <= 3:
        return 1_000_000_000
    return sum(part * 60**power for power, part in enumerate(reversed(parts)))


async def _compare_site_post(
    client: ClientSession,
    url: object,
    legacy_tool: str,
    identity_key: str,
    *,
    split_document: bool = False,
) -> None:
    """Compare generic and legacy reads of a post in one logged-in tab."""
    if not isinstance(url, str) or not url:
        raise RuntimeError(f"{legacy_tool} search result did not contain a usable URL")
    name = f"smoke-{legacy_tool.replace('_', '-')}"
    opened = await client.call_tool("browser_snapshot", {"url": url, "session": name})
    if opened.is_error:
        raise RuntimeError(f"{legacy_tool} fixture could not be opened")
    try:
        result = await client.call_tool(
            "browser_read",
            {
                "session": name,
                "extract": "structured",
                "max_chars": 700 if split_document else 24000,
            },
        )
        legacy_args: dict[str, Any] = {"url": url, "session": name}
        if split_document:
            legacy_args["max_chars"] = 700
        legacy = await client.call_tool(legacy_tool, legacy_args)
        if result.is_error or legacy.is_error:
            raise RuntimeError(f"{legacy_tool} generic or legacy session read failed")
        if split_document and any(
            cast(dict[str, Any], r.structured_content or {}).get("complete")
            for r in (result, legacy)
        ):
            raise RuntimeError("The selected document did not exercise both pagination paths")
        post = json.loads(await _collect_snapshot_text(client, result, "browser_read_page"))
        legacy_data = cast(dict[str, Any], legacy.structured_content or {})
        identity = legacy_data.get(identity_key)
        if not identity or post.get(identity_key) != identity:
            raise RuntimeError(f"{legacy_tool} and browser_read returned different post identities")
        if legacy_tool == "zhihu_content":
            document = {key: legacy_data[key] for key in ("platform", "kind", "url", "title")}
            document["content"] = await _collect_snapshot_text(client, legacy, "site_read_page")
            if post != document:
                raise RuntimeError("zhihu_content and browser_read returned different content")
        elif post != legacy_data:
            changed = sorted(
                key
                for key in post.keys() | legacy_data.keys()
                if post.get(key) != legacy_data.get(key)
            )
            raise RuntimeError(f"{legacy_tool} and browser_read differ in fields {changed}")
        print(json.dumps({"legacy_tool": legacy_tool, "session": name, "matched": True}))
    finally:
        await client.call_tool("browser_close_session", {"session": name})


async def _collect_snapshot_text(
    client: ClientSession, first: CallToolResult, pagination_tool: str
) -> str:
    """Join all pages from an immutable content snapshot."""
    page = cast(dict[str, Any], first.structured_content or {})
    snapshot_id = page["snapshot_id"]
    chunks: list[str] = []
    offset = 0
    while True:
        if page["snapshot_id"] != snapshot_id or page["range_start"] != offset:
            raise RuntimeError(f"{pagination_tool} changed the snapshot or skipped text")
        chunks.append(str(page["content"]))
        offset += len(chunks[-1])
        if page["range_end"] != offset:
            raise RuntimeError(f"{pagination_tool} returned the wrong range")
        if page["complete"]:
            if offset != page["total_chars"] or page["next_offset"] is not None:
                raise RuntimeError(f"{pagination_tool} ended early")
            print(json.dumps({"method": pagination_tool, "pages": len(chunks), "chars": offset}))
            return "".join(chunks)
        if not chunks[-1] or page["next_offset"] != offset:
            raise RuntimeError(f"{pagination_tool} made no progress")
        page = await _read_checked(
            client,
            pagination_tool,
            {"snapshot_id": snapshot_id, "offset": offset, "max_chars": len(chunks[0])},
        )


async def _read_checked(client: ClientSession, name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Require a successful live call without printing tokens, post bodies, or comments."""
    result = await client.call_tool(name, args)
    if result.is_error or not result.structured_content:
        raise RuntimeError(f"{name} failed or returned no structured result")
    return dict(result.structured_content)


async def _verify_search_pages(client: ClientSession) -> None:
    """Check the three search adapters with a public page or offset input."""
    for source, keyword, key, field, pages in (
        ("zhihu", "人工智能", "url", "offset", (0, 20)),
        ("bilibili", "Python", "bvid", "page", (1, 2)),
        ("xhs", "露营", "note_id", "page", (1, 2)),
    ):
        seen: set[str] = set()
        for number in pages:
            args: dict[str, Any] = {"source": source, "keyword": keyword, field: number}
            if source == "zhihu":
                args["search_type"] = "answer"
            result = await _read_checked(client, "browser_search", args)
            items = result["items"]
            ids = {item[key] for item in items if item.get(key)}
            added = len(ids - seen)
            print(json.dumps({"source": source, field: number, "count": len(items), "new": added}))
            if result[field] != number or not added or len(ids) != len(items):
                raise RuntimeError(f"{source} returned a missing, repeated, or invalid page")
            seen.update(ids)


async def _verify_comment_resume(client: ClientSession, source: str) -> None:
    """Require two nonempty disjoint batches with the same post and a correct running total."""
    keyword = "露营" if source == "xhs" else "Python"
    result = await _read_checked(client, "browser_search", {"source": source, "keyword": keyword})
    key = "note_id" if source == "xhs" else "aweme_id"

    def popularity(item: dict[str, Any]) -> int:
        """Prefer a sufficiently busy public thread to exercise a real continuation."""
        count = str(item["comments"]).strip("+").replace(",", "")
        try:
            return int(float(count.rstrip("万")) * (10_000 if count.endswith("万") else 1))
        except ValueError:
            return 0

    post = max(result["items"], key=popularity)
    args: dict[str, Any] = {
        "url": post["url"],
        "time_budget_seconds": 10,
        "expand_replies": source == "xhs",
    }
    seen: set[str] = set()
    for batch in (1, 2):
        response = await client.call_tool("site_comments", args)
        if response.is_error or not response.structured_content:
            raise RuntimeError(f"{source} comment collection failed")
        page = dict(response.structured_content)
        if overlay := page.get("overlay"):
            images = sum(block.type == "image" for block in response.content)
            print(json.dumps({"source": source, "overlay": overlay["status"], "images": images}))
            if images != 1 or not overlay["screenshot_available"]:
                raise RuntimeError(f"{source} failed to attach the overlay screenshot")
        if page.get("blocked_reason"):
            if page["complete"] or not page["session_id"]:
                raise RuntimeError(f"{source} lost the blocked session or claimed completion")
            raise RuntimeError(
                f"{source} returned a partial batch and image. Resume test remains unverified."
            )
        ids = {item["comment_id"] for item in page["items"]}
        print(
            json.dumps(
                {
                    "source": source,
                    "batch": batch,
                    "new": len(ids - seen),
                    "replies": sum(item["depth"] > 0 for item in page["items"]),
                    "duplicates": len(ids & seen),
                    "collected": page["collected_total"],
                    "complete": page["complete"],
                }
            )
        )
        if page[key] != post[key] or not ids or ids & seen or len(ids) != page["fetched"]:
            raise RuntimeError(f"{source} returned an empty, mismatched or repeated comment batch")
        seen.update(ids)
        if len(seen) != page["collected_total"]:
            raise RuntimeError(f"{source} reported an inconsistent cumulative total")
        if batch == 1:
            if not page["session_id"] or not page["budget_exhausted"]:
                raise RuntimeError(f"{source} fixture did not exercise a resumable stop")
            args["session_id"] = page["session_id"]


async def _find_bilibili_short_video(session: ClientSession) -> str:
    """Find one current short Bilibili video to keep real download smoke tests bounded."""
    for keyword in ("10秒 短视频", "15秒 短视频", "短视频 测试"):
        result = await session.call_tool(
            "browser_search",
            {"source": "bilibili", "keyword": keyword, "page": 1, "order": "pubdate"},
        )
        if result.is_error:
            continue
        data = cast(dict[str, Any], result.structured_content or {})
        items = data.get("items")
        if not isinstance(items, list):
            continue
        for raw_item in cast(list[object], items):
            if not isinstance(raw_item, dict):
                continue
            item = cast(dict[str, object], raw_item)
            url = item.get("url")
            if isinstance(url, str) and _bilibili_duration_seconds(item.get("duration")) <= 30:
                return url
    raise RuntimeError("no current Bilibili video under 30 seconds was found")


async def _find_xhs_media_url(session: ClientSession, media: str) -> str:
    """Find one current XHS media note and retain its runtime-generated access URL."""
    if media == "video":
        keywords = ("旅行 vlog", "日常 vlog", "美食 vlog")
    elif media == "images":
        keywords = ("风景壁纸", "摄影", "旅行攻略")
    else:
        raise ValueError(f"unsupported XHS smoke media kind: {media}")

    for keyword in keywords:
        for page in (1, 2):
            result = await session.call_tool(
                "browser_search",
                {"source": "xhs", "keyword": keyword, "page": page},
            )
            if result.is_error:
                continue
            data = cast(dict[str, Any], result.structured_content or {})
            items = data.get("items")
            if not isinstance(items, list):
                continue
            for raw_item in cast(list[object], items):
                if not isinstance(raw_item, dict):
                    continue
                item = cast(dict[str, object], raw_item)
                note_type = str(item.get("note_type") or "normal").lower()
                matches = note_type == "video" if media == "video" else note_type != "video"
                url = item.get("url")
                if matches and isinstance(url, str) and "xsec_token=" in url:
                    return url
    raise RuntimeError(f"no current Xiaohongshu {media} note was found for smoke testing")


def _arguments(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse a narrow site selector for reproducible manual verification."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--site",
        choices=(
            "all",
            "auth",
            "zhihu",
            "xhs",
            "xhs-media",
            "pagination",
            "xhs-resume",
            "douyin-resume",
            "douyin",
            "douyin-search",
            "douyin-first",
            "douyin-comments",
            "bilibili",
            "bilibili-download",
            "download",
            "download-matrix",
            "download-douyin-note",
            "x",
            "reddit",
            "search",
            "interaction",
            "xhs-page",
            "xhs-xhr",
        ),
        default="all",
    )
    return parser.parse_args(argv)


async def _wait_connected(session: ClientSession) -> dict[str, Any]:
    """Wait briefly for the loaded Extension to attach to this smoke-test process."""
    for _attempt in range(20):
        result = await session.call_tool("browser_status", {})
        data = cast(dict[str, Any], result.structured_content or {})
        expected_build = ""
        build_info = PROJECT_ROOT / "extension" / "build-info.js"
        if build_info.is_file():
            match = re.search(
                r'BUNDLE_BUILD_ID\s*=\s*"([0-9a-f]+)"',
                build_info.read_text(encoding="utf-8"),
            )
            expected_build = match.group(1) if match is not None else ""
        if data.get("connected") is True and (
            not expected_build or data.get("extension_build_id") == expected_build
        ):
            return data
        await asyncio.sleep(1)
    raise RuntimeError("Chrome Extension did not connect within 20 seconds")


def _result_items(data: dict[str, Any]) -> list[dict[str, object]] | None:
    """Validate a structured item list once before summarizing or selecting a post."""
    items = data.get("items")
    if not isinstance(items, list):
        return None
    if any(not isinstance(item, dict) for item in cast(list[object], items)):
        raise RuntimeError("Expected a list of structured records")
    return cast(list[dict[str, object]], items)


def _print_result(name: str, result: CallToolResult) -> dict[str, Any]:
    """Print a bounded summary without dumping full third-party page content."""
    data = cast(dict[str, Any], result.structured_content or {})
    summary: dict[str, object] = {"tool": name, "is_error": result.is_error}
    items = _result_items(data)
    if items is not None:
        summary["item_count"] = len(items)
        if "downloaded" in data:
            summary["downloaded"] = data.get("downloaded")
            summary["total_bytes"] = data.get("total_bytes")
            summary["muxed"] = data.get("muxed")
            summary["quality_label"] = data.get("quality_label")
            if items:
                summary["first_path"] = items[0].get("path")
        if name.startswith("site_comments"):
            summary["root_count"] = sum(1 for item in items if item.get("depth") == 0)
            summary["reply_count"] = sum(1 for item in items if item.get("depth") != 0)
            summary["total"] = data.get("total")
        if "complete" in data:
            summary["complete"] = data.get("complete")
        if "pages_fetched" in data:
            summary["pages_fetched"] = data.get("pages_fetched")
        if items:
            first = items[0]
            summary["first_title"] = (
                first.get("title")
                or first.get("question")
                or first.get("description")
                or str(first.get("text") or "")[:120]
            )
            summary["first_url"] = _display_url(first.get("url"))
    elif result.is_error:
        summary["error"] = getattr(result.content[0], "text", "")[:1000]
    elif "title" in data:
        summary["title"] = data.get("title")
        summary["url"] = _display_url(data.get("url"))
        summary["kind"] = data.get("kind") or data.get("note_type")
        summary["complete"] = data.get("complete")
        summary["image_count"] = len(data.get("images") or [])
        comments = data.get("comments")
        if isinstance(comments, list):
            summary["comments_returned"] = len(cast(list[object], comments))
        elif comments is not None:
            summary["comments"] = comments
    elif "post_id" in data:
        summary["post_id"] = data.get("post_id")
        summary["url"] = _display_url(data.get("url"))
        summary["author"] = data.get("handle") or data.get("author")
        summary["text_preview"] = str(data.get("text") or "")[:200]
    elif "aweme_id" in data:
        summary["aweme_id"] = data.get("aweme_id")
        summary["url"] = _display_url(data.get("url"))
        summary["author"] = data.get("author")
        summary["description_preview"] = str(data.get("description") or "")[:200]
        summary["fetched"] = data.get("fetched")
        summary["complete"] = data.get("complete")
    else:
        summary["final_url"] = data.get("final_url")
        content = str(data.get("content") or "")
        if "Captured " in content and "fetch/XHR responses" in content:
            summary["request_lines"] = [
                line for line in content.splitlines() if line.startswith("[")
            ]
        else:
            summary["content_preview"] = content[:500]
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return data


def _print_visual_result(name: str, result: CallToolResult) -> dict[str, Any]:
    """Assert and summarize one screenshot-bearing interaction result."""
    if result.is_error:
        error = getattr(result.content[0], "text", "unknown interaction error")
        raise RuntimeError(f"{name} failed: {error}")
    data = cast(dict[str, Any], result.structured_content or {})
    image_count = sum(1 for content in result.content if content.type == "image")
    elements = data.get("elements")
    if image_count != 1 or not isinstance(elements, list):
        raise RuntimeError(f"{name} returned no native screenshot or element list")
    print(
        json.dumps(
            {
                "tool": name,
                "url": data.get("url"),
                "title": data.get("title"),
                "image_count": image_count,
                "element_count": len(cast(list[object], elements)),
                "scroll_y": cast(dict[str, object], data.get("viewport") or {}).get("scroll_y"),
            },
            ensure_ascii=False,
        )
    )
    return data


def _element_id(data: dict[str, Any], role: str, *, checked: bool | None = None) -> str:
    """Return the first current element reference matching one semantic smoke-test target."""
    elements = cast(list[dict[str, Any]], data.get("elements") or [])
    for element in elements:
        if element.get("role") != role:
            continue
        if checked is not None and element.get("checked") is not checked:
            continue
        element_id = element.get("element_id")
        if isinstance(element_id, str):
            return element_id
    raise RuntimeError(f"no current {role} element found in visual snapshot")


async def _run(site: str) -> None:
    """Start an official MCP stdio client and execute selected real-site reads."""
    parameters = StdioServerParameters(
        command="uv",
        args=["--directory", str(PROJECT_ROOT), "run", "browser-mcp"],
        cwd=PROJECT_ROOT,
        env={"BROWSER_MCP_LOG_LEVEL": "WARNING"},
    )
    async with stdio_client(parameters) as streams:
        async with ClientSession(*streams) as session:
            await session.initialize()
            status = await _wait_connected(session)
            print(
                json.dumps(
                    {
                        "extension_version": status.get("extension_version"),
                        "extension_build_id": status.get("extension_build_id"),
                        "connected": status.get("connected"),
                    },
                    ensure_ascii=False,
                )
            )
            if site == "pagination":
                await _compare_site_post(
                    session,
                    "https://zhuanlan.zhihu.com/p/31863323446",
                    "zhihu_content",
                    "url",
                    split_document=True,
                )
                await _verify_search_pages(session)
            if site in {"xhs-resume", "douyin-resume"}:
                await _verify_comment_resume(session, site.removesuffix("-resume"))
            if site in {"all", "auth"}:
                for platform in ("zhihu", "xhs", "douyin", "x", "reddit"):
                    result = await session.call_tool(
                        "site_login_status",
                        {"platform": platform},
                    )
                    data = cast(dict[str, Any], result.structured_content or {})
                    print(
                        json.dumps(
                            {
                                "tool": "site_login_status",
                                "platform": platform,
                                "is_error": result.is_error,
                                "state": data.get("state"),
                                "logged_in": data.get("logged_in"),
                            },
                            ensure_ascii=False,
                        )
                    )
            if site in {"all", "zhihu"}:
                result = await session.call_tool(
                    "browser_search", {"source": "zhihu", "keyword": "MCP"}
                )
                data = _print_result("browser_search[zhihu]", result)
                items = _result_items(data)
                if items:
                    first = items[0]
                    await _compare_site_post(session, first.get("url"), "zhihu_content", "url")
                invitations = await session.call_tool("zhihu_invitations", {})
                _print_result("zhihu_invitations", invitations)
            if site in {"all", "xhs"}:
                user_notes = await session.call_tool("xhs_user_notes", {"max_pages": 5})
                _print_result("xhs_user_notes", user_notes)
                result = await session.call_tool(
                    "browser_search", {"source": "xhs", "keyword": "露营"}
                )
                data = _print_result("browser_search[xhs]", result)
                items = _result_items(data)
                if items:
                    first = items[0]
                    await _compare_site_post(session, first.get("url"), "xhs_note", "note_id")
            if site in {"xhs-media"}:
                image_url = await _find_xhs_media_url(session, "images")
                image_download = await session.call_tool(
                    "site_download",
                    {
                        "url": image_url,
                        "media": "images",
                        "max_file_mb": 256,
                    },
                )
                _print_result("site_download[xhs][images]", image_download)
                video_url = await _find_xhs_media_url(session, "video")
                video_download = await session.call_tool(
                    "site_download",
                    {
                        "url": video_url,
                        "media": "video",
                        "max_file_mb": 512,
                    },
                )
                _print_result("site_download[xhs][video]", video_download)
            if site in {"douyin", "douyin-search"}:
                result = await session.call_tool(
                    "browser_search",
                    {"source": "douyin", "keyword": "牵手 APP", "limit": 5},
                )
                data = _print_result("browser_search[douyin]", result)
                items = _result_items(data)
                if site == "douyin-search" and items is not None:
                    print(
                        json.dumps(
                            {
                                "results": [
                                    {
                                        "index": item.get("index"),
                                        "aweme_type": item.get("aweme_type"),
                                        "author": item.get("author"),
                                        "comments": item.get("comments"),
                                        "description": str(item.get("description") or "")[:160],
                                        "url": item.get("url"),
                                    }
                                    for item in items
                                ]
                            },
                            ensure_ascii=False,
                            indent=2,
                        )
                    )
                if site == "douyin" and items:
                    first = items[0]
                    video = await session.call_tool("site_video", {"url": first.get("url")})
                    _print_result("site_video[douyin]", video)
                    comments = await session.call_tool(
                        "site_comments",
                        {"url": first.get("url"), "max_comments": 30},
                    )
                    _print_result("site_comments[douyin]", comments)
            if site in {"douyin-comments"}:
                comments = await session.call_tool(
                    "site_comments",
                    {
                        "url": "https://www.douyin.com/video/7478048831087725875",
                        "max_comments": 30,
                    },
                )
                _print_result("site_comments[douyin]", comments)
            if site in {"all", "bilibili"}:
                result = await session.call_tool(
                    "browser_search",
                    {"source": "bilibili", "keyword": "OpenAI", "page": 1},
                )
                data = _print_result("browser_search[bilibili]", result)
                items = _result_items(data)
                if items:
                    video = await session.call_tool(
                        "site_video",
                        {"url": items[0].get("url")},
                    )
                    _print_result("site_video[bilibili]", video)
            if site == "bilibili-download":
                with TemporaryDirectory(prefix="browser-mcp-bilibili-smoke-") as temporary:
                    url = await _find_bilibili_short_video(session)
                    destination = Path(temporary)
                    video = await session.call_tool(
                        "site_download",
                        {
                            "media": "video",
                            "url": url,
                            "output_dir": str(destination / "video"),
                            "max_file_mb": 64,
                        },
                    )
                    _print_result("site_download[bilibili][video]", video)
                    audio = await session.call_tool(
                        "site_download",
                        {
                            "media": "audio",
                            "url": url,
                            "output_dir": str(destination / "audio"),
                            "max_file_mb": 64,
                        },
                    )
                    _print_result("site_download[bilibili][audio]", audio)
            if site in {"douyin-first"}:
                first_url = "https://www.douyin.com/video/7478048831087725875"
                download = await session.call_tool(
                    "site_download",
                    {
                        "url": first_url,
                        "media": "video",
                        "max_file_mb": 256,
                    },
                )
                _print_result("site_download[douyin]", download)
                comments = await session.call_tool(
                    "site_comments",
                    {"url": first_url, "max_comments": 100},
                )
                comment_data = _print_result("site_comments[douyin]", comments)
                comment_items = _result_items(comment_data)
                if comment_items is not None:
                    print(
                        json.dumps(
                            {
                                "comments": [
                                    {
                                        "index": item.get("index"),
                                        "depth": item.get("depth"),
                                        "author": item.get("author"),
                                        "reply_to": item.get("reply_to"),
                                        "text": item.get("text"),
                                        "likes": item.get("likes"),
                                        "ip_location": item.get("ip_location"),
                                    }
                                    for item in comment_items
                                ]
                            },
                            ensure_ascii=False,
                            indent=2,
                        )
                    )
            if site in {"download"}:
                with TemporaryDirectory(prefix="browser-mcp-media-smoke-") as temporary:
                    destination = Path(temporary)
                    xhs_search = await session.call_tool(
                        "browser_search",
                        {"source": "xhs", "keyword": "牵手 APP", "page": 1},
                    )
                    xhs_data = _print_result("browser_search[xhs]", xhs_search)
                    xhs_items = xhs_data.get("items")
                    if isinstance(xhs_items, list) and xhs_items:
                        first_xhs = cast(dict[str, object], xhs_items[0])
                        xhs_download = await session.call_tool(
                            "site_download",
                            {
                                "url": first_xhs.get("url"),
                                "media": "all",
                                "output_dir": str(destination / "xhs"),
                                "max_file_mb": 256,
                            },
                        )
                        _print_result("site_download[xhs]", xhs_download)
                    douyin_search = await session.call_tool(
                        "browser_search",
                        {"source": "douyin", "keyword": "牵手 APP", "limit": 5},
                    )
                    douyin_data = _print_result("browser_search[douyin]", douyin_search)
                    douyin_items = douyin_data.get("items")
                    if isinstance(douyin_items, list) and douyin_items:
                        first_douyin = cast(dict[str, object], douyin_items[0])
                        douyin_download = await session.call_tool(
                            "site_download",
                            {
                                "url": first_douyin.get("url"),
                                "media": "all",
                                "output_dir": str(destination / "douyin"),
                                "max_file_mb": 256,
                            },
                        )
                        _print_result("site_download[douyin]", douyin_download)
            if site in {"download-matrix", "download-douyin-note"}:
                with TemporaryDirectory(prefix="browser-mcp-media-matrix-") as temporary:
                    destination = Path(temporary)
                    if site == "download-matrix":
                        xhs_video_url = await _find_xhs_media_url(session, "video")
                        xhs_video = await session.call_tool(
                            "site_download",
                            {
                                "url": xhs_video_url,
                                "media": "video",
                                "output_dir": str(destination / "xhs-video"),
                                "max_file_mb": 256,
                            },
                        )
                        _print_result("site_download[xhs][video]", xhs_video)
                    douyin_search = await session.call_tool(
                        "browser_search",
                        {"source": "douyin", "keyword": "旅行攻略 图文", "limit": 20},
                    )
                    douyin_data = _print_result("browser_search[douyin][note]", douyin_search)
                    douyin_items = _result_items(douyin_data) or []
                    note_item = next(
                        (item for item in douyin_items if item.get("aweme_type") == "note"), None
                    )
                    if note_item is not None:
                        douyin_images = await session.call_tool(
                            "site_download",
                            {
                                "url": note_item.get("url"),
                                "media": "images",
                                "output_dir": str(destination / "douyin-images"),
                                "max_file_mb": 256,
                            },
                        )
                        _print_result("site_download[douyin][images]", douyin_images)
                    else:
                        print(
                            json.dumps({"tool": "site_download[douyin][images]", "skipped": True})
                        )
            if site in {"all", "x"}:
                result = await session.call_tool(
                    "browser_search",
                    {"source": "x", "keyword": "OpenAI", "sort": "latest", "limit": 5},
                )
                data = _print_result("browser_search[x]", result)
                items = _result_items(data)
                if items:
                    first = items[0]
                    await _compare_site_post(session, first.get("url"), "x_post", "post_id")
            if site in {"all", "reddit"}:
                result = await session.call_tool(
                    "browser_search",
                    {"source": "reddit", "keyword": "OpenAI", "limit": 5},
                )
                data = _print_result("browser_search[reddit]", result)
                items = _result_items(data)
                if items:
                    first = items[0]
                    await _compare_site_post(session, first.get("url"), "reddit_post", "post_id")
            if site in {"all", "search"}:
                for source in ("google", "bing", "sogou"):
                    result = await session.call_tool(
                        "browser_search", {"source": source, "keyword": "OpenAI", "limit": 5}
                    )
                    _print_result(f"browser_search[{source}]", result)
            if site in {"interaction"}:
                result = await session.call_tool(
                    "browser_snapshot",
                    {
                        "url": (
                            "https://testpages.eviltester.com/pages/forms/html-form/"
                            "?browser-mcp-smoke=0.10.0"
                        )
                    },
                )
                data = _print_visual_result("browser_snapshot", result)
                text_id = _element_id(data, "textbox")
                result = await session.call_tool(
                    "browser_type",
                    {"element_id": text_id, "text": "Browser MCP visual test"},
                )
                data = _print_visual_result("browser_type", result)
                if not any(
                    element.get("role") == "textbox"
                    and element.get("value") == "Browser MCP visual test"
                    for element in cast(list[dict[str, Any]], data.get("elements") or [])
                ):
                    raise RuntimeError("browser_type did not update the target value")
                stale = await session.call_tool(
                    "browser_press",
                    {"element_id": text_id, "key": "End"},
                )
                if not stale.is_error:
                    raise RuntimeError("stale element reference was unexpectedly accepted")
                print(
                    json.dumps(
                        {"tool": "browser_press[stale-ref]", "rejected": True},
                        ensure_ascii=False,
                    )
                )
                before_press = cast(dict[str, int], data["viewport"])["scroll_y"]
                result = await session.call_tool(
                    "browser_press",
                    {"element_id": _element_id(data, "textbox"), "key": "End"},
                )
                data = _print_visual_result("browser_press", result)
                if cast(dict[str, int], data["viewport"])["scroll_y"] <= before_press:
                    raise RuntimeError("browser_press End did not move the page")
                select_id = _element_id(data, "combobox")
                result = await session.call_tool(
                    "browser_select",
                    {"element_id": select_id, "value": "ms2"},
                )
                data = _print_visual_result("browser_select", result)
                if not any(
                    element.get("role") == "combobox" and element.get("value") == "ms2"
                    for element in cast(list[dict[str, Any]], data.get("elements") or [])
                ):
                    raise RuntimeError("browser_select did not update the selected value")
                checkbox_id = _element_id(data, "checkbox")
                checkbox_before = next(
                    element
                    for element in cast(list[dict[str, Any]], data.get("elements") or [])
                    if element.get("element_id") == checkbox_id
                )
                checkbox_name = checkbox_before.get("name")
                result = await session.call_tool(
                    "browser_click",
                    {"element_id": checkbox_id},
                )
                data = _print_visual_result("browser_click", result)
                matching_checkbox = [
                    element
                    for element in cast(list[dict[str, Any]], data.get("elements") or [])
                    if element.get("role") == "checkbox" and element.get("name") == checkbox_name
                ]
                if not matching_checkbox or (
                    matching_checkbox[0].get("checked") is checkbox_before.get("checked")
                ):
                    raise RuntimeError("browser_click did not toggle the target checkbox")
                coordinate_target = matching_checkbox[0]
                result = await session.call_tool(
                    "browser_click",
                    {
                        "x": float(coordinate_target["x"]) + float(coordinate_target["width"]) / 2,
                        "y": float(coordinate_target["y"]) + float(coordinate_target["height"]) / 2,
                        "coordinate_space": "viewport",
                    },
                )
                data = _print_visual_result("browser_click[coordinate]", result)
                coordinate_after = next(
                    element
                    for element in cast(list[dict[str, Any]], data.get("elements") or [])
                    if element.get("role") == "checkbox"
                    and element.get("name") == coordinate_target.get("name")
                )
                if coordinate_after.get("checked") is coordinate_target.get("checked"):
                    raise RuntimeError(
                        "coordinate browser_click did not toggle the target checkbox"
                    )
                before_scroll = cast(dict[str, int], data["viewport"])["scroll_y"]
                result = await session.call_tool(
                    "browser_scroll",
                    {"direction": "down", "amount": 500},
                )
                data = _print_visual_result("browser_scroll", result)
                after_scroll = cast(dict[str, int], data["viewport"])["scroll_y"]
                if after_scroll <= before_scroll:
                    raise RuntimeError("browser_scroll did not advance the page")
            if site in {"xhs-page", "xhs-xhr"}:
                result = await session.call_tool(
                    "browser_read",
                    {
                        "url": (
                            "https://www.xiaohongshu.com/search_result"
                            "?keyword=%E9%9C%B2%E8%90%A5&source=web_explore_feed&type=0"
                        ),
                        "extract": "xhr" if site == "xhs-xhr" else "text",
                        "wait_ms": 6000 if site == "xhs-xhr" else 3000,
                        "max_chars": 100_000 if site == "xhs-xhr" else 3000,
                    },
                )
                _print_result("browser_read[xhs-page]", result)


def main(argv: Sequence[str] | None = None) -> None:
    """Run the selected asynchronous real-site smoke test."""
    asyncio.run(_run(_arguments(argv).site))


if __name__ == "__main__":
    main()
