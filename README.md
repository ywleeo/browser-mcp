# Browser MCP

[![M8ven Verified](https://m8ven.ai/badge/mcp/ywleeo-browser-mcp-1fpz06)](https://m8ven.ai/mcp/ywleeo-browser-mcp-1fpz06)
<!-- m8ven-verify: 95f859e641d62950630af153ffb997b7 -->
[![PyPI version](https://img.shields.io/pypi/v/ai-browser-mcp)](https://pypi.org/project/ai-browser-mcp/) [![awesome dsh plugin](https://img.shields.io/badge/awesome_dsh_plugin-listed-brightgreen)](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)

[English](README.en.md) · [中文](README.md)

> **让你的 AI 真正能搜遍全网。**
> 所有你能登录访问的站点——小红书、知乎、X、抖音、B 站、Reddit 乃至任意登录态站点——内容都能抓下来，还能在后台替你**自动化操作**：不无头、不逆向、不偷 Cookie。

Browser MCP 是一个本地 MCP server。它让**任何支持 MCP 的 AI 助手**，在你**真实 Chrome** 的登录态里：

- **搜遍并抓取全网任意站点的内容**——公开页面、JavaScript 渲染页面，以及**登录后才看得到**的页面；
- **在后台 Chrome 窗口里自动化操作**——点击、滚动、输入、按键、下拉，**全程不切走你当前正在看的页面**。

| 内置搜索 / 爬虫 | **Browser MCP** |
| --- | --- |
| 搜索引擎有的、能公开爬到的才拿得到 | **全网——只要能登录访问，内容都抓得到** |
| 登录态内容搜不到、进不去 | **用你已登录的状态，直接取** |
| 大多只能读 | **能点击、滚动、输入、按键、下拉** |
| 逆向接口，**平台一改版就崩** | **驱动真实 UI、读真实渲染 DOM，改版也不怕** |
| 易被反爬拦截、易泄漏 Cookie | **不逆向、扩展零 `cookies` 权限、下载带 SHA-256、副作用操作需确认** |
| 只适配个别 Agent | **标准 MCP：Codex / Claude Desktop / Cursor / Claude Code…都能接** |

**本地运行，数据不出本机**：MCP server 与 Chrome 扩展都在你本机运行，只走 localhost（`127.0.0.1`），
没有额外远程服务器，也不会上传你的会话。

- **登录态不泄露**：扩展不申请 `cookies` 权限，不返回、不持久化 Cookie——登录态只在你自己的 Chrome
  里被页面正常使用，从不经 MCP 传出。
- **记录与产物留本地**：连接、工具调用与媒体下载状态都保存在本地；下载落盘并记录 SHA-256，不对外上报。
- **完全合规**：不逆向内部接口、不绕过验证码、不窃取 Cookie、不批量抓取——行为就是一个普通登录用户
  在浏览。
- **边界说明**：你让 AI 读取的**页面内容**会作为工具结果返回给 AI 助手（这正是它的用途）；若该助手
  连接的是模型 API，那部分内容会进入模型服务。但**登录态与 Cookie 永不随之外泄**——这点与「把内容
  交给 AI」是两回事。

## 你能用它做什么

一句话：**只要能登录访问，就都能抓。** 你的 AI 可以直接在知乎、小红书、X、抖音、B 站、Reddit 乃至
任意站点里搜索、抓内容、做操作——用你已登录的状态拿到平台本身的数据。

- **直接在真实平台里搜**：知乎、小红书、X、抖音、B 站、Reddit —— 用你已登录的状态，取到平台本身的数据，不靠 agent 内置搜索。
- **读任意网页**：正文、页面可见文本、JavaScript 渲染内容、页面请求返回的数据，以及**登录后才看得到**的内容。
- **后台操作网页**：在共享登录态的后台 Chrome 窗口里返回截图 + 编号可操作元素，继续点击、滚动、输入、按键、下拉、**上传文件**；不切走你当前的页面。
- **知乎**：搜索、问题、回答、文章、邀请回答。
- **小红书**：搜索、账号发布列表、笔记详情、**完整评论（断点续抓）**、点赞/收藏、图片/视频下载。
- **抖音**：搜索、视频/图文详情、**完整评论（断点续抓）**、点赞/收藏、图片/视频下载。
- **B 站**：视频搜索、内容 meta、分 P 信息、视频或纯音频下载。
- **X**：帖子搜索、帖子详情。
- **Reddit**：帖子搜索、帖子详情、评论。
- **搜索**：Google、必应、搜狗网页搜索。

当前版本为 `0.15.1`，版本变更见 [CHANGELOG.md](CHANGELOG.md)。

点赞、收藏、发布、发送、购买、删除等会产生外部影响的最终操作，应在执行前向用户确认。
扩展会使用当前 Chrome Profile 的登录状态访问页面，但**不会**向 MCP 返回或持久化 Cookie。

---

## 快速开始

### 1. 环境要求

- Python 3.12+
- [uv](https://docs.astral.sh/uv/)
- Google Chrome

### 2. 安装

**方式一：pip（已发布，推荐）**

```bash
pip install ai-browser-mcp
```

装完即可直接运行 `browser-mcp`（Chrome 扩展已打包在安装内；扩展目录取 `browser_status` 返回的
`extension_dir`，加载方式不变）。要临时开一个指定版本，可用 `uvx ai-browser-mcp`。

**方式二：从源码**

```bash
git clone https://github.com/ywleeo/browser-mcp.git
cd browser-mcp
uv sync
```

下文中的 `/path/to/browser-mcp` 表示源码方式下本项目在本机的绝对路径；pip 安装时无需指定路径，
直接使用 `browser-mcp` 命令即可。

### 3. 加载 Chrome 扩展

1. 调用 `browser_status`，获取返回结果中的 `extension_dir`。
2. 打开 `chrome://extensions`。
3. 开启“开发者模式”。
4. 点击“加载已解压的扩展程序”。
5. 选择 `extension_dir` 对应的目录。
6. 再次调用 `browser_status`。

连接成功时会返回：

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

`bridge_port` 也可能是 `17880..17889` 中的其他端口。扩展通常只需加载一次，之后会在 MCP
server 启动时自动重新连接。更新扩展后若没有自动生效，请在 `chrome://extensions` 中点击
“重新加载”。

### 4. 接入你的 AI 客户端

**Codex**

```bash
codex mcp add browser_mcp -- \
  uv --directory /path/to/browser-mcp run browser-mcp
```

或直接写入 Codex MCP 配置：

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

首次添加或修改配置后重启 Codex。连接成功后，即可使用下方列出的 [MCP 能力](#mcp-能力)。
如需移除配置：`codex mcp remove browser_mcp`。

**Claude Desktop**

在 Claude Desktop 配置文件中加入：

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

保存配置后重启 Claude Desktop。

**DeepSeek Harness (dsh)**

一条命令即可把该服务注册为 dsh 原生 MCP 工具：

```bash
dsh plugin --profile web add "github:ywleeo/browser-mcp#main"
```

重启 `dsh web` 后，工具以 `mcp__browser__*` 形式出现（如
`mcp__browser__browser_read`、`mcp__browser__browser_snapshot`）。
这是一个"仅配置"的 dsh bundle：它把 `@deepseek-ai/dsh-mcp-client` 接到该服务，
而服务本身由 `uvx` 从 PyPI（`ai-browser-mcp`）拉起，所以只要 `PATH` 里有 `uv`
即可，无需本地 checkout。卸载用 `dsh plugin --profile web remove "@ywleeo/dsh-browser-mcp"`。

若要让 dsh 跑本地 checkout 而非 PyPI 发布版（改完代码直接验证），改用：

```bash
python3 scripts/install-dsh.py --profile web
```

它把一条指向当前项目目录的 `insert` 配置写进 `~/.dsh/profiles/<profile>/cordis.patch.yml`，
按 id 判重可重复执行。`uv` 或项目根找不到时用 `--uv` / `--project-dir` 指定。

### 5. 直接开用

连接成功后，直接用自然语言告诉你的 AI 助手，例如：

> “搜索知乎里关于 MCP 的回答。”
> “把这篇小红书笔记的全部图片下载到 `/绝对路径/素材`。”
> “读取这条抖音视频的内容和评论。”
> “打开这个网页，根据截图填写搜索框并点击搜索。”

完整的可直接复述的示例见 [使用示例](#使用示例)。

---

## 详细参考

### 升级

源码安装提供 Agent 可直接执行的安全升级命令。先检查版本与仓库状态：

```bash
uv --directory /path/to/browser-mcp run browser-mcp upgrade --check --json
```

确认可以升级后执行：

```bash
uv --directory /path/to/browser-mcp run browser-mcp upgrade --apply --json
```

升级器只接受设置了 upstream 的 Git 分支，并遵循以下保护规则：

- 工作区有未提交或未跟踪文件时拒绝升级。
- 本地与远端分叉时拒绝升级，不创建隐式 merge commit。
- 只使用 `git pull --ff-only` 更新源码。
- 使用 `uv sync --frozen` 同步锁定依赖，不修改 `uv.lock`。

`--apply` 成功并返回 `restart_required: true` 后，需要让客户端重新连接 MCP server。Codex
中可开启新任务或重连该 MCP；只有客户端无法单独重连时才需要重启客户端。新 MCP server
启动时会刷新扩展 bundle；已加载的 Chrome 扩展根据 build ID 自动重载，无需重新选择扩展目录。

Agent 不需要猜测项目路径。调用 `browser_status` 后，直接使用返回的
`upgrade_check_command` 和 `upgrade_apply_command` 即可。wheel 或其他包管理器安装会返回
`install_mode: "package"`，此时应使用原安装工具升级，而不是修改任意 Git 仓库。

### 扩展权限

- `<all_urls>`：用于打开调用方明确请求的公开 HTTP(S) 页面，并支持多个站点 adapter；不会
  主动遍历浏览历史。
- `debugger`：用于捕获页面请求响应，在评论流和视觉交互中发送可信浏览器输入事件，以及把本地
  文件直接写入网页的文件输入框（系统文件选择框不会弹出）。
- `tabs`、`scripting`：用于管理隔离的后台标签页并执行项目内置的固定提取脚本。
- `storage`、`alarms`：用于本地配对配置和 MV3 service worker 保活。

扩展没有申请 `cookies` 权限。登录态只由目标页面在当前 Chrome Profile 内正常使用，Cookie
不会通过 MCP 工具结果返回。

需要登录的站点操作使用当前 Chrome Profile。X 和 Reddit 搜索以及部分旧版帖子读取优先从目标页面
判断登录态，证据不足时才检查首页。登录状态不缓存。若收到登录提示，请在 Chrome 登录后再重试。
`browser_read(session=...)` 只读取已打开的页面，不另开首页检查登录。

### 媒体下载

`site_download` 按作品网址选择适配器。小红书和抖音支持以下参数。

- `media`：选择 `images`、`video` 或 `all`。
- `output_dir`：可选的绝对目录；省略时保存到 Browser MCP 数据目录下的 `downloads`。
- `overwrite`：默认 `false`，同名文件会自动分配新文件名；只有显式设置后才覆盖。
- `max_file_mb`：单文件大小上限，默认 1024 MiB。

下载前会先通过当前 Chrome 登录态读取作品详情，再对页面派生的媒体 URL 执行平台 CDN
白名单、公共地址、逐跳重定向和响应媒体类型校验。文件使用 `.part` 临时文件流式写入，
完成后原子落盘；结果包含最终路径、字节数、Content-Type 和 SHA-256。

B 站使用 `site_download(url=..., media="video")` 下载视频和音频，用 `media="audio"` 只下载音频。
默认的 `all` 与 `video` 相同，单文件上限默认为 2048 MiB。用 `?p=N` 选择分 P。
有 FFmpeg 时会无损合并 DASH 轨道为 MP4，否则返回两个独立文件。

### 评论完整性与断点续抓

`site_comments` 默认展开回复。传入 `expand_replies=false` 只滚动评论区，仍保留页面直接返回的内嵌回复。
续抓时沿用相同的选项。`complete` 表示所选范围已完成。

**弹窗现场与续抓**

抖音和小红书的评论采集检测到遮挡时，会随当前批次返回一张 MCP 图片。新旧工具共用这一行为。
AI 应读取图片并向用户报告可见提示、受影响的步骤和剩余工作，同时继续处理不受影响的部分。
截图可能包含账号或评论内容，仅随工具响应发送给调用方，扩展不会把图片写入日志或会话存储。

- `overlay.status="cleared"` 表示遮挡在短暂等待后消失，采集已在原标签继续。
- `blocked_reason="page_overlay"` 表示遮挡仍在。保留已返回的数据，遇到登录、验证或授权时请用户在 Chrome 处理。解除后使用原 URL、选项和 `session_id` 续抓，避免重复点击或循环重开页面。
- `overlay.screenshot_available=false` 表示没有现场图片。AI 应说明限制，避免猜测弹窗类型。

`site_comments` 会滚动小红书或抖音作品的评论流、展开回复，并观察页面自身发起的签名分页
请求。结果中的 `complete` 表示已观察到所有已发现评论流的终止页；`limit_reached` 表示因
`max_comments` 截断；`pages_fetched` 和 `scrolls` 可用于诊断采集过程。

热门作品的评论流可能需要滚动几分钟。`time_budget_seconds` 默认为 40 秒，预算耗尽时返回本批结果。
是否能续抓以 `session_id` 为准。

- `budget_exhausted=true` 表示本次因时间预算耗尽而停止，不代表已经抓完。
- 已有评论或页面仍被遮挡时，挂起的会话会返回 `session_id`。用原 URL、选项和该 ID 续抓。
- 续抓前查询标签超时时，可以在原有效期内用同一个 `session_id` 重试。查询失败不会延长有效期。
  关闭标签或把它移到其他窗口后，原 ID 失效。
- 如果始终没有采到评论且未检测到遮挡，预算耗尽时会关闭采集标签，不返回续抓 ID。需要重试时可增加预算并重新开始。
- `collected_total` 是该会话累计已收集的评论数，配合 `total` 可判断进度；
- 每次返回的 `items` 只包含**本次新增**的评论，调用方自行合并。

挂起的会话会保留一个后台采集窗口，闲置 5 分钟后自动关闭，之后旧 `session_id` 失效，需要重新
开始采集。把 `time_budget_seconds` 调大可以减少续抓次数，但要确认 MCP 客户端的单次调用超时
（多数默认 60 秒）留得够。

### 点赞与收藏

`site_engagement` 必须传入作品 `url`、`action`（`like` 或 `collect`）和目标状态 `enabled`。
`false` 表示取消。小红书可传入已有 `session`。抖音仅支持 URL，传会话会直接报错。
此工具会修改账号状态，调用前必须取得用户明确确认。目标状态已满足时跳过点击。
抖音在排队结束和鼠标悬停后会再次核对作品与按钮状态。如果目标状态已经满足，返回 `changed=false`。
点击发出后若结果未确认，请继续观察，避免重复点击。

### 扩展排错

- `state: disconnected`：确认扩展已启用，然后在扩展详情页点击“重新加载”。
- 端口被占用：服务会自动尝试 `17880..17889`，以状态结果中的 `bridge_port` 为准。服务会
  监控跳过 `uv` 后的真实 MCP Host；Host 异常退出时自动释放监听端口，不需要 Agent 猜测并
  清理其他进程。
- 端口池被闲置会话占满：不会发生。MCP Host 活着但早已不用 Browser MCP 的 server 会自己退场——
  超过 `BROWSER_MCP_IDLE_TIMEOUT_SECONDS`（默认 3600 秒）没有任何 MCP 调用就退出并交还端口。
  万一新会话启动时端口池仍然全满，它会回收其中闲置最久的那一个（需闲置超过
  `BROWSER_MCP_RECLAIM_IDLE_SECONDS`，默认 300 秒），所以新会话总能起来。真的一个都回收不了时，
  启动错误会直接列出占着每个端口的进程 PID、宿主 PID 和闲置时长，而不是只丢一句“端口已被占用”。
  注意：扩展会同时连上池内每一个端口，所以“有没有连接”不代表“还在被使用”，判断依据只有真实的
  MCP 调用。
- 断连不会丢掉页面上的工作：MV3 service worker 休眠导致的短暂断开只释放 debugger 附着，
  标签页与窗口保留，重连后继续沿用；只有 MCP server 主动停止，或同一端口超过 5 分钟没能重连，
  才会回收该连接的受管标签页。
- 扩展目录变化：以最新一次 `browser_status` 返回的 `extension_dir` 为准。
- 不要分享 `pairing.json` 或 `pairing-token`，它们包含本地连接凭据。

特殊进程监督器可以通过 `BROWSER_MCP_OWNER_PID` 显式传入宿主 PID；设置为 `0` 才会关闭
宿主存活监控。普通 Codex、Claude 或命令行配置无需设置此变量。

两个回收阈值同样可调：`BROWSER_MCP_IDLE_TIMEOUT_SECONDS` 控制闲置多久自行退场（设 `0` 关闭
自退），`BROWSER_MCP_RECLAIM_IDLE_SECONDS` 控制端口池满时一个 server 至少要闲置多久才允许被
新会话回收。回收只认「PID + 进程启动时间」完全匹配的目标，PID 被系统复用的进程只会被清掉过期
记录，绝不会收到信号。

在 Windows 上，如果其他应用完全盖住 Chrome 后 `browser_click` 或滚轮式 `browser_scroll`
超时，可以在 MCP 客户端的 Browser MCP 服务配置中设置 `BROWSER_MCP_FOCUS_BEFORE_INPUT=1`，
重启该服务后用带 URL 的 `browser_snapshot` 打开受管窗口。开启后，点击和滚轮输入前会把受管的
Chrome 窗口切到前台，可能打断你正在使用的应用。扩展只能恢复先前获得焦点的 Chrome 窗口。

### 多页面会话

用 `browser_snapshot(url="https://example.com", session="form", keep_open=true)` 打开一个
需要保留的页面，再用另一个会话打开查询页面。后续点击、滚动等视觉工具传入各自的
`session`，并使用对应页面的截图和元素引用。省略 `session` 时使用原有的 `default` 会话。

同一 Chrome 配置中的 MCP 连接共用一个受管窗口，合计最多保留 5 个标签页。达到上限时，扩展会回收最久未使用、没有
请求正在执行、也没有待处理对话框的临时会话。命名会话默认是临时的，`default` 默认保留。
用 `browser_snapshot(session="form", keep_open=false)` 可将已经打开的会话设为临时，
也可以调用 `browser_close_session(session="form")` 立即关闭受管标签页。会话关闭后，
带上 URL 和原会话名重新打开，然后使用新截图。页面可以并行加载，需要焦点的输入会依次执行。

将受管标签拖到另一个窗口后，原会话会释放名额。移走的标签会留在新窗口，关闭原会话也会保留它。

在同一会话中滚动或展开内容后，调用 `browser_read(session="form", extract="text")`
可以直接读取当前页面。`session` 和 `url` 二选一。会话读取和同一标签页上的操作共用队列，并返回
可用 `browser_read_page` 分页的不可变快照。会话读取默认没有额外的固定等待，可用 `wait_ms` 指定。
XHR 采集仍需传 `url`，以便在导航前开始监听。

Chrome 扩展的 Service Worker 控制台会记录 `browser tab` 生命周期和 `browser operation` 阶段耗时。
可以用请求 ID 和标签页 ID 串起请求及其操作。MCP 服务日志另有正文提取和快照保存耗时。

### 条件等待和点击确认

未指定 `wait_for` 时，新导航最多等待 14 秒加载完成，点击或滚动后最多等待 4 秒。
这些上限只适用于页面加载，渲染、截图和返回结果还需额外时间。

交互工具可传入 `wait_for={"kind":"text_visible","value":"提交成功"}`。支持当前页面的可见文本、
可见 CSS 选择器（`selector_visible`）、可见且已启用的 CSS 选择器（`selector_enabled`）和已提交 URL
中的子串（`url_contains`）。DOM 条件检查主文档。有 `wait_for` 时，`wait_ms` 是条件等待上限，
条件成立就继续返回页面状态。点击前条件已成立会返回 `already_matched` 并跳过点击。

点击返回的 `action_status.input` 报告 Chrome 输入状态（`not_sent`、`sent` 或 `unknown`），
`action_status.condition` 报告页面条件结果。`input=sent`、`condition=timed_out` 表示点击已发出，
还未观察到预期结果。用同一 `session` 和 `wait_for` 调用 `browser_snapshot` 继续观察。

提交等操作可以传稳定的 `action_id`。同一标签页最近 32 次有记录的点击里，重复 ID 或完全相同的
条件点击只继续观察，返回 `replayed=true`。用新的 ID 发起确实需要再次执行的动作。

### MCP 能力

这些工具由支持 MCP 的客户端自动调用。日常使用时直接描述目标即可，不需要手动填写接口参数。

普通页面优先使用 `browser_snapshot`、`browser_read` 和通用操作工具。X 帖子、小红书笔记、
知乎问题、回答和文章，以及 Reddit 帖子都可以通过 `browser_read(session="post", extract="structured")`
在原标签页读取，以可分页的 JSON 文本返回。也可以直接传入内容的 `url`。

默认列出 **21 个工具**。结构化读取通过 `browser_read_page` 续读，拼接所有 `content` 后再解析 JSON。
Reddit 的 `max_comments` 可设为 0–100，默认最多取 20 条已经渲染的评论。

```python
browser_search(source="x", keyword="OpenAI", sort="latest", limit=5)
browser_search(source="zhihu", keyword="人工智能", search_type="answer")
browser_read(session="post", extract="structured")
```

| 工具 | 适用范围 | 能做什么 |
| --- | --- | --- |
| `browser_status` | 连接检查 | 检查 MCP server 与 Chrome 扩展是否连接，并返回服务版本、安装模式、源码 commit 及可直接执行的升级命令。 |
| `browser_read` | 通用网页 | 读取 `url` 或 `session` 当前页。支持正文、可见文本、渲染后的 HTML，以及 X、小红书、知乎和 Reddit 的结构化 JSON。XHR 采集使用 `url`。 |
| `browser_read_page` | 通用网页 | 当网页内容较长时继续读取后续内容，并保持与首次读取相同的页面快照。 |
| `browser_snapshot` | 网页操作 | 在共享当前登录态的后台 Chrome 窗口中打开网页，不切走用户当前页面；向 Agent 返回当前视口截图、可见文字以及带编号的按钮、链接、输入框等可操作元素。未提供网址时，可以观察当前页面。 |
| `browser_close_session` | 网页操作 | 关闭指定会话的受管标签页，释放一个位置。 |
| `browser_click` | 网页操作 | 直接按当前截图中的像素坐标移动可信鼠标并点击；点击链路不遍历 DOM 或 iframe，最多读取坐标下最上层的第一个 hover 节点。`element_id` 仅作为已保存截图中心点的简写。截图坐标会按实际位图尺寸映射到 CSS 视口，也可显式传入 `coordinate_space=viewport`。操作后只返回新截图；继续语义操作前重新调用 `browser_snapshot`。 |
| `browser_dialog` | 网页操作 | 处理 Chrome 原生 `alert`、`confirm`、`prompt` 和离开页面确认框。`accept` 接受（离开页面），`dismiss` 取消（留在当前页面）；关闭后自动返回全新截图和元素引用。若用户已按 Esc 关闭，调用它会安全刷新页面状态。 |
| `browser_scroll` | 网页操作 | 向上、向下、向左或向右滚动网页，也可以把指定元素滚动到视口中。滚轮落在截图坐标 `x`/`y` 上，传入面板、画布等可滚动区域内的一点即可滚动该区域而非整页；不传坐标则作用于视口中心。 |
| `browser_tabs` | 网页操作 | 列出当前 Chrome 里打开的网页标签及其 id、网址与标题，用来找回此前打开的页面或确认标签还在。只读，不会切换或改动任何标签；只返回 http(s) 页面，浏览器内部页与扩展页不会返回。 |
| `browser_type` | 网页操作 | 在输入框或可编辑区域填写、追加或替换文字，并返回填写后的页面状态；密码内容不会出现在元素信息中。 |
| `browser_press` | 网页操作 | 执行 Enter、Escape、Tab、方向键、翻页键、Home、End 等常用键盘操作，走 Chrome 可信输入通道，因此 Tab 会真正移动焦点并触发表单提交值所需的 `change` 事件。 |
| `browser_select` | 网页操作 | 在网页原生下拉选择框中选择选项，并返回选择后的页面状态。 |
| `browser_upload` | 网页操作 | 把本地文件直接写入网页的文件输入框，并返回上传后的页面状态。Chrome 自己读取路径，因此不会弹出系统文件选择框，也不需要操作它——**永远不要为了上传去点上传按钮**，那会弹出系统对话框，任何浏览器工具都关不掉也填不了。多数上传按钮把真正的 `input[type=file]` 藏了起来，这类元素不会出现在 `browser_snapshot` 中，所以先不传 `element_id` 直接调用：页面只有一个文件输入框时自动选中；有多个时报错会列出每个候选的序号、accept 限制与邻近文字，据此带 `index` 重试。当页面上还没有文件输入框（上传控件点击时才用 JS 创建），或想把查找范围限定到某个可见的上传按钮时，再传 `element_id`：此时会在拦截文件选择框的前提下点击该控件，系统对话框不会出现，Chrome 会直接交出那个刚被创建的输入框。路径必须是可读的普通文件，凭据目录与敏感 dotfile 会被拒绝。 |
| `site_login_status` | 登录检查 | 查看当前 Chrome Profile 是否已登录知乎、小红书、抖音、X 或 Reddit；只检查会话状态，不执行平台任务，也不会返回 Cookie。 |
| `zhihu_invitations` | 知乎 | 查看当前登录账号收到的邀请回答，了解邀请人、相关问题、邀请时间和来源。 |
| `xhs_user_notes` | 小红书 | 获取当前登录账号或指定账号发布的笔记列表；可连续收集多页并去重，查看标题、发布时间、封面、点赞数、置顶状态和笔记链接。 |
| `browser_search` | 九个搜索来源 | 必填 `source`、`keyword`。每次查询一个来源，保留原有结果字段。 |
| `site_video` | 抖音、B 站 | 根据 URL 读取作品信息，支持 B 站分 P。 |
| `site_comments` | 小红书、抖音 | 采集评论和回复，用 `session_id` 续抓增量。 |
| `site_download` | 小红书、抖音、B 站 | 按 URL 和媒体类型下载。 |
| `site_engagement` | 小红书、抖音 | 用户确认后设置点赞或收藏状态。 |

| 搜索来源 `source` | 可选参数 |
| --- | --- |
| `google`、`bing`、`sogou`、`douyin` | `limit`，抖音默认 20，其他默认 10 |
| `x`、`reddit` | `limit`、`sort`，分别默认 `top` 和 `relevance` |
| `xhs` | `page`、`sort`。从第 2 页开始会打开临时非聚焦窗口，在同一标签内滚动至指定页并核对实际请求页码。搜索结果可能跨页重合，可用 `note_id` 去重。 |
| `bilibili` | `page`、`order` |
| `zhihu` | `search_type`、`offset`。选择 `answer` 会从单页综合结果筛出回答，`has_more` 和偏移量对应原始页，每页 20 条。 |

### 工具分组与旧版兼容

不设置分组时使用精简列表。旧名称仍可直接调用，首次调用才生成对应的参数校验模型。
旧版 `x_post`、`xhs_note`、`zhihu_content`、`reddit_post` 可同时传 URL 和会话，
旧版知乎正文仍由 `site_read_page` 续读。只接受已列出工具的旧客户端可以用
`browser-mcp serve --toolsets legacy` 恢复原来的 42 个工具。更新后重连 MCP 客户端以刷新列表。

显式选择分组会保留原有名称和范围，未选中的旧名称也不能直接调用。

```bash
BROWSER_MCP_TOOLSETS=core,search browser-mcp serve
# 或者
browser-mcp serve --toolsets core,search
```

| 分组 | 包含的工具 |
| --- | --- |
| `core` | `browser_*` 共 13 个通用浏览与操作工具，支持四个站点的结构化读取 |
| `search` | `google_search`、`bing_search`、`sogou_search` |
| `site` | `site_login_status`、`site_read_page` |
| `zhihu` | `zhihu_search`、`zhihu_content`、`zhihu_invitations` |
| `xhs` | 小红书 7 个工具 |
| `douyin` | 抖音 6 个工具 |
| `bilibili` | B 站 4 个工具 |
| `reddit` | `reddit_search`、`reddit_post` |
| `x` | `x_search`、`x_post` |

分组按连接生效。`legacy` 只能单独使用。写错分组名会在启动时报错。

### 使用示例

可以直接向支持 MCP 的客户端提出自然语言请求，例如：

- “读取这个网页并总结重点。”
- “打开这个网页，根据截图填写搜索框并点击搜索。”
- “向下滚动页面，找到联系我们按钮并点击。”
- “把这篇小红书笔记的全部图片下载到 `/绝对路径/素材`。”
- “下载这个抖音作品的视频，返回保存路径和 SHA-256。”
- “检查我是否已经登录小红书。”
- “搜索知乎里关于 MCP 的回答。”
- “读取今天收到的知乎邀请回答。”
- “搜索小红书最近的露营笔记。”
- “读取这条小红书笔记的正文和图片。”
- “获取这条小红书笔记的全部评论和回复。”
- “点赞并收藏这条小红书笔记。”（客户端会在实际调用前确认）
- “列出我小红书账号发布的全部帖子。”
- “搜索抖音里关于牵手 APP 的作品。”
- “读取这条抖音视频的内容和评论。”
- “取消点赞这条抖音作品。”（客户端会在实际调用前确认）
- “搜索 B 站关于 OpenAI 的视频，并读取第一条视频的 meta。”
- “下载这个 B 站视频，并另外提取一份纯音频。”
- “搜索 X 上关于 OpenAI 的最新帖子。”
- “读取这条 X 帖子的正文和互动数据。”
- “搜索 Reddit 上关于 MCP 的高票帖子。”
- “读取这个 Reddit 帖子以及前 20 条评论。”
- “分别用 Google、必应和搜狗搜索 Browser MCP。”

网页每次变化后都会生成一组新的元素编号，Agent 应使用最新截图中的编号继续操作。

### 直接运行

如需手动启动 stdio server：

```bash
uv run browser-mcp
```

进程会在 stdin 等待 MCP JSON-RPC，直接在终端运行时没有输出属于正常现象。

## License

[MIT](LICENSE)
