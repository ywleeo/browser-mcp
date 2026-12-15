"""Transport-independent request and result models."""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Annotated, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_validator

# Keep names stable across tools and safe to report in logs and Chrome session storage.
BrowserSessionName = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")]


class ExtractMode(StrEnum):
    """Supported strategies for extracting a rendered webpage."""

    READABILITY = "readability"
    TEXT = "text"
    RAW = "raw"
    XHR = "xhr"
    STRUCTURED = "structured"


class BrowserStatus(BaseModel):
    """Connection and installation diagnostics returned to MCP clients."""

    state: Literal["not_started", "disconnected", "connected"]
    connected: bool
    bridge_port: int | None
    bridge_port_pool: tuple[int, int]
    extension_dir: str | None
    extension_version: str | None = None
    extension_build_id: str | None = None
    server_version: str | None = None
    install_mode: Literal["source", "package"] | None = None
    project_root: str | None = None
    source_commit: str | None = None
    upgrade_check_command: str | None = None
    upgrade_apply_command: str | None = None
    restart_instruction: str | None = None
    last_seen_at: datetime | None = None
    detail: str


class BrowserReadRequest(BaseModel):
    """Validated input for extracting a new public URL or an existing session."""

    url: HttpUrl | None = None
    session: BrowserSessionName | None = None
    extract: ExtractMode = ExtractMode.READABILITY
    wait_for: BrowserPageCondition | None = None
    wait_ms: int = Field(
        default_factory=lambda values: (
            5000
            if values.get("wait_for") or values.get("extract") == ExtractMode.STRUCTURED
            else 0
            if values.get("session") is not None
            else 800
        ),
        ge=0,
        le=30_000,
    )
    max_chars: int = Field(default=10_000, ge=1, le=100_000)

    @model_validator(mode="after")
    def validate_source(self) -> BrowserReadRequest:
        """Require an unambiguous source and reserve XHR capture for a fresh navigation."""
        if (self.url is None) == (self.session is None):
            raise ValueError("provide exactly one of url or session")
        if self.session is not None and self.extract is ExtractMode.XHR:
            raise ValueError("XHR capture requires a URL so Chrome can listen before navigation")
        return self


class XhrEntry(BaseModel):
    """One text response captured from Chrome's Network domain."""

    model_config = ConfigDict(populate_by_name=True)

    url: str
    method: str = "GET"
    status: int = Field(default=0, ge=0, le=65_535)
    mime: str = ""
    kind: str = Field(default="XHR", alias="type")
    body: str | None = None


class BrowserFetchPayload(BaseModel):
    """Typed browser-side extraction returned before server-side formatting."""

    final_url: str
    html: str
    load_timed_out: bool = False
    text: str | None = None
    xhr: tuple[XhrEntry, ...] | None = None
    warnings: tuple[str, ...] = ()
    site_data: dict[str, object] | None = None


class SnapshotPageRequest(BaseModel):
    """Validated input for reading one page from an immutable snapshot."""

    snapshot_id: str = Field(min_length=1, max_length=128)
    offset: int = Field(default=0, ge=0)
    max_chars: int = Field(default=10_000, ge=1, le=100_000)


class BrowserReadResult(BaseModel):
    """Stable result envelope shared by initial fetches and snapshot pages."""

    snapshot_id: str
    url: str
    final_url: str
    extract_mode: ExtractMode
    total_chars: int
    range_start: int
    range_end: int
    complete: bool
    next_offset: int | None
    load_timed_out: bool
    warnings: tuple[str, ...] = ()
    content: str


class BrowserElement(BaseModel):
    """One visible interactive element addressable by a short-lived page reference."""

    element_id: str
    tag: str
    role: str
    name: str
    input_type: str | None = None
    value: str | None = None
    href: str | None = None
    disabled: bool = False
    checked: bool | None = None
    selected: bool | None = None
    x: float
    y: float
    width: float
    height: float


class BrowserViewport(BaseModel):
    """Current CSS-pixel viewport and document scroll position."""

    width: int = Field(ge=1)
    height: int = Field(ge=1)
    screenshot_width: int | None = Field(default=None, ge=1)
    screenshot_height: int | None = Field(default=None, ge=1)
    device_scale_factor: float = Field(gt=0)
    scroll_x: int = Field(ge=0)
    scroll_y: int = Field(ge=0)
    document_width: int = Field(ge=1)
    document_height: int = Field(ge=1)

    @model_validator(mode="before")
    @classmethod
    def _round_css_pixels(cls, data: object) -> object:
        """Round fractional CSS pixel geometry reported under page zoom or display scaling."""
        if not isinstance(data, dict):
            return data
        normalized: dict[str, object] = {}
        for key, value in cast(dict[str, object], data).items():
            if key != "device_scale_factor" and isinstance(value, float):
                normalized[key] = round(value)
            else:
                normalized[key] = value
        return normalized


BrowserClickActionId = Annotated[
    str, Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")
]


class BrowserPageCondition(BaseModel):
    """One bounded, read-only condition evaluated on the top-level page."""

    kind: Literal["text_visible", "selector_visible", "selector_enabled", "url_contains"]
    value: str = Field(min_length=1, max_length=1000)

    @model_validator(mode="after")
    def require_value(self) -> BrowserPageCondition:
        """Reject whitespace-only conditions that could match any page."""
        if not self.value.strip():
            raise ValueError("wait_for.value must contain non-whitespace characters")
        return self


class BrowserActionStatus(BaseModel):
    """Separate browser input delivery from observation of the requested page condition."""

    input: Literal["not_sent", "sent", "unknown"]
    condition: Literal[
        "not_requested", "not_checked", "already_matched", "matched", "timed_out", "interrupted"
    ]
    replayed: bool = False
    action_id: BrowserClickActionId | None = None


class BrowserPageState(BaseModel):
    """Agent-facing visual page state returned after snapshots and actions."""

    action: str
    url: str
    title: str
    screenshot_mime_type: Literal["image/jpeg", "image/png"]
    viewport: BrowserViewport
    elements: tuple[BrowserElement, ...] = ()
    visible_text: str = ""
    warnings: tuple[str, ...] = ()
    dialog: BrowserDialogState | None = None
    action_status: BrowserActionStatus | None = None


class BrowserVisualResult(BaseModel):
    """Internal visual result containing public state plus MCP image payload data."""

    state: BrowserPageState
    screenshot_data: str = Field(repr=False, min_length=1)


class BrowserInteractionRequest(BaseModel):
    """Select the managed session that owns the page and its element references."""

    session: BrowserSessionName | None = None
    wait_for: BrowserPageCondition | None = None


class BrowserCloseSessionRequest(BaseModel):
    """Select an extension-owned visual session to close."""

    session: BrowserSessionName


class BrowserCloseSessionResult(BaseModel):
    """Report whether an open managed tab was closed."""

    session: BrowserSessionName
    closed: bool


class BrowserSnapshotRequest(BrowserInteractionRequest):
    """Validated request for opening or observing one interactive browser tab."""

    url: HttpUrl | None = None
    wait_ms: int = Field(default=500, ge=0, le=30_000)
    keep_open: bool | None = None


class BrowserDialogType(StrEnum):
    """Native JavaScript dialog types reported by Chrome."""

    ALERT = "alert"
    CONFIRM = "confirm"
    PROMPT = "prompt"
    BEFORE_UNLOAD = "beforeunload"


class BrowserDialogState(BaseModel):
    """One open Chrome-native dialog that blocks page interaction."""

    type: BrowserDialogType
    message: str = ""
    default_prompt: str = ""


class BrowserDialogAction(StrEnum):
    """Decisions supported for one Chrome-native dialog."""

    ACCEPT = "accept"
    DISMISS = "dismiss"


class BrowserDialogRequest(BrowserInteractionRequest):
    """Validated decision for the currently open Chrome-native dialog."""

    action: BrowserDialogAction
    prompt_text: str | None = Field(default=None, max_length=100_000)
    wait_ms: int = Field(default=500, ge=0, le=30_000)


class BrowserClickCoordinateSpace(StrEnum):
    """Coordinate systems accepted by visual browser clicks."""

    SCREENSHOT = "screenshot"
    VIEWPORT = "viewport"


class BrowserClickRequest(BrowserInteractionRequest):
    """Validated screenshot-coordinate click with optional saved-center shorthand."""

    element_id: str | None = Field(default=None, min_length=1, max_length=32)
    x: float | None = Field(default=None, ge=0)
    y: float | None = Field(default=None, ge=0)
    coordinate_space: BrowserClickCoordinateSpace = BrowserClickCoordinateSpace.SCREENSHOT
    wait_ms: int = Field(default=500, ge=0, le=30_000)
    action_id: BrowserClickActionId | None = None

    @model_validator(mode="after")
    def validate_target(self) -> BrowserClickRequest:
        """Require exactly one complete targeting strategy."""
        has_element = self.element_id is not None
        has_any_coordinate = self.x is not None or self.y is not None
        has_coordinates = self.x is not None and self.y is not None
        if has_element == has_coordinates and not (has_any_coordinate and not has_coordinates):
            raise ValueError("provide either element_id or both x and y")
        if has_any_coordinate and not has_coordinates:
            raise ValueError("x and y must be provided together")
        return self


class BrowserTab(BaseModel):
    """One open webpage tab reported by the extension."""

    tab_id: int
    window_id: int
    url: str
    title: str = ""
    active: bool = False


class BrowserTabsResult(BaseModel):
    """Every open http(s) tab in the paired Chrome profile."""

    tabs: tuple[BrowserTab, ...] = ()


class BrowserScrollDirection(StrEnum):
    """Supported relative page-scroll directions."""

    UP = "up"
    DOWN = "down"
    LEFT = "left"
    RIGHT = "right"


class BrowserScrollRequest(BrowserInteractionRequest):
    """Validated relative scroll or scroll-to-element request.

    The wheel is delivered at a viewport point so Chrome routes it to whichever
    scroll container sits under it. Without x/y the page centre is used, which
    scrolls the document on ordinary pages and the main pane on app-like ones.
    """

    direction: BrowserScrollDirection = BrowserScrollDirection.DOWN
    amount: int = Field(default=600, ge=1, le=10_000)
    element_id: str | None = Field(default=None, min_length=1, max_length=32)
    x: float | None = Field(default=None, ge=0, le=100_000)
    y: float | None = Field(default=None, ge=0, le=100_000)
    wait_ms: int = Field(default=300, ge=0, le=30_000)

    @model_validator(mode="after")
    def _require_both_coordinates(self) -> BrowserScrollRequest:
        """Reject a half-specified point, which would silently scroll the wrong container."""
        if (self.x is None) != (self.y is None):
            raise ValueError("scroll coordinates require both x and y")
        return self


class BrowserTypeRequest(BrowserInteractionRequest):
    """Validated text entry request for an editable referenced element."""

    element_id: str = Field(min_length=1, max_length=32)
    text: str = Field(max_length=100_000)
    clear: bool = True
    submit: bool = False
    wait_ms: int = Field(default=300, ge=0, le=30_000)


class BrowserPressKey(StrEnum):
    """Bounded set of non-text keyboard keys exposed to agents."""

    ENTER = "Enter"
    ESCAPE = "Escape"
    TAB = "Tab"
    ARROW_UP = "ArrowUp"
    ARROW_DOWN = "ArrowDown"
    ARROW_LEFT = "ArrowLeft"
    ARROW_RIGHT = "ArrowRight"
    PAGE_UP = "PageUp"
    PAGE_DOWN = "PageDown"
    HOME = "Home"
    END = "End"
    BACKSPACE = "Backspace"
    DELETE = "Delete"
    SPACE = " "


class BrowserPressRequest(BrowserInteractionRequest):
    """Validated keyboard request optionally focused on one referenced element."""

    key: BrowserPressKey
    element_id: str | None = Field(default=None, min_length=1, max_length=32)
    wait_ms: int = Field(default=300, ge=0, le=30_000)


class BrowserSelectRequest(BrowserInteractionRequest):
    """Validated native-select request matched by option value or visible label."""

    element_id: str = Field(min_length=1, max_length=32)
    value: str = Field(min_length=1, max_length=10_000)
    wait_ms: int = Field(default=300, ge=0, le=30_000)


class BrowserUploadRequest(BrowserInteractionRequest):
    """Validated local-file request targeted at one file input on the current page."""

    paths: tuple[str, ...] = Field(min_length=1, max_length=10)
    element_id: str | None = Field(default=None, min_length=1, max_length=32)
    index: int | None = Field(default=None, ge=0, le=100)
    wait_ms: int = Field(default=800, ge=0, le=30_000)
