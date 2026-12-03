# 从桌面端到网页版：开发流程

**目标**：以明应开物桌面客户端为底层，改造成网页版。编辑器逻辑直接复用，只改前端外壳；数据存储从本地 PC 迁到服务器。

**本文档是流程，不是设计**。它回答的是「按什么顺序做、每一步产出什么、怎么判断做对了」，具体的技术方案在每个阶段的产出文档里定。

---

## 实施进展（2026-10）

**Phase 0 / 1 / 2 已完成并通过验收。** Phase 3（导出）及之后未开始。

| 阶段 | 状态 | 关键产出 |
| --- | --- | --- |
| Phase 0 契约先行 | ✅ | `src/shared/types.ts`、`src/shared/protocol.ts` |
| Phase 1 服务端 | ✅ | `src/server/`（db/auth/users/documents/ws/app/index），43/43 验收脚本通过 |
| Phase 2 前端外壳 | ✅ | `src/webapp/`，浏览器实测通过（见下） |
| 文件管理第一批 | ✅ | 树形面板、右键菜单、搜索、多选批量删、拖拽移动，零 schema 改动 |
| 文件管理第三批前半 | ✅ | 新建文档（行内输入框，支持 `目录/文件.md`）、目录新建/重命名/删除，零 schema 改动 |
| 文件管理第三批 · 交互调整 | ✅ | 新建入口改成「+」按钮弹菜单（新建文件/新建文件夹），输入框挪到搜索框上面 |
| 文件管理第二批 | ✅ | 回收站：列表、恢复、彻底删除，侧栏第三个 tab，零 schema 改动；服务端回归 67/67 |
| 产品名改为「明应开物」 | ✅ | 用户可见文案全量替换；`appId`/npm 包名/`~/.colamd` 数据目录等技术标识符不动 |
| 界面简化（2026-10-28） | ✅ | 去掉面板「+」新建按钮、去掉登录时自动创建的欢迎文档 |
| 多格式与上传（2026-10-28） | ✅ | JSON/HTML 等 20 种格式源码模式编辑、文件上传（撞名不覆盖），零 schema 改动 |

**与计划的偏差（决策留痕）**：

1. **网页版目录是 `src/webapp/`，不是 `src/web/`**。`src/web/` 是已发布到 gh-pages `/try/` 的主题体验页，动了会破坏线上首页内嵌。新建 `src/webapp/` 放完整应用。
2. **数据库开发用 PGlite**（WASM 版 Postgres，进程内跑真 Postgres），部署换托管 PG。SQL 一份不改。原计划写「PostgreSQL 连接池 + 迁移脚本」，迁移脚本内嵌为 `db.ts` 里的 `SCHEMA` 常量，首次启动自动建表。
3. **多租户隔离没上 RLS**，改用服务端每条 SQL 显式带 `owner_id` 过滤。跨用户访问一律返回 404（不返回 403，避免泄露「文档存在」）。
4. **`DocumentStore` 接口放在 `src/webapp/store.ts`**，`RemoteDocumentStore` 实现里把 409 转成 `SaveResult.conflict` 而非抛异常。
5. **大纲抽取到 `src/renderer/editor/outline.ts`**，桌面端与网页版共用。
6. **服务端新增 `/api/documents/by-path?path=` 接口**，文件面板按路径找文档不用列全部再逐个比对。

**Phase 2 浏览器实测结果**（全部通过）：

| 检查 | 结果 |
| --- | --- |
| 注册 / 登录 | ✅ 自动创建欢迎文档，WS「已连接」 |
| 自动保存 | ✅ 停止输入 1 秒后 PUT 落库 |
| 保存不丢字（回声） | ✅ 保存后继续打字，内容未被重置 |
| 字节保真 | ✅ 服务端落库内容与编辑器原文一致（含 CRLF、emoji） |
| 实时推送 | ✅ 另一设备改文档，1 秒内刷新 |
| 冲突弹窗 | ✅ 本地脏时收到外部改动 → 弹窗；「保留我这边的」以服务器版本为基准重提交成功 |
| 文件面板 | ✅ 目录树、切换文档 |
| 大纲 | ✅ 无标题时提示「这篇文档还没有标题」 |
| 查找替换 | ✅ 命中计数 1/1 |
| 主题切换 | ✅ elegant → notion 等 12 套 |
| 字数统计 | ✅ 35 字 · 26 词 · 3 段 |

**修复的真实 bug**（实测中发现）：

1. **WS 重连用过期 token 永远连不上**：`RealtimeClient.connect(token)` 用启动时的静态 token，access token 15 分钟过期后重连必败。改为 `connect(getToken: () => Promise<string|null>)`，每次连接/重连都调 `api.getAccessToken()`（内部走 `/api/me` 探活，401 自动续期）。
2. **冲突弹窗的「我的内容」快照冻结**：`raiseConflict` 在弹窗弹出瞬间快照 `mine = getMarkdown()`，弹窗期间用户继续打的字会丢失（点「保留我这边的」存的是旧快照）。改为点击按钮时从编辑器实时读取 `mine`（`resolveMine`），冲突标签仍在前台就读当前内容，否则用快照兜底。

---

## 文件管理第一批（2026-10-27）

**范围**：树形面板、右键菜单（重命名/删除/复制路径/新标签打开）、文件搜索、多选+批量删除、拖文件进文件夹。**零 schema 改动**——服务端已有 `GET /api/documents/all`、`POST /api/documents/:id/rename`、`DELETE /api/documents/:id`，全部够用。

**新增文件**：`src/webapp/file-panel.ts`（面板模块，独立于 `main.ts`）。

### 设计取舍

1. **「路径 → id」用 `GET /api/documents/all` 一份数据两处用**。文件搜索要用全部文档的路径；重命名、删除的接口要 id，而面板手里只有路径。这份列表同时当路径→id 的映射表，不额外加接口。
2. **目录不是实体，是从路径前缀推出来的**（服务端 `listDirectory` 的既有模型）。所以面板的目录是懒加载的树：展开哪一级拉哪一级，拖文件进目录 = 改路径前缀，不需要 `folders` 表。
3. **移动和重命名分成两件事**：右键「重命名」只改文件名（行内输入框），拖拽才改目录。这样两个动作的意图不会混。
4. **重命名用行内输入框，不用 `window.prompt`**。prompt 是阻塞式原生弹窗，样式不受控；Electron 更是直接不支持（已移除），将来做桌面端会踩坑。

### 浏览器实测结果

| 检查 | 结果 |
| --- | --- |
| 树形面板 | ✅ 根级 4 行；`笔记` 展开出子级；三级嵌套缩进 32px |
| 当前文档高亮 | ✅ `active` 类正确 |
| 文件搜索 | ✅ 输入关键词只剩匹配项，标签带所在目录 |
| 右键菜单 | ✅ 5 项齐全，定位准确，右键自动选中该行 |
| 重命名 | ✅ 服务端路径已变（`笔记/待办.md` → `笔记/待办清单.md`） |
| 重命名 · Esc 取消 | ✅ 输入框消失，路径不变 |
| 重命名 · 省略扩展名 | ✅ 自动补 `.md` |
| 重命名 · 非 Markdown 扩展名 | ✅ 弹提示，输入框保留让用户改 |
| 重命名 · 回车提交 | ✅ 输入框消失，路径已变 |
| 重命名 · 点别处提交 | ✅ 输入框消失且路径已变，同时标签切到被点的那个文件（两者不打架） |
| 多选 | ✅ Ctrl 点加选、Shift 点连选、普通点清空 |
| 批量删除 | ✅ 菜单变「删除选中的 N 个文件」，一次确认，服务端两条都删掉 |
| 拖拽移动 | ✅ `读后感.md` 拖进 `项目/` → 路径变 `项目/读后感.md` |
| 删除前先存 | ✅ 请求顺序 PUT → DELETE，未落库的改动不丢 |
| 存失败则不删 | ✅ 模拟 409 → 弹冲突框，DELETE 没发出去，文档还在 |
| 服务端回归 | ✅ `verify-server.mjs` 43/43 |

### 本轮修掉的 bug

1. **文件面板在网页版默认不显示**：`app.css` 注释写着「面板在网页版默认是打开的」，但 `setupPanel()` 从没调用过显示逻辑。改为默认 `setShown(true)`——这台机器上文件面板是唯一的导航，藏在按钮后面等于让用户先猜一次。
2. **删标签页时焦点判断引用错位**：`handleExternalDelete` 里 `tabs.splice(index, 1)` 之后再判断 `activeTabId === tabs[index]?.id`，此时 `tabs[index]` 已经是**下一个**标签了。改为先取 `removed` 再比较，并抽出统一的 `closeTab()`。
3. **切标签后编辑器内容不更新**：`activateTab()` 开头有「已经是当前标签就返回」的短路。`closeTab()` 里先把 `activeTabId` 置空再调 `activateTab(next.id)`。
4. **删文档会丢未保存的改动**：面板直接调 `store.remove()`，没先存盘。新增 `flushTab(docId)`，删前先存；存失败（冲突）则不删。
5. **「文档已被删除」提示对本机删除也弹**：新增 `localDeletes` 集合记录本机删的 id，`handleExternalDelete` 里消费掉。
6. **拖拽根本不触发**：`dragstart` 只在元素自带 `draggable` 属性时才触发，之前的按钮没设。已在渲染文件行时设上。

### 重命名的提交时机（本轮最难的一处）

「点另一个文件 → 改名提交」这条路径一开始怎么都不通：服务端路径没变，输入框还在，但标签已经切到新文档了。查下来是三件事叠在一起。

**现象一：`blur` 靠不住。** 原先靠输入框失焦提交。实测点另一个文件时，浏览器只派发了 `mousedown`，**既没有 `blur` 也没有 `pointerdown`**——焦点根本没从输入框移走，失焦提交永远不触发。改成在 `mousedown` 就提交：`mousedown` 一定先于 `click`，来得及在重画之前把改名发出去。`blur` 只保留作键盘 Tab 走开时的兜底。

**现象二：重画会吃掉用户正在点的东西。** 面板重画用 `innerHTML = ''` 重建整列，元素节点整个换掉。点另一个文件时，`mousedown`（提交改名 → 触发 refresh → 重画）→ `mouseup` → `click` 这条链上，如果重画发生在 `click` 之前，click 的目标就没了，用户点的文件根本不会打开。

三道护栏：

- **重命名进行中不重画**：`render()` 撞到 `renamingPath` 就只置 `paintPending`，等改名结束再补。
- **鼠标按着 / 已松开但 click 未到时不重画**：`pointerDown` 与 `awaitingClick` 两个状态把 `mousedown` 到 `click` 之间整段护住，`click` 落地才补画（另有 300ms 兜底，防止按下后拖走时卡住）。
- **click 目标丢失时能还原**：`mousedown` 时记下按的是哪一行，click 时目标节点若已脱离文档，就用这份记录还原路径。

**顺带修的两处隐患**：`pointerDown` 若因 `mouseup` 丢失而一直为真，面板会再也不重画（加了 2s 兜底定时器 + 拖拽结束 `dragend` 解锁）；输入框被移除后 `blur` 可能补发一次提交（`renameFinished` 标记挡住）。

### 后续批次（尚未开始）

- ~~**第二批 · 回收站**~~ → 已完成，见下节。
- **第三批 · 空文件夹与目录级操作**：需要 `folders` 表，才能有「空文件夹」这个概念（现在目录是从路径推出来的，不能为空）。目录级新建/删除/重命名/移动跟 `folders` 表一起落地，避免写两遍。

---

## 文件管理第二批（2026-10-28）：回收站

**范围**：软删除已有（`documents.deleted_at` 一直在用），补的是「删了之后还能找回来」这后半段——回收站列表、恢复、彻底删除。**零 schema 改动**。

**新增文件**：`src/webapp/trash-panel.ts`（回收站面板）、`src/webapp/context-menu.ts`（共享右键菜单）。

### 设计取舍

1. **回收站是侧栏的第三个 tab，不是一个弹窗**。它跟「文件」「大纲」是同一层级的浏览视图，位置固定，用户知道东西在哪儿。侧栏 tab 从两个变成三个（`grid-template-columns` 从 `1fr 1fr` 改成 `1fr 1fr 1fr`）。
2. **列表只给摘要不给正文**。回收站是个列表，不是编辑器。`GET /api/documents/trash` 返回 `id / path / title / deletedAt`，不带 `content`——十几条废稿的正文拉下来没什么用。
3. **左键 = 恢复，右键 = 菜单**。跟文件面板的心智一致：文件面板里左键是「打开」，这里左键是「恢复」（都是这条目最常用的动作）；右键出次要动作（恢复 / 彻底删除）。
4. **彻底删除要二次确认**。这是唯一不可逆的操作，且回收站的存在意义就是「后悔一下」。`window.confirm` 够用——这一步值得用原生弹窗，它的「不可撤销」暗示比任何自制弹窗都强。
5. **恢复时路径冲突由服务端判，返回 409**。原路径上已经有活文档时，恢复没有「合并」语义，只能失败。前端把 409 的错误原样用 toast 弹出来（「同一路径已有文档」），不做本地预判——本地判断和服务端判断会漂移。
6. **右键菜单抽成共享单例**（`context-menu.ts`）。这是本轮最大的结构性改动，原因见「本轮踩到的坑」第 2 条：文件面板和回收站面板共用同一个 `#context-menu` 容器，「点菜单外面关掉菜单」只能有一份实现。

### 服务端接口

| 接口 | 作用 | 注意 |
| --- | --- | --- |
| `GET /api/documents/trash` | 回收站列表（摘要） | **必须注册在 `GET /api/documents/:id` 之前** |
| `POST /api/documents/:id/restore` | 恢复 | 原路径被占返回 409 |
| `DELETE /api/documents/:id/permanent` | 彻底删除 | 不可逆，版本历史靠外键级联清掉 |

数据层四个方法（`src/server/documents.ts`）：`listTrash` / `readTrashed` / `restore` / `purge`。`readTrashed` 的条件与 `read` 正好相反——一个看 `deleted_at IS NULL`，一个看 `deleted_at IS NOT NULL`。

### 浏览器实测结果

| 功能 | 结果 |
| --- | --- |
| 侧栏出现「文件｜大纲｜回收站」三个 tab | ✅ 回收站是独立视图，不是弹窗 |
| 回收站条目显示「图标 + 文件名 + 所在目录 + 多久前删的」 | ✅ 根目录条目不显示目录（显示了是噪声） |
| 删除时间用人话 | ✅ 「刚刚 / 39 分钟前 / 1 小时前」 |
| 左键点条目 = 恢复 | ✅ 回收站 12→11，文件树重新出现该文档（含目录节点） |
| 右键菜单两项 | ✅ 「恢复「甲.md」」「彻底删除」 |
| 「彻底删除」二次确认 | ✅ confirm 弹窗，确认后条目消失（11→10） |
| 恢复后文件面板自动重画 | ✅ 不用手动刷新 |
| 路径冲突 409 | ✅ toast 弹「同一路径已有文档」，条目留在回收站里 |
| 切到回收站时搜索框与「+」隐藏 | ✅ 回收站里没有「新建」和「搜索文件」的意思 |
| 空回收站 | ✅ 显示「回收站是空的」 |
| 服务端回归 | ✅ `verify-server.mjs` 67/67（新增 24 项回收站验收） |

**类型检查 `npm run check:webapp` / `npm run check:server` 通过，构建通过。**

### 本轮踩到的坑

1. **回收站列表永远 404**。`GET /api/documents/trash` 原本注册在 `GET /api/documents/:id` **之后**，Express 按注册顺序匹配，`"trash"` 被当成文档 id 去查 → 404「文档不存在」。**Express 里字面量路径必须注册在参数路径之前**。把 trash 路由上移后，67 项全过（之前 62/67）。

2. **两个面板互相关掉对方的菜单**。文件面板和回收站面板各自在 `document` 上注册了一个「点菜单外面关掉菜单」的 click 监听器，操作的是**同一个** `#context-menu` 容器。菜单被 A 打开后，A 靠 `menuJustOpened` 标志位正确跳过了自己那次点击，但 B 的监听器不知道这个标志，直接把菜单关了——菜单开出来又立刻消失，看起来像坏了。**抽出共享模块 `context-menu.ts`，用单例保证这份实现只有一份。**

3. **标志位换成了事件对象身份判断**。共享菜单里「打开它的那次 click 顺手把菜单关了」这个问题，用 `this.opener === event` 判断：document 上收到的如果是同一个事件对象，说明它就是打开菜单的那次，直接跳过。同一次 click 只会冒泡一次，不会误伤下一次点击。比时间戳和布尔标志都准。

4. **`hidden` 属性被 CSS 盖过**（延续第三批的坑）。`#trash-list` 有 `display: flex`，优先级高于 UA 的 `[hidden] { display: none }`，补一条 `#trash-list[hidden] { display: none; }`。

### 遗留与后续

- **回收站没有「清空」按钮**。逐条删是当前唯一路径。
- **回收站条目不能预览/打开**。想做「删除前看一眼」得加接口，暂缓。
- **第三批后半 · 真正的空文件夹**：`folders` 表，把目录变成实体。改完之后目录操作要走表，不再靠路径推导；「新建文件夹」也不用再塞占位文档了。

---

## 文件管理第三批前半（2026-10-28）：新建文档与目录操作

**范围**：把「新建文档」从 `window.prompt` 改成行内输入框；目录右键菜单（在此文件夹中新建 / 重命名文件夹 / 复制路径 / 删除文件夹）。**零 schema 改动**。

> **2026-10-28 追加**：新建入口改成了「+」按钮弹菜单（新建文件 / 新建文件夹），输入框从文件列表顶部挪到了**搜索框上面**的独立一行。下文「新建文档」一词均指这套新交互。

### 为什么目录操作不需要 `folders` 表

这个模型里**目录不是实体，是从文档路径的前缀推导出来的**（`documents.listDirectory` 用 `Map<string, TreeNode>` 推）。推论有三条：

- 「新建文件夹」= 建一个带目录前缀的文档。`项目笔记/第一篇.md` 一建出来，`项目笔记` 这个目录节点就自动出现了。
- 「重命名文件夹」= 把该目录下所有文档的路径前缀换掉。目录自己会跟着变——前缀变了，推出来的名字就变了。
- 「删除文件夹」= 把该目录下所有文档都删掉。没有文档就没有那个前缀，目录自己就消失了。

所以目录的三个操作都能用现有的单文档接口组合出来，**不需要改服务端一行代码**。

**唯一的例外是空文件夹**：没有文档就没有前缀，推不出空目录。要支持它就得把目录变成实体（`folders` 表），那会连带影响 `listDirectory` 的推导逻辑、拖拽落点判断、删除语义——是一整套改动，留给后面的批次。

### 交互设计（2026-10-28 定稿）

**「+」按钮的位置**：文件面板头部，`文件 | 大纲` 那一行的右侧。

**为什么放这儿**：新建是文件面板的事，放在面板自己的头部，用户的眼睛不用在工具栏和侧栏之间来回找。工具栏那个按钮也保留，两处入口共用同一套菜单，行为一致。

**点击「+」弹出菜单**：`新建文件` / `新建文件夹` 两项。菜单是 `position: fixed` 浮层，锚在按钮下方，**压在面板内容上面**，不挤走底下的东西。

**输入框的位置**：菜单选项确定后，输入框出现在**头部 tab 行下面、搜索框上面**的独立一行（`#file-new-row`）。

> 这个位置是用户明确要求的：「弹出的窗口不要在搜索框的下面」。理由也站得住：新建是「往列表里加东西」，输入框紧挨着列表顶上比塞在搜索框下面更顺手——搜索框是「找东西」的地方，新建的输入框塞在它下面会让人以为是在搜什么。

**搜索框位置不动**：它始终在原来那一行，新建输入框是插在它上面的一行，两者不重叠。

### 设计取舍

1. **新建文档不再用 `window.prompt`**。它是阻塞式原生弹窗，样式不受控，在 Electron 里更是直接不支持（Electron 移除了 `prompt`）。改成行内输入框，跟重命名共用一套交互心智。
2. **输入框接受完整路径**，不只接受文件名。占位符写明「文件名.md，或 目录/文件名.md」。从目录右键菜单进来时预填该目录（占位符变成「项目笔记/文件名.md」），此时只输文件名也会自动补上目录前缀。
3. **目录重命名逐个文档调接口，不发批量请求**。服务端只认单文档改名，逐个调最简单；中途失败时已改掉的那几个是真改掉了，不会出现「一半改一半没改」说不清的中间状态。
4. **批量操作期间攒着面板刷新**（`batch` 包装 + `batchDepth` 计数）。目录重命名 N 个文件 = N 次请求，逐个刷新会把用户正在点的按钮冲掉，还慢。攒到最后刷一次。
5. **目录名不允许带斜杠**。带斜杠等于要挪到别的目录去，那是拖拽的事，不是重命名的事。检查只看**用户输入的那部分**，预填的目录前缀本来就带斜杠，那是合法的。
6. **「新建文件夹」用占位文档撑起目录**。这个模型造不出空目录（没文档就没前缀），所以新建文件夹时建一个 `新文件夹/新建文件夹.md` 占位，目录节点就出现了。要真正的空文件夹就得加 `folders` 表。
7. **切到「大纲」时「+」和搜索框一起藏**。大纲是只读浏览视图，新建文件、搜索文件在那里没有意义。

### 浏览器实测结果

| 功能 | 结果 |
| --- | --- |
| 面板头部有「+」按钮（在 `文件｜大纲` 右侧） | ✅ |
| 点「+」→ 弹菜单 `新建文件` / `新建文件夹` | ✅ 两项齐全 |
| 工具栏那个「+」→ 弹同一个菜单 | ✅ 标签也从「新建文档」改成「新建」 |
| 选「新建文件」→ 输入框出现在**搜索框上面** | ✅ 占位提示「文件名.md，或 目录/文件名.md」，自动聚焦 |
| 选「新建文件夹」→ 输入框出现在**搜索框上面** | ✅ 占位提示「文件夹名」 |
| 新建文件夹「新项目」 | ✅ 服务端建出 `新项目/新建文件夹.md`，面板出现「新项目」目录节点 |
| 目录右键 →「在此文件夹中新建子文件夹」 | ✅ 占位符变成「新项目/文件夹名」，建出 `新项目/子目录2/新建文件夹.md` |
| 目录右键菜单 | ✅ 5 项：在此新建文件 / 在此新建子文件夹 / 重命名文件夹 / 复制路径 / 删除文件夹 |
| 输入 `新项目/子目录/笔记.md` 回车 | ✅ 三级嵌套路径建出，文档自动打开，输入框自动收起 |
| 重命名文件夹 `项目笔记` → `归档` | ✅ 4 个文档（含子目录里的）前缀全部换掉，面板目录节点也跟着变 |
| 删除文件夹 | ✅ 4 个文件全删，目录节点消失 |
| 目录重命名时已打开文档的标签标题 | ✅ 保持不变（文件本身没改名，标题不该变） |
| 新建输入框按 Esc | ✅ 不建文件，输入框收掉 |
| 文件夹名填 `a/b` 回车 | ✅ 拦下并提示，**输入框保留**（值还在，焦点还在）可继续改 |
| 文件名填 `笔记.txt` 回车 | ✅ 拦下并提示，输入框保留 |
| 切到「大纲」模式 | ✅ 「+」和搜索框都隐藏 |

**类型检查 `npm run check:webapp` / `npm run check:server` 通过，构建通过，服务端回归 43/43 通过。**

### 本轮踩到的坑

1. **输入框被重画冲掉**。面板重画用 `innerHTML = ''` 重建整列，新建输入框是就地插在列表里的，重画就没了——用户已经打的字一起丢。**最终解法是把输入框挪出列表**，放进独立的 `#file-new-row`，重画列表根本碰不到它。
2. **`mousedown` 的提交逻辑认错了输入框**。新建、目录重命名、文件重命名共用过 `.file-rename-input` 这个类（共用样式），`mousedown` 那段会认错。加类名区分，并按 `renamingDir` 状态分流。
3. **菜单开出来又被同一次点击关掉**。`document` 上有个「点菜单外面就关菜单」的 click 监听，它在按钮的 click **冒泡到 document 之后**才跑——菜单刚打开就被它关了。面板的「+」靠 `stopPropagation` 躲过去了，但工具栏那个「+」在另一个模块里，躲不掉。改成加一个 `menuJustOpened` 标记：打开它的那次点击不关菜单。
4. **`hidden` 属性被 CSS 盖过**。`#file-new-btn` 有 `display: flex`，优先级高于 `[hidden]` 的 `display: none`，所以切到「大纲」时按钮没藏住。补一条 `#file-new-btn[hidden] { display: none; }`。
5. **文件夹名的斜杠检查放错了位置**。原本在「补目录前缀之后」检查，结果预填的前缀本身就带斜杠，导致在目录里建子文件夹永远失败。改成只检查**用户输入的那部分**，前缀单独拼。

### 后续批次（尚未开始）

- ~~**第二批 · 回收站**~~ → 已完成，见「文件管理第二批」一节。
- **第三批后半 · 真正的空文件夹**：`folders` 表，把目录变成实体。改完之后目录操作要走表，不再靠路径推导；「新建文件夹」也不用再塞占位文档了。

---

## 界面简化与改名（2026-10-28）

三件事一起做：去掉两个多余的东西，把产品名换成「明应开物」。**零 schema 改动，零接口改动。**

### 1. 去掉面板里的「+」新建按钮

面板头部原来有三个 tab 加一颗「+」。「+」弹「新建文件 / 新建文件夹」菜单，点完顶部冒出一行输入框。现在那颗按钮删了，tab 占满整行。

**为什么删**：面板是浏览区，不是动作区。工具栏已经有一颗「+」做同一件事，两处入口指向同一个动作，用户反而要先想「该点哪个」。而新建这件事本身频率不高（一天可能一次），不值得在面板头部常驻一个元素——按 design.md 的「如非必要，勿增实体」，重复的入口就是多余的实体。

**新建能力保留在哪**：
- 工具栏的「+」（桌面端沿用的入口）
- 右键菜单里的「在此文件夹中新建文件 / 新建子文件夹」（目录级操作，含目录前缀）

**连带清掉的死代码**：`context-menu.ts` 的 `onClosed` 回调（原本只为「+」按钮的按下态服务）、`file-panel.ts` 的 `newBtn` 字段与 `showNewMenu` 方法、`app.css` 的 `#file-new-btn` 样式。

### 2. 不再自动创建欢迎文档

以前登录进去如果一份文档都没有，前端会建一份「欢迎.md」。现在不建了：编辑器是空的，显示一行占位提示（「打开左侧的文件，或者新建一份开始写」）。

**为什么删**：欢迎文档是**桌面端**的行为（桌面端永远打开着一个文件，开窗要有东西可看）。网页版不一样：用户的文件列表是他自己的空间，系统替他塞一份东西进去，他还得自己去删。凭空多一份垃圾。

**占位提示怎么做的**：`@codemirror/view` 自带 `placeholder` 扩展，给 `EditorOptions` 加了一个可选的 `placeholder` 字段，桌面端不传就不装这个扩展。它是装饰不是内容：缓冲区里没有它，用户一打字就被顶掉，不违反「用户没改过的字节不许变」（`verify:markdown` 93/93 SAME 验证过）。

**连带的一个坑（数据不可丢）**：编辑器空着的时候用户仍然能打字，但此时没有文档可存——字会显示成「未保存」却哪儿都存不下去，看着像存了其实丢了。所以空编辑器**锁成只读**，开了文档才解锁（`syncEditorEditable()`）。这条按 PRINCIPLES 第 2 条「用户数据不可丢」处理，不能只靠「用户应该不会在空编辑器里打字」。

### 3. 产品名改「明应开物」

**改了**（用户看得见的）：
- 网页版：登录页大标题、浏览器标题栏（含「文档名 · 明应开物」）
- 桌面端：窗口标题、Electron 菜单（关于 / 隐藏 / 退出 / 应用名）、更新提示、docx 导出的 creator、编辑器默认欢迎内容
- 服务端：启动日志
- 官网主题体验页（`src/web/`）：标题、品牌、说明文字、示例文档
- 文档：README（英/中）、AGENT.md、PRINCIPLES.md、design.md、themes/README.md、部署指南、Markdown 速查表（模板）
- 打包：`electron-builder.yml` 的 `productName`、`package.json` 的 `description`

**故意没改**（技术标识符，改了会出事）：

| 东西 | 为什么不动 |
| --- | --- |
| `appId: ai.marswave.colamd` | 改了 macOS 认为是另一个应用：装新版变成两个图标并存，用户还得多下载一份 |
| npm 包名 `colamd` | 改了破坏依赖树与 `node_modules` 解析 |
| 数据目录 `~/.colamd/`、`.colamd-data/` | 改了用户的主题、恢复文件、数据库全找不着了 |
| `localStorage` key（`colamd-web-access` 等） | 改了等于让所有已登录用户被登出 |
| WebSocket 子协议 `colamd` | 改了要服务端同步改，中间会有一段时间连不上 |
| GitHub 仓库地址与 Release 链接 | 仓库还在那儿，链接得指向真的地方 |
| `docs/social/`、`resources/demo/changelog.md` 里的旧名 | 历史发布记录，改了就篡改了历史 |

**产物名的连带影响**：`productName` 改了，打出来的安装包名跟着变（`明应开物-Setup-2.7.9.exe`）。这没问题：`latest.yml` 与 GitHub Release 资产名都用 `${productName}` 模板生成，两边自动对上（electron-builder.yml 里 nsis 那段注释记着这个坑：Windows 的文件名分隔符在两处不一样，模板能避开它）。

### 验证结果

| 检查 | 结果 |
| --- | --- |
| 四份类型检查（main / preload / renderer / web） | ✅ 全通过 |
| `verify:markdown`（字节保真） | ✅ 93/93 SAME，0 DIFF |
| `verify:server`（服务端回归） | ✅ 67/67 |
| `verify:webapp`（网页版界面，新增） | ✅ 20/20 |
| 新账号首次登录不产生文档 | ✅ 浏览器实测：文件列表为空，没有自动打开的文档 |

**新增的验收脚本** `scripts/verify-webapp.mjs`（`npm run verify:webapp`）：起一个 headless Edge，用 CDP 点真按钮、看真结果。它验的是界面行为：面板有没有那颗多余的「+」、新账号会不会被塞一份欢迎文件、空编辑器能不能打字（不能）、新建后正文与库里是不是字节一致、回收站 tab 还在不在。

为什么不装 Playwright：多一个浏览器自动化依赖要背一整套下载与版本匹配，而 CDP 协议本身很简单，起一个 headless 浏览器用 WebSocket 说几句话就够用了。这个仓库的验收脚本一贯不引入重量级依赖。

**这台机器上跑不了的**：`verify:features` / `verify:source-mode` / `verify:themes` / `verify:scroll-render` 都要开 Electron 窗口，这里 `spawn` 直接失败（`Error: spawn UNKNOWN`，连 `electron --version` 都起不来），与环境有关，与本次改动无关。

---

## 多格式与上传（2026-10-28）

用户要能上传和编辑 JSON、HTML 这些非 markdown 的文件。**零 schema 改动**（`documents.path` 本来就存任意路径）。

### 1. 「能不能存」与「怎么显示」是两件事

这是本轮最关键的一个判断，做错了整个功能就废了。

| | markdown | JSON / HTML / 其他 |
| --- | --- | --- |
| 存 | 存字节 | 存字节（一样） |
| 显示 | 所见即所得（live-preview 装饰层把源码画成排版后的样子） | 源码模式（带语法高亮，不套 markdown 装饰层） |

**为什么 JSON / HTML 不能套 markdown 装饰层**——探针实测过，不是猜的：

- 拿 markdown 解析器去解析 JSON，`{"名称": "明应开物"}` 被认成「**段落 + 链接**」。装饰层照着画，JSON 会显示成一段带下划线的文字。
- 拿 markdown 解析器去解析 HTML，整份文件被认成**一个 `HTMLBlock`**（实测 from:0,to:15 / from:16,to:167）。装饰层会把它当一个 widget 整体渲染出来。

第二种情况尤其要命：用户看到的不是自己写的代码，而是**渲染后的网页**。那不叫「编辑 HTML」，那叫「把 HTML 变成一张图」。

所以格式分两类走两条路，`fileKindOf(path)` 一行判完。

### 2. 格式清单放一处

`src/shared/types.ts` 是唯一真相源：服务端、前端、编辑器都从这儿读。

之前服务端（`src/server/documents.ts`）和前端（`src/webapp/file-panel.ts`）**各有一份**扩展名清单。改一处忘另一处，表现是「服务端放行、前端拦下」或者反过来——用户看到的是随机失败。这轮把它们合成一份。

支持 `.md/.markdown/.mdown/.mkd` 加 16 种纯文本类格式（`.json .html .htm .css .js .ts .jsx .tsx .yaml .yml .toml .xml .svg .py .sh .sql`）。

### 3. 编辑器按格式切换（两个 compartment）

CodeMirror 6 的 `Compartment` 用来在运行时换扩展而不重建编辑器。**注意 `Compartment` 是从 `@codemirror/state` 导出的，不是 `@codemirror/view`**——`@codemirror/view` 的类型定义里也重导出了它，所以类型检查过得去，只有运行时才炸（`does not provide an export named 'Compartment'`）。这个坑类型系统帮不了忙。

两个 compartment：
- `languageCompartment` —— 换语言支持。JSON 要用 JSON 的解析器，markdown 的解析器会把 JSON 认成「段落 + 链接」。
- `previewCompartment` —— 换装饰层。只有 markdown 装 live-preview。

`EditorState.create` **不吃 effects**，重配置只能走 `state.update({ effects })`。所以 `setDocument` 的顺序是：先 `EditorState.create` 建新状态（撤销栈随之清空——换文件不能让撤销够到别的文档的内容），再 `created.update({ effects })` 应用重配置，最后 `view.setState(next)`。

### 4. 本轮踩到的坑：装饰层撤掉后，`state.field()` 会抛

`src/renderer/editor/cursor-colors.ts` 里判断「光标在不在代码块里」，读的是 markdown 装饰层那个 field：

```ts
state.field(livePreviewField)   // ← 装饰层不在状态里时抛异常
```

非 markdown 文件要把整个装饰层撤掉（`previewCompartment.reconfigure([])`），那个 field 就**根本不在 state 里**了，`state.field()` 抛 `Field is not present in this state`。

**这个异常把整个换文件流程打断了**，用户看到的是「点开了文件但什么都没发生」——而且控制台里**一个错误都没有**（异常被 `openByPath` 的 `void` 吞掉了）。

修法是 `state.field(livePreviewField, false)`：字段不在就是「没有装饰层」，也就没有代码块。

顺带补上了 `openByPath` 的 try/catch：**打开失败必须说出来**。用户点了文件却什么都没发生（连报错都没有）是最难排查的一种坏——他会以为程序卡死了。

### 5. 上传：撞名不覆盖

上传入口并进现有「新建」菜单（菜单第三项「上传文件」），不新增按钮——按 `design.md` 的「如非必要，勿增实体」，它跟新建是同一类动作。

**撞名不覆盖**：上传是用户从自己电脑上拿文件进来，跟已有的撞名时覆盖掉等于把用户的东西弄没了。改成「名字 (2)」这样的新路径，两份都留着。服务端 `uniquePath()` 负责这件事。

接口 `POST /api/documents/upload`（`{ path, content }` → `201 { document, path }`）。**这条路由必须排在 `/api/documents/:id` 前面**：Express 按注册顺序匹配，排在后面的话 `"upload"` 会被当成文档 id 读掉。

前端 `src/webapp/upload.ts` 用 `file.text()` 读（按 UTF-8 解码），**不猜编码**：猜错了比乱码更糟——存进去的是一份内容被改过的文件，用户自己都不知道。

### 验证结果

| 检查 | 结果 |
| --- | --- |
| 四份类型检查（server / webapp / renderer / web） | ✅ 全通过 |
| `verify:markdown`（字节保真，加 compartment 没破坏） | ✅ 93/93 SAME，0 DIFF |
| `verify:server`（新增多格式与上传共 22 项） | ✅ 89/89 |
| `verify:webapp`（新增多格式与上传共 18 项） | ✅ 39/39 |
| 浏览器实测：JSON 打开 | ✅ 正文原样、`cm-md-*` 类数量 0、有语法高亮 span |
| 浏览器实测：HTML 打开 | ✅ 显示源码、没被渲染成单个 widget |
| 浏览器实测：上传 | ✅ 入库并自动打开；撞名改成 `(2)`；原份没被覆盖 |
| 浏览器实测：markdown ↔ JSON 来回切标签 | ✅ 格式跟着文档走，来回切两次正文没变 |

### 后续（尚未开始）

- **桌面端的多格式支持**：`src/main/index.ts` 的扩展名清单仍是 markdown 专用，桌面端还开不了 JSON。
- **真正的空文件夹**：`folders` 表还没建，现在目录是靠路径前缀推出来的（建一个占位文档撑起目录）。

---

## 0. 先说清楚一件事：这不是「改前端框架」

原话是「逻辑直接复用，只需改前端框架」。这句话准确度不够，直接照它做会走偏。真实情况是：

**要复用的**（一行不改）：

| 资产 | 位置 | 说明 |
| --- | --- | --- |
| 编辑器内核 | `src/renderer/editor/` | CodeMirror 6，编辑器状态、装饰层（WYSIWYG）、输入规则、命令层，约 203KB 源码 |
| 主题系统 | `src/renderer/themes/` | 12 套主题 CSS + `theme-manager.ts`，深浅色自动跟随 |
| 文本优先纪律 | 全仓库 | 见 `docs/editor-architecture.md`，`save(open(x)) === x` |
| 验收脚本 | `scripts/verify-*.mjs` | 已有 9 条回归网（`verify:` 8 条 + `check:theme-colors`），改动要重跑 |

**要重写的**（这是真正的工作量所在）：

| 能力 | 桌面端实现 | 网页版要做什么 |
| --- | --- | --- |
| 文件读写 | `src/main/index.ts` 里的 `readFile` / `writeFile` | 换成 HTTP API |
| 文件热更新 | `fs.watch` 监听目录（`src/main/index.ts:509`） | 换成 WebSocket 推送 |
| 文件列表 | `readdir` 扫目录（`src/main/index.ts:64`） | 换成树接口 |
| 导出 PDF | `webContents.printToPDF`（`src/main/index.ts:1245`） | 浏览器 `window.print()` 或服务端渲染 |
| 导出 PNG | 隐藏 `BrowserWindow` + `capturePage`（`src/main/image-export.ts`） | 需要重新设计（见 3.4） |
| 导出 Word | `docx` 库 + `nativeImage`（`src/main/docx-export.ts`） | `docx` 库可直接搬到服务端；`nativeImage` 要换 |
| 打开/另存对话框 | Electron `dialog.showSaveDialog` | 浏览器没有等价物，要换交互 |
| 右键菜单 | Electron `Menu` | 浏览器自定义菜单 |
| 放映幻灯片 | 全屏 + 窗口状态记忆 | 浏览器 Fullscreen API |
| 窗口状态 | `window-state.json` | localStorage 或服务端 |
| 系统字体列表 | `systemPreferences` | 浏览器只能给字体栈，不能枚举 |
| 自动更新 | `electron-updater` | 网页版不需要 |

**关键结论**：`src/main/` 的 129KB 和 `src/preload/` 的 15KB 不能复用，但 `src/renderer/` 的 408KB（含编辑器内核 203KB）绝大部分可以。网页版的主线工作不是「改框架」，而是**把 `window.electronAPI` 这层契约从「本地文件系统」重新实现为「服务器」**。

---

## 1. 架构总览

### 1.1 分层

```
┌──────────────────────────────────────────────────────┐
│  浏览器 (src/web/)                                    │
│  ┌────────────────────────────────────────────────┐  │
│  │  外壳层：标签栏 / 文件面板 / 大纲 / 查找 / 导出  │  │
│  │  ← 本次重写                                     │  │
│  ├────────────────────────────────────────────────┤  │
│  │  适配层：DocumentStore（接口）                 │  │
│  │  ├── LocalDocumentStore   ← 桌面端（现有）      │  │
│  │  └── RemoteDocumentStore  ← 网页版（新增）      │  │
│  ├────────────────────────────────────────────────┤  │
│  │  编辑器内核 src/renderer/editor/  ← 原样复用    │  │
│  │  主题 CSS   src/renderer/themes/ ← 原样复用      │  │
│  └────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────┘
                    │  REST + WebSocket
┌──────────────────────────────────────────────────────┐
│  服务端 (src/server/)  Node.js + TypeScript           │
│  ├── HTTP API：文档 CRUD、文件树、导出                │
│  ├── WS 网关：推送文档变更（Agent 改文件 → 浏览器）   │
│  ├── 鉴权：JWT                                      │
│  └── 存储：PostgreSQL（文档/版本/附件）              │
└──────────────────────────────────────────────────────┘
```

### 1.2 为什么编辑器内核能原样复用

`docs/web-playground.md` 已经证明过一次：网页版 `src/web/main.ts` 直接 import `src/renderer/editor/editor` 和 `src/renderer/themes/`，不改动一行桌面代码。

原因在 `docs/editor-architecture.md` 里写得很清楚：**编辑器核心对桌面能力的依赖只有四处，而且都是可选调用**。

实测数据（`grep window.electronAPI` 全仓库命中 33 处：`editor/` 5 处、`themes/` 2 处、`renderer/main.ts` 26 处。`editor/` 与 `themes/` 合计只有下表 7 处）：

| 模块 | 命中处 | 调用写法 | 网页版怎么办 |
| --- | --- | --- | --- |
| `src/renderer/editor/editor.ts:215` | `openExternal`（⌘点击外链） | `window.electronAPI.openExternal(href)`，**无 `?.`** | **必须改**：网页版没有 electronAPI，会直接抛错 |
| `src/renderer/editor/format-commands.ts:161` | `readClipboardText`（粘贴外链） | `window.electronAPI.readClipboardText()`，**无 `?.`** | **必须改**：改成 `navigator.clipboard.readText()` |
| `src/renderer/editor/font-settings.ts:58,86` | `setEditorFont` | `window.electronAPI?.setEditorFont?.(prefs)`，带 `?.` | **不用改**：网页版 `window.electronAPI` 不存在，`?.` 会短路 |
| `src/renderer/editor/font-settings.ts:138` | `listSystemFonts` | `window.electronAPI.listSystemFonts?.()`，**对象上没有 `?.`** | **必须改**：对象不存在会抛错，要补 `?.` |
| `src/renderer/themes/theme-manager.ts:48,71` | `reportTheme` / `reportTitlebarColors` | `window.electronAPI?.reportTheme?.(name)`，带 `?.` | **不用改**：同上 |

**这个表是 Phase 2 的施工清单**。注意「带 `?.`」和「不带 `?.`」的区别不是风格问题：

- 带 `?.` 的调用（`font-settings.ts:58,86`、`theme-manager.ts:48,71`）在网页版里**天然安全**，因为 `window.electronAPI` 为 `undefined` 时 `?.` 会短路成 `undefined`，后面的调用不会执行。**一行都不用改。**
- 不带 `?.` 的调用（`editor.ts:215`、`format-commands.ts:161`、`font-settings.ts:138`）在网页版里会**直接抛 `TypeError`**，因为访问 `undefined` 的属性就崩了。这三处必须改成能力探测。

这与 `docs/web-playground.md` 第 47-54 行的说法一致（「只有四处，都是可选调用」）—— 但那份文档写于网页版只做「主题体验」的时候，它的统计口径是「`editor/*.ts` 4 处、`themes/*.ts` 1 处」，**没有覆盖 `format-commands.ts` 的粘贴和 `font-settings.ts` 的字体列表**，因为体验版不做粘贴外链和字体设置。现在网页版要做完整功能，这两处暴露出来了（实测 `editor/` 5 处、`themes/` 2 处）。

所以准确的说法是：

**网页版不需要给渲染层打桩、不需要 fork 渲染层**。整个 `src/renderer/` 只有 **3 处**必须改（`editor.ts:215`、`format-commands.ts:161`、`font-settings.ts:138`），都是一行内的能力探测，改完桌面端行为不变。编辑器内核、装饰层、命令层、主题 CSS 全部原样复用。

### 1.3 已落地：`src/renderer/platform.ts`

上面那 3 处已经改完了，方式是新建一个**平台桥**：`src/renderer/platform.ts`。

它把「要一个桌面能力」这件事收口成一个地方，调用点不再各写各的判断：

| 桥里的函数 | 桌面端 | 网页版 |
| --- | --- | --- |
| `openExternal(href)` | `shell.openExternal` | `window.open(href, '_blank', 'noopener')` |
| `readClipboardText()` | 系统剪贴板 | `navigator.clipboard.readText()`，读不到返回 `null` |
| `listSystemFonts()` | 枚举系统字体 | 返回 `[]`（浏览器枚举不了，只能手输字体名） |
| `syncEditorFont(prefs)` | 通知主进程 | 空操作 |
| `reportTheme(name)` | 更新菜单勾选 | 空操作 |
| `reportTitlebarColors(colors)` | 回报系统窗口按钮颜色 | 空操作 |

**为什么用桥，而不是在三处各写一个 `?.`**：

- 规则只写一次。散落的 `?.` 会让人重新去数「哪几处带 `?.`」，而那正是这次最费劲的地方。
- 网页版缺的每个能力都有**明确的降级**，不是「静默什么都不做」。
- 以后网页版要补的能力（比如服务端保存），在这个文件里加一个函数就行，调用点不用动。

改完之后，`src/renderer/editor/` 与 `src/renderer/themes/` 里**一处 `window.electronAPI` 都不剩**（只剩 `platform.ts` 自己那一处读取）。`renderer/main.ts` 里还有 26 处，那部分是桌面端专用的外壳，Phase 2 重写 `src/web/` 时自然被 `DocumentStore` 取代。

实测（2026-10-26）：

- 网页版 Ctrl+点击外链：修复前报 `TypeError: Cannot read properties of undefined (reading 'openExternal')` 且链接打不开；修复后无报错，新标签页打开 `colamd.com`，`window.opener === null`（`noopener` 生效）
- 桌面端：走 `electronAPI` 分支，行为不变
- 四份类型检查（main / preload / renderer / web）全过
- `verify:markdown` 93/93 字节保真通过；`verify:source-mode` 198/198 通过；`verify:themes` 12 套内置主题 + 13 个独立主题全过；`verify:scroll-render` 4 个滚动位置全过

### 1.4 复用与重写的分界线

分界线只有一条：**「文件」这个概念在网页版里是什么**。

桌面端：`path` 是一个本地绝对路径，是文件系统的真实位置。

网页版：`path` 变成一个**服务端文档标识**（比如 `docId` 或 `folderId/name`），是一个 URL 路径或者一个雪花 ID。

凡是拿 `path` 做本地文件系统操作的地方，都要换成服务端调用；凡是拿 `path` 做**显示**的地方（标签名、面包屑、大纲锚点），原样复用。

---

## 2. 数据模型设计（Phase 0 的核心产出）

这是整个项目最需要先想清楚的一件事。**模型错了，后面全是返工。**

### 2.1 核心表

```sql
-- 用户
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,           -- argon2id
  display_name  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 文档：对应桌面端的一个 .md 文件
CREATE TABLE documents (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES users(id),
  -- 虚拟路径：'folder/subfolder/name.md'，取代桌面端的本地路径
  path        TEXT NOT NULL,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL DEFAULT '',   -- 当前内容（Markdown 原文）
  -- 字节级保真所需：桌面端要保留行尾符（\n vs \r\n）
  line_ending TEXT NOT NULL DEFAULT '\n',
  -- 乐观并发控制：每次写入递增，客户端提交时带上读到的版本号
  version     BIGINT NOT NULL DEFAULT 1,
  -- 软删除：桌面端删文件是物理删除，网页端要留回收站
  deleted_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 同一用户下路径唯一，但只约束「没删掉的」：删掉的文档留着，恢复时路径才不会撞车。
-- 部分唯一索引不能写在 CREATE TABLE 里，要单独建。
CREATE UNIQUE INDEX documents_owner_path_live
  ON documents (owner_id, path)
  WHERE deleted_at IS NULL;

-- 版本历史：给冲突恢复和 Agent 回滚用
CREATE TABLE document_revisions (
  id          BIGSERIAL PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version     BIGINT NOT NULL,
  content     TEXT NOT NULL,
  author_type TEXT NOT NULL,   -- 'user' | 'agent' | 'system'
  author_id   UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);

-- 附件：图片等二进制文件
CREATE TABLE attachments (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES users(id),
  document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  size_bytes  BIGINT NOT NULL,
  storage_key TEXT NOT NULL,   -- 对象存储的 key
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### 2.2 三个必须想清楚的问题

**问题一：`path` 是什么？**

桌面端的 path 是本地绝对路径，隐含「文件系统路径」语义。网页端不能直接照抄，因为：

- 文件夹不能真的存在（用户新建一个空文件夹，在数据库里就是一条没有文档的记录）
- 移动/重命名要原子化
- 多设备同时操作会冲突

**建议**：`path` 是一段**相对于用户根目录的逻辑路径**（`'notes/2026/readme.md'`），用 `documents` 表的唯一约束 `(owner_id, path)` 保证不重名。目录本身**不建表**，它是路径的字符串前缀。这样：

- 文件列表 = `WHERE path LIKE 'notes/2026/%'`
- 新建文件夹 = 先创建占位文档，或者干脆允许「目录只存在于路径里」
- 重命名 = 一条 `UPDATE ... SET path = ...`

代价是不能表达「空目录」，但桌面端也是靠「目录里有 .md 文件才显示」（见 `src/main/index.ts:72` 的 `MARKDOWN_EXTENSIONS` 过滤，常量定义在 `src/main/index.ts:44`），空目录本来就不显示。**这个取舍与桌面端行为一致。**

**问题二：并发怎么管？**

一期是单用户多设备（已确认），同一用户可能在两台设备上打开同一份文档。桌面端靠 `fs.watch` + `mtime` 判定外部改动。

网页端用**版本号乐观锁**：

```
客户端读文档 → 拿到 version = 7
客户端提交保存 → 带上 baseVersion = 7
服务端检查 version == 7 → 是则写入，version = 8
                    → 否则返回 409 Conflict + 最新内容
```

客户端收到 409，走**桌面端已有的冲突流程**：`src/renderer/main.ts:240` 的 `raiseExternalConflict()`（让用户选择保留本地还是加载远端），以及 `src/main/index.ts:1538` 的 `report-external-conflict`（写一份 recovery 副本再让用户决定）。

这条链路在桌面端已经跑通并且有教训（`PRINCIPLES.md` 第 2 条：「任何会丢弃用户未保存内容的操作，必须先把被丢弃的那份写到 `~/.colamd/recovered`，并告诉用户存到哪了；写不成功就不许丢弃」）。**网页端必须实现同样的保证**，recovered 副本改成存服务端。

**问题三：字节级保真怎么保证？**

桌面端的硬纪律是 `save(open(x)) === x`，由 `scripts/verify-markdown.mjs` 在 CI 里断言。网页端要维持同一条纪律，就必须在数据模型里保留桌面端已经保留的东西：

| 要保留的 | 桌面端怎么做的 | 网页端怎么做 |
| --- | --- | --- |
| 行尾符（`\n` / `\r\n`） | `src/renderer/main.ts:1615` `takeFrontmatter` 探测 | `documents.line_ending` 字段 |
| YAML frontmatter 字节 | 编辑器原样持有，不拆出来 | `content` 里原样存 |
| 用户没改过的字节 | 编辑器只做装饰，不改 `state.doc` | 完全一样，这部分本来就是复用的 |

结论：**`content` 字段存的就是编辑器缓冲区里的原文，一个字节都不加工**。服务端不解析、不重排、不做 Markdown 归一化。服务端只是「字符串的保险柜」。

### 2.3 服务端的绝对禁令

**服务端不得对 `content` 做任何 Markdown 解析或改写。**

理由：桌面端已经踩过这个坑的完整版（`docs/editor-architecture.md` 记录了「无谓改写 / 格式丢失 / 静默损坏」三类结构性故障）。如果服务端存的是「解析后的结构再序列化回去」，就等于把已经修好的 bug 重新引入，只是换了个地方。

服务端只做四件事：存、读、比版本、转字节。

---

## 3. 阶段划分

六个阶段，每个阶段有明确的产出物和验收判据。**前一阶段的验收不通过，不进下一阶段。**

### Phase 0：契约先行（不写业务代码）

**为什么先做这个**：整个项目最容易出事的不是写代码，是前后端契约对不上。文档结构、接口形状、错误码如果不定清楚，Phase 2 和 Phase 3 会互相改对方的代码。

**产出物**：

1. `docs/web-api-contract.md`：REST + WebSocket 的完整接口定义
2. `src/shared/types.ts`：前后端共享的 TypeScript 类型（**单一真相源**）
3. `docs/web-data-model.md`：上面 2.1 的表结构定稿 + 迁移脚本
4. `src/shared/protocol.ts`：WebSocket 消息协议

**接口草案**：

```
POST   /api/auth/register          注册
POST   /api/auth/login             登录，返回 JWT
POST   /api/auth/refresh            刷新令牌

GET    /api/documents?path=...     列出目录下的文档（文件面板）
GET    /api/documents/:id           读文档，返回 content + version
POST   /api/documents               新建文档 { path, content }
PUT    /api/documents/:id           保存 { content, baseVersion }
DELETE /api/documents/:id           软删除
GET    /api/documents/:id/revisions  版本历史

GET    /api/tree?path=...           目录树（大纲与文件面板共用）

POST   /api/export/docx             服务端导出 Word
POST   /api/export/pdf              服务端导出 PDF
GET    /api/attachments/:id         图片附件
POST   /api/attachments             上传附件

WS     /api/ws                      长连接
      → { type: 'doc:changed', docId, content, version, author }
      → { type: 'doc:deleted', docId }
      → { type: 'tree:changed', path }
```

**WebSocket 消息的设计要点**：

桌面端 `fs.watch` 的行为是：文件变了 → 推内容 → 渲染层如果没脏就直接刷新，脏了就弹冲突（`src/renderer/main.ts:2058` 的 `onFileChanged`）。

网页端要复刻这个语义，但多一个来源：**Agent 在服务端改文档**。所以推送消息里必须带 `authorType`（`user` / `agent` / `system`）和 `version`，客户端才能判断「这是我自己刚才的提交回声」还是「真的外部改动」。

**这一步的坑**：`src/main/index.ts:531` 记录了一个必须复制的细节：

> 我们自己的写入会通过文件监听回弹，在内部保存窗口关闭之后很久才回来；重新加载它们会撤销编辑器并抹掉保存之后敲的字。

网页端同理：自己的 PUT 保存成功后，服务端会通过 WS 广播这条变更。客户端必须能识别回声（用 `version` 或请求 id 标记），否则**每保存一次就会把编辑器内容重置一次**，用户会立刻发现。

**验收判据**：

- `src/shared/types.ts` 能通过 `npx tsc --noEmit`，且被前后端两处 import
- 接口文档里每个端点都标注了：错误码、幂等性、并发行为
- 契约里明确写了「服务端不改 content」

---

### Phase 1：服务端骨架 + 鉴权

**产出物**：

1. `src/server/`：Express（或 Fastify）+ TypeScript
2. PostgreSQL 连接池 + 迁移脚本
3. JWT 鉴权中间件
4. 文档 CRUD 的 REST 实现
5. WebSocket 网关（ws 库）

**技术要点**：

- **鉴权**：密码用 argon2id；JWT 分 access（短期，15 分钟）+ refresh（长期，30 天）。refresh token 存 hash 在数据库，吊销即删。
- **WebSocket 鉴权**：浏览器 `WebSocket` API 不能带自定义 header，所以 token 走 query string 或先握手再鉴权。**推荐后者**：用 `Sec-WebSocket-Protocol` 传 token（比 query string 安全，token 不会进 access log）。
- **多租户隔离**：每一条 SQL 都要带 `owner_id` 过滤，**不能靠调用方传 owner_id**。用 PostgreSQL Row Level Security 更稳：给 `current_setting('app.user_id')` 设值，策略自动过滤。
- **连接映射**：WebSocket 连接要记录它订阅了哪些文档，以及它属于哪个用户。推送时按用户过滤。

**这一阶段的验收判据**：

| 检查 | 判据 |
| --- | --- |
| 跨用户隔离 | A 用户的 token 读 B 用户的文档 → 404（不是 403，403 会泄露「存在」） |
| 版本冲突 | 带 `baseVersion=1` 保存，但文档已是 version 2 → 返回 409 + 最新内容 |
| 回声标记 | 自己提交的内容通过 WS 回来时带 `echo: true` 标记 |
| 连接恢复 | 断网重连后，漏掉的消息能通过「拉取最新 version」补齐 |

最后一条是**必须设计**的，不是可选优化。WebSocket 会断（网络切换、笔记本休眠），客户端重连时不能假设自己没漏消息。标准做法：重连后客户端报上自己的 `version`，服务端发现版本落后就主动推全量。

---

### Phase 2：前端外壳重写（`src/web/` 升级为完整版）

这是**改动量最大**的阶段，也是最能体现「逻辑复用」价值的阶段。

**产出物**：

1. `src/web/` 变成完整应用（不再是主题体验页）
2. `src/web/index.html`：顶栏（标签栏 + 三个按钮）、文件面板、大纲面板、查找面板
3. `src/web/store.ts`：`DocumentStore` 接口 + `RemoteDocumentStore` 实现
4. `src/web/sync.ts`：自动保存队列 + WebSocket 订阅 + 冲突处理

**关键设计：`DocumentStore` 接口**

这是整个重构的核心抽象。定义一个接口，让上层外壳不关心底层是本地还是远端：

```ts
// src/web/store.ts
export interface DocumentStore {
  list(path: string): Promise<TreeNode[]>
  read(docId: string): Promise<{ content: string; version: number }>
  create(path: string, content: string): Promise<DocumentRef>
  save(docId: string, content: string, baseVersion: number): Promise<SaveResult>
  remove(docId: string): Promise<void>

  // 变更订阅：外部改动（Agent 或另一台设备）从这里来
  onExternalChange(cb: (e: ExternalChange) => void): () => void
}
```

这样做的收益：

- 上层外壳（标签栏、文件面板、冲突弹窗）**完全不感知**本地还是远端
- 桌面端也能实现同一个接口，以后要做「桌面端 + 云同步」（客户端本地缓存 + 服务端备份）时可以直接复用
- 验收脚本可以对着接口写测试，不依赖 Electron

**自动保存队列的迁移**：

桌面端 `src/renderer/main.ts:897` 的 `scheduleAutosave` + `runAutosave` + `enqueueSave` 是一套完整的串行保存队列（保证同一时刻只有一个保存进行中，且顺序不乱）。这套逻辑**原样搬到 `src/web/`**，只把最后一跳从 `window.electronAPI.saveFile` 换成 `store.save`。

**冲突处理的迁移**：

`src/renderer/main.ts:240` 的 `raiseExternalConflict` 和桌面端的 recovery 机制原样搬，只把「写 recovery 文件」换成「调服务端存一份 recovery 副本」。

**渲染层的三处改动（已完成）**：

按 1.2 节的表，`src/renderer/` 里只有 3 处不带 `?.` 的调用会在网页版抛错。这 3 处已经改完，走的是 `src/renderer/platform.ts` 那个平台桥（见 1.3 节）：

```ts
// 1) src/renderer/editor/editor.ts —— ⌘点击外链
import { openExternal } from '../platform'
// ...
openExternal(href)

// 2) src/renderer/editor/format-commands.ts —— 粘贴外链
import { readClipboardText } from '../platform'
// ...
void readClipboardText().then((text) => {
  if (text === null) return   // 网页版可能读不到剪贴板，别拿空串当地址
  const url = text.trim()
  if (!/^https?:\/\/\S+$/i.test(url)) return
  wrapLink(view, url)
})

// 3) src/renderer/editor/font-settings.ts —— 字体清单
import { listSystemFonts, syncEditorFont } from '../platform'
// ...
void listSystemFonts().then((fonts) => { /* 空列表 = 不给候选，仍可手输 */ })
```

这 3 处是**整个计划里唯一允许动的渲染层代码**，需要在 `docs/feature-requests.md` 记一笔（`PRINCIPLES.md` 第 6 条：决策要留痕）。

注意 `navigator.clipboard.readText()` 的限制：它只在 HTTPS 或 localhost 下可用，且需要用户手势触发（粘贴本身就是手势，满足）。降级路径是 `document.execCommand('paste')`（已废弃，不推荐）—— 建议直接让「粘贴为链接」这个功能在网页版**不可用**，其余粘贴逻辑走浏览器默认的 `paste` 事件，不受影响（CM6 自带的粘贴处理器接管普通文本粘贴）。

**验证清单（Phase 2 全部要过）**：

| 检查 | 判据 |
| --- | --- |
| 打字流畅 | 输入延迟 < 50ms（用 DevTools Performance 测） |
| 自动保存 | 停止输入 1 秒后自动落库，Network 面板可见 PUT |
| 保存不丢字 | 保存后继续打字，编辑器内容不被重置（回声问题的直接验证） |
| 冲突弹窗 | 两个浏览器标签页改同一份文档，后保存的收到冲突提示 |
| 外部改动 | 服务端改文档，浏览器 1 秒内收到推送并刷新 |
| 主题切换 | 12 套主题都能切，CSS 变量正确 |
| 文件面板 | 目录树正确、切换文档、返回上级 |
| 大纲 | 标题跳转、当前章节高亮 |
| 查找 | 查找替换、高亮命中 |
| 源码模式 | `⌘/` 切换，位置不丢 |

---

### Phase 3：导出能力

导出是**改造量与难度不成正比**的一块，需要分开对待。

**3.1 HTML 导出（最简单）**

`src/renderer/main.ts:1717` 的 `exportCurrentHTML` 拿的是编辑器 DOM + 样式表快照，交给主进程写文件。网页版可以直接在浏览器里做：

1. `getExportSnapshot()` 拿到 html / styles / bodyClass
2. 拼成完整的 HTML 字符串
3. `Blob` + `URL.createObjectURL` + `<a download>` 触发下载

**主进程那份代码（`src/main/index.ts:1354`）可以完全复用**，只需把 `dialog.showSaveDialog` + `writeFile` 换成浏览器下载。

**3.2 Word 导出（搬到服务端）**

`src/main/docx-export.ts` 里的 `markdownToDocx` 是纯函数（输入 markdown 字符串，输出 Buffer），只依赖 `unified` / `remark-parse` / `remark-gfm` / `docx` 四个库，**全部可以搬到 Node 服务端跑**。

要改的只有一处：`nativeImage.createFromPath` / `createFromDataURL`（`src/main/docx-export.ts:104-109`）是 Electron API，服务端没有。替代方案：图片先转成 Buffer 再喂给 `docx` 库（`docx` 的 `ImageRun` 的 `data` 字段接受 `Buffer | string | Uint8Array | ArrayBuffer`，见 `node_modules/docx/dist/index.d.ts:2623`）。

服务端接口：`POST /api/export/docx { content }` → 返回 docx 二进制。

**3.3 PDF 导出（需要重新设计）**

桌面版用 `webContents.printToPDF`（`src/main/index.ts:1245`），浏览器没有等价 API。三条路：

| 方案 | 做法 | 代价 |
| --- | --- | --- |
| A. 浏览器打印 | `window.print()` + CSS `@media print` | 用户手动选「另存为 PDF」，交互变了，但零服务端成本 |
| B. 服务端渲染 | 服务端用 Playwright/Puppeteer 加载导出版页面，`page.pdf()` | 与桌面版输出最接近，但要装无头浏览器（Docker 镜像 +300MB），且服务端要复刻主题 CSS |
| C. 纯前端库 | `html2pdf.js` / `jsPDF` | 输出质量与桌面版差一截，中文字体与分页控制麻烦 |

**建议一期用 A**（浏览器打印）。理由：桌面版的 PDF 导出本质上是「把编辑器摆成纸再打印」，浏览器 `@media print` 走的是同一条路，而 `src/renderer/print-layout.ts` 的 `enterPaperLayout` / `renderWholeDocument` **在浏览器里同样可用**（它们操作的是 DOM 和 CM6 内部状态，与 Electron 无关）。

二期再评估 B。

**3.4 图片导出（最麻烦）**

桌面版用隐藏 `BrowserWindow` + `capturePage`（`src/main/image-export.ts`），浏览器**没有**截取任意 DOM 为图片的 API。

这条路只有三种走法：

| 方案 | 说明 | 评价 |
| --- | --- | --- |
| A. 服务端渲染 | 服务端用 Playwright 加载导出版，`page.screenshot()` | 输出质量最好，与桌面版一致；但需要无头浏览器 |
| B. SVG foreignObject | 把 DOM 转成 SVG 再画到 canvas | 纯前端，但**外部图片的 CORS 限制**会很难处理，中文字体也带不进 SVG |
| C. 前端 html2canvas | 纯前端库 | 对 CM6 的复杂 DOM（大量绝对定位、widget）还原度差，且有已知的渲染差异问题 |

**建议：图片导出放到二期**，一期只做 HTML / Word / 浏览器打印 PDF 三种。

理由是桌面版的图片导出有明确的验收脚本（`scripts/verify-image-export.mjs`，逐像素还原行号找丢行），这套验收在服务端渲染方案里需要重写，成本不低。先把主链路跑通。

---

### Phase 4：Agent 集成与实时推送

明应开物的核心卖点是「文件永远是最新的」——外部 Agent 改了 `.md`，编辑器自动刷新。网页端要保留这个能力。

**数据流**：

```
Agent 改文件（服务器上的工作区）
    → 服务端 watcher 检测到变化
    → 服务端更新 documents 表，写入一条 revision
    → 服务端通过 WS 推给该用户的所有连接
    → 浏览器收到 'doc:changed'
    → 走桌面端同一条路径（src/renderer/main.ts:2058 的 onFileChanged）
    → 没脏就直接刷新；脏了就弹冲突
```

**服务端 watcher**：Node 的 `fs.watch` 语义与 Electron 主进程里的一致（`src/main/index.ts:509` 的 `watchFile`）。可以直接搬那段逻辑的要点：

- **监听目录而不是文件**：Agent 常用原子保存（写临时文件 + rename 覆盖），这会换掉 inode，绑在文件上的 watcher 会静默失效
- **300ms 抑制窗口**：macOS 的 FSEvents 会重放近期历史，开 watcher 时要丢掉这个窗口内的事件
- **跳过自己的回声**：与客户端保存同理

**Phase 4 的验收判据**：

| 检查 | 判据 |
| --- | --- |
| Agent 改文件 | 浏览器 1 秒内看到新内容 |
| 浏览器在脏状态 | Agent 改动**不能**直接覆盖用户正在编辑的内容，必须弹冲突 |
| 原子保存 | Agent 用 rename 覆盖的方式保存，浏览器仍能收到 |
| 多设备 | 手机和电脑同时开，服务器改文档两端都收到 |
| 掉线重连 | 断网 30 秒期间的服务端改动，重连后补齐 |

---

### Phase 5：打磨与上线

**5.1 桌面端并存策略**

按已确认的方案（`src/main/` 保留、`src/web/` 升级为完整版），两端共用：

- `src/renderer/editor/` — 编辑器内核
- `src/renderer/themes/` — 主题
- `src/renderer/print-layout.ts` — 导出布局
- `src/shared/` — 类型与协议

**桌面端唯一的改动**：`src/renderer/` 里那 3 处走平台桥的调用（`editor.ts`、`format-commands.ts`、`font-settings.ts`，见 1.3 与 Phase 2）。桌面端走 `electronAPI` 分支，行为不变。

**上游同步策略**：

上游还在活跃更新（当前 `main` 是 v2.7.9，最近的提交涉及列表缩进、社交文案、v2.7.9 发版）。本仓库采用 `src/web/` + `src/server/` 新增目录的方式，好处是：

- `git merge upstream/main` 的冲突面只在 `src/renderer/`（改动极少：平台桥加的三处调用）
- 新增目录不会与上游冲突

**要立的一条规矩**（写进 `AGENTS.md`）：

> `src/renderer/` 是与桌面端和网页端共用的层。改它时必须同时在两端验证，且不许引入只服务于一端的分支逻辑。桌面端专属的能力（文件读写、对话框、窗口）一律走 `src/renderer/platform.ts`，不许在别处直接碰 `window.electronAPI`。

**5.2 上线清单**

| 项 | 要求 |
| --- | --- |
| 构建 | `npm run build:web` 产出静态站点；`src/server` 产出 Node 服务 |
| 部署 | 静态站点 CDN + API 服务容器（或 Serverless） |
| 数据库 | PostgreSQL 托管实例 + 迁移脚本 |
| 备份 | 文档表每日备份（用户数据不可丢，`PRINCIPLES.md` 第 2 条） |
| 监控 | API 错误率、WebSocket 连接数、数据库连接池 |
| 静态资源 | 字体 KaTeX、mermaid 等走 CDN 或自托管，注意 CSP |
| HTTPS | 必须，WebSocket 需要 `wss://` |
| 限流 | 登录接口与导出接口要限流（导出是重操作） |

**5.3 验收回归**

网页版上线前，把桌面端的验收思路移植过来。已有的 `scripts/verify-*.mjs` 都是开 Electron 窗口的（按 `AGENT.md` 第 119 行，必须用 `scripts/offscreen-window.cjs` 启动），网页版需要另写一套：

| 脚本 | 桌面版对应 | 网页版要求 |
| --- | --- | --- |
| `verify:markdown` | 字节保真 | **必做**。服务端存 content 必须字节不变，这是产品的硬承诺 |
| `verify:features` | 界面功能 | 改为 Playwright 驱动浏览器 |
| `verify:source-mode` | 源码模式 | 同上 |
| `verify:themes` | 主题 CSS | 同上 |
| `verify:image-export` | 图片导出 | 一期不做，二期做 |
| `verify:export-pdf` | PDF 导出 | 改为浏览器打印路径的验证 |

---

## 4. 时间与工作量分布

不写具体人天（项目实际投入取决于团队规模），只给**相对占比**和**关键路径**，这两样是确定的。

| 阶段 | 工作量占比 | 关键路径 | 主要风险 |
| --- | --- | --- | --- |
| Phase 0 契约 | 8% | ✅ 是 | 契约没定就写码，后面全返工 |
| Phase 1 服务端 | 22% | ✅ 是 | 并发与鉴权细节 |
| Phase 2 前端外壳 | 30% | ✅ 是 | 工作量最大，但复用率高 |
| Phase 3 导出 | 15% | 否 | 图片导出无浏览器方案 |
| Phase 4 Agent 集成 | 15% | ✅ 是 | 服务端 watcher 的原子保存边界 |
| Phase 5 打磨上线 | 10% | 否 | 回归脚本要重写 |

**关键路径**：Phase 0 → 1 → 2 → 4 → 5。Phase 3（导出）可以与 Phase 4 并行，因为两者代码不相交。

**风险最集中的地方是 Phase 2**：改动量最大（`src/web/` 从 4 个文件的体验页变成完整应用），但**编辑器内核不动**，所以风险主要是外壳逻辑（标签页状态机、文件面板、大纲）而非编辑器渲染。

---

## 5. 明确不做的事

按 `PRINCIPLES.md` 第 5 条「如非必要，勿增实体」，以下明确排除，避免范围蔓延：

| 不做 | 理由 |
| --- | --- |
| 多人实时协同编辑（CRDT/Yjs） | 一期是单用户多设备。Yjs 引入后，光标同步、撤销栈合并、冲突语义全是新工作量，且和「文件是唯一真相」的纪律有张力 |
| 服务端 Markdown 解析 | 违反「字节保真」纪律，见 2.3 |
| 全文搜索 | 需要倒排索引，是独立子系统 |
| 协作评论 / 批注 | 需要另建数据模型 |
| 团队空间 / 权限矩阵 | 一期是单用户 |
| 版本分支 / 合并 | Git 的活，不重造 |
| 离线优先 | 一期要求联网。桌面端已有本地优先，网页端一期先不做 |
| 移动端适配 | 仓库里的 `mobile/ios` 是另一个产品（ColaMD Reader，纯本地离线阅读器 + 微信分享扩展，Swift），跟网页版是两条线，不合并 |

---

## 6. 文档索引

| 文档 | 内容 | 阶段 |
| --- | --- | --- |
| 本文 | 流程与阶段划分 | - |
| `docs/editor-architecture.md` | 编辑器内核纪律（已存在，**必读**） | - |
| `docs/web-playground.md` | 现有网页体验版（已存在，**必读**） | - |
| `AGENT.md` / `PRINCIPLES.md` / `design.md` | 产品定位、判断标准、界面规范（已存在，**必读**） | - |
| `docs/web-data-model.md` | 表结构定稿 | Phase 0 |
| `docs/web-api-contract.md` | 接口契约 | Phase 0 |
| `docs/web-frontend-shell.md` | 网页版外壳的设计 | Phase 2 |
| `docs/web-export.md` | 导出方案（含各方案取舍） | Phase 3 |
| `docs/web-agent-sync.md` | Agent 集成与推送协议 | Phase 4 |
| `docs/feature-requests.md` | 需求裁决记录（**新增决策必须记一笔**） | 全程 |
