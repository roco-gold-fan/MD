﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿# Feature Requests

This is the holding list for requests that have a clear user need but are not committed roadmap work. Entries stay here until they are accepted into a release plan or explicitly declined.

**Issue lifecycle rule (2026-09-15)** — the GitHub issue tracker is a work queue, not an archive. Keep `open` count at zero; do not let issues linger:

1. **Fixed in code** → comment with root cause + verification, then close. The commit message references the issue number.
2. **Big or unscheduled feature requests** → record them here (with need, scope and status), reply pointing to the entry, then close the issue. The list is the tracker; the issue is not.
3. **Outdated or unreproducible reports** (old version, no reply, needs a machine we do not have) → close as not planned, and state exactly what a reopen requires (e.g. reproduce on the latest version + document/platform details).
4. Requests that are declined for good go in this list under `Declined` with the reason — never silently closed.

**How to read the labels**

- `Help wanted` — we cannot finish it alone: it needs hardware, an environment, or a reproduction we do not have. Please comment on the linked issue; Chinese or English both fine.
- `In progress` — someone is building it right now. Comment on the issue instead of starting a second implementation.
- `Candidate` — free to pick up. Say so on the issue first so two people do not meet in the same file.
- `Declined` — not planned, with the reason recorded.

## Help wanted / 急需帮助

The two items below are the ones actually blocking us. Everything else on this page is either being built by the maintainer or is simply not scheduled yet — these are the ones where an outside hand changes the outcome.

### Windows input stutter while typing

**Sources:** [#78](https://github.com/marswaveai/ColaMD/issues/78)

**Reported:** Windows 11, NVIDIA GPU, AMD CPU. Typing stalls roughly every six characters.

**Needed:** reproduction and profiling on Windows: does the stall follow IME composition, autosave, Mermaid rendering, or the renderer's paint loop? Is it the editor, the file watcher, or the GPU process?

**Why it is stuck:** the maintainer only has macOS hardware. Startup time is already instrumented (`COLAMD_STARTUP_TRACE=1`), so a Windows user can produce a comparable trace; nobody has been able to run it on a machine that shows the stall.

**How to help:** comment on [#78](https://github.com/marswaveai/ColaMD/issues/78) (closed pending data; reopen with it) or open a new issue, with your GPU and driver version, input method, document size, and whether the stutter changes when the document contains no Mermaid block or when autosave is off.

### Image export failures

**Sources:** [#88](https://github.com/marswaveai/ColaMD/issues/88)

**Reported:** export to image fails for some users, on both desktop and mobile export modes.

**Needed:** a document that reproduces it. Export draws the document in one hidden window and captures it, and a document taller than 16384 device pixels continues as numbered pages, so a failure now points at either the render window or that limit. The earlier debugging-protocol and scrolling fallbacks are gone (2026-09-21), which is why a failure seen before that change is worth re-reporting against the current release.

**How to help:** comment on [#88](https://github.com/marswaveai/ColaMD/issues/88) with the failing document (or a cut-down version), the platform, the export option used, and whether the current release still fails.

## Implemented On Main

### 网页版支持导出 Markdown（2026-11-17）

网页版现在能把文档导出成 .md 文件，存到用户电脑上。入口在文件列表的右键菜单里，紧挨着「复制链接」。

**为什么加这条.** 桌面端一直有导出（PDF / HTML / 图片 / DOCX），网页版是另一个外壳，这条能力整个没搬过去。实测确认过：界面 53 个控件里没有任何导出入口，编辑器右键菜单也没有，服务端三个可能的下载路由全是 404 / 500。

**走浏览器原生那套，不经过服务端.** Blob + `<a download>`，导出的就是用户浏览器里这一份字节，跟编辑器里看到的完全一致。省掉一个下载路由，也省掉「服务端给的版本比用户看到的新/旧」这类问题。

**两件不能含糊的事.**

1. **导出的要是用户看到的那一份。** 正在编辑的那篇拿编辑器里的实时内容——用户改完还没存进库的那部分也得带上。导出旧的库版本等于「导出丢了我刚写的东西」。
2. **文件名要带 .md 后缀。** 没有后缀的文件双击打不开，用户会以为导出坏了。

**中文文件名.** 交给浏览器处理（`a.download` 自己会编码），不手工拼 `Content-Disposition`。文件名里的路径分隔符和 Windows 保留字符会被换掉——带斜杠的名字会被浏览器当成路径的一部分，落在奇怪的地方。

**只读共享也能导出.** 导出是「拿一份到自己电脑上」，跟分享是两回事：共享知识库里的文档只读，但导出不受影响。

**验收.** 新增 `scripts/verify-export-md.mjs`（11/11）。验的是「用户真拿到手的东西」，不是「代码调了 downloadText」：真浏览器里点菜单、真下载、真读回文件、真跟原文逐字节比。两条最关键的：一是**下载的字节跟原文一模一样**（含代码块、列表、中文），二是**导出的是编辑器里的实时内容**（在编辑器里改一笔但不存，导出结果要带上那笔）。

既有回归未受影响：`verify:webapp`（90/90）、`verify:markdown`（93/93 字节一致）、`verify:links`（81/81）、`verify:anchors`（27/27）、`verify:doc-links`（14/14）、`verify:deep-link`（6/6）全过。

### 大纲改成浮层抽屉，标签条与正文对齐（2026-11-16）

网页版的大纲从正文左边实打实的一列（210px）改成浮在正文左边的抽屉，默认收起。这是「文档切换器挪到顶栏」那次的收尾。

**上一版留下的账.** 切换器挪到顶栏之后，标签条从内容区左边缘开始排，而正文列的左边缘还要再往右 210px——正好是大纲列的宽度。两者错开整整一列，于是活动标签的纸色柱落在大纲上，而不是通向正文。design.md 2.1 写的是「活动标签是一整列纸色，从窗口上沿一直落到行底，把基线切开、开口通向正文」——那一条当时是不成立的。

而且这件事跟开几篇文档有关：开 2 篇纸色柱落在大纲上，开 3 篇横跨接缝被竖线切开，开 4 篇才落到正文。同一套界面，标签开几篇决定活动态落在哪，语义在漂。

**为什么是抽屉而不是挪标签.** 把标签条右移到正文左边缘也没错，但那样标签条与正文之间会隔着一大段空白（正文列本身居中，文字起点比容器边缘还靠里 168px），只是把错位变成更远的错位；标签一多就要横向滚动，可滚动区被压在正文正上方。治不了根本。

**抽屉顺带修掉的老问题.** 大纲作为常驻一列，在 1440px 屏上占掉正文 15% 的宽度。改成浮层后，正文左边不再被挖，正文完整地占住那一段；要看目录时拉出来，正文给它让出 240px（`--outline-inset`），不遮字。默认收起是刻意的：目录是辅助，正文是主。

**返回键挪了家.** 「←知识库」原来在大纲那一列顶上。大纲成了浮层、默认收起之后，那一列不再常驻，返回键也就没地方待，于是挪到顶栏最左端——那一行最左端属于「往回走」这类导航，标签条从它右边开始排文档。

**验收.** `verify:webapp`（90/90）钉住六件事：大纲是浮层不占布局宽度、默认收着、收起时不压在正文上、**活动标签的开口正下方是正文**、顶栏那颗能拉出来、抽屉里那颗能收回去、收起后正文回到原位。深浅两套主题截图核对过。

既有回归未受影响：`verify:markdown`（93/93 字节一致）、`verify:links`（81/81）、`verify:anchors`（27/27）、`verify:doc-links`（14/14）、`verify:themes` 全过。

`verify:source-mode` 有 1 条失败（「未建立独立B标签」），**它跑的是 Electron 桌面端**（`require('electron')` + `offscreen-window.cjs`），本次只改 `src/webapp/` 下的网页版文件，两条路径不共用产物——已确认桌面端 `dist/renderer/` 里不存在网页版那两颗按钮的 DOM。是既有问题，与本次无关。

### 文档切换器挪到顶栏（2026-11-12）

网页版的文档切换器现在放在顶栏，就是桌面端那排标签所在的位置。原来它竖着挤在正文左边那一列里，压在大纲上方。

**为什么挪.** 那一列里它站错了两处：一是离视线去的地方太远（换个文档得往回看），二是它抢了大纲的宽度——大纲是你读的东西，切换器是你用来去别处的东西，读的那个替导航的那个付了账。

**还是同一个切换器.** 桌面端那排标签的标记、样式、关闭键行为都直接拿来用，网页版没有另做一套。挪动就是挪一个元素加它的样式。

**验收.** `verify:webapp`（82/82）把位置钉住：切换器在顶栏里、不再在大纲列里、标签确实落在顶栏那条横线上而不是飘在下面。截图核对过，点另一个标签照常切文档。

### Agent 接口调用与 AI 改写（2026-11-11，明仔形态）

**来源:** 2026-09-11 记下的「AI-assisted features (scope undecided)」，本次给它划定范围并落地。

**要解决什么.** 用户要能把一段文字交给外部 Agent 接口改写，并把结果放回文档。同时提供一个可配置的 Agent 接口，让别的 Agent 也能通过它操作文档。

**只做网页版.** 桌面版（Electron）不接这套能力：它没有服务端，Agent 配置存哪、密钥怎么管都是另一套问题，而网页版已经跑在云服务器上，配置与密钥天然集中在服务端。

#### 形态：产品自带的 AI，化身成像素小电脑

AI 不是「一个功能」，是「产品自带的一个角色」。它的形象是一台头顶长嫩芽的像素复古小电脑，住在正文右下角，**叫明仔**。

这一条是本次最关键的决定，直接推翻了上一版（2026-11-10）的做法。

**上一版做错了什么.** 上一版把 AI 做成了三个弹窗（改写弹窗、结果预览弹窗、接口配置弹窗），入口放在编辑器右键菜单。功能上没问题，但方向错了：AI 成了「编辑器里的一组表单」，用户面对的是三个要记的弹窗，而不是一个能认出来的角色。

**为什么小电脑更对.**

- **界面更安静.** 一张小图比三个弹窗轻。design.md「如非必要，勿增实体」「不增加常驻元素」——小电脑是唯一的常驻物，且它不显示状态、不闪烁、不提示，安静到几乎注意不到。
- **角色感有辨识度.** 用户记住的是「那台小电脑」，不是「AI 改写按钮」。
- **它不是那个被否掉的东西.** feature-requests 里「Heuristic agent activity indicator」被否掉，理由是用文件监听猜「Agent 是否在编辑」，猜不准且与热更新信号重复。小电脑不猜：它是**用户主动点它**，由它主动去调接口，没有「谁在改」这个不确定性。

**它叫明仔.** 有名字才像个角色，用户不用「那个小电脑」这样指它。名字取自「明应开物」的第一个字。

**明仔出现在两个地方，同一张画.** 正文右下角那台是入口，产品左上角那个方形标记也是它。同一张像素画放两处，用户一眼能认出「点右下角那个，跟左上角这个是同一个」——一个产品只有一个 AI，不该有两个长着不同脸的 AI。

**小电脑的规格.**

- 位置：正文右下角，`position: absolute` 钉在 `#editor-region`，不进文档流、不挤压正文。右下角是空白区，不遮内容。
- 尺寸：约 56px（原图 1254px，必须缩）。
- 姿态：**不动**。原设计有「轻微上下浮动动画」，在编辑器里不做——正文区有滚动，浮动元素干扰阅读，也让界面显得不干净。点击时轻微缩放一下，作为唯一的反馈。
- 拖动：允许，位置记在 localStorage（每台电脑各记各的）。默认位置固定在右下角。

**面板.** 点明仔弹出的那一个面板，取代上一版的三个弹窗：原文 + 预设要求 + 结果 + 替换/复制。接口配置收进面板右上角的「设置」角标里，不再单独一个弹窗。

**入口唯一.** 上一版在编辑器右键菜单里加了「AI 改写」与「Agent 接口设置」两项，本次**删掉**。明仔是唯一入口。design.md「同一类问题只允许一种主要解决方式」——两个入口是多余的。

#### 其余三个决策（沿用上一版，未变）

1. **接口形态：OpenAI 兼容**（`POST {base}/chat/completions`）。这是事实标准，主流第三方服务与本地推理框架都兼容，配三个字段就能用。做通用 HTTP 映射意味着为每家服务写一遍请求响应转换，工作量随服务数量线性增长，暂不做；真遇到不兼容的再加 `custom` 类型。
2. **配置位置：服务端存储**（`agent_configs` 表），并允许环境变量提供一份全局兜底。多台电脑共用同一个服务端实例，配置存本地就要每台重填一遍。密钥必须能取回明文才能转发给第三方，因此明文落库，这是与 `shares.password_plain` 同样的取舍，接口文档里写明。
3. **触发入口：正文右下角那台明仔**（唯一入口）。上一版放在编辑器右键菜单里，本次改成明仔，理由见上面的「形态」一节。design.md 写明「顶栏右上角只放三个按钮，除此之外不再加东西」——明仔不进顶栏。
4. **落地方式：先预览再替换**。AI 改写会覆盖用户写的内容，PRINCIPLES.md 第 2 条「用户数据不可丢」要求这类动作给出明确确认，所以结果先进面板，用户确认后才替换选区。

**预设要求**用中文写作场景的五个：润色、缩写、扩写、正式、口语。比通用的一套更贴国内用户。（原有的「小红书」一项已删——它太窄了，写小红书体跟「口语」的区别并不比「口语」与「正式」的区别更清楚，反而多一个选项让人犹豫。）

**与既有机制的关系.** 改写走的是既有那条路：前端把结果替换进编辑器 → 走普通的自动保存 → 服务端照常写库并广播。所以版本检查、冲突处理、多端同步全部自动复用，没有另写一套。

`src/shared/protocol.ts` 里的 `AuthorType = 'user' | 'agent' | 'system'` 仍然留着 `'agent'` 这个取值，但**这次没有用上**：改写是用户在自己编辑器里确认后替换的，跟用户手打一字没有区别，标成 `'user'` 更准。将来真出现「服务端自己改文档」（比如外部 Agent 直接改服务器上的文件）时再用它。

**服务端不加工内容.** AI 返回什么就存什么，服务端不解析、不改写 Markdown（与 `docs/web-server-migration-plan.md` 2.3 的硬约束一致）。这意味着输出质量直接由所选模型与提示词决定，服务端不做兜底修正。

**已知限制.** API Key 从浏览器到服务端这一段依赖传输层加密。HTTP 明文部署下密钥等于公开，因此这项能力在 HTTPS 部署后才算完整可用。

**实现要点.**

- 服务端新建 `src/server/agent.ts`。配置存 `agent_configs` 表（`api_key` 明文，与 `shares.password_plain` 同样的取舍），另有环境变量 `AGENT_BASE_URL` / `AGENT_API_KEY` / `AGENT_MODEL` / `AGENT_SYSTEM_PROMPT` 作全局兜底，用户自己的配置优先。
- 密钥**只进不出**：接口不回传它，前端只拿到 `hasKey`（服务端存了没有）。编辑表单里留空表示「不改已有的」——改个模型名不该被要求重新输一遍密钥。
- 上游调用走 Node 20 原生 `fetch`，60 秒超时。**服务端不加工内容**：模型返回什么就存什么。
- 地址校验挡掉内网段与本机（用户填的地址由服务端去请求，指向内网等于让服务端替用户去读它自己的邻居）。但本机部署的模型（Ollama、LM Studio）与公司内网的模型网关是正当上游，所以留了 `AGENT_ALLOW_PRIVATE=1` 给管理员放开。这是尽力而为，不是完整的 SSRF 防护（域名可以解析到内网），文档里写明了。
- 明仔是网页版外壳的一部分（`src/webapp/pet.ts`），不用 PyQt5。像素图从独立的 PyQt5 桌宠移植过来，PyQt 那份代码不再使用。
- 左上角那个方形标记也是同一张画（`src/webapp/assets/avatar.png`，深蓝底 + 像素小电脑，方形裁切后 56px 存、28px 显示）。它用 `import` 引进来再由 `main.ts` 的 `setupBrandMark()` 设成 background-image——写在 `index.html` 里的字符串路径 Vite 不会打进产物，页面上会请求一个不存在的地址。原来的「明」字一并去掉，它被图盖住了。
- 读写选区复用 `getSelectionText` / `replaceSelectionText`（`src/renderer/editor/editor.ts`），调接口复用 `ApiClient.rewriteText`。
- 改写结果先进面板对照原文，用户点「替换」才动编辑器。服务端这一步**不改文档**，只返回文本。
- **思考过程不能跟着结果出去.** 改写结果会被用户复制走（面板上有「复制结果」），也可能被「替换选区」写进文档。模型的内部推理混在里面，等于把不该出去的推理过程也带出去了。剔思考的实现放在 `src/shared/thinking.ts`（**单一真相源**，服务端与网页版用同一份），服务端在交出结果前剔一遍，网页版复制前再剔一遍防它漏。要认几种写法：闭合的 `<think>…</think>`、没闭合的 `<think>…`（回复被 `max_tokens` 截断时就是这样）、换名的 `<thinking>…</thinking>`，以及「思考过程单独占 content 数组里一段」（按 `type` 认 `thinking` / `reasoning`）。剔完是空的，就当上游没返回内容——那是回复被截断了，剩下的全是思考过程，不该当成改写结果。

**Verified:** `verify:agent-service` (61/61) 与 `verify:ai` (47/47)，两个都是新增脚本。服务端那支自己起进程，在 `AGENT_ALLOW_PRIVATE` 开与关两种环境下各验一遍：默认挡内网、放开后能用、密钥只进不出、用户配置优先于环境变量、上游确实收到了密钥与原文。界面那支用本地假上游冒充 OpenAI 兼容接口（不联网、不用真 Key），在真浏览器里走**真鼠标事件**（PointerEvent + MouseEvent）：明仔在正文右下角、图片真的加载出来（约 56×72、`image-rendering: pixelated`）、右键菜单里没有「AI 改写」与「Agent 接口设置」（明仔是唯一入口）、**左上角那个方形标记也是同一张画且图真的加载了**、真点它能打开面板、**普通点击不会写坏位置记忆**（拖拽阈值 4px）、面板标题是「明仔」、预设五个都在且没有「小红书」、能看到选中的原文、结果出来才出现「替换」、点替换才动编辑器、配置角标能打开配置弹窗（接口地址 / API Key / 模型名三个字段齐）。**两支的假上游都故意把思考过程一起带回来**，验的是面板上显示的、复制走的、替换进文档的，都是干净正文。

既有回归未受影响：`verify:server` (102/102)、`verify:webapp` (79/79)、`verify:markdown`（93/93 字节一致）、`verify:anchors` (27/27)、`verify:doc-links` (14/14)、`verify:themes`、`check:theme-colors` 全过。`verify:features` 有 12 条失败（Mermaid 渲染、富文本复制、撤销、面板居中），**剥离本次改动后基线同样失败 12 条**，与本功能无关。

**顺带修好的三处（回归时发现，与明仔无关但确实是坏了）。**

- **MiniMax 域名表漏了一个.** `isMiniMaxHost` 原本只认 `minimax.cn` / `minimaxi.com` / `minimax.io`，漏了 `minimax.chat`（MiniMax 早期文档里用的那个）。认漏的后果是：那个域名的用户拿不到 `thinking: { type: 'disabled' }` 这个开关——MiniMax 的 M3 默认开着思考，思考文本会直接混进 content，于是思考过程照样漏到改写结果里。域名表已补全（`api.minimax.chat` 这类子域名一并认）。
- **上传入口丢了.** 11-10 的界面改版把工具栏「新建」换成「新建知识库」弹窗时，「上传文件」那颗按钮跟着旧菜单一起没了——整条上传链路（`upload.ts` / `store.upload` / `handleUploadInput` / 隐藏的 `file-input`）都还在，却没有人调它：用户没法上传文件，而 `docs/web-server-migration-plan.md` 明确承诺过这个能力。现在入口补在知识库页标题右边（与「添加知识库」同一套路），只读共享时拦下；`file-panel.ts` 里没人调的 `showNewMenuAt` / `newDocument` 一并删掉。
- **验收脚本落后于界面.** `verify:webapp` 是 11-10 16:23 写的，还在按旧结构找「侧栏三个 tab」与「新建菜单」两项，而界面当天晚上就改成了工作区导航 + 新建知识库弹窗，脚本直接断在第 11 条。已对齐到当前界面（导航四项 / 新建弹窗 / 卡片按 `data-path` 取），并把复制兜底那条判据改成**同时堵死 `writeText` 与 `execCommand`**：headless 里 `execCommand('copy')` 会「返回成功却没真写进剪贴板」，只堵一条的话测的是环境的毛病，不是产品的毛病。

### HTML documents get a preview / source toggle (2026-11-09)

HTML files already opened as source (plain `lang-html`, no Markdown layer), but there was no way to see them rendered. The webapp now shows a segmented `#html-view-toggle` (源码 / 预览) on `.html`/`.htm` documents only; every other document hides it. Preview renders the current editor text into a sandboxed iframe — the sandbox grants `allow-scripts allow-forms allow-popups` but deliberately omits `allow-same-origin`, so the preview runs under an opaque origin and cannot read the parent page, localStorage, or cookies. The editor instance stays alive underneath: switching back to source preserves the selection and undo stack, and edits made while previewing refresh the iframe (debounced 800 ms). The mode is stored per tab (`WebTab.htmlPreview`), captured and restored with the tab, so switching documents and coming back keeps each document's own view; external changes and conflict take-theirs also refresh the frame.

**The blank-preview bug (fixed the same day).** Reported as 「预览第一次的时候我看到了，也有内容，然后后面的 HTML 的预览就没有内容了」. Every `srcdoc` string was correct — the second document's markup really was in the attribute — yet the frame painted nothing. Measured over CDP on headless Edge: the iframe was visible (`hidden=false`, `display:block`, `z-index:30`, right rect, `elementFromPoint` hit it), `contentWindow` existed, `contentDocument` was `null`, and no child frame had loaded. The finding is that a **second `srcdoc` assignment on the same iframe does not navigate**: re-assigning the attribute by hand stayed blank, `hidden` toggling plus re-assign stayed blank, and `src='about:blank'` followed by `srcdoc` stayed blank. A **fresh iframe element** rendered at once, and so did a blob-URL `src`. (Assigning `srcdoc` three times in a row in an empty page works fine, so the defect is this app's frame lifecycle, not `srcdoc` itself.)

**Fix.** `html-preview.ts` no longer mutates one long-lived iframe. `mountFrame()` builds a new `<iframe>` with the same id and sandbox, sets its `srcdoc`, and swaps it in with `replaceWith()`; `unmountFrame()` removes it outright when the open document stops being HTML. Every render therefore lands on the same reliable path as the first render. One consequence worth knowing: the iframe's **element identity changes on every render**, so anything holding a stale reference to `#html-preview-frame` is looking at a detached node — that is exactly why the old checks kept passing.

**Lag.** 「有点卡嘞」 got four changes: the refresh debounce went 500 → 800 ms so continuous typing is not interrupted by a full page reload; identical content is not re-rendered at all; `main.ts` only calls `refreshHtmlPreview` when the preview is actually on (`getMarkdown()` stringifies the whole document, which was wasted work in source mode); and the iframe is torn down instead of left hidden when the open document is not HTML.

**Verified:** `verify:webapp` (79/79). Eight preview checks, and they no longer trust `frame.srcdoc` alone — that string was already correct while the screen stayed white. The two HTML fixtures post `PVRENDER-P1` / `PVRENDER-P2` from inside the sandboxed frame, so a check only passes when the preview actually rendered and its script actually ran: the toggle appears on HTML and defaults to source, the first document renders, the sandbox carries no `allow-same-origin`, a source edit shows up in the preview, **a second HTML document also renders (the regression)**, a non-HTML document hides the toggle and removes the iframe, and returning to the first HTML document restores its own preview mode. The rebuilt bundle was served through the preview tunnel (entry `index-D-kPYHIj.js`, HTTP 200).

### Right-click sets the anchor on the paragraph you clicked (2026-11-09)

Reported: 「我复制了 A 段作为锚点，然后生成链接以后发给 B 段，但是设置不了… A 段的链接显示的是上一次我复制的其他段的链接，生成的链接里面没有 A 段的。」 Three symptoms, two causes, both on the anchor path.

**Cause one: a right-click never moved the caret.** The `contextmenu` handler opened the menu and did nothing else, while every menu action reads `state.selection.main.head` — `createAnchorAt` picks its line with `lineAt(selection.head)`, `placeAnchorLink` works off the selection (or the word under it), and `referenceableAnchorsAtCaret` excludes the caret's own line from the list it offers. Browsers do not move the insertion point on a right-click and CodeMirror only handles left buttons and keys, so 生成链接 marked whichever paragraph the caret had last been left in. `placeCaretAtContextMenu` (`editor.ts`) now runs first: it maps the click point with `posAtCoords` and moves the caret there, unless an existing selection already covers that point (selecting text and then right-clicking it must still work).

**Cause two: every unnamed anchor got the same name.** `suggestAnchorId` derived a name from the text it was handed, and `createAnchorAt` handed it the whole document — so an anchor created without a name started with the first eight characters of the file. The second one in a document therefore collided with the first; `anchorDefinitions` resolves a duplicate with 「第一个赢」, so the marker that had just been written was silently ignored and never appeared in the menu. `suggestAnchorId` now takes a third argument, the text of the paragraph being marked (the collision check still runs against the whole document), so the name comes from that paragraph: `第一段是甲的正文内容 → #第一段是甲的正文`.

**Verified:** `verify:webapp` (68/68). Five new checks drive real `contextmenu` events at real coordinates on a fresh two-paragraph document: the caret lands on the right-clicked line, the marker is appended to that line, two unnamed anchors get different ids, the menu on paragraph B lists paragraph A's anchor, and picking it writes `[文字](#A的id)`. The rebuilt bundle was served through the preview tunnel (entry `index-CGHM3t37.js`, HTTP 200).

### Copying a link no longer dead-ends when the browser blocks the clipboard (2026-11-09)

In the in-app browser 复制链接 failed every time: `navigator.clipboard.writeText` was rejected (permission denied, no focus, or an embedding surface that turns the API off), and the old code only reported it — 「复制失败，链接是 [标题](/d/<id>)」 — leaving the clipboard empty. The user had to retype the address out of a toast.

**Now.** `src/webapp/clipboard.ts` tries three things in order of reliability: the Clipboard API; a temporary off-screen `textarea`, selected and copied with `document.execCommand('copy')`; and, if both fail, a dialog that shows the link **already selected**, so one Ctrl/⌘+C finishes the job. `copyLink` in `file-panel.ts` calls `copyText()` and falls back to `selectManualCopy()` instead of printing a failure message, so the string is always reachable.

**Why execCommand is still in the chain.** It is deprecated, but it is the one path that survives an environment that refuses the modern API while the page still has focus — exactly the failing case. And it moves the link into the clipboard rather than in front of the user's eyes.

**A gap found on the way.** `.dialog-mask` had no styles at all: only `#conflict-dialog` was positioned, so any dialog built at runtime (share, and now manual copy) rendered as a block at the bottom of the page. `app.css` now carries a general `.dialog-mask` overlay plus label/input rules.

**Verified:** `verify:webapp` (63/63). Two new checks force the failure: `navigator.clipboard.writeText` is replaced with a rejecting stub, then the menu item is clicked — the link must reach either the clipboard or the manual-copy dialog, and the toast must no longer say 「复制失败」. (A synthetic click carries no user activation, so in headless that check lands on the manual-copy branch; the execCommand branch is what a real click gets.) The rebuilt bundle was fetched through the temporary preview tunnel (entry `index-BVQkI12z.js`, HTTP 200, contains 「手动复制」).

### Place a document link without selecting text (2026-11-09)

"链接到文档" used to require a word under the caret: on an empty line, at the end of a line, or beside pure punctuation `wordAt` returned nothing and `placeDocumentLink` refused with 「先选中一段文字」. So placing a link meant first selecting text, which is backwards — a link is something you put *at the caret*, and the text is optional.

**Now.** With a selection (or a word under the caret) nothing changes: those words are wrapped in `[文字](/d/<id>)` and their characters are untouched. With no word to wrap, the link is inserted at the caret using the **target document's title** as its link text, and the caret moves past it. An empty title falls back to 「链接」: a plain word beats a link with nothing in it.

**Why the title and not a bare address.** A bare address pasted into a document stays plain text — the editor only draws `[text](address)` as a link (see the entry below) — so the fallback has to be a complete link. The target's own title is the obvious text, and the menu already knows which document was picked, so nothing extra is asked of the user.

**Scope: web only.** The desktop file panel still copies a local path, and its "链接到文档" group is empty by design — local files have no stable id. The change sits in the shared editor kernel (`document-link-ops.ts`, `anchor-menu.ts`), but it is invisible on desktop because there is no document list to pick from.

**Verified:** `verify:webapp` (61/61). Two new checks drive real clicks: with the caret parked at the end of the body — an empty line, no word under it — the menu still lists the target document, and picking it inserts `[验收文档](/d/<id>)` at the caret with the right id. The earlier checks still hold: selected text is wrapped without being altered, and clicking a document link opens that document. Both type checks pass (`tsconfig.webapp.json`, `tsconfig.renderer.json`), and the rebuilt bundle was fetched through the temporary preview tunnel (entry `index-zAfNqOyH.js`, HTTP 200).

### Copy a document's link from the file panel (2026-11-09)

The file panel's right-click menu now offers 复制链接 ("Copy link") where it used to offer 复制路径 ("Copy path"). What lands on the clipboard is the whole markdown link — `[标题](/d/<id>)` — and not a bare address.

**Why the whole link and not the address.** The editor only draws `[文字](地址)` as a link (`collectLinks` in `live-preview.ts`); a bare address pasted into a document is plain text, and clicking it does nothing. Copying the path therefore produced something that looked like a link and was not one — that was the old 复制路径's real failure, not the id scheme's. Copying the complete link is what makes "paste it into another document and click it" actually work.

**Why no anchor.** A document link points at a document. Pointing at a paragraph inside another document is a different thing — 段落锚点, `#id` — and putting both in one copied string leaves it ambiguous what the link means. The copied link is the document and nothing else.

**The link text is the document title** (the file name without its extension, which is what the server calls the title), with the file name as the fallback. Escaping is limited to square brackets, the only characters that can break the link's structure.

**Verified:** `verify:webapp` (59/59) covers it with real clicks: the menu says 复制链接 and no longer 复制路径, the clipboard holds `[标题](/d/<id>)` pointing at the right document, the string carries no `#`, pasting it into another document renders it as a link, and clicking that link opens the target document.

### Document links: one document pointing at another (2026-11-09)

Every document now has a permanent address of its own: `/d/<id>`, where `<id>` is the UUID the server already generates. Put that link into another document — by right-click, "链接到文档", pick the target — and clicking it opens that document. The visible text does not change; only the link is added around it.

**Why the id and not the path.** A path changes when the file is renamed or moved, so a path-based link silently rots. The UUID is assigned once and never changes, so a link keeps working after the document is renamed. That was the whole point of the request: a link that survives the document being reorganised.

**Why `/d/<id>` and not `doc:<id>`.** A custom scheme is not an address: the browser does not know the `doc:` protocol, and the exported HTML would contain a link nobody can open. `/d/<id>` is a real location on the site, so the link can be shared with someone else as-is, and it stays meaningful in exported HTML.

**The server redirects `/d/<id>` to `/?d=<id>` rather than serving the app there.** The web build references its assets with relative paths (`base: './'`), so under `/d/<id>` those resolve to `/d/assets/…` and the page comes up blank — HTML loaded, script not. Redirecting to the root puts the assets back where relative paths expect them, and the id rides along in the query string. This was found by the deep-link check, not by reading the code: the symptom (a white screen on a shared link) looks nothing like its cause (a build-time path base).

**The id is validated before it goes anywhere.** The string is pulled out of the document body and used to build a request path. `/d/../../etc/passwd` must not become a path traversal, so only a well-formed UUID is accepted (`document-link.ts`).

**The desktop app says it cannot do this, rather than pretending.** Local files have no stable id — renaming one would break every link to it. So the desktop right-click menu lists "没有可以链接的文档" instead of offering an empty picker. The editor core asks the host for the list (`platform.ts`), and the web version supplies it; the desktop app has no provider and says so.

**Verified:** a new `verify:doc-links` (14/14) covers the desktop side — the menu opens, it states there is nothing to link, a `/d/<uuid>` link renders as a link, it survives export as a real `href`, and "取消链接" removes the shell but keeps the text. `verify:webapp` (52/52) covers the web side with real clicks: the document appears in the "链接到文档" list, selecting it wraps the selected words in `[text](/d/<id>)`, the text is unchanged, and clicking the link opens that document. `verify:server` (102/102) covers the server side: the id survives a rename, a document link's body is stored byte-for-byte, and the deep link redirects instead of 404-ing. A new `verify:deep-link` (6/6) walks the whole chain in a real browser: pasting `/d/<id>` into the address bar opens that document, and opening it while signed out still lands on the app with the id retained so signing in continues where it left off.

### Folders removed from the web version (2026-11-09)

The web version's file panel is now a flat list of documents. There is no folder tree, no "新建文件夹", no folder context menu, no folder rename or delete, and no drag-to-move. Paths still exist — existing data and the "添加知识库" sharing scope are both prefix-based — but the interface no longer pretends a prefix is a container you can go into.

**Why.** A folder was never an entity here: there is no `folders` table, and every folder was derived from the prefix of a document path. Two consequences followed, and neither was good. An empty folder could not exist — "新建文件夹" actually created a placeholder document, so the user's list gained a file they never wrote. And folder-level rename or delete degraded into N single-document requests with no atomicity: half-applied is a state nobody can explain.

**What went with it.** The `GET /api/documents?path=` route and the `TreeNode` type are gone; the panel and the search both read the flat `/api/documents/all`. The desktop app is untouched: it lists real directories on the user's disk, which are actual directories, not prefixes.

**Verified:** `verify:webapp` asserts the list contains no directory nodes and no "return to parent" row, that a document in a subdirectory appears in the same flat list with its path shown as secondary text, and that the context menu contains no folder entries. `verify:server` asserts the removed route now returns 404.

### Paragraph anchors: point one paragraph at another (2026-11-04)

Two paragraphs can now reference each other. The user puts the caret on paragraph A and picks "生成链接（设为锚点）" from the right-click menu; paragraph B then gets "放置链接" and picks A from the list. B's text is unchanged — it just becomes a link — and clicking it jumps to A and flashes the landing line. Cross-document works the same way: `[文字](另一篇.md#锚点名)`.

**The anchor is Markdown, not a UI concept.** The definition is `{#id}` at the end of the paragraph, the reference is an ordinary link `[text](#id)`. That was the decision that mattered: the file stays readable and hand-editable, other tools understand it, and there is no second place where the link lives and could disagree with the file. The alternative — storing anchors in a metadata block or in the app's own database — would have needed a new panel, a new picker, and a way to keep two representations of the same link in sync.

**Why the text is scanned instead of parsed.** The Lezer syntax tree is parsed lazily per viewport, so a paragraph the user has not scrolled to has no tree. Anchors found that way would silently go missing depending on scroll position. Text scanning has no such dependency, and the anchor module follows the same precedent as footnotes (`footnotes.ts`): the bytes in the file are the truth, one pass gives everything.

**Why the menu is drawn by the app.** The system menu cannot show "pick one of the anchors in this document": its items are fixed before it pops up, and the anchor list changes with every edit. So the right-click menu is drawn in the renderer, in the editor core — which means the desktop app and the web version share one implementation instead of two that drift.

**Two things that needed care.** The anchor marker is drawn dimmed rather than hidden: hiding it would mean the user cannot see what they wrote (footnote definition lines get the same treatment). And the exported HTML turns the marker into a real `<a id="…">` anchor, so a link exported to a static page still jumps — exporting it as literal `{#id}` text would have produced a broken document that merely *looked* right in the editor.

**Marker hidden, and the menu narrowed (2026-11-05).** Both were reported from real use of the web version.

*The marker is now hidden rather than dimmed.* Dimming only made it stop competing for attention; the text was still there, so a rendered paragraph still read as a sentence with `{#id}` wedged into it. `{#id}` is a marker for machines, not prose. It is now hidden with `display: none`.

The catch is the export path: the exported HTML is read from the **rendered DOM** (`documentHTMLFrom`, in `clean-html.ts`), so replacing the marker with an empty widget (`hide()`) would delete the node and the exported document would lose its `<a id="…">` — links would stop jumping. So the marker stays in the DOM and is hidden by CSS instead, and the export path keeps recognising the `cm-md-anchor` class. The two requirements pull against each other; CSS hiding is what satisfies both.

It reappears when the caret lands on that paragraph's line (`cm-md-anchor-active`). The user has to be able to find the marker to rename it (`createAnchorAt` works off the marker at the end of the line). The judgement is per line, not per marker: the caret anywhere in the paragraph reveals the marker at its end.

*«Place Link» lists the anchors you can reference, and nothing else.* The menu used to list every anchor in the document, which is a long list where the reader has to work out which one was "the one just set".

**The direction of the two actions is the thing that was got wrong first (2026-11-05).** «Create Link (set as anchor)» acts on the **caret's** paragraph: it turns this paragraph into a target. «Place Link» also acts on the **caret's** paragraph: it turns this paragraph into a reference, and the target is an anchor **somewhere else**. An earlier attempt read «Place Link» as "the anchor belonging to the caret's paragraph" and listed only that — which broke the feature outright: paragraph B could never reference paragraph A, because B has no anchor of its own and the menu said so. The menu now lists the anchors of *other* paragraphs and excludes the caret's own.

Excluding the caret's own anchor is not just "B can't cite itself". The «Create Link» item right above acts on that very anchor, so listing it again below would show the user the same thing twice as if it were two different actions.

**Verified:** `verify:markdown` 93/93 SAME (0 DIFF — the decoration layer still does not touch the bytes), `verify:anchors` 15/15 (right-click menu opens, the marker is written, the referenced text becomes a link without changing a character, clicking it lands on the target paragraph, and undo returns the file to its original bytes), `verify:links` 80/80 (including new checks: the marker is invisible when rendered, still present in the DOM, the export produces real `<a id="…">` anchors without leaking the marker text, the marker reappears on the caret's line, and «Place Link» lists the *other* paragraph's anchor while excluding the caret's own), `verify:server` 89/89, `verify:webapp` 39/39, all four type checks pass, and in a real browser the web version creates an anchor, saves it to the server, places a cross-document link and jumps to the anchor in a newly opened tab.

**Also fixed on the way:** `scripts/verify-links.mjs` extracted `tableCellStart` by matching `'\n}\n'`, which never matches on a CRLF working copy — the repository stores LF but `core.autocrlf=true` turns the working copy into CRLF on Windows, so that check had been failing on Windows for a while without being noticed. It now matches whichever line ending the file actually has.

### Upload and edit non-Markdown files: JSON, HTML and 18 more formats (2026-10-28)

The web version can now open, edit and upload files that are not Markdown. 20 formats in all: `.md/.markdown/.mdown/.mkd` plus `.json .html .htm .css .js .ts .jsx .tsx .yaml .yml .toml .xml .svg .py .sh .sql`. No schema change — `documents.path` already stored any path.

**Storing and displaying are two different questions.** Every format is stored as bytes, identically. What differs is how it is drawn: Markdown keeps the live-preview layer (source painted as typeset output), everything else switches to source mode with syntax highlighting.

**Why JSON and HTML must not wear the Markdown decoration layer.** This was measured, not assumed. Feeding JSON to the Markdown parser turns `{"名称": "明应开物"}` into a *paragraph plus a link*, so the layer draws it as underlined prose. Feeding HTML to the Markdown parser turns the whole file into *one `HTMLBlock`* (measured: from:0,to:15 / from:16,to:167), and the layer renders it as a single widget — the user sees the **rendered webpage instead of the code they wrote**. That is not "editing HTML", that is "turning HTML into a picture". Two CodeMirror compartments (`languageCompartment` for the parser, `previewCompartment` for the decoration layer) switch both at runtime, without rebuilding the editor.

**The extension list now lives in one place** (`src/shared/types.ts`). The server and the frontend each used to keep their own copy; changing one and forgetting the other shows up as "the server accepted it, the frontend blocked it" — a failure that looks random to the user.

**Upload never overwrites.** Uploading is a user bringing a file in from their own machine. If the name collides, overwriting means their file is gone. The server renames to "name (2).md" and keeps both copies. The upload entry is the third item of the existing "New" menu rather than a new button — it is the same kind of action as creating a file, and `design.md` says "如非必要，勿增实体".

**One trap worth recording** (it cost the most time): removing the decoration layer removes its StateField from the editor state entirely, and `state.field(livePreviewField)` then throws `Field is not present in this state`. The throw aborted the whole file-switch, so the symptom was "I click the file and nothing happens" — with *no console error at all*, because the promise was voided. Fixed by `state.field(livePreviewField, false)`. `openByPath` also grew a try/catch, because an open that fails silently is the hardest kind of failure to debug: the user thinks the app hung.

**Verified:** all four type checks pass, `verify:markdown` 93/93 SAME (0 DIFF — the compartments did not break byte fidelity), `verify:server` 89/89, `verify:webapp` 39/39, and in a real browser a JSON file opens with the body intact, zero `cm-md-*` classes and syntax-highlight spans present, an HTML file shows source rather than a rendered widget, uploading a colliding name produces "name (2)" without touching the original, and switching back and forth between a Markdown and a JSON tab keeps the format following the document. Full write-up in `docs/web-server-migration-plan.md`.

**Not done yet:** the desktop app still only opens Markdown (its extension list in `src/main/index.ts` is still Markdown-only), and real empty folders still need a `folders` table — directories are currently derived from path prefixes.

### Product renamed to 明应开物, and two redundant UI elements removed (2026-10-28)

The product is now called **明应开物**. Two things were removed at the same time: the "＋" new-document button in the file panel's header, and the automatic welcome document that the web version created on first login.

**Why the panel button goes:** the toolbar already has a "＋" that opens the same "New file / New folder" menu. Two entries pointing at one action make the user decide which one to press instead of just acting. The panel is a browsing surface, and creating a document happens about once a day, which is not enough to justify a permanent element in the header. `design.md` calls this "如非必要，勿增实体": a duplicated entry is a redundant entity.

**Why the welcome document goes:** it was desktop behaviour. The desktop app always has a file open, so an empty window needs something to show. The web version is different: the file list is the user's own space, and a document the system puts there uninvited is garbage the user has to delete. The empty editor now shows a placeholder line instead ("打开左侧的文件，或者新建一份开始写"), built on CodeMirror's `placeholder` extension. The placeholder is decoration, not content: it is not in the buffer, so it cannot break `save(open(x)) === x`.

**One trap that came with it (data must not be lost):** an empty editor still accepted typing, but with no document open there was nowhere to save. The words would show as "未保存" and never land anywhere, which looks like a successful save but is not one. The empty editor is now read-only (`syncEditorEditable()`), and typing is unlocked when a document is actually open. This is PRINCIPLES §2, not something to leave to "the user should know better".

**What the rename does not touch.** Technical identifiers stay as they are, because changing them breaks real things: `appId` (a new one makes macOS install a second app beside the first), the npm package name, `~/.colamd/` and `.colamd-data/` (the user's themes, recovery files and database live there), the `localStorage` keys (changing them signs every logged-in user out), the WebSocket subprotocol, the GitHub repository links, and the old name inside `docs/social/` and `resources/demo/changelog.md` (those are release history, and rewriting history is not a rename).

**Verified:** all four type checks pass, `verify:markdown` 93/93 SAME (0 DIFF), `verify:server` 67/67, a freshly registered account has 0 documents, and the web UI shows the new name with no "＋" in the panel. The Electron-window scripts (`verify:features`, `verify:source-mode`, `verify:themes`, `verify:scroll-render`) could not run on this machine at all: `spawn` fails with `UNKNOWN`, and `electron --version` will not start either. That is the environment, not the change. Full write-up in `docs/web-server-migration-plan.md`.

### Platform bridge for the renderer layer (web version groundwork)

The editor core and the theme CSS are shared by the desktop app and the upcoming web version, so the renderer layer cannot touch `window.electronAPI` directly: that object only exists when Electron's preload injects it, and on the web it is `undefined`. Accessing a property of it throws `TypeError: Cannot read properties of undefined`, which is what happened on the web build: Cmd/Ctrl-clicking a link threw and the link did not open.

`src/renderer/platform.ts` is now the single place that asks for a desktop capability. `openExternal`, `readClipboardText`, `listSystemFonts`, `syncEditorFont`, `reportTheme` and `reportTitlebarColors` each pick the Electron path when it exists and degrade explicitly otherwise (the web opens the link in a new tab with `noopener`, reads the clipboard through the Clipboard API and returns `null` when it is denied, and cannot enumerate system fonts, so the font list is simply empty and the name can still be typed).

**Why a bridge and not `?.` at each call site:** the rule then lives in one file instead of being re-derived at every call. It also makes the web build's missing capabilities explicit rather than silently doing nothing, and it gives the web version one place to grow when it needs a capability the desktop has.

Verified 2026-10-26: the web build opens links without errors (`window.opener === null`), the desktop build still goes through `electronAPI`, all four type checks pass, `verify:markdown` 93/93, `verify:source-mode` 198/198, `verify:themes` and `verify:scroll-render` all green. The full plan is in `docs/web-server-migration-plan.md`.

### Inline HTML pairs (#125)

`<span style="color:red">文字</span>` in the middle of a paragraph styles the text between the tags. A matched pair on one line hides both tags and paints the inner text with a mark carrying the sanitized style; the text stays editable. Fixed 2026-10-08 (`8615cc0`), with `verify:features` asserting the computed colour. The earlier reply that said it already worked was wrong, and the issue was reopened with a correction.

These features are implemented on `main` and await release verification.

### Footnote hover preview

**Source:** [#25](https://github.com/marswaveai/ColaMD/issues/25)

**Status:** hovering a footnote reference shows its definition in a floating card, read from the document itself. The card is part of the hover zone so a long definition can be scrolled, moving the pointer across the gap does not dismiss it, and multi-block definitions keep their paragraphs apart.

### Markdown formatting shortcuts

**Source:** [#58](https://github.com/marswaveai/ColaMD/issues/58)

**Status:** the Edit menu carries a Format submenu with bold, italic, inline code, strikethrough, link (URL from the clipboard), bullet list and ordered list, so the shortcuts are discoverable from the menu rather than only from documentation. Commands apply only while the editor has focus. Customising or disabling them stays a candidate below.

### Remember window size and view zoom

**Source:** [#95](https://github.com/marswaveai/ColaMD/issues/95)

**Status:** the window's position, size and view zoom are stored next to the other preferences and restored on the next launch. A stored position that no longer overlaps any attached display falls back to the default size, so unplugging a monitor cannot strand the window off screen.

### Themes as standalone files, with a guide for writing your own

**Source:** [#91](https://github.com/marswaveai/ColaMD/issues/91)

All twelve built-in themes already ship as standalone, commented CSS files in [`themes/`](../themes), and [`themes/README.md`](../themes/README.md) documents the variables, direct selectors, and the rule that omitted variables inherit the Light defaults. The request was filed because nobody could find them: the README named twelve themes without linking the folder. README and README_CN now link both files. Nothing else is owed here, so the issue is closed.

### Export Word (.docx)

**Sources:** [#31](https://github.com/marswaveai/ColaMD/issues/31)

**Status:** Exports GFM document structure, common inline formatting, lists, tables, links, code blocks, and standalone local images to `.docx`. HTML and unsupported syntax degrade to text. Mermaid diagrams are drawn into the document as images, see below.

### Diagrams in the Word export

**Sources:** [#107](https://github.com/marswaveai/ColaMD/issues/107)

**Status:** Every Mermaid block in the document becomes a picture in the `.docx`. Diagrams are drawn again for the export with the app's light palette inlined into the SVG, because Word is a white page: the one on screen may belong to a dark theme, and in source mode there is no diagram on screen at all. A diagram that cannot be rendered keeps its code fence, so one broken block cannot fail an export.

### Text width

**Sources:** [#110](https://github.com/marswaveai/ColaMD/issues/110)

**Status:** View → Text Width switches the reading column between narrow (640), standard (780, the default) and wide (1080). The preference lives beside the other local preferences and applies to the editor, to source mode (which stays aligned with the editor, see [#48](https://github.com/marswaveai/ColaMD/issues/48)) and to the HTML and PDF exports. An exported image is not affected: it is drawn at its own reading width by design.

### Export shareable images

**Sources:** [#35](https://github.com/marswaveai/ColaMD/issues/35), [PR #121](https://github.com/marswaveai/ColaMD/pull/121)

**Status:** Exports the whole document as one continuous PNG at the desktop or mobile reading width. A document too tall for a single image (16384 device pixels on a side) continues as numbered reading pages, with the final page trimmed to its content, so every document still exports.

### Document outline

**Sources:** [#21](https://github.com/marswaveai/ColaMD/issues/21), [#27](https://github.com/marswaveai/ColaMD/issues/27), [#64](https://github.com/marswaveai/ColaMD/issues/64)

**Status:** Adds a Files / Outline switch in the existing sidebar. Headings navigate in both visual and Markdown source modes. The outline doubles as a reading-progress view: the entry for the section at the top of the viewport is highlighted while scrolling (both modes), the active entry stays revealed in long documents, and jumping from the outline or an anchor link flashes the landing heading once so the arrival is visible. Colors derive from each theme's link color. Long headings expose their full text through a hover tooltip.

### MDX support

**Source:** [#179](https://github.com/marswaveai/ColaMD/issues/179)

Declined. ColaMD opens a Markdown file and shows that file character for character (`save(open(x)) === x`); MDX is a JavaScript module that compiles to a component tree, so a document stops being text and becomes code that must be built, resolved and run, with a bundler, a React runtime and a security boundary inside the editor.

### Two sidebars at once (files and outline)

**Source:** [#188](https://github.com/marswaveai/ColaMD/issues/188)

Declined. The panel is one, and one press swaps what it shows. A second column is a permanent sidebar, the reading column has to give way on both sides, and narrow windows lose the place to write; the editor is a canvas that stays out of the way. If the real need is "when reading the outline I lose track of which folder I am in", a single line of the current directory at the top of the outline is the cheap answer.

### Tab drag to reorder and drag out to a new window

**Source:** [#185](https://github.com/marswaveai/ColaMD/pull/185)

Declined. Drag affordances have been rejected elsewhere in the product (panel resizing became fixed rules plus a narrow hot zone), and dragging a tab out is multi-window under another name; tabs answered that need ([#44](https://github.com/marswaveai/ColaMD/issues/44)).

### Resizable file panel

**Sources:** [#64](https://github.com/marswaveai/ColaMD/issues/64)

**Status:** The panel's right edge offers a lightweight drag hot zone (no permanent handle icon, hover stripe only, per design.md) to resize between 200px and 420px. The choice persists locally, the default stays 220px, and the hot zone hides with the panel. The floor is 200 because the window controls sit in this column's top row: at 180 the last button would land on the pixel where the tab strip starts.

### Windows startup performance

**Sources:** [#32](https://github.com/marswaveai/ColaMD/issues/32)

**Status:** Adds opt-in `COLAMD_STARTUP_TRACE=1` timing from main-process load through editor readiness. Export dependencies are dynamically loaded, reducing the main startup bundle from about 1.73 MB to 604 KB.

### Diagram rendering (Mermaid)

**Sources:** [#26](https://github.com/marswaveai/ColaMD/issues/26)

**Status:** Mermaid blocks are rendered by [Pele](https://github.com/obsidianmd/pele) (MIT), the renderer Obsidian ships next. It is synchronous and dependency-free, so the hidden iframe, the 400ms debounce and the 15s timeout recovery are all gone; the engine itself is loaded on demand, so a document without a diagram pays nothing. Kept: click-to-edit source mode, and a block that fails to render keeps its code fence. Diagram colour comes from CSS variables that are derived from the theme (`themes/editor-preview.css`), so switching themes repaints the diagram without re-rendering it.

Zoom (#129): a diagram that does not fit the column can be zoomed with Ctrl/⌘ + scroll wheel, the buttons in its corner, or a double click, and dragged to pan while zoomed. A diagram that already fits gets no controls at all. Exports reset the viewport and hide the buttons, so a zoomed diagram still leaves the whole picture on paper.

### Visible save status hint

**Source:** [#49](https://github.com/marswaveai/ColaMD/issues/49)

**Status:** A quiet `未保存 / 已保存` hint sits beside the filename in the title bar. It is also the one place that reports an external-edit conflict waiting on a choice, and, after the disk version is loaded, that the dropped version is still on disk (the hint is clickable there and reveals the file). No timestamps, no toasts.

### A copy is kept before unsaved work is discarded

**Sources:** [#115](https://github.com/marswaveai/ColaMD/issues/115)

**Status:** Loading the disk version after an external edit is the one action that used to throw unsaved input away with no trace (the editor flushes its undo history at the same time). The dropped version is now written to `~/.colamd/recovered/<document>-<timestamp>.md` first, the dialog button says so before it happens, and the title bar reports where it went. If the copy cannot be written, nothing is discarded: the editor keeps its version. The wider request behind this issue (a version history with retention and a restore view) is not planned; see Candidates.

### Heading anchor navigation

**Source:** [#50](https://github.com/marswaveai/ColaMD/issues/50)

**Status:** Plain clicks on `[text](#anchor)` links jump to the matching heading with a smooth scroll. Slug resolution follows GitHub rules: lowercase, punctuation stripped, CJK preserved, URL-encoded targets decoded, case-insensitive fallback, and `-1`/`-2` suffixes for repeated headings. External links keep the ⌘/Ctrl+click-to-open behavior; anchor clicks never move the caret.

### Theme menu selected state

**Status:** Theme menu entries are now checkboxes showing the active theme, including imported custom themes. The renderer reports the applied theme to the main process, which rebuilds the menu on change.

### Recent files and restore last session

**Source:** [#28](https://github.com/marswaveai/ColaMD/issues/28), [#45](https://github.com/marswaveai/ColaMD/issues/45)

**Status:** File → Open Recent lists the last 10 documents (stale paths pruned). Opening or Save-As records the file in `~/.colamd/recent.json`. At launch the app reopens the most recent document by default; a checkbox in the same submenu turns restore off, and Clear Recent wipes the list. The startup restore policy is queued for redesign; the desired default is a blank launch unless the previous session ended unexpectedly or the system restarted.

### Configurable editor font

**Source:** User request (#7752855)

**Status:** View → Editor Font… opens a settings dialog with font family and size plus a live preview. The preference is layered user > theme > defaults, overriding only the editor prose and source mode; code blocks and UI keep their theme fonts. Stored locally, synced across windows.

### Multiple windows

**Source:** [#44](https://github.com/marswaveai/ColaMD/issues/44)

**Status:** File → New Window opens an independent editor window; opening a file that is already open focuses its window, and an empty window is reused before spawning a new one. Each window keeps its own file, save queue, watcher, and unsaved-changes guard.

### Startup session restore policy

**Source:** User feedback (2026-08-28)

**Need:** Keep normal launches blank instead of automatically reopening the last document. Reopen documents only when there is a clear recovery context, such as an unexpected app exit or system restart.

**Scope:** Separate the recent-files list from session recovery, define how intentional quit differs from a crash or restart, and keep recovery explicit and predictable. Remove or redesign the current default-on "restore last document" behavior.

**Status:** Deferred. The current restore behavior remains in `v2.0.0`; do not change it in this release.

### Reveal in file manager (hover on the document title)

**Sources:** [#83](https://github.com/marswaveai/ColaMD/issues/83), [#84](https://github.com/marswaveai/ColaMD/pull/84) by @moyu12-ae

The reveal button shipped in v2.0.4 and v2.0.5 was unreachable, but not because hover in the titlebar is unreliable. Commit `8dc5097` (stop undo from crossing documents) refactored `main.ts` and deleted every renderer hookup for the button: the element accessor, the `fileManagerName` state, `fileLocationLabel()`, `updateFileRevealButton()` and the click binding, while `index.html` kept its hardcoded `disabled`. The visibility rule is `#titlebar:hover #reveal-file-btn:not(:disabled)`, so a permanently disabled button can never match and stays at `opacity: 0`, which presents as a broken hover. The wiring is restored, and the button appears when the file name is hovered.

**Decision (2026-09-12):** the button stays hover-only. A constant fourth titlebar icon was considered and dropped: the hover reveal works, and the titlebar should stay as empty as possible.

### Tabs and multi-document workspace

**Sources:** [#59](https://github.com/marswaveai/ColaMD/issues/59)

**Status:** Shipped in `v2.1.0`. Keep several documents open in one window instead of replacing the current document. Each tab holds its own content, unsaved state, undo history and scroll position.

**In progress (maintainer).** The tab strip itself is actively being refined — chrome height, the hover `⌘W` affordance, tab widths and the title-bar relationship are all still moving ([#90](https://github.com/marswaveai/ColaMD/issues/90)). Do not start a parallel tab implementation; comment on the issue or open a PR against the maintainer's current work instead.

Re-opened as a candidate on 2026-09-11 instead of staying declined, then designed and built during 2026-09-13. The spec lives in `design.md` (section on tabs): user-created tabs only, no strip until there are two tabs, no persistence, no drag between windows. Creation entries are `⌘T`, File → New Tab, and the file panel's right-click Open in New Tab; there is deliberately no plus button in the chrome.

## Security Maintenance

### Upgrade Electron and transitive security dependencies

**Source:** `npm audit` (2026-08-28)

**Need:** Upgrade the Electron runtime and its transitive dependencies to versions that address the currently reported security advisories, without weakening the app's document and renderer security model.

**Scope:** Evaluate the required Electron major-version upgrade, then verify macOS code signing and notarization, Windows and Linux builds, auto-update manifests, Mermaid rendering, file opening, IPC boundaries, and unsaved-document protection on every supported platform.

**Status:** Planned. Do not mix this with issue #55, whose reported PostCSS version is outdated and is not present in the current dependency tree.

## Website feature cards (positioning)

**Decision (2026-09-13):** the nine cards on colamd.com are ordered by user demand, not by internal build order:

1. True WYSIWYG (真正的所见即所得)
2. Always in Sync (文件永远是最新的)
3. Export (导出)
4. Tabs (标签页)
5. Diagrams (图表)
6. Same-Directory Files (同目录文件管理)
7. Outline & Find (长文档导航)
8. Rich Text Copy (富文本复制)
9. Cross-Platform (跨平台)

Evidence used:

- **Our own issue tracker** (40 issues). By topic: 代码块 4 (#29, #30, #53, #54), 图表 3 (#40, #42, #51), 导出 3 (#31, #35, #71), 大纲 3 (#27, #37, #64), 保存与自动保存 3 (#34, #39, #49), 多文档 3 (#44, #59, #65), Windows 性能 2 (#32, #78), 最近文件与会话还原 2 (#28, #45).
- **Search suggestions.** Baidu's suggester returns queries ordered by popularity, and every one of these exists as a popular query: `markdown转word`, `markdown导出pdf`, `markdown实时预览`, `markdown所见即所得`, `markdown自动保存`, `markdown流程图`. Google's suggestion endpoint was unreachable from the build machine, so it was not used. `markdown大纲` drifts to 「大纲是什么意思」, meaning the term itself has low awareness: that is why card 7 says 「长文档导航」 rather than 「大纲」.

**Dropped: Clean by Design / 界面克制.** It is an identity, not a feature, and no issue asked for it. The feeling it carried (极简无负担) now lives in the hero description instead: "a quiet home: your text and a file list, no toolbar and nothing to configure".

**Added: Diagrams / 图表** (Mermaid, shipped in v2.0.0).

Rule kept: exactly nine cards. The order is documented in an HTML comment above the card list on the gh-pages branch.

## Candidates

### 整理空行（一次动作，不自动）

**Source:** [#188](https://github.com/marswaveai/ColaMD/issues/188)

LLM 生成的 Markdown 常常在段落之间留一串空行，读起来松垮。要的是一个「整理空行」的命令：连续空行并成一条，代码块和属性区里不动，行尾空白顺手去掉，整篇只留一次撤销。

**Not automatic.** 打开文件时悄悄改一遍别人的文档，和「文件是最新的、也是你写的那个样子」直接冲突；只有用户按下它才动。

**Status:** Candidate, not scheduled.

### 文件重命名 (#185)

**Source:** [#185](https://github.com/marswaveai/ColaMD/pull/185)

改文件名现在要去文件管理器。需要的是文件列表右键里的「重命名」：保留扩展名、同名冲突要提示、成功后同步已打开的标签、文件监听和最近打开记录。PR #185 里这一半是可以要的。

**Not wanted from that PR:** 标签拖拽排序和拖出独立窗口。拖拽在本产品里反复被否（面板调宽改成固定规则加窄热区、标签排序一直是 Candidate 里「先问值不值得」的那条），而拖出窗口就是多窗口，多窗口的需求在 [#44](https://github.com/marswaveai/ColaMD/issues/44) 里已经由标签页回答了。

**Status:** Candidate, not scheduled.

### 右键菜单：插入表格、待办、列表、标题层级 (#163)

**Source:** [#163](https://github.com/marswaveai/ColaMD/issues/163)

**Need:** 写项目文档时表格用得多，但画一张表只能手敲 `|---|---|`。要的是编辑器里的右键菜单：插入表格（能选几行几列）、待办、有序/无序列表，以及把当前行调成某一级标题。参考对象是 Typora 的右键菜单。

**Scope:** 菜单挂在正文上，条目跟光标所在的块走（在表格里给表格相关的操作，在列表里给列表的）。插入表格要能继续填格子，不是只塞进一行语法。不新增常驻工具栏。

**Status:** Candidate, not scheduled.

### 公众号排版模式（WeChat article formatting）

**Source:** User request (2026-10-06).

**Need:** 稿子写完要贴进公众号，但现在复制出去的是给网页看的 HTML：粘进公众号编辑器之后背景被抹掉、宽度撑爆、代码块散架。要的是一个**模式**——点进去之后，复制拿到的就是微信公众号编辑器吃得下的那种 HTML。用户对要求的原话是「不支持背景，宽度也有要求，反正有一堆要求」，这一堆要求就是下面这些。

**Constraints（公众号编辑器的硬规矩，写下来免得重新踩）:**

- 只吃**行内样式**：`<style>`、`class`、`id` 会被丢掉。输出必须把每条样式内联到元素上，不能依赖主题 CSS，也不能带任何 `cm-` 之类的编辑器类名。
- 不支持页面背景、阴影、固定定位、动画。输出是一张白底、系统字体族、行高固定的「公众号纸张」，主题里的这些效果在这个模式下要关掉。
- 宽度按手机算（375–414 逻辑像素）。图片 `max-width: 100%`，而且必须先变成公众号能自己搬走的形态：本地文件路径在公众号里打不开，需要 URL 或 data URL。**这是第一个要先拍板的事。**
- 代码块在公众号里不能横向滚动。需要等宽内联样式加换行策略，长行怎么处理要定。
- 公式、Mermaid、图片这些「不是文字」的东西公众号不渲染，只能先转成图片。图片导出那条链路已经有渲染器（`src/main/image-export.ts`、`mermaid-export.ts`），可以直接复用。
- 正文里的外链在公众号不跳转（只能走「阅读原文」或白名单）。保留成纯文本、还是加一句提示，**这是第二个要先拍板的事。**
- 脚注、锚点跳转同样不生效，只能落在末尾当列表。

**Architecture note:** 现有的富文本复制（`writeRichCopy()`）已经能产出语义 HTML，所以这个模式的本质是「同一套渲染 + 一份公众号专用的输出样式」，不是第二个渲染器。按「如非必要，勿增实体」，入口落在菜单里，不新增常驻工具栏。

**Status:** Candidate, not scheduled. 参考实现是现成的（mdnice / markdown-nice 那一路：Markdown → 行内样式 HTML）。按项目里「参考老前辈的决策」的原则，先研究它们的样式表怎么定，再决定我们的做法，不自己发明一套。

### Selectable text inside a rendered block (#141, #153)

**Source:** [#141](https://github.com/marswaveai/ColaMD/issues/141), [#153](https://github.com/marswaveai/ColaMD/issues/153)

A rendered block (table, diagram, image, formula, raw HTML) is a replacement widget, so its own text never enters the selection model: dragging across a rendered table selects nothing, and the same holds for a diagram's labels.

2026-10-15 changed what a click does (#153): block widgets reveal their Markdown while the caret is inside, and clicking a table cell lands the caret in that cell of the source (`isBlockActive` in `live-preview.ts`, `tableCellAnchor` in `editor.ts`). The reported problem, that typing after clicking a table destroyed it, is gone with that.

Still open: editing and selecting text inside the rendered block itself, without stepping into the source. The document is text and rendering is a layer of decoration over it (`docs/editor-architecture.md`), so that is a structural change rather than a styling fix: the rendered table would have to stay real text, with the pipes hidden and the cells padded so the columns line up. Undecided.

### XDG data directories on Linux (#142)

**Source:** [#142](https://github.com/marswaveai/ColaMD/issues/142)

Three paths are hardcoded under the home directory on all three platforms: `~/.colamd/themes`, `~/.colamd/recovered` and `~/.colamd/recent.json` (`src/main/index.ts`). Everything Electron manages already follows the platform convention: window state, language, the update flag and the renderer error log live in `userData`, which on Linux is `$XDG_CONFIG_HOME/colamd`. Moving the three to `$XDG_CONFIG_HOME` and `$XDG_DATA_HOME` means deciding what macOS and Windows do in the same breath, plus a migration for data already written. Reported as a standards issue rather than a breakage. Undecided.

### One row title bar with tabs

**Source:** [#90](https://github.com/marswaveai/ColaMD/issues/90)

Following the tab strip, the title bar and the strip cost two rows of vertical space. Chrome collapses them into one. ColaMD's title bar also carries a centred filename and three buttons on the right, so the merge needs a decision about where those go before it is a visual change.

### Tab reordering by drag

**Source:** [#59](https://github.com/marswaveai/ColaMD/issues/59)

Tabs can be opened and closed but not reordered. Not decided. Drag interactions have been declined elsewhere in the product (panel resize was replaced by fixed rules plus a narrow hot zone), so this needs the same question asked: does the value justify a drag affordance that appears nowhere else.

### Renderer costs found while measuring startup (#100)

**Source:** [#100](https://github.com/marswaveai/ColaMD/issues/100)

Measured, not guessed, and cheap enough to be worth listing:

- Word count runs three full-document regex passes about 200ms after typing stops, although the number is only shown on hover. Compute on demand or maintain incrementally.
- KaTeX sits on the startup path: 473KB is parsed even for a document with no math. Lazy-load it the way the diagram engine already is.
- `releaseMermaidRenderer()` destroys the sandbox iframe on every file open, so a document with diagrams rebuilds and recompiles them each time. Being checked together with [#94](https://github.com/marswaveai/ColaMD/issues/94).
- Windows-only compositing costs (`backdrop-filter`, several `box-shadow`) on integrated graphics, and documents between the source-mode threshold and "large". Measure before touching.

### Portable build (zip distribution)

**Sources:** [#63](https://github.com/marswaveai/ColaMD/issues/63), user feedback again on 2026-09-13

Publish the existing mac zip artifact as a visible download alongside the dmg so the app can run unzipped without installation. The mac side is already published.

**Decision (2026-09-13):** ship the `zip` target on Windows. A folder you unzip and run beats a self-extracting exe for an editor that has to feel immediate on launch, and someone will package it anyway if we do not. Settings stay in `%APPDATA%` like the installed build, so the green build leaves that folder behind; revisit if users ask for a fully self-contained folder.

Windows is the open half, and a Windows user asked again. Two shapes, and they are not equivalent:

- `zip` target: the unpacked app in an archive. Unzip anywhere and run, nothing touches the registry, "uninstall" is deleting the folder, and startup is unchanged. This is the classic green build.
- `portable` target: one self-extracting exe. Friendlier to hand around, but it unpacks to a temp folder on every launch, which costs startup time, and antivirus heuristics are less friendly to it.

Both lose what the installer provides: `.md` file association, a Start Menu entry, and automatic updates. A green build needs its own update path (tell the user a new version exists and send them to the download page). Settings location also needs a decision: keep them in `%APPDATA%` like the installed build, or keep them next to the executable for a fully self-contained folder.

### Slow second-file open

**Sources:** [#63](https://github.com/marswaveai/ColaMD/issues/63)

Bug report: opening the first .md is fast, but opening another file while one is already open stalls for a long time. Profile the second-open path (window reuse, watcher re-establish, editor re-init) before optimizing; measure first per the Windows startup performance precedent.


### Merge documents from different directories into one tab group

**Sources:** [#59](https://github.com/marswaveai/ColaMD/issues/59)

**Status:** partially addressed on `main` (#99): files arriving from the OS (double-click, second launch) now open as tabs of the existing window, and ⌘O / recent files open as tabs too. What remains is the in-app path: the file panel still browses only the active document's directory, so collecting documents from several folders into one window needs a panel-level decision (recents view, pinned folders, or a full picker). Not scheduled.



### Document version history (bounded snapshots)

**Sources:** [#115](https://github.com/marswaveai/ColaMD/issues/115)

**Status:** Candidate, the wider version of what shipped. A snapshot schedule, a retention policy and a list with diffs to restore from is a subsystem: it needs a place to live, a story for how long copies survive, and a view to pick from. What shipped instead is the safety net for the one irreversible path (a copy of the version being discarded, written next to the other app data). Revisit if the copies prove hard to find, or if a second irreversible path appears.

### Plugin ecosystem

**Raised:** 2026-09-11, by the maintainer.

Let people write their own plugins, so ColaMD grows through an ecosystem instead of shipping every capability itself. Mermaid is the first candidate to be extracted into a plugin, which would prove the API and keep the core small.

Requests already queued for this direction: image hosting such as PicGo ([#79](https://github.com/marswaveai/ColaMD/issues/79)), which is exactly the kind of integration that should not be built in.

Open questions before any implementation: what a plugin may touch (editor commands, menus, export pipeline, file I/O), how plugins are installed and updated, the security and permission model (plugins run in the renderer, so sandboxing matters), and how to keep a default install zero-configuration.

### Knap interop (data to Markdown templates)

**Raised:** 2026-09-11, after Obsidian's author released [Knap](https://github.com/obsidianmd/knap) (MIT, `obsidianmd/knap`), a template language that turns data into Markdown, shared by Obsidian Web Clipper and Importer.

ColaMD's thesis is Markdown as a database: fixed fields in `.md`, many views on top. Knap is the mirror step, data into Markdown, so it is closer to an ingestion standard than a competitor. Two shapes worth considering, neither committed:

- Point users at Knap instead of inventing a template language: `npx knap render template.md --data article.json --output note.md` writes a file that ColaMD already hot-reloads, which makes ColaMD the live view for generated Markdown.
- Later, treat Knap as the structured-input path for the database workflow (fields in, Markdown out) and keep HTML templates as the view layer.

Interop is cheap because Knap is an AST interpreter with no `eval` and ships a CLI; reimplementing a templating language would not be.

The maintainer also raised the mirror idea on 2026-09-11: ColaMD itself could ship as a plugin for another host, so the product is both a host for templates and guests in other ecosystems. Tracked here as direction only, with no scope decided.


### Shortcut customization (keybinding preferences)

**Source:** User request (2026-09-13), raised while reviewing the formatting shortcuts.

**Need:** Let users remap or disable shortcuts, starting with the format shortcuts.

**Scope:** This is a preferences subsystem, not a toggle: storage, conflict detection against existing accelerators, re-registration, and a settings dialog in the pattern of the editor-font dialog (the only preference UI in the app). macOS users can already remap any menu accelerator in System Settings → Keyboard → App Shortcuts without code; Windows and Linux have no such mechanism, which is where the real gap sits.

**Status:** Candidate. Explicitly out of #58's first version per its scope note. Revisit when the shortcut surface grows or Windows/Linux users ask.

### Import local images

**Source:** [#21](https://github.com/marswaveai/ColaMD/issues/21)

**Need:** Insert local images into Markdown without compromising editor stability or document content.

**Status:** Deferred. The initial menu, paste, and drag-and-drop implementation was removed before `v1.9.0` after it proved unreliable.

**Scope constraint (2026-09-11):** two complete image pipelines were declined this day (see Declined → Rich image pipelines). If this is ever restarted it must stay minimal: zero configuration by default, images written next to the document as relative references, no new menu, settings panel, floating toolbar, or other persistent UI.

### Publish ColaMD for iOS

**Source:** User request

**Need:** Publish the iOS app under the unified `ColaMD` product name so anyone can install it from the App Store.

**Scope:** Publish the main ColaMD app first: create the App Store Connect record, configure Release distribution signing, upload an archive, run internal and external TestFlight verification, prepare screenshots and store metadata, complete privacy and export-compliance declarations, submit App Review, and verify public installation plus `.md` / `.txt` opening after release. Defer the Share Extension until it has a clear user need; it is an optional later update, not a prerequisite for the first release.

**Signing note:** Development signing is only for registered test devices. App Store distribution signing is a separate profile that Xcode can create and manage automatically from the company Apple Developer Program account. No manual profile editing is planned.

**Status:** Deferred. First release scope is the main app only; Share Extension remains optional.

### Merge Windows menu bar into title bar

**Source:** [#46](https://github.com/marswaveai/ColaMD/issues/46)

**Need:** On Windows, put menu items on the same row as the document title and window controls (like VS Code), reclaiming one row of vertical space.

**Why it fits:** Reduces top chrome on Windows where the separate native menu bar wastes height.

**Constraints:** Keep native minimize/maximize/close behavior, keyboard access to menus, existing shortcuts, and window dragging. Only affects Windows; macOS already integrates menus natively.

### AI-assisted features (scope undecided)

**Raised:** 2026-09-11, by the maintainer, without a chosen scope (translation mentioned as one example).

No decision yet on which AI capabilities belong in the editor, and therefore no commitment. The earlier notes on built-in translation still describe the cost of getting this wrong (provider, configuration, privacy, product scope). Any concrete proposal should start from a narrow, zero-configuration shape that does not add persistent UI, and be reviewed against the same principles as everything else.

**Need:** fenced code blocks currently render as plain monospace. Highlight common languages with a lightweight highlighter that stays out of the startup bundle, loaded lazily the way Mermaid is, so a document with no code still costs nothing.

### Code block syntax highlighting

**Sources:** [#54](https://github.com/marswaveai/ColaMD/issues/54)

Fenced code blocks currently render as plain styled text with a copy button, without language-aware colouring. Adding it means shipping a highlighter and deciding which languages to support, so it stays tracked rather than committed. The issue remains open.


## Declined

### Official Homebrew tap

**Source:** [#140](https://github.com/marswaveai/ColaMD/issues/140)

Declined (2026-10-08). A tap is a second distribution channel that has to be kept in step with every release, with its own failure modes, and macOS already has a signed and notarized dmg plus a zip that updates itself. Keeping a personal cask is fine and does not need us: the artifact name is fixed (`ColaMD-<version>-<arch>.dmg`), the app is `ColaMD.app`, and the GitHub API publishes a `sha256` digest per asset. The details are in the issue.

### Theme following the system appearance

**Source:** [#113](https://github.com/marswaveai/ColaMD/issues/113), [PR #116](https://github.com/marswaveai/ColaMD/pull/116)

Declined (2026-09-21). Two reasons, both visible in the proposed PR. It is a default behaviour change with no switch, so a reader who picked a theme would have it overridden by the OS, and the automatic switch writes its choice into the saved theme, so a chosen theme is lost and does not come back. The payoff is small: the theme menu is one click away, and it is the reader who knows whether a document wants light or dark paper. Recorded here so the same request does not have to be re-argued from scratch.

### Cross-directory file tree in the panel

**Source:** [#96](https://github.com/marswaveai/ColaMD/issues/96)

Declined (2026-09-15), after re-examining it rather than on first instinct. An expanding tree would bring expansion state, cached directory reads, and level navigation into a panel whose single job is the current document's folder, and the edge cases are exactly where such a tree gets expensive (deep paths in a 220px panel, hover and renaming per level, right-click menus at every depth). The user-facing answer is that a hierarchy is not being introduced for now. Tabs already hold documents from any path in one window, so cross-folder work has an answer that costs no new structure.


### System WebView shell (Tauri) migration

**Declined (2026-09-13).** On macOS a system-WebView shell would collapse the download from 82 MB to roughly Typora's 14 MB, because the OS supplies the browser. It does not pay off anywhere else: Typora's own Windows installer is 86 to 108 MB for the same reason ours is 115 MB, there is no dependable system WebView on Windows, and WebKitGTK on Linux carries real distro and rendering risk. A main-process rewrite for one of three platforms is not worth it. Revisit only if ColaMD ever becomes macOS-only.


### Built-in translation

Translation introduces provider, configuration, privacy, and product-scope complexity outside ColaMD's focused Markdown editing role.

### Resizable file panel

Implemented in the `2.0.2` candidate: the file panel width can be adjusted and is retained locally.

### Rich image pipelines

**Sources:** [#73](https://github.com/marswaveai/ColaMD/pull/73), [#74](https://github.com/marswaveai/ColaMD/pull/74)

Two full image workflows were declined: a configurable import pipeline (Image menu, seven folder choices, copy/reference/embed modes) and a paste pipeline with a Feishu-style floating toolbar, lightbox, and base64 migration. Both add persistent UI, settings, or image-management subsystems, and the product keeps the interface to title bar, editor, and file panel，one setting screen is already too much, and a default that needs configuring is the wrong default.

### Heuristic agent activity indicator

The status dot driven by file-watcher timing was removed on 2026-09-11. It could not distinguish an agent from any other external write (a checkout, a sync tool, another editor), so its "Agent is editing" label was a guess; and it duplicated the signal the hot reload already gives, since the document visibly updates. A real agent indicator would require an actual session handshake，an agent runtime telling the app which document it is editing，and is a separate feature, not a watcher heuristic.

### Ultrawide paged reading layouts

**Source:** [#67](https://github.com/marswaveai/ColaMD/pull/67)

Two- and three-page reading layouts for ultrawide displays were declined. ColaMD is an editor, not a paginated reader; the feature costs ~480 lines of pagination logic, hijacks wheel/trackpad/page keys, and sits on the known-fragile CSS multicol + contenteditable ground (IME, cross-column selection, position loss after external reload) for a single edge-case scenario.

### Temporary same-directory document switcher

**Superseded — do not build.** This was the 2026-09-01 direction for the same need as tabs ([#59](https://github.com/marswaveai/ColaMD/issues/59)): a quiet strip below the title bar holding up to three same-directory documents. The tab strip shipped in `v2.1.0` covers that need with an explicit model instead (open a tab when you want one, the file panel keeps replacing the current document), so the switcher is closed and the prototype in `temporary-document-switcher-prototype.html` is history rather than a plan.
