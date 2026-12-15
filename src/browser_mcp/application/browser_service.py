"""Stage-gated application service for browser use cases."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from time import perf_counter
from typing import Any, Protocol

from browser_mcp.bridge import BridgeManager
from browser_mcp.config import AppSettings
from browser_mcp.extraction import extract_content
from browser_mcp.models import (
    BrowserClickRequest,
    BrowserCloseSessionRequest,
    BrowserCloseSessionResult,
    BrowserDialogRequest,
    BrowserFetchPayload,
    BrowserPressRequest,
    BrowserReadRequest,
    BrowserReadResult,
    BrowserScrollRequest,
    BrowserSelectRequest,
    BrowserSnapshotRequest,
    BrowserStatus,
    BrowserTabsResult,
    BrowserTypeRequest,
    BrowserUploadRequest,
    BrowserVisualResult,
    SnapshotPageRequest,
)
from browser_mcp.security import LocalFilePolicy, PublicUrlPolicy
from browser_mcp.snapshot import SnapshotStore

LOGGER = logging.getLogger(__name__)


class BrowserBridge(Protocol):
    """Application-facing lifecycle and status boundary for a browser bridge."""

    async def start(self) -> None:
        """Start bridge resources."""
        ...

    async def close(self) -> None:
        """Close bridge resources."""
        ...

    async def status(self) -> BrowserStatus:
        """Return live bridge diagnostics."""
        ...

    async def fetch(self, request: BrowserReadRequest) -> BrowserFetchPayload:
        """Return one raw rendered Chrome extraction."""
        ...

    async def request(
        self,
        message_type: str,
        action: str,
        args: dict[str, object],
        *,
        timeout_seconds: float = 45.0,
    ) -> dict[str, Any]:
        """Execute one allowlisted namespaced extension adapter action."""
        ...

    async def list_tabs(self) -> BrowserTabsResult:
        """Return every open webpage tab in the paired browser profile."""
        ...

    async def interact(self, action: str, args: dict[str, object]) -> BrowserVisualResult:
        """Execute one visual browser interaction and return the resulting page state."""
        ...

    async def close_interaction_session(self, session: str) -> BrowserCloseSessionResult:
        """Close one extension-owned visual session."""
        ...


class BrowserService:
    """Own browser use cases without depending on the MCP transport layer."""

    def __init__(
        self,
        settings: AppSettings,
        bridge: BrowserBridge | None = None,
        url_policy: PublicUrlPolicy | None = None,
        snapshots: SnapshotStore | None = None,
        upload_policy: LocalFilePolicy | None = None,
    ) -> None:
        """Create the service from validated process settings."""
        self._url_policy = url_policy or PublicUrlPolicy()
        self._bridge = bridge or BridgeManager(settings, self._url_policy)
        self._snapshots = snapshots or SnapshotStore()
        self._upload_policy = upload_policy or LocalFilePolicy()

    @property
    def gateway(self) -> BrowserBridge:
        """Expose the application browser port to isolated site adapters."""
        return self._bridge

    async def start(self) -> None:
        """Start the local bridge during the MCP server lifespan."""
        await self._bridge.start()

    async def close(self) -> None:
        """Release listener and connection resources during MCP shutdown."""
        await self._bridge.close()

    async def status(self) -> BrowserStatus:
        """Return live extension bridge installation and connection diagnostics."""
        return await self._bridge.status()

    async def list_tabs(self) -> BrowserTabsResult:
        """Return the open webpage tabs so an agent can resume work left in another tab."""
        return await self._bridge.list_tabs()

    async def read(
        self,
        request: BrowserReadRequest,
        normalize: Callable[[BrowserFetchPayload], str] | None = None,
    ) -> BrowserReadResult:
        """Validate, fetch, extract, snapshot, and return the first bounded page."""
        started = perf_counter()
        payload = await self.fetch_payload(request)
        fetched = perf_counter()
        if normalize is None:
            content = await asyncio.to_thread(extract_content, payload, request.extract)
        else:
            content = await asyncio.to_thread(normalize, payload)
        extracted = perf_counter()
        warnings = payload.warnings
        if payload.load_timed_out:
            warnings = (
                "Page did not reach complete within 30000ms; "
                "content is a rendered timeout snapshot.",
                *warnings,
            )
        snapshot = await self._snapshots.create(
            url=str(request.url) if request.url is not None else payload.final_url,
            final_url=payload.final_url,
            extract_mode=request.extract,
            load_timed_out=payload.load_timed_out,
            warnings=warnings,
            content=content,
            max_chars=request.max_chars,
        )
        finished = perf_counter()
        LOGGER.info(
            "browser.read source=%s session=%s fetch_ms=%.0f extract_ms=%.0f "
            "snapshot_ms=%.0f total_ms=%.0f",
            "session" if request.session is not None else "url",
            request.session,
            (fetched - started) * 1000,
            (extracted - fetched) * 1000,
            (finished - extracted) * 1000,
            (finished - started) * 1000,
        )
        return snapshot

    async def fetch_payload(self, request: BrowserReadRequest) -> BrowserFetchPayload:
        """Return a safety-validated raw payload for a site adapter without snapshot formatting."""
        if request.url is not None:
            await self._url_policy.validate(str(request.url))
        payload = await self._bridge.fetch(request)
        await self._url_policy.validate(payload.final_url)
        return payload

    async def read_page(self, request: SnapshotPageRequest) -> BrowserReadResult:
        """Return a later page from the same immutable extraction without network access."""
        return await self._snapshots.read(
            request.snapshot_id,
            request.offset,
            request.max_chars,
        )

    async def visual_snapshot(self, request: BrowserSnapshotRequest) -> BrowserVisualResult:
        """Open or observe the managed tab and return an agent-visible screenshot and elements."""
        args = request.model_dump(exclude_none=True, exclude={"url"}, mode="json")
        if request.url is not None:
            url = str(request.url)
            await self._url_policy.validate(url)
            args["url"] = url
        return await self._interact("snapshot", args)

    async def click(self, request: BrowserClickRequest) -> BrowserVisualResult:
        """Click one referenced element or visual coordinate and return the new page state."""
        return await self._interact(
            "click",
            request.model_dump(exclude_none=True, mode="json"),
        )

    async def handle_dialog(self, request: BrowserDialogRequest) -> BrowserVisualResult:
        """Accept or dismiss one Chrome-native dialog and return a fresh visual state."""
        return await self._interact(
            "dialog",
            request.model_dump(exclude_none=True, mode="json"),
        )

    async def scroll(self, request: BrowserScrollRequest) -> BrowserVisualResult:
        """Scroll the managed tab relatively or to one referenced element."""
        return await self._interact("scroll", request.model_dump(exclude_none=True, mode="json"))

    async def type_text(self, request: BrowserTypeRequest) -> BrowserVisualResult:
        """Enter text into one referenced editable element and return the new page state."""
        return await self._interact("type", request.model_dump(exclude_none=True, mode="json"))

    async def press(self, request: BrowserPressRequest) -> BrowserVisualResult:
        """Press one bounded keyboard key in the managed tab."""
        return await self._interact("press", request.model_dump(exclude_none=True, mode="json"))

    async def select(self, request: BrowserSelectRequest) -> BrowserVisualResult:
        """Choose one native select option by value or label."""
        return await self._interact("select", request.model_dump(exclude_none=True, mode="json"))

    async def upload(self, request: BrowserUploadRequest) -> BrowserVisualResult:
        """Attach authorized local files to one file input without a native picker."""
        args = request.model_dump(exclude_none=True, mode="json")
        # Resolve before dispatching: Chrome reads these paths itself, so an
        # unauthorized one must never reach the extension in the first place.
        args["paths"] = list(self._upload_policy.resolve(request.paths))
        return await self._interact("upload", args)

    async def close_interaction_session(
        self, request: BrowserCloseSessionRequest
    ) -> BrowserCloseSessionResult:
        """Release a visual session and report whether it was present."""
        return await self._bridge.close_interaction_session(request.session)

    async def _interact(self, action: str, args: dict[str, object]) -> BrowserVisualResult:
        """Dispatch one interaction and reject any non-public resulting page URL."""
        result = await self._bridge.interact(action, args)
        await self._url_policy.validate(result.state.url)
        return result
