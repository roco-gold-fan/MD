﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿﻿// 文件面板：平铺的文档列表、文件搜索、多选、右键菜单。
import { askConfirm } from './confirm-dialog'
//
// 2026-11-09 起不再有文件夹。面板是一个扁平的文档列表：没有层级、
// 没有展开收起、没有拖拽移动、没有新建文件夹。
//
// 为什么去掉：文件夹在这个模型里从来不是实体，而是从文档路径的前缀推出来的
// （服务端没有 folders 表）。这带来两个说不清的地方：
//   · 造不出真正的空文件夹——新建文件夹实际上是建一个占位文档，
//     用户的文件列表里会多出一份自己没写过的垃圾文件。
//   · 目录级的重命名与删除退化成 N 次单文档请求，没有原子性。
// 去掉之后，路径仍然在（存量数据与「添加知识库」按前缀授权都靠它），
// 但界面不再假装它是一个可以进去的容器。
//
// 面板只管「有哪些文件、用户想对哪个文件做什么」。真正的写操作
// （重命名、删除、打开）都通过 deps 交给外壳去做，面板自己不碰
// 文档内容，也不碰编辑器。

import { isChinese } from '../renderer/ui-language'
import { isSupportedPath } from '../shared/types'
import type { DocumentRecord } from '../shared/types'
import { outlineKindFor, sourceOutline } from '../renderer/editor/outline'
import { getContextMenu, type MenuItem } from './context-menu'
import { copyText, selectManualCopy } from './clipboard'
import { documentLinkMarkdown } from '../renderer/editor/document-link'

/** 面板要用的外部能力。外壳（main.ts）提供实现。 */
export interface FilePanelDeps {
  /** 列出全部文档（id + 路径 + 标题）。面板的列表与搜索都靠它。 */
  listAll(): Promise<{ id: string; path: string; title: string }[]>
  /** 新建文档。路径里带目录（notes/想法.md）时目录会出现在路径里。 */
  create(path: string): Promise<DocumentRecord>
  /** 重命名。路径变了同时也算移动。 */
  rename(docId: string, path: string): Promise<DocumentRecord>
  /** 删除。服务端是软删除，文档行还在。 */
  remove(docId: string): Promise<void>
  /** 打开文档。newTab 为真时即使已打开也新开一个标签。 */
  open(path: string, options?: { newTab?: boolean }): void
  /** 打开文件选择框，让用户从电脑上挑文件上传。 */
  pickFiles(): void
  /**
   * 取一篇文档的正文。文件行旁边那颗箭头展开这篇的「大纲」时要用。
   *
   * 当前正在编辑的那篇要拿编辑器里的实时内容（还没存进库），
   * 其余的直接读服务端。读不到返回 null。
   */
  docContent?(path: string): Promise<string | null>
  /**
   * 在大纲里点了某个标题：打开这篇文档并跳到那一行。
   *
   * 文档可能还没打开，所以这一步得由外壳来做——面板不碰编辑器。
   */
  revealHeading?(path: string, line: number): void
  /** 出错时给用户看。 */
  error(message: string): void
  /**
   * 一件做成了的事，顺口告诉用户一句。
   *
   * 复制链接成功时用它：复制完屏幕上什么也没变，用户会以为没复制。
   */
  notify?(message: string): void
  /**
   * 跑一批写操作。期间面板不刷新，跑完刷一次。
   *
   * 批量删除要逐个文档发请求，每个都刷一次面板会把用户正在点的按钮冲掉。
   */
  batch(fn: () => Promise<void>): Promise<void>
  /**
   * 把这篇文档导出成 .md 文件，存到用户电脑上。
   *
   * 面板只负责告诉外壳「用户想导出这个」——读正文、拼文件名、
   * 触发下载都是外壳的事。导出的字节必须是用户看到的那一份：
   * 正在编辑的那篇要拿编辑器里的实时内容（还没存进库的那部分也得带上）。
   */
  exportDoc?(path: string): void
  /**
   * 把这篇文档分享给同事（只读）。
   *
   * 生成分享码、弹窗显示都是外壳的事：面板只管「用户点了分享」。
   */
  share?(docId: string, path: string): void
  /**
   * 复制这篇的分享链接（完整网址）。菜单上它占的就是「复制链接」那一项。
   *
   * 跟上面的 copyLink 是两回事：那个复制的是正文互链用的 markdown 语法，
   * 这个是拿给别人、点开就能读的地址。没分享过的就由外壳当场建一条。
   */
  copyShareLink?(docId: string, title: string): void
  /**
   * 这些文档已经有人加入过共享：名字后面挂一截「共享」标签。
   * 只有建了链接、还没人进来时不挂——那时它对别人还是空的。
   * 由外壳在共享库数据刷新后给一份 id 集合；不给就不画标签。
   */
  sharedOutIds?: () => Set<string>
}

/** 文档摘要。 */
type DocBrief = { id: string; path: string; title: string }

/** 一个顶层目录分组。key 是路径第一段；外层文档不进分组。 */
interface DocGroup { key: string; label: string; docs: DocBrief[] }

/** 折叠分组的本地记忆。 */
const COLLAPSED_GROUPS_KEY = 'colamd:collapsed-groups'

/** 名字里带不带扩展名（`.` 不在开头才算扩展名）。 */
function hasExtension(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot > 0
}

function baseName(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

export class FilePanel {
  private readonly deps: FilePanelDeps
  private readonly listEl: HTMLElement
  private readonly searchEl: HTMLInputElement
  private readonly searchWrap: HTMLElement
  /** 新建用的那一行。位置在搜索框上面，不在搜索框下面。 */
  private readonly newRow: HTMLElement

  /** 全部文档摘要。列表与搜索都靠它。 */
  private allDocs: DocBrief[] = []
  /** id → 文档。标签页改名后要靠它更新标题。 */
  private docsById = new Map<string, DocBrief>()
  /** 路径 → 文档。重命名、删除要 id，面板手里只有路径。 */
  private docsByPath = new Map<string, DocBrief>()

  /** 选中的文件路径。 */
  private selected = new Set<string>()
  /** Shift 连选的锚点。 */
  private anchor: string | null = null
  /**
   * 正在新建文档。非空时面板顶部有一行输入框。
   *
   * 值是完整路径（可以带目录），不是只有文件名。
   */
  private creating = false
  /** 新建输入框里的当前值。 */
  private createValue = ''
  /** 新建已经收尾了。挡重复提交。 */
  private createFinished = false
  /** 正在重命名的文件路径。非空时那一行是输入框，不是普通行。 */
  private renamingPath: string | null = null
  /** 重命名那一行原来的按钮。结束重命名时放回去。 */
  private renameBtn: HTMLButtonElement | null = null
  /** 重命名那一行所在的列表项。 */
  private renameLi: HTMLElement | null = null
  /** 输入框里的当前值。实时存一份，不靠提交时再读 DOM。 */
  private renameValue = ''
  /** 重命名已经收尾了。用来挡住「输入框被移除 → blur 又触发一次提交」。 */
  private renameFinished = false
  /** 攒下了一次重画。等可以重画的时候补上。 */
  private paintPending = false
  /** 鼠标是不是正按着。按着的时候不重画。 */
  private pointerDown = false
  /** pointerDown 的兜底定时器。mouseup 丢了就靠它解锁。 */
  private pointerTimer = 0
  /**
   * 鼠标已经松开、但 click 还没到。
   *
   * 这中间不能重画：重画会把按钮整个换掉，click 就找不到目标了，
   * 用户点的那个文件根本不会打开。
   */
  private awaitingClick = false
  /** awaitingClick 的兜底定时器。click 没来（比如拖走了）也不能一直卡着不重画。 */
  private clickTimer = 0
  /** 按下时记下的那一行。重画把按钮换掉后，靠它还原 click 的目标。 */
  private pressedPath: string | null = null
  /** 按下时用的是哪个键。左键（0）后面才有 click。 */
  private pressedButton = 0
  /** 当前打开的文档路径，用来高亮。 */
  private activePath: string | null = null
  /** 搜索词。非空时面板显示搜索结果而不是完整列表。 */
  private query = ''
  /**
   * 哪些文件行展开了自己的大纲。
   *
   * 大纲属于**那一篇文档**，不是侧栏的一页：点文件行右边的箭头，
   * 它就在这一行下面展开，再点收起。
   */
  private readonly outlineOpen = new Set<string>()
  /** 路径 → 那篇文档的标题列表。展开时读一次，收起后仍留在手里。 */
  private readonly outlineCache = new Map<string, { level: number; title: string; line?: number }[]>()
  /** 折叠起来的分组（顶层目录前缀）。 */
  private collapsedGroups = new Set<string>()

  constructor(deps: FilePanelDeps) {
    this.deps = deps
    this.listEl = document.getElementById('file-list') as HTMLElement
    this.searchEl = document.getElementById('file-search') as HTMLInputElement
    this.searchWrap = document.getElementById('file-search-wrap') as HTMLElement
    this.newRow = document.getElementById('file-new-row') as HTMLElement
    this.loadCollapsedGroups()

    this.listEl.addEventListener('click', (event) => this.onClick(event))
    this.listEl.addEventListener('contextmenu', (event) => this.onContextMenu(event))

    // 鼠标松开：click 还在路上，这时候还不能重画。
    // click 的目标是按下与松开那一刻算出来的，中途换掉按钮，
    // click 就落空了——用户点的那个文件根本不会打开。
    const releasePointer = (): void => {
      this.pointerDown = false
      window.clearTimeout(this.pointerTimer)
      // 只有左键点击后面才有 click。右键走的是 contextmenu，
      // 等它就白等了。
      if (this.pressedButton === 0) {
        this.awaitingClick = true
        window.clearTimeout(this.clickTimer)
        // 兜底：click 没来（比如按下后拖走了）也不能一直卡着不重画。
        this.clickTimer = window.setTimeout(() => {
          this.awaitingClick = false
          this.flushPaint()
        }, 300)
      }
      this.flushPaint()
    }

    // 按下鼠标的那一刻就把重命名提交掉。
    //
    // 不能只靠 blur：blur 只在「焦点真的离开输入框」时才派发。自动化环境
    // 里常常只派发 mousedown，焦点根本不转移，blur 永远不来——
    // 等 blur 就等于「点了别的文件，改名提交不了」。
    // mousedown 一定先于 click，来得及在重画之前把改名发出去。
    document.addEventListener(
      'mousedown',
      (event) => {
        this.pointerDown = true
        this.pressedButton = event.button
        // 兜底：万一 mouseup 丢了（比如在窗口外松开），
        // pointerDown 一直为 true 的话面板就再也不重画了。
        window.clearTimeout(this.pointerTimer)
        this.pointerTimer = window.setTimeout(releasePointer, 2000)
        // 记下按的是哪一行。重画会把按钮整个换掉，
        // 那时 click 的目标就找不到了，只能靠这份记录还原。
        const btn = (event.target as HTMLElement).closest(
          'button[data-path]'
        ) as HTMLButtonElement | null
        this.pressedPath = btn?.dataset.path ?? null
        // 新建输入框在独立的一行里，不在列表里，两处都要找。
        const createInput = this.newRow.querySelector<HTMLInputElement>('.file-create-input')
        if (createInput && !createInput.contains(event.target as Node)) {
          this.createValue = createInput.value
          void this.commitCreate(false)
          return
        }
        const input = this.listEl.querySelector<HTMLInputElement>('.file-rename-input')
        if (!input) return
        // 按在输入框自己身上不算「点别处」。
        if (input.contains(event.target as Node)) return
        this.renameValue = input.value
        void this.commitRename(false)
      },
      true
    )

    window.addEventListener('mouseup', releasePointer)
    window.addEventListener('pointerup', releasePointer)
    window.addEventListener('pointercancel', releasePointer)
    // 指针在窗口外松开时收不到 mouseup，靠失焦兜底。
    window.addEventListener('blur', releasePointer)

    // click 落地：解除等待，把攒下的重画补上。
    document.addEventListener(
      'click',
      () => {
        this.awaitingClick = false
        window.clearTimeout(this.clickTimer)
        this.flushPaint()
      },
      true
    )

    this.searchEl.addEventListener('input', () => {
      this.query = this.searchEl.value
      this.render()
    })
    this.searchEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      this.searchEl.value = ''
      this.query = ''
      this.render()
    })

    // 菜单的「点外面关掉」由共享菜单自己管（context-menu.ts）。
    // 这里只管面板自己的：Esc 顺手清掉选中。
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      this.clearSelection()
    })
  }

  // ─── 对外接口 ───────────────────────────────────────────────────────────

  /** 重新拉全部文档摘要，并刷新列表。 */
  async refresh(): Promise<void> {
    this.allDocs = await this.deps.listAll()
    this.docsById = new Map(this.allDocs.map((doc) => [doc.id, doc]))
    this.docsByPath = new Map(this.allDocs.map((doc) => [doc.path, doc]))
    // 文档可能刚被改过、删过：缓存里的大纲一律作废，下次展开时重读。
    this.outlineCache.clear()
    this.render()
  }

  /** 高亮当前打开的文档。 */
  setActivePath(path: string | null): void {
    this.activePath = path
    this.render()
  }

  /**
   * 重画列表，不重新拉数据。
   *
   * 界面语言切了要叫它：面板里那些空列表提示、右键菜单的文案都是现算的，
   * 只有重画一遍才会跟着换。数据没变，所以不重新拉——那一次网络往返
   * 只会让切换看起来顿一下。
   */
  repaint(): void {
    this.render()
  }

  /** 按 id 查文档。标签页改名后要靠它更新路径与标题。 */
  getDocument(id: string): DocBrief | undefined {
    return this.docsById.get(id)
  }

  /**
   * 文件相关的控件是否可见（文件面板切到「大纲」时藏起来）。
   *
   * 大纲模式是只读的浏览视图，新建文件、搜索文件在这里都没有意义。
   */
  setSearchVisible(visible: boolean): void {
    this.searchWrap.hidden = !visible
    if (!visible && this.creating) this.cancelCreate()
  }

  /**
   * 打开文件选择框，让用户从自己电脑上挑文件传进来。
   *
   * 外壳（main.ts）提供实现——它知道当前是不是只读的共享，那儿才拦得住。
   */
  pickFiles(): void {
    this.deps.pickFiles()
  }

  // ─── 渲染 ───────────────────────────────────────────────────────────────

  /**
   * 重画整个列表。
   *
   * 两种情况先不画：
   *
   * 1. 重命名进行中——重画会把那个输入框连同用户已经打的字一起换掉，
   *    焦点随之丢失，blur 也就不会触发，改名提交不了。
   * 2. 指针正按着——重画会把用户正在点的那个按钮换掉，那一次点击就丢了。
   *
   * 这两种情况下的重画需求攒着，等条件允许了再补上。
   */
  private render(): void {
    if (this.renamingPath || this.creating || this.pointerDown || this.awaitingClick) {
      this.paintPending = true
      return
    }
    this.paint()
  }

  /** 真的把列表画出来。 */
  private paint(): void {
    this.paintPending = false
    this.listEl.innerHTML = ''
    const rows = this.visibleRows()
    if (rows.length === 0) {
      this.listEl.appendChild(this.emptyNote(
        this.query.trim()
          ? (isChinese() ? '没有匹配的文档' : 'No matching documents')
          : (isChinese() ? '还没有知识库' : 'No knowledge bases yet')
      ))
      return
    }
    // 搜索时平铺结果；平时按顶层目录前缀分组，可折叠。
    if (this.query.trim()) {
      for (const row of rows) this.listEl.appendChild(this.renderRow(row))
      return
    }
    for (const row of this.ungroupedRows()) this.listEl.appendChild(this.renderRow(row))
    for (const group of this.groups()) this.listEl.appendChild(this.renderGroup(group))
  }

  /**
   * 把攒下的重画补上。
   *
   * 延后一拍再画：指针刚松开的那一下，click 还在路上，
   * 马上画会把用户刚点中的按钮换掉，那一次点击就丢了。
   */
  private flushPaint(): void {
    if (!this.paintPending) return
    if (this.renamingPath || this.creating || this.pointerDown || this.awaitingClick) return
    this.paintPending = false
    window.setTimeout(() => {
      if (this.renamingPath || this.creating || this.pointerDown || this.awaitingClick) {
        this.paintPending = true
        return
      }
      this.paint()
    }, 0)
  }

  /** 重命名时把光标放进输入框，并选中文件名（不含扩展名）。 */
  private focusRenameInput(): void {
    const input = this.listEl.querySelector<HTMLInputElement>('.file-rename-input')
    if (!input) return
    input.focus()
    const value = input.value
    const dot = value.lastIndexOf('.')
    if (dot > 0) input.setSelectionRange(0, dot)
    else input.select()
  }

  /**
   * 当前该显示哪些行。
   *
   * 没有搜索词就是全部文档，按路径排；有搜索词就只留匹配的。
   * 纯计算，不发请求。
   */
  private visibleRows(): DocBrief[] {
    const query = this.query.trim().toLowerCase()
    if (!query) return [...this.allDocs].sort((a, b) => a.path.localeCompare(b.path))
    return this.allDocs.filter(
      (doc) => doc.path.toLowerCase().includes(query) || doc.title.toLowerCase().includes(query)
    )
  }

  /** 取路径的第一段作为分组键；没有斜杠就是外层文档（空串）。 */
  private groupKey(path: string): string {
    const slash = path.indexOf('/')
    return slash === -1 ? '' : path.slice(0, slash)
  }

  /** 没放进任何子目录的外层文档：不套分组标题，平铺在列表最前。 */
  private ungroupedRows(): DocBrief[] {
    return this.visibleRows().filter((doc) => this.groupKey(doc.path) === '')
  }

  /** 把可见文档按顶层前缀聚合成目录分组；外层文档不在这里。 */
  private groups(): DocGroup[] {
    const map = new Map<string, DocBrief[]>()
    for (const doc of this.visibleRows()) {
      const key = this.groupKey(doc.path)
      if (key === '') continue
      const arr = map.get(key) ?? []
      arr.push(doc)
      map.set(key, arr)
    }
    const groups: DocGroup[] = [...map.entries()].map(([key, docs]) => ({
      key,
      label: key,
      docs: docs.sort((a, b) => a.path.localeCompare(b.path))
    }))
    groups.sort((a, b) => a.label.localeCompare(b.label))
    return groups
  }

  /** 一个分组：标题行 + 下面挂本组文档的子列表。 */
  private renderGroup(group: DocGroup): HTMLLIElement {
    const li = document.createElement('li')
    const collapsed = this.collapsedGroups.has(group.key)
    li.className = `group-row${collapsed ? ' collapsed' : ''}`

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'group-header'
    btn.dataset.group = group.key
    btn.setAttribute('aria-expanded', String(!collapsed))

    const chevron = document.createElement('span')
    chevron.className = 'group-chevron'
    chevron.innerHTML = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M4 2.5l3.5 3.5-3.5 3.5"/></svg>'
    const icon = document.createElement('span')
    icon.className = 'group-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 4.2a1 1 0 0 1 1-1h3.3l1.2 1.6h5.9a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1z"/></svg>'
    const name = document.createElement('span')
    name.className = 'group-name'
    name.textContent = group.label
    const count = document.createElement('span')
    count.className = 'group-count'
    count.textContent = String(group.docs.length)
    btn.append(chevron, icon, name, count)
    li.append(btn)

    const children = document.createElement('ul')
    children.className = 'group-children'
    for (const doc of group.docs) children.append(this.renderRow(doc))
    li.append(children)
    return li
  }

  /** 展开 / 收起一个分组，并记住状态。 */
  private toggleGroup(key: string): void {
    if (this.collapsedGroups.has(key)) this.collapsedGroups.delete(key)
    else this.collapsedGroups.add(key)
    this.persistGroups()
    this.render()
  }

  private loadCollapsedGroups(): void {
    try {
      const raw = localStorage.getItem(COLLAPSED_GROUPS_KEY)
      const arr: unknown = raw ? JSON.parse(raw) : []
      if (Array.isArray(arr)) {
        this.collapsedGroups = new Set(arr.filter((x): x is string => typeof x === 'string'))
      }
    } catch {
      this.collapsedGroups = new Set()
    }
  }

  private persistGroups(): void {
    try {
      localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...this.collapsedGroups]))
    } catch {
      // 存不下就算了：折叠状态下次回到展开。
    }
  }

  private emptyNote(text: string): HTMLElement {
    const empty = document.createElement('div')
    empty.className = 'file-empty'
    empty.textContent = text
    return empty
  }

  private renderRow(doc: DocBrief): HTMLLIElement {
    const li = document.createElement('li')
    li.className = 'file-row'
    li.dataset.rowPath = doc.path
    const btn = this.renderFileButton(doc)
    li.append(btn, this.renderOutlineToggle(doc))
    // 展开过、还没收起的：大纲就挂在这一行下面。
    if (this.outlineOpen.has(doc.path)) li.append(this.renderOutlineList(doc))
    return li
  }

  /** 文件行右边那颗箭头。展开这篇文档的大纲 / 收起。 */
  private renderOutlineToggle(doc: DocBrief): HTMLButtonElement {
    const open = this.outlineOpen.has(doc.path)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `file-outline-toggle${open ? ' open' : ''}`
    btn.dataset.outlinePath = doc.path
    btn.setAttribute(
      'aria-label',
      isChinese() ? `${baseName(doc.path)} 的大纲` : `Outline of ${baseName(doc.path)}`
    )
    btn.setAttribute('aria-expanded', String(open))
    btn.innerHTML = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M4 2.5l3.5 3.5-3.5 3.5"/></svg>'
    return btn
  }

  /** 挂在文件行下面的那份大纲。 */
  private renderOutlineList(doc: DocBrief): HTMLElement {
    const ul = document.createElement('ul')
    ul.className = 'file-outline'
    ul.dataset.outlineOf = doc.path
    this.fillOutline(ul, doc, this.outlineCache.get(doc.path))
    return ul
  }

  /** 把标题填进大纲（或填一句提示）。 */
  private fillOutline(
    ul: HTMLElement,
    doc: DocBrief,
    items: { level: number; title: string; line?: number }[] | undefined
  ): void {
    ul.innerHTML = ''
    const note = (text: string): void => {
      const li = document.createElement('li')
      li.className = 'file-outline-note'
      li.textContent = text
      ul.append(li)
    }
    if (!items) {
      note(isChinese() ? '正在读取…' : 'Loading…')
      return
    }
    if (items.length === 0) {
      note(isChinese() ? '还没有标题' : 'No headings')
      return
    }
    for (const item of items) {
      const li = document.createElement('li')
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = item.title
      btn.title = item.title
      btn.style.paddingLeft = `${8 + (item.level - 1) * 10}px`
      btn.addEventListener('click', () => {
        if (item.line === undefined) return
        this.deps.revealHeading?.(doc.path, item.line)
      })
      li.append(btn)
      ul.append(li)
    }
  }

  /**
   * 展开 / 收起某一篇文件的大纲。
   *
   * 展开时现读一次正文：用户刚改过标题，缓存里的那份多半已经过时了。
   */
  private async toggleOutline(path: string): Promise<void> {
    const doc = this.docsByPath.get(path)
    if (!doc) return
    if (this.outlineOpen.has(path)) {
      this.outlineOpen.delete(path)
      this.repaintRow(path)
      return
    }
    this.outlineOpen.add(path)
    // 先把它挂上去、显示「正在读取…」：点了一下总得立刻有反应。
    this.repaintRow(path)
    try {
      const content = await this.deps.docContent?.(path)
      this.outlineCache.set(
        path,
        content == null ? [] : sourceOutline(content, outlineKindFor(path))
      )
    } catch {
      this.outlineCache.set(path, [])
    }
    if (this.outlineOpen.has(path)) this.repaintRow(path)
  }

  /** 只重画一行。展开大纲时用，不整列重画免得把用户点的行冲掉。 */
  private repaintRow(path: string): void {
    const doc = this.docsByPath.get(path)
    const li = this.listEl.querySelector<HTMLLIElement>(
      `.file-row[data-row-path="${CSS.escape(path)}"]`
    )
    if (!doc || !li) return
    li.replaceWith(this.renderRow(doc))
  }

  /**
   * 当前文档的内容变了：它的大纲要是正展开着，就地跟着更新。
   *
   * 改标题时大纲不跟着动，用户会以为大纲坏了。
   */
  refreshOutlineFor(path: string, content: string): void {
    if (!this.outlineOpen.has(path)) return
    this.outlineCache.set(path, sourceOutline(content, outlineKindFor(path)))
    // 重命名 / 新建输入框正开着的时候先别动这列：重画会把输入框换掉。
    if (this.renamingPath || this.creating) return
    this.repaintRow(path)
  }

  /** 面板里的一行文件按钮。 */
  private renderFileButton(doc: DocBrief): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.dataset.path = doc.path
    btn.dataset.id = doc.id

    const icon = document.createElement('span')
    icon.className = 'file-entry-icon file'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>'

    const label = document.createElement('span')
    label.className = 'file-entry-name'
    label.textContent = baseName(doc.path)

    btn.append(icon, label)

    // 路径：列表是扁平的，同名文件靠路径区分。放在名字后面，字号小一点。
    // 外层文档没有目录前缀，这一行就不写（写「根目录」反而是噪声，跟回收站一致）。
    const slash = doc.path.lastIndexOf('/')
    if (slash !== -1) {
      const dir = document.createElement('span')
      dir.className = 'file-entry-dir'
      dir.textContent = doc.path.slice(0, slash)
      btn.appendChild(dir)
    }

    // 已经有人加入的库：名字右边挂一截「共享」标签，跟共享来的库区分开看。
    if (this.deps.sharedOutIds?.().has(doc.id)) {
      const tag = document.createElement('span')
      tag.className = 'kb-tree-tag'
      tag.textContent = isChinese() ? '共享' : 'Shared'
      btn.appendChild(tag)
    }

    btn.title = doc.path
    if (doc.path === this.activePath) btn.classList.add('active')
    if (this.selected.has(doc.path)) btn.classList.add('selected')
    return btn
  }

  // ─── 交互 ───────────────────────────────────────────────────────────────

  private onClick(event: MouseEvent): void {
    const target = event.target as HTMLElement

    // 分组标题行：展开 / 收起这一组，不打开任何文档。
    const groupBtn = target.closest('button[data-group]') as HTMLButtonElement | null
    if (groupBtn) {
      this.toggleGroup(groupBtn.dataset.group ?? '')
      return
    }

    // 先看按的是不是「展开这篇大纲」那颗箭头。它也有 data- 属性，
    // 但它不是文件行本身：点它不该把文件打开。
    const outlineBtn = target.closest('button[data-outline-path]') as HTMLButtonElement | null
    if (outlineBtn) {
      this.pressedPath = null
      const path = outlineBtn.dataset.outlinePath
      if (path) void this.toggleOutline(path)
      return
    }

    const btn = target.closest('button[data-path]') as HTMLButtonElement | null
    let path = btn?.dataset.path ?? null
    if (!path) {
      // 按钮可能已经被重画换掉了（重画会 innerHTML='' 重建整列）。
      // 这种情况下 click 的目标是个已经脱离文档的节点，
      // 靠按下时记下的那一行还原。
      const detached = target instanceof Node && !target.isConnected
      if (detached && this.pressedPath) {
        path = this.pressedPath
      }
    }
    this.pressedPath = null
    if (!path) return

    // Ctrl / Cmd 点：加选或取消选。Shift 点：连选一段。
    if (event.ctrlKey || event.metaKey) {
      this.toggleSelect(path)
      return
    }
    if (event.shiftKey && this.anchor) {
      this.selectRange(this.anchor, path)
      return
    }
    this.clearSelection()
    this.deps.open(path)
  }

  /** 当前可见的文件路径，顺序跟显示顺序一致。折叠分组里的不算可见。 */
  private visibleFilePaths(): string[] {
    if (this.query.trim()) return this.visibleRows().map((doc) => doc.path)
    const paths: string[] = []
    for (const group of this.groups()) {
      if (this.collapsedGroups.has(group.key)) continue
      paths.push(...group.docs.map((doc) => doc.path))
    }
    return paths
  }

  private toggleSelect(path: string): void {
    if (this.selected.has(path)) this.selected.delete(path)
    else this.selected.add(path)
    this.anchor = path
    this.render()
  }

  private selectRange(from: string, to: string): void {
    const paths = this.visibleFilePaths()
    const start = paths.indexOf(from)
    const end = paths.indexOf(to)
    if (start === -1 || end === -1) {
      this.toggleSelect(to)
      return
    }
    const [low, high] = start <= end ? [start, end] : [end, start]
    for (const path of paths.slice(low, high + 1)) this.selected.add(path)
    this.anchor = to
    this.render()
  }

  private clearSelection(): void {
    if (this.selected.size === 0) return
    this.selected.clear()
    this.anchor = null
    this.render()
  }

  // ─── 右键菜单 ───────────────────────────────────────────────────────────

  private onContextMenu(event: MouseEvent): void {
    event.preventDefault()

    const groupBtn = (event.target as HTMLElement).closest('button[data-group]') as HTMLButtonElement | null
    if (groupBtn) {
      const key = groupBtn.dataset.group ?? ''
      this.showMenu(event, [
        {
          label: isChinese() ? '在此目录新建文档' : 'New document in this folder',
          run: () => this.startCreate(key)
        }
      ])
      return
    }

    const btn = (event.target as HTMLElement).closest('button[data-path]') as HTMLButtonElement | null
    if (!btn) {
      this.hideMenu()
      return
    }
    const path = btn.dataset.path!

    // 右键点在没选中的文件上：先只选它。点在已选中的文件上：保留整组选中。
    if (!this.selected.has(path)) {
      this.selected.clear()
      this.selected.add(path)
      this.anchor = path
      this.render()
    }

    const items: MenuItem[] = []
    if (this.selected.size > 1) {
      items.push({
        label: isChinese()
          ? `删除选中的 ${this.selected.size} 个文件`
          : `Delete ${this.selected.size} files`,
        run: () => void this.deleteSelected()
      })
    } else {
      items.push(
        { label: isChinese() ? '打开' : 'Open', run: () => this.deps.open(path) },
        {
          label: isChinese() ? '在新标签页打开' : 'Open in New Tab',
          run: () => this.deps.open(path, { newTab: true })
        },
        ...(this.deps.copyShareLink
          ? [
              {
                // 这个位置就叫「复制链接」，但给出的是一条能发出去的网址。
                // 桌面端没有注入这个依赖时才退回正文互链的 markdown 语法。
                label: isChinese() ? '复制链接' : 'Copy link',
                run: () => {
                  const doc = this.docsByPath.get(path)
                  if (doc) this.deps.copyShareLink!(doc.id, doc.title)
                }
              }
            ]
          : [
              {
                label: isChinese() ? '复制链接' : 'Copy link',
                run: () => void this.copyLink(path)
              }
            ]),
        ...(this.deps.share
          ? [
              {
                label: isChinese() ? '分享' : 'Share',
                run: () => {
                  const doc = this.docsByPath.get(path)
                  if (doc) this.deps.share!(doc.id, doc.path)
                }
              }
            ]
          : []),
        ...(this.deps.exportDoc
          ? [
              {
                label: isChinese() ? '导出 Markdown' : 'Export Markdown',
                run: () => this.deps.exportDoc!(path)
              }
            ]
          : []),
        { label: isChinese() ? '重命名' : 'Rename', run: () => this.startRename(path) },
        { label: isChinese() ? '删除' : 'Delete', run: () => void this.deleteSelected() }
      )
    }
    this.showMenu(event, items)
  }

  private showMenu(event: MouseEvent, items: MenuItem[]): void {
    this.showMenuAt(event.clientX, event.clientY, items, event)
  }

  /**
   * 弹出菜单并定位到指定坐标。
   *
   * 菜单是浮层（position: fixed），压在面板内容上面，不会把底下的
   * 搜索框或列表挤走。
   */
  private showMenuAt(x: number, y: number, items: MenuItem[], opener?: Event): void {
    getContextMenu().show(items, x, y, opener)
  }

  private hideMenu(): void {
    getContextMenu().hide()
  }

  // ─── 写操作 ─────────────────────────────────────────────────────────────

  /**
   * 开始新建文档：在面板顶部（搜索框上面）展开一行输入框。
   *
   * 用行内输入框而不是 window.prompt：prompt 是阻塞式原生弹窗，样式不受控，
   * 在 Electron 里更是直接不支持（Electron 移除了 prompt）。
   *
   * 输入框里可以写完整路径（notes/想法.md）。
   */
  /**
   * 开始新建文档。传了前缀（目录分组 key）就把新文档建在该目录下，
   * 输入框预填「前缀/」；不传就在外层新建。
   */
  startCreate(prefix = ''): void {
    if (this.creating) return
    this.creating = true
    this.createValue = prefix ? `${prefix}/` : ''
    this.createFinished = false
    this.hideMenu()
    this.newRow.hidden = false
    this.newRow.replaceChildren(this.createInput())
    this.focusCreateInput()
  }

  /** 新建那一行的输入框。 */
  private createInput(): HTMLElement {
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'file-create-input'
    input.value = this.createValue
    input.placeholder = isChinese() ? '文件名.md，或 目录/文件名.md' : 'name.md or dir/name.md'
    input.setAttribute('aria-label', isChinese() ? '新文档的路径' : 'Path for the new document')

    // 值实时存一份：提交那一步不保证还能读到 DOM。
    input.addEventListener('input', () => {
      this.createValue = input.value
    })

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        this.createValue = input.value
        void this.commitCreate(true)
        return
      }
      if (event.key === 'Escape') {
        // 拦下来：不然冒泡到 document 上那个 Escape 处理，
        // 输入框一失焦就触发提交，等于「按 Esc 反而把文件建了」。
        event.preventDefault()
        event.stopPropagation()
        this.cancelCreate()
      }
    })

    input.addEventListener('blur', () => {
      // 已经收尾就别再动值了：提交过一次之后输入框可能早就被换掉了。
      if (this.createFinished) return
      this.createValue = input.value
      window.setTimeout(() => void this.commitCreate(false), 0)
    })

    return input
  }

  /** 新建时把光标放进输入框。 */
  private focusCreateInput(): void {
    const input = this.newRow.querySelector<HTMLInputElement>('.file-create-input')
    if (!input) return
    input.focus()
  }

  /** 结束新建：收起那一行。 */
  private endCreate(): void {
    this.creating = false
    this.newRow.hidden = true
    this.newRow.replaceChildren()
    this.flushPaint()
  }

  /** 放弃新建。 */
  private cancelCreate(): void {
    this.createFinished = true
    this.endCreate()
  }

  /**
   * 提交新建。
   *
   * `explicit` 表示是用户主动按回车（true），还是只是失焦（false）。
   * 失焦时路径不合法就默默收掉：人已经走了，留个框在那儿只会让人莫名其妙。
   */
  private async commitCreate(explicit: boolean): Promise<void> {
    if (this.createFinished) return
    this.createFinished = true
    const value = this.createValue.trim()
    if (!value) {
      this.endCreate()
      return
    }

    // 路径补全：斜杠统一成正斜杠，首尾的斜杠去掉。
    let path = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!path) {
      this.endCreate()
      return
    }

    // 扩展名：没写就补 .md；写了支持的格式就照用；写了不支持的才拦下。
    const name = baseName(path)
    if (!isSupportedPath(name)) {
      if (hasExtension(name)) {
        if (!explicit) {
          this.endCreate()
          return
        }
        // 主动按回车：留着输入框让用户改。
        this.createFinished = false
        this.deps.error(isChinese() ? '不支持这种文件格式' : 'This file format is not supported')
        this.focusCreateInput()
        return
      }
      const slash = path.lastIndexOf('/')
      path = slash === -1 ? `${name}.md` : `${path.slice(0, slash + 1)}${name}.md`
    }

    // 先把输入框收掉，用户马上能看到列表回到正常状态。
    this.endCreate()

    try {
      await this.deps.create(path)
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * 开始重命名：那一行变成输入框。
   *
   * 用行内输入框而不是 window.prompt：prompt 是阻塞式原生弹窗，样式不受控，
   * 在 Electron 里更是直接不支持（Electron 移除了 prompt）。
   *
   * 输入框只改文件名，不改所在目录——路径里有目录就保留原样。
   */
  private startRename(path: string): void {
    const doc = this.docsByPath.get(path)
    if (!doc) {
      this.deps.error(isChinese() ? '找不到这份文档' : 'Document not found')
      return
    }
    const btn = this.listEl.querySelector<HTMLButtonElement>(
      `button[data-path="${CSS.escape(path)}"]`
    )
    const li = btn?.parentElement
    if (!btn || !li) {
      this.deps.error(isChinese() ? '找不到这份文档' : 'Document not found')
      return
    }
    this.renamingPath = path
    this.renameValue = baseName(path)
    this.renameFinished = false
    this.renameBtn = btn
    this.renameLi = li
    // 就地把那一行换成输入框。不重画整个列表：重画会把用户正在点的
    // 那个按钮换掉，那一次点击就丢了。
    li.replaceChildren(this.renameInput())
    this.focusRenameInput()
  }

  /** 重命名那一行的输入框。 */
  private renameInput(): HTMLElement {
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'file-rename-input'
    input.value = this.renameValue
    input.setAttribute('aria-label', isChinese() ? '新的文件名' : 'New file name')

    // 值实时存一份：提交那一步不保证还能读到 DOM。
    input.addEventListener('input', () => {
      this.renameValue = input.value
    })

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        this.renameValue = input.value
        void this.commitRename(true)
        return
      }
      if (event.key === 'Escape') {
        // 拦下来：不然冒泡到 document 上那个 Escape 处理，
        // 输入框一失焦就触发提交，等于「按 Esc 反而把名字改了」。
        event.preventDefault()
        event.stopPropagation()
        this.cancelRename()
      }
    })

    input.addEventListener('blur', () => {
      // 已经收尾就别再动值了：提交过一次之后输入框可能早就被换掉了。
      if (this.renameFinished) return
      this.renameValue = input.value
      // 键盘 Tab 走开时才会走到这里：指针那条路走的是 pointerdown。
      // 延后一拍再提交：blur 之后紧跟着的可能是 click，
      // 用户点着别的文件改名字时，那一次点击还得照常生效。
      window.setTimeout(() => void this.commitRename(false), 0)
    })

    return input
  }

  /**
   * 结束重命名：把输入框换回原来的按钮。
   *
   * 只动那一行，不重画整个列表：重画会把用户正在点的那个按钮换掉，
   * 那一次点击就丢了。列表里其他行原样留着，提交成功后由 refresh 统一重画。
   */
  private endRename(): void {
    this.renamingPath = null
    const btn = this.renameBtn
    const li = this.renameLi
    this.renameBtn = null
    this.renameLi = null
    if (btn && li) li.replaceChildren(btn)
    // 攒下的重画补上。指针还按着的话会自己延后到松开时再画。
    this.flushPaint()
  }

  /**
   * 提交重命名。
   *
   * `explicit` 表示是用户主动按回车（true），还是只是失焦（false）。
   * 区别在扩展名写错的时候：主动按回车就留着输入框让用户改，
   * 失焦的话人已经走了，留个框在那儿只会让人莫名其妙。
   */
  private async commitRename(explicit: boolean): Promise<void> {
    if (this.renameFinished) return
    this.renameFinished = true
    const path = this.renamingPath
    if (!path) return
    const value = this.renameValue.trim()

    // 清空了等于不改，直接收掉输入框。
    if (!value) {
      this.endRename()
      return
    }

    // 扩展名：没写就补 .md；写了支持的格式就照用；写了不支持的才拦下。
    let name = value
    if (!isSupportedPath(name)) {
      if (hasExtension(name)) {
        if (!explicit) {
          this.endRename()
          return
        }
        // 主动按回车：留着输入框让用户改。
        this.renameFinished = false
        this.deps.error(isChinese() ? '不支持这种文件格式' : 'This file format is not supported')
        this.listEl.querySelector<HTMLInputElement>('.file-rename-input')?.focus()
        return
      }
      name = `${name}.md`
    }

    const doc = this.docsByPath.get(path)
    if (!doc) {
      this.endRename()
      this.deps.error(isChinese() ? '找不到这份文档' : 'Document not found')
      return
    }

    // 先把输入框收掉，用户马上能看到列表回到正常状态。
    this.endRename()

    if (name === baseName(path)) return
    const slash = path.lastIndexOf('/')
    const nextPath = slash === -1 ? name : `${path.slice(0, slash + 1)}${name}`
    // 旧路径马上就不存在了，留在选中集合里只会指着一份不存在的文档。
    this.selected.delete(path)
    try {
      await this.deps.rename(doc.id, nextPath)
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
    }
  }

  /** 放弃重命名。 */
  private cancelRename(): void {
    this.renameFinished = true
    this.endRename()
  }

  private async deleteSelected(): Promise<void> {
    const paths = [...this.selected]
    if (paths.length === 0) return
    const label = paths.length === 1
      ? paths[0]
      : (isChinese() ? `${paths.length} 个文件` : `${paths.length} files`)
    const ok = await askConfirm(
      isChinese()
        ? { title: '删除到回收站？', body: `「${label}」会进回收站，之后还能恢复。`, okText: '删除' }
        : { title: 'Move to trash?', body: `"${label}" will go to the trash and can be restored later.`, okText: 'Delete' },
    )
    if (!ok) return
    this.hideMenu()
    this.selected.clear()
    this.anchor = null
    await this.deps.batch(async () => {
      for (const path of paths) {
        const doc = this.docsByPath.get(path)
        if (!doc) continue
        try {
          await this.deps.remove(doc.id)
        } catch (error) {
          this.deps.error(error instanceof Error ? error.message : String(error))
        }
      }
    })
  }

  /**
   * 复制文档链接。
   *
   * 复制的是一整段 markdown 链接（`[标题](/d/<id>)`），不是光秃秃的地址：
   * 粘到别的文档里，它就是一个能点的链接，点了就跳到这篇文档。
   * 只复制地址是没用的——编辑器只把 `[文字](地址)` 画成链接，
   * 裸地址粘进去就是一段普通文字。
   *
   * 链接里不带锚点：文档链接指的是「那一篇」，不是「那一篇里的某一段」。
   */
  private async copyLink(path: string): Promise<void> {
    const doc = this.docsByPath.get(path)
    if (!doc) {
      this.deps.error(isChinese() ? '找不到这份文档' : 'Document not found')
      return
    }
    const link = documentLinkMarkdown(doc.title.trim() || baseName(path), doc.id)
    // 两条路都走不通时（Clipboard API 被环境拒、execCommand 也不行），
    // 弹窗把链接选中给用户自己复制。只弹一句「复制失败」的话，
    // 用户手里还是空的——实测就是这么栽的。
    if (await copyText(link)) {
      this.deps.notify?.(isChinese() ? '已复制文档引用' : 'Reference copied')
      return
    }
    selectManualCopy(link)
  }
}
