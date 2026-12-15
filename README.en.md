# Browser MCP

[![M8ven Verified](https://m8ven.ai/badge/mcp/ywleeo-browser-mcp-1fpz06)](https://m8ven.ai/mcp/ywleeo-browser-mcp-1fpz06)
[![PyPI version](https://img.shields.io/pypi/v/ai-browser-mcp)](https://pypi.org/project/ai-browser-mcp/) [![awesome dsh plugin](https://img.shields.io/badge/awesome_dsh_plugin-listed-brightgreen)](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)

[English](README.en.md) · [中文](README.md)

> **Let your AI really search the whole web.**
> Any site you can reach with a login — Xiaohongshu, Zhihu, X, Douyin, Bilibili, Reddit, or any
> logged-in site — its content can be captured, and it can be **automated** in the background: no
> headless browser, no reverse-engineering, no cookie theft.

Browser MCP is a local MCP server. It lets **any MCP-capable AI assistant**, inside the session state of
your **real Chrome**:

- **Search and capture the content of any site on the web** — public pages, JavaScript-rendered pages,
  and pages that are **only visible after login**;
- **Automate interactions in a background Chrome window** — click, scroll, type, press keys, select —
  **without switching you away from the page you're on**.

| Built-in search / scraper | **Browser MCP** |
| --- | --- |
| Only gets what a search engine has or what's publicly crawlable | **The whole web — if you can log in and reach it, it can be captured** |
| Can't reach logged-in content | **Uses your logged-in state and takes it directly** |
| Mostly read-only | **Can click, scroll, type, press keys, select** |
| Breaks because it depends on reverse-engineered APIs the moment the site changes | **Drives the real UI and reads the real rendered DOM — resilient to redesigns** |
| Easily blocked by anti-bot, leaks cookies | **No reverse-engineering, extension never requests `cookies`, downloads verified by SHA-256, side-effect actions need confirmation** |
| Only works with a couple of agents | **Standard MCP: Codex / Claude Desktop / Cursor / Claude Code… all work** |

**Runs locally; your data stays on your machine**: the MCP server and the Chrome extension run on your own
machine, over localhost (`127.0.0.1`) only — there's no extra remote server, and your session is never
uploaded.

- **Login state never leaks**: the extension never requests the `cookies` permission and never returns or
  persists cookies — your login state is only used normally by the page inside your own Chrome.
- **Records & artifacts stay local**: connection, tool-call, and media-download state are kept locally;
  downloads land on disk with a SHA-256 and aren't reported anywhere else.
- **Fully compliant**: it doesn't reverse-engineer internal APIs, bypass CAPTCHAs, steal cookies, or
  bulk-scrape — it behaves exactly like a normal logged-in user browsing.
- **The one boundary**: the page **content** you ask the AI to read is returned to your assistant as a tool
  result (that's its whole purpose). If your assistant is wired to a model API, that content goes to the
  model service. But **login state and cookies never** go with it — this boundary is separate from "you
  hand content to the AI."

## What you can do

In one line: **if you can reach it with a login, it can be captured.** Your AI can search, collect, and
operate on any site — Zhihu, Xiaohongshu, X, Douyin, Bilibili, Reddit and beyond — using your logged-in
state to get the platform's own data.

- **Search directly inside the real platforms**: Zhihu, Xiaohongshu, X, Douyin, Bilibili, Reddit — with your logged-in state, getting the platforms' own data, not your agent's built-in search.
- **Read any page**: article body, visible text, JS-rendered content, data returned by page requests, and content that's **only visible after login**.
- **Drive a page in the background**: get a screenshot plus numbered actionable elements in a background Chrome window, then keep clicking, scrolling, typing, pressing keys, selecting options, and **uploading files** — without leaving the tab you're on.
- **Zhihu**: search, questions, answers, articles, answer invitations.
- **Xiaohongshu**: search, an account's posts, note details, **full comments (resumable)**, like/collect, image & video download.
- **Douyin**: search, video/image-post details, **full comments (resumable)**, like/collect, image & video download.
- **Bilibili**: video search, content metadata, multi-part info, video or audio-only download.
- **X (Twitter)**: post search, post details.
- **Reddit**: post search, post details, comments.
- **Search**: Google, Bing, Sogou.

Current version is `0.15.1`. See [CHANGELOG.md](CHANGELOG.md) for release notes.

Final actions that affect external state — like, collect, publish, send, buy, delete — should be
confirmed with the user before executing. The extension uses the current Chrome Profile's login
state but **never** returns or persists cookies over MCP.

---

## Quick start

### 1. Requirements

- Python 3.12+
- [uv](https://docs.astral.sh/uv/)
- Google Chrome

### 2. Install

**Option 1: pip (published, recommended)**

```bash
pip install ai-browser-mcp
```

Then run `browser-mcp` directly (the Chrome extension is bundled in the install; take its directory from
the `extension_dir` returned by `browser_status` — loading it works the same way). To run a specific
version on the fly, use `uvx ai-browser-mcp`.

**Option 2: from source**

```bash
git clone https://github.com/ywleeo/browser-mcp.git
cd browser-mcp
uv sync
```

(`/path/to/browser-mcp` below is the absolute path to this repo in the source setup. With a pip install
you don't need a path — just run the `browser-mcp` command.)

### 3. Load the Chrome extension

1. Call `browser_status` and take the `extension_dir` from the result.
2. Open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked**.
5. Pick the directory returned by `extension_dir`.
6. Call `browser_status` again.

A successful connection returns:

```json
{
  "state": "connected",
  "connected": true,
  "bridge_port": 17880,
  "server_version": "0.15.1",
  "install_mode": "source",
  "project_root": "/path/to/browser-mcp",
  "source_commit": "<git-commit>",
  "upgrade_check_command": "uv --directory /path/to/browser-mcp run browser-mcp upgrade --check --json",
  "upgrade_apply_command": "uv --directory /path/to/browser-mcp run browser-mcp upgrade --apply --json"
}
```

`bridge_port` may also fall in `17880..17889`. The extension normally only needs to be loaded once
and reconnects automatically when the MCP server starts. After updating the extension, click
**Reload** in `chrome://extensions` if it doesn't pick up automatically.

### 4. Connect your AI client

**Codex**

```bash
codex mcp add browser_mcp -- \
  uv --directory /path/to/browser-mcp run browser-mcp
```

Or write the Codex MCP config directly:

```toml
[mcp_servers.browser_mcp]
command = "uv"
args = [
  "--directory",
  "/path/to/browser-mcp",
  "run",
  "browser-mcp",
]
```

Restart Codex after adding or editing the config. Once connected, use the [MCP tools](#mcp-tools).
To remove it: `codex mcp remove browser_mcp`.

**Claude Desktop**

Add this to your Claude Desktop config file:

```json
{
  "mcpServers": {
    "browser-mcp": {
      "command": "uv",
      "args": [
        "--directory",
        "/path/to/browser-mcp",
        "run",
        "browser-mcp"
      ]
    }
  }
}
```

Save and restart Claude Desktop.

**DeepSeek Harness (dsh)**

Register the server as native dsh MCP tools with one command:

```bash
dsh plugin --profile web add "github:ywleeo/browser-mcp#main"
```

Restart `dsh web`. The tools appear as `mcp__browser__*` (for example
`mcp__browser__browser_read`, `mcp__browser__browser_snapshot`). This is a
configuration-only dsh bundle: it wires `@deepseek-ai/dsh-mcp-client` to the
server, and the server itself is fetched from PyPI (`ai-browser-mcp`) via `uvx`,
so `uv` must be on `PATH` but no local checkout is required. Remove it with
`dsh plugin --profile web remove "@ywleeo/dsh-browser-mcp"`.

To make dsh run a local checkout instead of the published PyPI release — handy for
trying out your own changes — use this instead:

```bash
python3 scripts/install-dsh.py --profile web
```

It writes an `insert` entry pointing at the current project directory into
`~/.dsh/profiles/<profile>/cordis.patch.yml`, and is idempotent (it skips when the
plugin id is already present). Pass `--uv` / `--project-dir` if `uv` or the project
root cannot be located automatically.

### 5. Start using it

Once connected, just describe what you want in plain language:

> “Search Zhihu for answers about MCP.”
> “Download all images from this Xiaohongshu note to `/abs/path`.”
> “Read this Douyin video's content and comments.”
> “Open this page, fill the search box from the screenshot, and click search.”

More copy-paste examples are in [Examples](#examples).

---

## Reference

### Upgrading

Source installs provide a safe upgrade command an agent can run directly. First check the version
and repo state:

```bash
uv --directory /path/to/browser-mcp run browser-mcp upgrade --check --json
```

Then apply if it's safe:

```bash
uv --directory /path/to/browser-mcp run browser-mcp upgrade --apply --json
```

The updater only accepts Git branches that have an `upstream`, and follows these safety rules:

- Refuses to upgrade if the worktree has untracked or uncommitted files.
- Refuses to upgrade if local and remote have diverged; no implicit merge commit is created.
- Only updates source with `git pull --ff-only`.
- Syncs locked dependencies with `uv sync --frozen`, never touching `uv.lock`.

After `--apply` succeeds and returns `restart_required: true`, have the client reconnect the MCP
server — start a new task or reconnect it in Codex; only restart the client if it can't reconnect on
its own. A fresh MCP server refreshes the extension bundle, and the already-loaded Chrome extension
auto-reloads by build ID.

Agents don't need to guess the project path: call `browser_status` and use the returned
`upgrade_check_command` / `upgrade_apply_command`. If installed from a wheel or another package
manager, `install_mode` is `"package"`, so upgrade with your original installer instead of mutating
an arbitrary Git repo.

### Extension permissions

- `<all_urls>`: to open public HTTP(S) pages explicitly requested by the caller, and to support the
  per-site adapters. It never crawls browsing history on its own.
- `debugger`: to capture page request responses, to send trusted browser input events in comment
  streams and visual interaction, and to write local files straight into a page's file input
  without the OS file picker opening.
- `tabs`, `scripting`: to manage isolated background tabs and run the bundled, fixed extraction scripts.
- `storage`, `alarms`: for local pairing config and MV3 service-worker keep-alive.

The extension does **not** request the `cookies` permission. Login state is only used normally by
the target page inside the current Chrome Profile; cookies are never returned through MCP tool
results.

Authenticated operations use the current Chrome profile. X and Reddit searches and some
legacy post reads check the destination for login evidence before probing the home page.
Login status is never cached. If prompted, sign in through Chrome before retrying.
`browser_read(session=...)` reads the current page without opening a login probe.

### Media download

`site_download` selects the adapter by URL. Xiaohongshu and Douyin accept these options.

- `media`: choose `images`, `video`, or `all`.
- `output_dir`: optional absolute dir; defaults to `downloads` under the Browser MCP data dir.
- `overwrite`: default `false`; a same-named file gets a new name unless explicitly set.
- `max_file_mb`: per-file size cap, default 1024 MiB.

Before downloading, the tool reads the post detail through the current Chrome login state, then
validates the page-derived media URL against platform CDN allowlists, public addresses, hop-by-hop
redirects, and the response media type. Files stream to a `.part` temp file and atomically land on
disk; the result includes the final path, byte count, Content-Type, and SHA-256.

On Bilibili, `site_download(url=..., media="video")` downloads video with audio. Use
`media="audio"` for audio only. The default `all` selects video with audio. The default
limit is 2048 MiB per file. Use `?p=N` to select a part. FFmpeg muxes DASH tracks into
MP4 when available. Otherwise the tool returns separate files.

### Comment completeness & resumable collection

`site_comments` expands replies by default. Set `expand_replies=false` to scroll without opening
reply threads. Inline replies remain available. Use the same options on resume. The `complete`
flag refers to the selected scope.

**Popup evidence and continuation**

Both comment collectors and their legacy aliases return a native MCP image when they detect
an obstruction and Chrome can capture it. Images may include account or comment content.
The extension sends the image to the calling client and keeps it out of logs and session storage.
Inspect the screenshot, report the visible message, impact and outstanding work to the user,
and continue independent tasks.

- `overlay.status="cleared"` means collection continued in the same tab after a brief wait.
- With `blocked_reason="page_overlay"`, keep the partial batch. Let the user handle any login,
  verification or consent in Chrome. Resume after clearance with the same URL, options and
  `session_id`. Avoid repeating clicks or reopening the page.
- With `overlay.screenshot_available=false`, report missing evidence without guessing the cause.

`site_comments` scrolls Xiaohongshu or Douyin comments, expands replies and watches the page's
own signed pagination requests. In the result, `complete` means every discovered comment stream
reached its terminal page; `limit_reached` means `max_comments` truncated the collection;
`pages_fetched` and `scrolls` help diagnose the run.

Scrolling a popular thread can take several minutes. Each call returns its batch when
`time_budget_seconds` expires (40 seconds by default). Check `session_id` before resuming.

- `budget_exhausted=true` means the call ran out of time. The thread may still have more comments.
- A suspended session returns a `session_id` when it has collected comments or an overlay still
  blocks the page. Resume with the original URL, options and ID.
- If the initial tab lookup times out, retry with the same `session_id` before its original expiry.
  A failed lookup does not reset the idle timer. Closing the tab or moving it to another window
  invalidates the ID.
- If the budget expires without comments or a blocking overlay, the collector closes its tab
  and returns no cursor. Start a new call with a larger budget to try again.
- `collected_total` is the session's cumulative count; compare with `total` to gauge progress.
- Each call's `items` holds only the **newly** collected comments; merge them yourself.

A suspended session keeps a background collection window that closes after 5 minutes idle, after
which an old `session_id` is invalid and you must start over. Raise `time_budget_seconds` to resume
fewer times, but make sure the MCP client's single-call timeout (commonly 60s) leaves room.

### Like & collect

`site_engagement` requires a post `url`, an `action` (`like` or `collect`) and the desired
`enabled` state. Set it to `false` to undo the action. Xiaohongshu accepts an existing
`session`. Douyin rejects a session argument. Obtain explicit user confirmation immediately
before changing account state. Douyin checks the post and control again after queueing and on
hover. If the requested state already matches, the tool skips the click and returns `changed=false`.
If input was sent and the outcome is uncertain, observe the page before taking any further action.

### Extension troubleshooting

- `state: disconnected`: confirm the extension is enabled, then click **Reload** on its detail page.
- Port in use: the service auto-tries `17880..17889`; trust the `bridge_port` in the status result.
  It monitors the real MCP host behind `uv` and frees the listening port automatically when the host
  exits, so the agent doesn't have to guess at and kill other processes.
- Pool exhausted by idle sessions: it can't happen. A server whose MCP host is alive but stopped
  using Browser MCP retires itself once no MCP call has arrived for
  `BROWSER_MCP_IDLE_TIMEOUT_SECONDS` (default 3600) and hands its port back. If a starting server
  still finds every port taken, it reclaims the least recently used one (idle past
  `BROWSER_MCP_RECLAIM_IDLE_SECONDS`, default 300), so a new session can always come up. When
  nothing is reclaimable, the startup error names the PID, host PID, and idle time holding each
  port instead of just saying the range is busy. Note that the extension connects to every pooled
  port on its own, so socket presence says nothing about whether a server is still wanted -- only
  real MCP traffic does.
- A dropped connection no longer discards page state: the brief disconnect an MV3 service
  worker causes when it sleeps only releases debugger attachments, keeping the tab and window
  for the reconnect. Managed tabs are reclaimed when the MCP server stops on purpose, or when
  the same port stays unreachable for five minutes.
- Changed extension dir: rely on the latest `extension_dir` from `browser_status`.
- Never share `pairing.json` or `pairing-token`; they contain local connection credentials.

A special process supervisor can take the host PID via `BROWSER_MCP_OWNER_PID`; set it to `0` only to
disable host-liveness monitoring. Normal Codex, Claude, or CLI configs don't need this variable.

Both reclamation thresholds are tunable too: `BROWSER_MCP_IDLE_TIMEOUT_SECONDS` sets how long a
server may sit unused before retiring (`0` disables self-retirement), and
`BROWSER_MCP_RECLAIM_IDLE_SECONDS` sets how long one must have been idle before a starting server
may reclaim its port. Reclamation only targets a process whose PID *and* start time still match the
recorded lease; a PID the kernel has reused loses the stale record and is never signalled.

On Windows, if `browser_click` or wheel-based `browser_scroll` times out while another app fully
covers Chrome, set `BROWSER_MCP_FOCUS_BEFORE_INPUT=1` in the Browser MCP server environment.
Restart the server and open a managed window with `browser_snapshot` and a URL. This opt-in brings
the managed Chrome window to the foreground before clicks and wheel input, which can interrupt the
app you are using. The extension can only restore focus to a previously focused Chrome window.

### Multiple visual sessions

Open a page you want to retain with
`browser_snapshot(url="https://example.com", session="form", keep_open=true)`, then open a lookup
page in another session. Pass the matching `session` to subsequent visual tools and use that
page's screenshot and element references. Omitting `session` selects the existing `default` session.

MCP connections in the same Chrome profile share a managed window with up to five tabs total. At capacity, the extension reclaims
the least recently used temporary session that has no running request or pending dialog. Named
sessions are temporary by default, and `default` is kept open. Set
`browser_snapshot(session="form", keep_open=false)` to make an open session temporary, or call
`browser_close_session(session="form")` to close its managed tab immediately. To reopen a closed
session, pass its name and a URL to `browser_snapshot` and use the fresh screenshot.
Pages can load concurrently. Input that needs focus runs one action at a time.

Moving a managed tab to another window frees its slot. Closing the original session leaves
the moved tab open.

After scrolling or expanding content, call `browser_read(session="form", extract="text")`
to read the current page without navigating. Pass either `session` or `url`. Session reads share the
tab's action queue and return an immutable snapshot that `browser_read_page` can paginate. Set
`wait_ms` to add a settling delay after the tab loads.
XHR capture requires `url` so listening can begin before navigation.

The extension's service worker console records `browser tab` lifecycle events and
`browser operation` timings. Use the request and tab IDs to correlate them. The MCP server log
also records text extraction and snapshot storage timings.

### Waiting for a page condition

Without `wait_for`, the extension waits up to 14 seconds for a new navigation to load and up to
4 seconds after a click or scroll. Rendering, capture and response delivery take additional time.

Visual tools accept a condition such as `wait_for={"kind":"text_visible","value":"Order received"}`.
The other kinds are `selector_visible`, `selector_enabled`, and `url_contains`. DOM conditions read
the main document. With a condition, `wait_ms` is the observation budget. A click skips input and
reports `already_matched` if its condition was true beforehand.

`action_status.input` reports Chrome input delivery and `action_status.condition` reports the
observed result. After `input=sent` and `condition=timed_out`, call `browser_snapshot` with the same
`session` and `wait_for` to continue observing. For submissions, pass a stable `action_id`. In the
same tab, an ID or identical conditional click among the last 32 recorded clicks is observation-only
on retry and returns `replayed=true`. Use a new ID for an intentionally repeated action.

### MCP tools

These tools are called automatically by any MCP-capable client. In daily use just describe your goal;
you don't need to fill in parameters by hand.

Use the general browser tools for ordinary observation, reading, and actions.
`browser_read(session="post", extract="structured")` reads an open X post, Xiaohongshu note,
Zhihu question, answer, or article, or Reddit post as pageable JSON. It also accepts a content URL.
Default discovery lists **21 tools**. For paginated structured reads, use `browser_read_page`
and concatenate the content chunks before parsing JSON. Reddit accepts `max_comments` from
0 to 100 and defaults to 20 rendered comments.

```python
browser_search(source="x", keyword="OpenAI", sort="latest", limit=5)
browser_search(source="zhihu", keyword="AI", search_type="answer")
browser_read(session="post", extract="structured")
```

| Tool | Scope | What it does |
| --- | --- | --- |
| `browser_status` | connection | Checks whether the MCP server and Chrome extension are connected, and returns server version, install mode, source commit, and runnable upgrade commands. |
| `browser_read` | general | Extracts article text, visible text, or rendered HTML from a new `url` or an existing `session`. XHR capture uses `url`. |
| `browser_read_page` | general | Continues reading paginated content while keeping the same page snapshot as the first read. |
| `browser_snapshot` | interact | Opens a page in a background Chrome window that shares the current login state, without leaving the user's page; returns a viewport screenshot, visible text, and numbered actionable elements (buttons, links, inputs). With no URL, observes the current page. |
| `browser_close_session` | interact | Closes a named managed tab and frees a slot. |
| `browser_click` | interact | Moves the trusted pointer and clicks directly at pixels chosen from the current screenshot. The click path traverses neither DOM nor iframes and samples at most the first topmost hover node. `element_id` is only shorthand for a center saved with that screenshot. Screenshot coords map to the CSS viewport; pass `coordinate_space=viewport` explicitly if needed. The action returns a fresh screenshot only; call `browser_snapshot` before another semantic action. |
| `browser_dialog` | interact | Handles Chrome-native `alert`, `confirm`, `prompt`, and leave-page dialogs. `accept` confirms (and leaves for `beforeunload`); `dismiss` cancels and stays. It always returns a fresh screenshot and element map. If the user already pressed Escape, it safely refreshes visual state. |
| `browser_scroll` | interact | Scrolls the page up/down/left/right, or brings a given element into view. The wheel lands at screenshot coordinates `x`/`y`, so a point inside a scrollable pane (an editor canvas, a settings panel) scrolls that pane instead of the page; without coordinates the viewport centre is used. |
| `browser_tabs` | interact | Lists the open webpage tabs in this Chrome profile with their tab id, URL and title, to find a page opened earlier or confirm a tab is still open. Read-only: it never focuses or changes a tab, and only http(s) pages are returned — browser and extension pages never leave the extension. |
| `browser_type` | interact | Fills, appends, or replaces text in an input or editable area and returns the resulting state; passwords never appear in the element info. |
| `browser_press` | interact | Sends common keyboard actions: Enter, Escape, Tab, arrow keys, PageUp/Down, Home, End — through Chrome's trusted input pipeline, so Tab really moves focus and fires the `change` a framework-controlled field needs to commit its value. |
| `browser_select` | interact | Picks an option in a native dropdown and returns the resulting state. |
| `browser_upload` | interact | Attach local files to a file input on the page and return the resulting state. Chrome reads the paths itself, so no native file picker opens and none has to be driven — **never click an upload control to start an upload**, as that opens the OS dialog no browser tool can fill or close. Most upload buttons hide their real `input[type=file]`, which keeps it out of `browser_snapshot`, so call this without `element_id` first: a page with exactly one file input uses it automatically, and when several exist the error lists every candidate with its index, accept filter, and nearby label so you can retry with `index`. Pass `element_id` when the page has no file input yet because the widget creates one on click, or to scope the search to one visible upload button: the control is then clicked with Chrome's file chooser intercepted, so the dialog never appears and Chrome hands over the freshly created input. Paths must be readable regular files; credential directories and sensitive dotfiles are refused. |
| `site_login_status` | login | Checks whether the current Chrome Profile is logged into Zhihu, Xiaohongshu, Douyin, X, or Reddit; only checks session state, runs no platform task, and returns no cookies. |
| `zhihu_invitations` | Zhihu | Lists answer invitations for the logged-in account, including inviter, related question, time, and source. |
| `xhs_user_notes` | Xiaohongshu | Lists notes published by the logged-in account or a given account; can page through and dedupe, showing title, publish time, cover, likes, pinned status, and note link. |
| `browser_search` | Nine sources | Search a single `source` for a `keyword` and preserve native result fields. |
| `site_video` | Douyin, Bilibili | Read post metadata or a specific Bilibili part by URL. |
| `site_comments` | Xiaohongshu, Douyin | Collect comments and replies. Resume with `session_id`. |
| `site_download` | Xiaohongshu, Douyin, Bilibili | Download media by URL and media type. |
| `site_engagement` | Xiaohongshu, Douyin | Set like or collection state after confirmation. |

| Search source | Optional arguments |
| --- | --- |
| `google`, `bing`, `sogou`, `douyin` | `limit` defaults to 20 for Douyin and 10 elsewhere |
| `x`, `reddit` | `limit` and `sort`. Default sort is `top` for X and `relevance` for Reddit. |
| `xhs` | `page`, `sort`. For pages 2 and up, a temporary unfocused window scrolls one tab until the requested page number is observed. Results may overlap across queries. Deduplicate by `note_id`. |
| `bilibili` | `page`, `order` |
| `zhihu` | `search_type`, `offset`. The `answer` filter selects answers from one general page. Offsets and `has_more` refer to the original pages of 20 records. |

### Tool groups and compatibility

With no group selection the compact catalog also accepts direct calls by original name.
Legacy schemas load on first use. `x_post`, `xhs_note`, `zhihu_content` and `reddit_post`
accept a session alongside the URL. Legacy Zhihu documents still use `site_read_page`.
For clients that require discovery of every original name, use
`browser-mcp serve --toolsets legacy` to list all 42 original tools. Reconnect after upgrading.

Explicit group selections preserve their original names and scope. Excluded names cannot
be called directly.

```bash
BROWSER_MCP_TOOLSETS=core,search browser-mcp serve
# or
browser-mcp serve --toolsets core,search
```

| Group | Tools |
| --- | --- |
| `core` | the 13 general `browser_*` tools, including structured reads for four sites |
| `search` | `google_search`, `bing_search`, `sogou_search` |
| `site` | `site_login_status`, `site_read_page` |
| `zhihu` | `zhihu_search`, `zhihu_content`, `zhihu_invitations` |
| `xhs` | the 7 Xiaohongshu tools |
| `douyin` | the 6 Douyin tools |
| `bilibili` | the 4 Bilibili tools |
| `reddit` | `reddit_search`, `reddit_post` |
| `x` | `x_search`, `x_post` |

Groups apply per connection. Use `legacy` on its own. Unknown groups fail at startup.

### Examples

Just ask an MCP-capable client in plain language:

- “Read this page and summarize the key points.”
- “Open this page, fill the search box from the screenshot, and click search.”
- “Scroll down and click the contact-us button.”
- “Download all images from this Xiaohongshu note to `/abs/path`.”
- “Download this Douyin video and return the path and SHA-256.”
- “Check whether I'm logged into Xiaohongshu.”
- “Search Zhihu for answers about MCP.”
- “Read today's Zhihu answer invitations.”
- “Search Xiaohongshu for recent camping notes.”
- “Read this Xiaohongshu note's body and images.”
- “Get all comments and replies on this Xiaohongshu note.”
- “Like and collect this Xiaohongshu note.” (the client confirms before calling)
- “List every post my Xiaohongshu account has published.”
- “Search Douyin for posts about '牵手 APP'.”
- “Read this Douyin video's content and comments.”
- “Unlike this Douyin post.” (the client confirms before calling)
- “Search Bilibili for videos about OpenAI, and read the first video's meta.”
- “Download this Bilibili video, and also extract an audio-only track.”
- “Search X for the latest posts about OpenAI.”
- “Read this X post's body and engagement data.”
- “Search Reddit for high-scoring posts about MCP.”
- “Read this Reddit post and the first 20 comments.”
- “Search for Browser MCP on Google, Bing, and Sogou.”

Each page change produces a fresh set of element numbers; the agent should use the numbers from the
latest screenshot.

### Running directly

To start the stdio server manually:

```bash
uv run browser-mcp
```

The process waits for MCP JSON-RPC on stdin; no output in the terminal is normal.

## License

[MIT](LICENSE)
