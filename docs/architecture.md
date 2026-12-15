# Browser MCP 架构设计

> 状态：核心架构已实现；`0.11.0` 新增 B 站搜索、meta 与视频/纯音频下载
> 来源项目：`/Users/leeo/Code/github/ywleeo/robin`
> 来源基线：Git `5bded8435fd105f4cbc68423ef4b93854f9a5e78`，并纳入当前工作区中对通用网页超时快照的未提交改进
> 目标项目：`/Users/leeo/Code/github/ywleeo/browser-mcp`

## 1. 目标

把 Robin 中与浏览器读取有关的能力拆成一个独立、本地优先的 MCP Server，使 Claude、Codex 及其他 MCP 客户端可以直接调用用户真实 Chrome 会话，读取动态页面、登录后页面和站点结构化内容。

交付形态应满足：

- 一个由 `uv` 管理、可直接运行的 Python MCP 应用，默认使用 stdio transport；稳定后可再提供单文件打包产物。
- 一个独立的 Chrome MV3 extension，不再依赖 Tauri 或 Robin 进程。
- 源码运行时使用项目根目录的固定 `extension/`，便于 GitHub 发布和开发者模式加载；wheel
  安装等无源码目录场景才释放到用户数据目录。MCP 工具始终返回实际目录和连接状态。
- 通用网页读取与站点专用解析相互独立，新增站点不会污染 MCP、bridge 或全局模块。
- 站点结构化读取默认只读；视觉交互、媒体下载和窄站点变更工具采用独立命名空间与明确风险标记。
- 大内容使用不可变快照分页，不依赖模型反复重新加载网页。

## 2. 非目标

首个版本不做以下事情：

- 不迁移 Robin 的 Agent、Tauri UI、模型配置、文件工具或工作流系统。
- 不把 Chrome extension 打包成商店发布版本；先采用开发者模式加载 unpacked extension。
- 不提供公网 MCP 服务。首选本地 stdio，避免额外的鉴权和远程浏览器安全边界。
- 不开放任意 JavaScript eval、任意文件上传以及评论、发帖、购买等高风险站点写操作；当前
  仅提供经过站点级选择器约束、期望状态校验和单击验证的点赞/收藏窄工具。
- 不保证所有历史站点工具在 MVP 同时可用；站点适配器在通用读取稳定后逐个迁移。

## 3. 源码审计结论

### 3.1 Chrome extension bridge

Robin 的 bridge 位于：

- `src-tauri/src/extension/`
- `src-tauri/resources/robin-signer/`

现有实现已经具备较完整的本地浏览器数据面：

- Rust 在 `127.0.0.1` 的连续端口池监听 WebSocket。
- MV3 service worker 同时连接端口池，支持多个 Robin 进程共享一个 Chrome profile。
- 每个 bridge 端口拥有独立 Chrome tab bucket；同一 bucket 内通过 FIFO 串行导航操作。
- 请求以 UUID 关联 reply，断连时会清空 pending request，避免调用一直等待超时。
- 20 秒 ping 保活，解决 MV3 service worker 空闲回收问题。
- extension bundle 有 build fingerprint，可发现已加载的 unpacked extension 版本过旧并触发 reload。
- 源码安装提供独立的 `browser-mcp upgrade` 控制面：检查命令刷新 upstream 并输出 JSON，
  应用命令只接受干净、可 fast-forward 的工作区，再执行冻结依赖同步。升级进程不尝试重启
  正在承载它的 MCP host；重连边界明确交给 MCP 客户端，随后复用 build fingerprint 自动重载扩展。
- `browser.fetch` 支持 `readability`、`text`、`raw`、`xhr` 四种采集模式。
- 页面在等待上限内未达到 `complete` 时，读取工具仍可返回已渲染的 DOM 快照。

不能原样搬迁的耦合点：

- 使用了 `tauri::async_runtime::spawn`。
- 数据目录来自 Robin `Paths`，端口来自 Robin `Config`。
- 协议和存储键大量使用 `robin` 命名。
- 连接建立后没有独立项目所需的 pairing token 校验。
- WebSocket server 没有把握手 path/origin 校验作为明确的安全边界。

### 3.2 通用网页抽取

通用读取位于：

- `src-tauri/src/tools/builtin/browser_fetch.rs`
- `src-tauri/src/tools/builtin/fetch/parsers.rs`
- 当前 `bash.rs` 内的浏览器快照分页实现

可复用能力：

- Readability 正文抽取与空白清洗。
- 浏览器可见文本 `document.body.innerText`。
- 完整 rendered DOM。
- 通过 Chrome Debugger/CDP 捕获页面加载期间的 XHR/fetch response body。
- Unicode 安全、字节上限安全的不可变快照分页。

需要修正的边界：

- 现有 `browser_fetch` 同时承担工具 schema、采集、抽取、格式化和截断，职责过多。
- `max_chars` 截断会丢失剩余内容；独立 MCP 应统一先保存完整快照，再分页返回。
- URL 防护只检查 literal IP 和 `localhost`，没有覆盖 DNS 解析后指向内网、重定向到内网等情况。

### 3.3 extension-backed 站点能力

| 站点/能力 | 获取机制 | Browser MCP 实现边界 |
| --- | --- | --- |
| 通用网页 | Chrome 导航 + rendered DOM / innerText / CDP XHR | `browser_fetch` + `fetch/parsers.rs` |
| 抖音 | `document_start` MAIN-world observer 只读捕获页面自身签名的 streaming search、aweme detail 和 comment JSON；图文详情支持 React Flight SSR fallback；评论在隔离窗口中定位实际可滚动评论容器并展开回复，按时间预算挂起为可续抓会话；点赞/收藏只定位作品级 `data-e2e` 控件 | `sites/douyin.py` + `extension/douyin_content_*.js` + `extension/background.js` + `extension/comment_sessions.js` |
| 小红书 | 搜索拦截 signed XHR；笔记读取 SSR initial state；评论在隔离窗口内向 `.note-scroller` 发送原生滚轮事件、到达末尾后反向补扫回复，并捕获 signed XHR，按时间预算挂起为可续抓会话；点赞/收藏只定位详情底栏语义图标 | `sites/xhs.py` + `extension/background.js` + `extension/comment_sessions.js` |
| Bilibili | 搜索在 Chrome 中读取公开 API；详情页在当前会话中读取 view/tag API 与页面生成的 DASH playinfo；服务端选择兼容轨并按需用 FFmpeg stream copy 合并 | `sites/bilibili.py` + `sites/bilibili_media.py` + `extension/background.js` |
| X/Twitter | 页面触发 GraphQL，拦截 `SearchTimeline` / `TweetDetail` | `twitter/url.rs` → `shape.rs` → `format.rs` |
| 淘宝/Tmall | 登录态页面导航后，从 rendered DOM 抽取商品数据 | `taobao` extension action → `format.rs` |
| 微博搜索 fallback | 直连失败时，用 Chrome 渲染 HTML 后解析 | `weibo/search.rs` → `format.rs` |
| 通用页面操作 | query / scroll / click / type / upload / eval / xhr buffer | `page/mod.rs` + extension actions |

这些能力不应直接写进 MCP server handler。每个站点应作为独立 adapter 接入统一的 browser gateway。

### 3.4 历史非 extension 站点能力

以下历史工具主要通过 `reqwest` 和可选 Chrome cookies 直连，不属于 extension bridge，但其 URL、shape、format 逻辑属于可迁移的网站解析能力：

- Bilibili
- 网易云音乐
- Reddit
- 微博直连 API
- 知乎
- Google 搜索结果

独立项目不会机械沿用 Cookie 数据库读取。知乎和其他需要登录态/挑战兼容的站点统一走已认证
`BrowserGateway`，站点解析仍放在 `sites/`；不能为复用代码而让通用 browser 模块依赖站点模块。

### 3.5 已落地的站点 adapter 边界

- 知乎搜索在同源 Chrome 页面以 `credentials=include` 调用 web API；问题、回答、文章通过通用
  raw browser capture 获取 SSR `js-initialData`，纯 parser 负责整形和文本渲染。
- 知乎邀请回答通过当前前端的 `notifications/v2/recent?entry_name=invite` 获取；只提取分页链接的
  数字 offset，再以固定 HTTPS origin/path 生成后续请求，避免信任上游返回的绝对 URL。
- 小红书搜索沿用 Robin 已验证的页面原生请求旁路：`document_start` 在 MAIN world 包装
  fetch/XHR，小红书自己的客户端负责 Cookie 与签名，Extension 只复制匹配响应。
- 小红书搜索兼容 `/api/sns/web/v1/search/notes` 与 2026 灰度出现的 `v2` 路径。
- 小红书详情在同源 Chrome 标签页以 `credentials=include` 获取 HTML，并在 hydration 前解析
  `window.__INITIAL_STATE__`。
- 两站对外工具和纯 parser 完全隔离；通用 bridge 只认识命名空间与 JSON，不引用站点 model。

## 4. 关键架构决策

### ADR-001：使用单 Python application + stdio MCP

默认运行方式是 MCP 客户端通过 `uv run browser-mcp` 启动子进程。MCP JSON-RPC 只写 stdout，所有日志只写 stderr。

原因：

- Claude Desktop、Claude Code、Codex 都适合配置本地 stdio MCP。
- 不需要额外 daemon、HTTP 端口、OAuth 或远程会话管理。
- 每个客户端进程天然拥有独立生命周期；extension 已经支持连接端口池中的多个进程。

后续如需要常驻共享服务，可另加 Streamable HTTP adapter，但不得改变 application/domain API。

### ADR-001A：实现语言选择 Python，不继承 Robin 的 Rust 惯性

当前环境同时具备 Python 3.13、`uv` 和 Rust。独立 MCP 的主要工作是异步协议编排、网页内容解析和频繁变化的站点适配，不是 CPU 密集计算，因此推荐 Python 作为主实现语言。

| 维度 | Python | Rust |
| --- | --- | --- |
| MCP 接入 | 官方 `mcp` SDK，stdio/工具 schema 成熟 | 官方 `rmcp` SDK，类型与编译期约束更强 |
| extension bridge | `asyncio` + `websockets` 足够，开发调试快 | 可较多复用 Robin 代码，运行时更轻 |
| 网页/JSON 解析 | `lxml`、Readability、Beautiful Soup/Pydantic 生态适合快速迭代 | 现有 parser 可直接迁移，但站点变化后的修改成本较高 |
| 本地部署 | `uv sync` / `uv run`；提供可供 Agent 调用的 check/apply 升级入口 | 单 binary 体验最佳 |
| 迁移成本 | bridge 和 Rust parser 需要按行为重写 | 能复用更多现有 Rust 源码 |
| 长期维护 | 更适合频繁变化的网站适配器和 fixture 调试 | 更适合稳定核心与强资源约束服务 |

选择 Python 的主要理由：

- 真正执行页面、签名和 XHR 捕获的是 Chrome extension，MCP 进程不是性能瓶颈。
- 网站结构变化频繁，解析与诊断效率比极致运行时性能更重要。
- `uv` 能锁定依赖并提供稳定命令，Claude/Codex 可直接启动，无需用户手工激活 virtualenv。
- 迁移不逐行翻译 Rust，而是以现有 fixture、协议和输出行为为契约重写，避免把 Tauri/Robin 耦合一起带入。

为保留部署体验，发布顺序采用：源码 + lockfile → `uvx`/本地安装 → 稳定后评估 PyInstaller/standalone executable。若后续实测出现明显内存、启动延迟或分发问题，bridge adapter 可以替换为 Rust 实现，但 MCP/application/site 接口保持不变。

### ADR-002：MCP 与 Chrome bridge 是两个不同协议边界

MCP transport 只负责客户端协议；Chrome bridge 只负责浏览器命令。二者之间由 application service 编排，禁止 MCP handler 直接组装 WebSocket JSON。

```mermaid
flowchart LR
    Client["Claude / Codex"] -->|"MCP stdio"| Mcp["MCP adapter"]
    Mcp --> App["Browser application service"]
    App --> Gateway["BrowserGateway port"]
    App --> Extract["Extractor / SiteAdapter"]
    Gateway --> Ws["Local WebSocket adapter"]
    Ws -->|"authenticated bridge protocol"| Ext["Chrome MV3 extension"]
    Ext --> Page["Real Chrome tabs and login state"]
    App --> Snap["Snapshot store"]
```

### ADR-003：默认只读，变更型工具单独隔离

工具按风险拆成两个 capability set：

- `read`：status、navigate/read、DOM query、XHR read、站点搜索/详情解析。
- `mutate`：click、type、upload，以及可能触发点赞、评论、发布或购买流程的动作。

`page_eval` 不是普通 read 工具，即使脚本声称只读取也可以任意修改页面，因此归入 `unsafe`。
站点变更工具必须使用独立 `*.mutate` 命名空间、固定 action 和平台内选择器，不开放任意 eval。

点赞/收藏采用期望状态合同：先读取语义状态，状态一致直接返回 `changed=false`；不一致时最多
发送一次可信点击，随后只轮询最终状态。无法验证时返回错误且不重试，避免切换型 UI 被双击。

### ADR-004：采集、整形、呈现分层

站点数据流固定为：

```text
URL/Input -> Acquire(raw HTML/JSON) -> Shape(typed domain data) -> Render(text/structured MCP result)
```

- Acquire 可以由 `BrowserGateway` 或 `HttpGateway` 完成。
- Shape 必须是纯函数，可用 fixture 做离线测试。
- Render 负责 Markdown/text 与 MCP structured content，不访问网络。
- URL 解析独立于网络和格式化。

这会保留 Robin 中 `url.rs`、`shape.rs`、`format.rs` 的优点，同时修正部分站点直接从 `serde_json::Value` 拼字符串、难以稳定演进的问题。

### ADR-005：大内容先完整快照，再分页

`browser_read` 不在采集阶段破坏性截断。完整结果存入进程内 snapshot store，首个调用返回第一页及以下元数据：

- `snapshot_id`
- `url` / `final_url`
- `extract_mode`
- `total_chars`
- `range`
- `complete`
- `next_offset`
- `load_timed_out`

`browser_read_page` 读取同一个不可变快照。分页按 Unicode character offset，单页同时受字符数和 UTF-8 byte 上限约束。

MVP 继承 Robin 已验证的默认值：最多 32 个快照、TTL 2 小时、单页最多 24,000 bytes；同时增加总内存预算，防止 32 个巨型 XHR 快照耗尽内存。

### ADR-006：独立命名与可并存端口

新项目全部改名为 `browser-mcp` / `browser-mcp-extension`，不继续写入 `robinTabs`、`robinPorts` 等 storage key。

默认 bridge port pool 使用 `17880..17889`，避免与仍在运行的 Robin 抢占 `17780..17789`。架构确认时已检查本机端口池为空闲状态；CLI/env 仍可覆盖 base port。

### ADR-007：本地 bridge 必须配对认证

extension 与 server 使用本地生成、持久化的 pairing token：

- token 保存在 browser-mcp data directory，并由释放后的 extension 内部读取。
- WebSocket 首条消息必须是包含 token、extension version 和 build id 的 `hello`。
- 未认证连接不能替换 active extension connection，也不能接收命令。
- server 校验 WebSocket path，并在可用时校验 Chrome extension origin。
- 端口只绑定 `127.0.0.1`，不监听 `0.0.0.0`。

token 只防止普通网页或无权限本地进程误接管 bridge，不宣称能抵抗已经拥有当前用户文件读取权限的恶意程序。

## 5. 模块边界

建议采用单 Python package、内部严格分层的结构。MVP 不提前拆多个 distribution package，等出现独立 daemon 或可复用 SDK 需求再拆。

```text
browser-mcp/
├── pyproject.toml
├── uv.lock
├── README.md
├── CHANGELOG.md
├── docs/
│   └── architecture.md
├── extension/
│   ├── manifest.json
│   ├── background.js
│   ├── content_inject.js
│   ├── content_bridge.js
│   ├── douyin_content_inject.js
│   ├── douyin_content_bridge.js
│   ├── comment_sessions.js     # 可续抓评论采集会话的生命周期与持久化
│   ├── core/
│   │   ├── operation_budget.js   # 请求截止时间和取消信号
│   │   ├── task_scheduler.js     # 会话排队、标签登记和输入互斥
│   │   ├── tab_manager.js        # 标签归属、窗口复用和异常回收
│   │   └── debugger_lifecycle.js # 调试器挂载、交接和释放
│   ├── interaction_upload.js   # CDP 文件上传：绕开原生选择框，定位隐藏的 file input
│   ├── zhihu_api.js           # 知乎 API 读取：吸收未就绪标签引发的瞬时 10003 拒绝
│   └── options.*
├── src/browser_mcp/
│   ├── __main__.py             # 进程入口；stdio 与日志初始化
│   ├── config.py               # CLI/env/data-dir/port/capability 配置
│   ├── mcp/                    # MCP schema、handler、result 映射
│   ├── application/            # BrowserService；用例编排
│   ├── bridge/                 # WS server、连接、协议、bundle、Chrome launcher
│   ├── browser/                # BrowserGateway Protocol 与通用 DTO
│   ├── extract/                # readability/text/raw/xhr renderer
│   ├── snapshot/               # immutable snapshot store + Unicode 分页
│   ├── sites/                  # 一个站点一个隔离模块
│   │   ├── douyin.py
│   │   ├── xhs.py
│   │   ├── media.py            # 共享安全下载边界，不包含站点解析
│   │   └── ...
│   └── security/               # URL policy、本地文件上传策略、pairing token、redaction
└── tests/
    ├── fixtures/
    ├── test_stdio_contract.py
    └── test_bridge_manager.py
```

依赖方向必须保持：

```text
mcp -> application -> domain ports
bridge/http adapters -> domain ports
sites -> browser/http ports + pure site domain
application -> snapshot
```

禁止：

- `bridge` 依赖 `mcp`。
- 通用 `browser` / `extract` 依赖具体站点。
- 一个站点模块引用另一个站点模块的私有实现。
- extension 协议字段散落在 MCP handler 和站点 formatter 中。

## 6. 核心接口

接口名称是设计语义，具体类型在实施阶段使用 Python `Protocol`、dataclass/Pydantic model 和官方 `mcp` SDK 落地。

```python
class BrowserGateway(Protocol):
    """Browser-backed acquisition boundary used by application services."""

    async def status(self) -> BrowserStatus: ...
    async def read(self, request: BrowserReadRequest) -> BrowserCapture: ...
    async def site_action(self, request: SiteActionRequest) -> JsonValue: ...


class Extractor(Protocol):
    """Pure extraction boundary for rendered browser captures."""

    def extract(self, capture: BrowserCapture, mode: ExtractMode) -> ExtractedDocument: ...


class SiteAdapter(Protocol):
    """Site-specific boundary implemented only inside sites/<name>."""

    name: str

    def matches(self, value: str) -> bool: ...
    async def execute(self, value: SiteInput, gateways: Gateways) -> SiteDocument: ...
```

默认 MCP 列表按操作组织。通用浏览器工具保留独立的输入和风险标注。帖子通过
`browser_read(extract="structured")` 读取，`sites/posts.py` 按目标 URL 和内容 ID 校验身份，
使用站点解析器生成 JSON，由浏览器快照库统一分页。会话读取和交互进入同一个标签页队列，
不创建或导航标签页。原有知乎正文的分页合同继续由 `site_read_page` 提供。

`mcp/site_tools.py` 将 `browser_search` 的单个 `source` 和筛选参数交给对应的请求模型校验。
`site_video`、`site_comments`、`site_download` 和 `site_engagement` 按精确主机名选择适配器。
操作之间保留独立的风险标注。平台校验、页面条件和数据解析由站点模块维护。

`mcp/catalog.py` 在默认连接上只列出 21 个工具。旧客户端直接调用旧名称时才由 SDK 生成
对应的校验模型，后续列表保持不变。指定分组时只注册原分组内的工具，关闭隐式别名。
需要通过工具列表发现全部旧名称的客户端可以单独指定 `--toolsets legacy`。

媒体下载同样保持站点隔离：各平台下载工具先调用自己的详情 adapter，只有
经过平台 CDN allowlist 和公共地址策略验证的页面派生 URL 才进入共享 `MediaDownloader`。
下载器逐跳校验重定向、限制单文件大小、拒绝 HTML/JSON 伪响应，并通过同目录 `.part`
文件原子发布；共享层不理解任一平台的页面结构、签名和评论逻辑。B 站的 DASH 轨道选择与
FFmpeg 合并位于独立 `BilibiliMediaDownloader`，不会改变小红书或抖音下载合同。

点赞与收藏通过 `site_engagement` 指定动作和目标状态。内部共享层只负责 allowlist、请求关联和一次性
可信点击，不理解任何平台 selector。小红书的 `#like/#liked`、`#collect/#collected` 与抖音的
`data-e2e-state` 判定全部留在各自扩展 adapter 中。抖音在取得输入锁并挂载调试器后复核窗口、
作品 ID、按钮状态和点击位置。悬停后再次检查，若目标状态已满足则跳过点击，若按钮移位或
被遮挡则停止操作。点击发出后只观察结果，不自动重试。

### 6.1 请求调度、标签页与调试横幅

Python 在等待 WebSocket 发送锁之前设置请求的 `deadline_ms`。扩展通过
`extension/core/operation_budget.js` 计算剩余时间，排队、页面加载和结果采集共用这段时间。
调用方取消或超时时，桥接服务尝试在原连接发送 `browser.cancel`，只取消该连接中对应的请求。
连接断开时取消该连接上的等待。视觉点击和站点点赞、收藏在鼠标按下前检查取消信号和剩余时间。
已经交给 Chrome 的输入可能已生效，取消不会撤销或重放输入。

`extension/core/task_scheduler.js` 按桥接端口和会话名顺序执行请求。不同会话可以并行观察页面，
共用焦点的输入操作单独排队。过期的请求会退出等待，后续操作仍需等前一个执行中的操作结束。
标签登记和容量检查单独串行执行，页面加载期间释放登记锁。登记时单次标签查询最多等待 2 秒，
请求取消会中止等待。查询超时保留原绑定，只有确认标签已关闭或移出原窗口后才放弃管理。

Chrome 的调试横幅由 Chromium 的 `GlobalConfirmInfoBar` 绘制：只要有扩展持有 `chrome.debugger`
attach，profile 内每个窗口的每个标签页都会显示它，与被附加标签页在哪个窗口无关。扩展无法关闭它，
唯一不显示的办法就是不 attach（用户侧另有 `--silent-debugger-extension-api` 启动参数，但那会对
所有扩展全局关闭这条提示）。

0.13.0 曾把只读标签页搬进一个独立的最小化窗口，试图让横幅离开用户正在用的窗口——这个方向不成立，
横幅本来就画在所有窗口上。0.13.1 改为对症下药：`browser.fetch` 只在 `extract="xhr"` 时 attach
（`Network.getResponseBody` 没有扩展 API 替代品），其余读取模式直接导航目标 URL，全程不碰
debugger，横幅随之消失。横幅一走，读取标签页也就没有理由再单独占一个窗口，回到用户当前窗口以
`active: false` 打开、用完即关。

`extension/core/tab_manager.js` 将临时标签的 ID、所属窗口和桥接端口写入
`chrome.storage.session`。正常结束时立即关闭。每分钟检查取消、超时或关闭失败的临时标签，
service worker 重启时回收上次中断的临时任务。关闭前核对窗口归属，保留借用的标签、用户移走的
标签和同一窗口中的其他标签。重启时重新核对窗口归属，移走的受管标签不会被当作借用标签恢复。
受管标签创建最多等待 5 秒。超时或取消后，迟到的标签交给临时标签回收逻辑，按原标签 ID 关闭。
首次导航失败时只回收没有待处理导航且仍为空白页的原标签。

命名交互会话共用一个非聚焦窗口，最多管理 5 个标签。收到 `tabs.onDetached` 事件时，扩展核对
标签 ID 和原窗口 ID，解除原会话绑定并保留移走的标签。达到上限时先复核实际归属，避免事件延迟
导致误报已满或提前关闭其他标签。容量仍不足时优先释放最久未用的空闲标签，
保留固定、忙碌及存在原生对话框的会话。正常退出时按端口清理。意外断线时立即释放调试器，
交互标签保留 5 分钟供重连。连接失败不会延后回收时间，重连成功会取消回收。

需要可信输入事件的视觉交互、小红书评论采集与点赞收藏仍然 attach，横幅会出现：那些路径本来就要弹出可见
窗口，用户知道 agent 正在操作页面。

小红书搜索首页继续使用非活动标签。请求第 2 页及以后时，隐藏标签会暂停列表渲染，
因此适配器用一个非聚焦窗口展示结果，在同一标签滚动，并按页面自身发出的搜索请求页码识别响应。
观察器只转发请求中的数字页码，不传递请求正文。标签按桥接端口登记，读取结束或桥接退出时释放。

`extension/core/debugger_lifecycle.js` 按标签 ID 串行处理调试器挂载和释放。每次挂载都有独立的
目标对象。连接失效时取消旧命令的等待，并拒绝旧任务继续发命令。释放时先给 `Fetch.disable`
最多 1 秒，再尝试断开。若 Chrome 的断开调用超过 1 秒，调用方可以返回，同一标签的新挂载仍需
等到原生操作结束。其他标签可以独立工作。每分钟检查一次空闲连接，回收 3 分钟没有活动、
没有原生对话框且没有挂起导航检查的调试器。

普通操作后最多等待 4 秒页面加载，再按剩余预算等待渲染。新发起的导航最多等待 14 秒加载完成。
站点适配器在加载超时后会检查待处理的导航、当前 URL 和文档解析状态，在页面已可用时继续。
显式 `wait_for` 直接观察目标条件。三种等待都会为结果截图和回包预留时间。

### 6.2 评论采集的时间预算与续抓

`site_comments` 和旧工具共用请求校验、返回格式与扩展中的 `comment_collector.js`。首次请求先完成
登录检查，采集窗口在空白标签中登记响应监听，再导航一次到目标作品。采集器按评论区或弹窗
可见条件等待，统一管理时间预算、输入顺序、去重和清理。`xhs_comments.js` 与 `douyin_comments.js`
只实现页面动作、响应解析和完成条件。两站均可设置 `expand_replies=false` 跳过展开，
保留页面自带的内嵌回复。续抓由扩展校验桥接端口、站点、作品和有效期，无需再导航到登录探测页。

`extension/comment_overlay.js` 在首次输入前和每步渲染后检查遮挡。检测到弹窗时，扩展校验
采集窗口与作品 URL，在原标签中截取视口，截图后再次校验。抖音仅在截图时临时连接调试器，
小红书复用当前连接。扩展最多等待 1.2 秒复查，不点击弹窗。遮挡消失时原地继续，持续遮挡时
返回 `blocked_reason=page_overlay`、当前批次和会话 ID，明确标记 `complete=false`。

每批仅携带最后一次遮挡的图片。MCP 将其作为 `ImageContent` 发送，结构化字段 `overlay` 给出
状态、图片是否可用以及读图报告和续抓指引。图片不进入 JSON 文本、会话镜像或日志。截图失败时
仍保留进度，AI 应报告缺少证据并继续可独立完成的工作。普通视觉工具沿用动作后的截图，Chrome
原生对话框以 `dialog` 元数据为准，因为此时返回的是对话框出现前的页面截图。

在已连接 Chrome 的开发环境里，运行以下三个只读冒烟测试即可分别检查快照与搜索翻页、
小红书评论与回复续抓、抖音不展开回复的续抓。脚本对比批次 ID 和累计数，仅输出计数。

```bash
uv run python scripts/smoke_real.py --site pagination
uv run python scripts/smoke_real.py --site xhs-resume
uv run python scripts/smoke_real.py --site douyin-resume
```

`time_budget_seconds` 到点后返回本批评论。只在已有累计评论或页面仍有遮挡时保留未完成的
会话并返回 `session_id`。空结果超时会立即关闭采集标签。挂起时释放调试器，续抓时按需重新
挂载。续抓时先锁定游标并核对标签所在窗口。查询超时只解除本次占用，保留原有效期、响应缓冲和
去重记录。确认标签已关闭或移走后清除绑定，保留用户移走的标签。
小红书只在滚轮命令报告调试器断开时重连并重试一次，
重试前再次检查取消信号和剩余时间，展开回复的点击不重放。
Python 侧的 bridge 超时只是预算之外的一层硬保护（预算 + 15 秒），触发它意味着扩展卡死，
而不是采集慢，所以仍然是错误。

会话状态属于扩展：`extension/comment_sessions.js` 只负责窗口/标签、去重集合、循环状态的
存活、过期与恢复。每次续抓复用该会话的 `progress` 与 `loop`，拒绝并发推进同一会话。
续抓批次先展开内嵌回复，再按本批新增 ID 过滤，防止因根评论重复而漏掉新回复。会话镜像到 `chrome.storage.session`，
service worker 被回收后仍能恢复续抓，或至少关掉 Chrome 还留着的采集窗口；闲置 5 分钟由
alarm 清理，配对进程宣告退出时立即全部关闭。

## 7. MCP 工具面

### MVP 工具

| Tool | 作用 | 风险 |
| --- | --- | --- |
| `browser_status` | 启动/探测 bridge，返回连接状态、端口、extension 目录、版本 | 只读 |
| `browser_read` | 用真实 Chrome 加载 URL，按 readability/text/raw/xhr 抽取并创建快照 | 只读，但会产生网络请求 |
| `browser_read_page` | 按 offset 读取已有快照的下一页 | 只读，无网络 |

MVP 不需要站点工具就能验证最关键链路：

```text
MCP client -> stdio -> Python MCP -> local WS -> extension -> Chrome -> capture
           <- snapshot metadata + first page <- extraction
```

### 后续只读工具族

- 通用 DOM query 与 XHR buffer read。
- 第一批站点：知乎、小红书。
- 第二批站点：X/Twitter、Reddit。
- 第三批站点：搜索引擎；先迁移 Robin 已有 Google，再逐个增加其他引擎 adapter。
- 第四批站点：抖音、淘宝、微博。
- 已实现增量站点：Bilibili 搜索、视频 meta、分 P、视频与纯音频下载。
- 其他 HTTP-backed 站点（如网易云）不抢占上述业务顺序。

### 可变更工具族

- page click / type / upload。
- 已实现：小红书与抖音的点赞/收藏期望状态工具；调用前需确认，固定 action，单击后验证。
- 暂缓：站点评论、发布、购买等显式 action。
- 任意 JS eval（单独 unsafe 开关，默认永久关闭也可接受）。

## 8. 生命周期与并发

- 一个 stdio client 对应一个 MCP server process。
- 每个进程从 bridge port pool 领取一个端口。
- extension 同时连接所有有效端口；以端口命名空间隔离不同客户端。
- 一个进程内的浏览器导航操作先按 session bucket 串行，纯 snapshot page 读取可并发。
- request 在写入 socket 前注册 pending slot，防止快速 reply race。
- extension 断连时立即失败所有 pending request。
- server 收到 SIGINT、stdin EOF 或客户端断开后，先发送 `bridge.shutdown`，再关闭 WebSocket
  和 listener；extension 按 bridge port 回收该进程创建的隔离窗口和 debugger，不关闭用户
  原本打开的标签页。
- server 启动时跳过中间 `uv` wrapper，监控真实 MCP Host PID；Host 异常消失且 stdin 未能
  正常 EOF 时，watchdog 在两秒内终止服务，由操作系统释放端口。特殊 supervisor 可通过
  `BROWSER_MCP_OWNER_PID` 指定 owner，或以 `0` 显式关闭监控。
- Chrome sleep/wake 导致半开连接时，清空 pending 并强制重连。

## 9. 安全设计

### URL policy

默认允许公网 `http` / `https`，拒绝：

- 非 HTTP(S) scheme。
- localhost、`.local` 和明确的内网 hostname。
- loopback、private、link-local、multicast、unspecified IP。
- DNS 解析到非公网 IP。

校验发生在导航前：每个适配器（含 `browser.fetch`）在打开标签页之前把目标 URL 回问 Python 策略，
不通过就不开标签页。Chrome 导航之后的重定向不再逐跳校验——逐跳校验只能靠 `Fetch.requestPaused`，
代价是每次读取都 attach `chrome.debugger`，让全局调试横幅常驻用户的所有窗口（见 6.1）。走 Python
httpx 的媒体下载不受影响，仍然逐跳校验重定向。

这是独立 MCP 后必须加强的边界：客户端模型提供的 URL 不能借 Chrome 访问本机管理面板或云 metadata endpoint。

### 输出与日志

- stdout 只允许 MCP framing；日志统一 stderr。
- 默认日志不记录 pairing token、Cookie、Authorization header 或完整 XHR body。
- XHR body 只存在于 tool result/snapshot memory，不落盘。
- 错误返回 URL 和阶段信息，但敏感 query 参数应可配置脱敏。

### extension 权限

现有 `<all_urls>` 是通用浏览器读取所需的宽权限，必须在 README 中明确说明。后续可考虑 optional host permissions，但不把它作为 MVP 前置条件。

## 10. 配置与数据目录

建议配置入口：

| 配置 | 用途 |
| --- | --- |
| `BROWSER_MCP_DATA_DIR` | 覆盖默认用户数据目录 |
| `BROWSER_MCP_BRIDGE_PORT` | 覆盖 bridge port pool 起点 |
| `BROWSER_MCP_ENABLE_MUTATIONS` | 后续启用变更型工具，默认 false |
| `RUST_LOG` | stderr 日志级别 |

数据目录只存：

- unpacked extension bundle。
- pairing token。
- build fingerprint / version metadata。
- 用户通过 `site_download` 或对应旧名称明确下载的媒体文件；默认位于 `downloads/`，
  也可由调用方指定其他绝对目录。

网页正文、DOM、XHR 和 snapshot 默认只驻留内存，进程退出即清除。

### 版本一致性

`pyproject.toml` 中的项目版本是发布版本基准。Python 包 `__version__`、Chrome extension
`manifest.json`、`uv.lock` 中的本项目版本必须与其一致；README 状态示例和变更日志同步
展示当前发布版本。自动化测试会校验这些机器可读版本来源，避免 MCP server 与扩展版本漂移。

## 11. 测试策略

### 纯单元测试

- URL policy：scheme、IP 分类、DNS/redirect policy。
- Readability fixture、Google fixture、各站点 shape/format fixture。
- Unicode snapshot 分页无丢字、无重复、byte cap 正确。
- extension protocol serde round-trip 与错误 reply。
- snapshot TTL、数量和总内存淘汰。

### MCP contract test

测试进程通过 stdio 启动 Python console script，执行：

1. initialize。
2. tools/list。
3. `browser_status`。
4. tools/call 参数错误与结构化错误检查。
5. shutdown / stdin EOF，确认进程正常退出且 stdout 没有日志污染。
6. owner PID 异常消失且 stdin 保持打开，确认 watchdog 仍会退出并释放端口。

### extension integration test

- 使用 mock WebSocket extension 验证 hello/auth、ping/pong、request/reply、timeout、
  `bridge.shutdown` 与断连后的按端口资源清理。
- 真实 Chrome smoke test 作为手工验收，不放进默认 CI。
- 每个站点使用脱敏 fixture 做离线解析回归；在线站点测试只做可选 smoke，避免页面变化导致 CI 不稳定。

## 12. 可观测性

关键阶段使用结构化 tracing：

- `mcp.tool.start/finish`
- `bridge.listen/connect/authenticated/disconnect`
- `browser.navigate/load_timeout/capture`
- `extract.start/finish`
- `snapshot.create/page/evict`
- `site.acquire/shape/render`

每次调用携带内部 request id，但不记录敏感 body。复杂问题优先根据 request id 串起 MCP、bridge 和 extension 三段日志。

## 13. 迁移原则

- `robin` 源工作区当前很脏；新项目只读源文件，不修改、复原或提交 Robin 的任何改动。
- 通用 bridge 以当前工作区版本为准，保留 load-timeout snapshot 改进。
- 已从当前工作区删除的站点模块从 Git `HEAD` 读取，不依赖 working tree 中已删除路径。
- 迁移代码时去掉 Tauri、Robin config、Robin Tool trait 和前端 bindings；Rust 代码作为行为规范，不做机械逐行翻译。
- 先搬 fixture 与纯 parser，再接 acquisition；避免在线页面失败掩盖 parser 回归。
- 每个阶段都以独立可运行/可测试产物结束，用户确认后再进入下一阶段。

## 14. 已确认的产品决策

- 主实现使用 Python，以 `uv` 作为开发和本地运行入口。
- MVP 先验证 fetch 能力；`browser_status` 只作为安装和诊断辅助，核心验收是 `browser_read` 与快照续页。
- 新 extension 完全独立命名，默认使用 `17880..17889`。
- 站点迁移顺序：知乎和小红书 → X/Twitter 和 Reddit → 其他搜索引擎 → 抖音、淘宝和微博。
- 页面写操作不进入当前计划，等只读能力完成后再单独决策。
