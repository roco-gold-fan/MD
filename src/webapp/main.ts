// 网页版主程序。
import { askConfirm } from './confirm-dialog'
//
// 这个文件是「外壳」：标签栏、文件面板、大纲、自动保存、冲突处理。
// 编辑器内核（CodeMirror 6）、主题 CSS、查找面板全部从 src/renderer/ 复用，
// 外壳只管「文档在哪、什么时候存、冲突怎么办」。
//
// 与桌面端的关系：逻辑同源，实现分叉。桌面端的保存落在本地磁盘，
// 网页端的保存落在服务器；其余（自动保存队列的串行、冲突时先问用户、
// 切文档时清掉撤销栈）都是同一套纪律。

import {
  createEditor,
  focusEditor,
  getMarkdown,
  getEditorState,
  getEditorView,
  restoreEditorState,
  jumpToAnchor,
  jumpToLine,
  runFormatCommand,
  setDocument,
  setEditorEditable,
  setEditorPlaceholder,
  insertTextAtCursor
} from '../renderer/editor/editor'
import { SearchPanel } from '../renderer/editor/search-panel'
import { outlineKindFor, sourceOutline } from '../renderer/editor/outline'
import { applyTheme, loadSavedTheme } from '../renderer/themes/theme-manager'
import { applyEditorFont, loadSavedEditorFont, resetEditorFontSize, stepEditorFontSize } from '../renderer/editor/font-settings'
import { isChinese, setUiLanguage } from '../renderer/ui-language'
import {
  setLocalDocumentHandler,
  setLinkableDocumentProvider,
  setShareLinkHandler,
  setDocumentByIdHandler,
  type LinkableDocument
} from '../renderer/platform'
import '../renderer/themes/base.css'
import '../renderer/themes/premium.css'
import '../renderer/themes/editor-preview.css'
import '../renderer/themes/document.css'
import './app.css'

import { ApiClient, ApiError } from './api'
import { RealtimeClient } from './realtime'
import { ChangeBus, RemoteDocumentStore, type DocumentStore } from './store'
import { FilePanel } from './file-panel'
import { TrashPanel } from './trash-panel'
import { canUpload, readUpload } from './upload'
import { downloadText, safeFileName } from './download'
import {
  setupHtmlPreview,
  applyHtmlPreview,
  refreshHtmlPreview,
  repaintHtmlPreview,
  setHtmlPreviewContentProvider,
  setHtmlPreviewModeHandler,
  htmlPreviewIsOn
} from './html-preview'
import { applyStaticCopy, detectLang, saveLang, type WebLang } from './i18n'
import { createAgentKeysPanel } from './agent-keys'
import {
  SHORTCUT_COMMANDS, getBinding, isOverridden, hasOverride, matchCommand,
  bindShortcut, resetShortcut, resetAllShortcuts, comboLabels, comboFromEvent,
  setRecording, type ShortcutId, type KeyCombo
} from './shortcuts'
import { createPet } from './pet'
// 左上角那个方形标记：像素小电脑（就是明仔）。
// 图片要用 import 引进来，不能在 index.html 里写死路径：
// 那样 Vite 不会把它打进产物，页面上去请求的是一个不存在的地址。
import avatarUrl from './assets/avatar.png'
import type {
  DocumentRecord,
  JoinedKbView,
  KbMemberView,
  KbRole,
  KbShareView,
  SharedDocumentInfo
} from '../shared/types'
import { extensionOf } from '../shared/types'
import { copyText, selectManualCopy } from './clipboard'

// ─── 状态 ──────────────────────────────────────────────────────────────────

interface WebTab {
  id: string
  docId: string
  path: string
  title: string
  /** 服务端当前的版本号。保存时作为 baseVersion 发出去。 */
  version: number
  /** 本地有未保存的改动。 */
  dirty: boolean
  /** 编辑器状态（含撤销栈）。切标签时存取。 */
  editorState: ReturnType<typeof getEditorState>
  /** 服务端最后一次确认的内容。用来判断「是不是真的改了」。 */
  savedContent: string
  /** HTML 文档停在预览还是源码。只对 .html/.htm 有意义，其余恒 false。 */
  htmlPreview: boolean
  /**
   * 这份文档是共享来的（别人分享给我的库）。
   *
   * 与 readOnly 分开：共享来的也可能是「可编辑」档位。这个标记只回答
   * 「它是不是我的」，用来决定要不要订阅实时通道——实时通道按主人身份
   * 放行，成员去订只会拿到一句「文档不存在」。
   */
  shared: boolean
  /**
   * 这份文档现在只能看不能改。
   *
   * 服务端在写接口上也会拦（read 档位 PUT 回 403），这里只是让界面先说清楚：
   * 光标进不去、保存状态不会说「未保存」。
   */
  readOnly: boolean
  /** 共享库的主人名字。共享标签上要写「来自谁」。 */
  ownerName?: string
}

const api = new ApiClient()
const bus = new ChangeBus()
let store: DocumentStore
let realtime: RealtimeClient
let panel: FilePanel
let trashPanel: TrashPanel | null = null
/** 当前登录者资料：昵称修改后就地更新，侧栏与设置页一起跟上。 */
let currentUser: { id: string; email: string; displayName: string } | null = null

/** 查找面板。语言切了要跟着换（它的文案是自己画的）。 */
let searchPanel: SearchPanel | null = null
/** 登录页那几句文案的重画函数。语言切了要跟着换。 */
let applyAuthCopy: (() => void) | null = null

/** 空文档时编辑器里那句提示。语言切了要跟着换。 */
const EMPTY_EDITOR_PLACEHOLDER = {
  zh: '从左边挑一篇开始写，或者点「新建」建一个',
  en: 'Pick a document on the left, or hit New to start one'
}

/**
 * 批量操作深度。大于 0 时面板不刷新。
 *
 * 批量删除是逐个文档操作，每个都刷一次面板会把用户正在点的按钮冲掉，
 * 还慢。批量期间攒着，最后刷一次。
 */
let batchDepth = 0

const tabs: WebTab[] = []
let activeTabId: string | null = null
let nextTabId = 1

/** 当前标签是否有未保存改动。 */
let dirty = false
/** 递增计数器，用来识别「保存期间用户又改了」。 */
let documentRevision = 0
/** 正在进行的保存队列。同一时刻只有一个保存。 */
let saveQueue: Promise<unknown> = Promise.resolve()
let autosaveTimer: number | null = null
/** 冲突待处理中：暂停自动保存，让用户先决定。 */
let conflictPending = false
/** 程序性的内容替换（不是用户打字）。 */
let applyingProgrammaticChange = false
/** 侧栏当前停在文件还是回收站。 */
let panelMode: 'files' | 'trash' = 'files'

/** 设置页里的 Agent 钥匙面板。登录后建，切语言时重画。 */
let agentKeys: ReturnType<typeof createAgentKeysPanel> | null = null
/** 本机删掉的文档 id。用来分辨「我刚删的」和「别人删的」。 */
const localDeletes = new Set<string>()

const tabBarEl = () => document.getElementById('tab-bar') as HTMLElement
const saveStatusEl = () => document.getElementById('save-status') as HTMLElement
const editorScroller = () => document.querySelector<HTMLElement>('#editor .cm-scroller')

function activeTab(): WebTab | null {
  return tabs.find((tab) => tab.id === activeTabId) ?? null
}

// ─── 提示条 ────────────────────────────────────────────────────────────────

let toastTimer: number | null = null

function toast(message: string): void {
  const el = document.getElementById('toast') as HTMLElement
  el.textContent = message
  el.hidden = false
  if (toastTimer) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    el.hidden = true
  }, 4000)
}

// ─── 登录页 ────────────────────────────────────────────────────────────────

let authMode: 'login' | 'register' = 'login'

function setupAuthScreen(): void {
  const form = document.getElementById('auth-form') as HTMLFormElement
  const errorEl = document.getElementById('error') as HTMLElement
  void errorEl
  const errorBox = document.getElementById('auth-error') as HTMLElement
  const submit = document.getElementById('auth-submit') as HTMLButtonElement
  const toggle = document.getElementById('auth-toggle') as HTMLButtonElement
  const nameField = document.getElementById('auth-name-field') as HTMLElement
  const subtitle = document.getElementById('auth-subtitle') as HTMLElement
  const nameInput = document.getElementById('auth-name') as HTMLInputElement
  const emailInput = document.getElementById('auth-email') as HTMLInputElement
  const passwordInput = document.getElementById('auth-password') as HTMLInputElement

  const applyMode = (): void => {
    const zh = isChinese()
    nameField.hidden = authMode === 'login'
    subtitle.textContent = authMode === 'login'
      ? (zh ? '登录以继续' : 'Sign in to continue')
      : (zh ? '创建账号' : 'Create an account')
    submit.textContent = authMode === 'login'
      ? (zh ? '登录' : 'Sign in')
      : (zh ? '注册' : 'Sign up')
    toggle.textContent = authMode === 'login'
      ? (zh ? '没有账号？注册' : 'No account? Sign up')
      : (zh ? '已有账号？登录' : 'Have an account? Sign in')
    passwordInput.setAttribute('autocomplete', authMode === 'login' ? 'current-password' : 'new-password')
    errorBox.hidden = true
  }

  toggle.addEventListener('click', () => {
    authMode = authMode === 'login' ? 'register' : 'login'
    applyMode()
  })

  // 语言切了，这几句要重画。把重画函数交出去，外壳切语言时叫它。
  applyAuthCopy = applyMode

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    errorBox.hidden = true
    submit.disabled = true
    const email = emailInput.value.trim()
    const password = passwordInput.value
    const displayName = nameInput.value.trim()
    const task =
      authMode === 'login'
        ? api.login(email, password)
        : api.register(email, password, displayName)
    void task
      .then(() => {
        void enterApp()
      })
      .catch((error: unknown) => {
        const message = error instanceof ApiError ? error.message : String(error)
        errorBox.textContent = message
        errorBox.hidden = false
      })
      .finally(() => {
        submit.disabled = false
      })
  })

  applyMode()
}

// ─── 进入应用 ──────────────────────────────────────────────────────────────

// 左侧工作区底部的「当前是谁」。名字在登录/续期时存进 localStorage，
// 刷新后从那里取；取不到就把整行藏掉，不留一个空头像。
function paintAccountLabel(label: string): void {
  const row = document.getElementById('ws-user') as HTMLElement | null
  // 左上角标题位也跟当前登录者走：昵称优先，取不到就退回产品名。
  const titleEl = document.getElementById('ws-title')
  if (titleEl) titleEl.textContent = label || '明应开物'

  if (!row) return
  if (!label) {
    row.hidden = true
    return
  }
  row.hidden = false
  const nameEl = document.getElementById('ws-account')
  if (nameEl) nameEl.textContent = label
  const avatarEl = document.getElementById('ws-avatar')
  if (avatarEl) avatarEl.textContent = label.slice(0, 1).toUpperCase()
}

/** 用 currentUser 重画账号行：昵称优先，邮箱作为次要信息；拿不到资料就整行藏掉。 */
function paintAccount(): void {
  if (!currentUser) {
    paintAccountLabel('')
    return
  }
  const label = (currentUser.displayName || currentUser.email || '').trim()
  paintAccountLabel(label)
  const emailEl = document.getElementById('ws-account-email') as HTMLElement | null
  if (emailEl) emailEl.textContent = currentUser.displayName ? currentUser.email : ''
}

async function renderWorkspaceAccount(): Promise<void> {
  try {
    currentUser = await api.me()
  } catch {
    currentUser = null
  }
  paintAccount()
}

async function enterApp(): Promise<void> {
  const authScreen = document.getElementById('auth-screen') as HTMLElement
  const app = document.getElementById('app') as HTMLElement
  authScreen.hidden = true
  app.hidden = false
  renderWorkspaceAccount()

  // 设置页里的 Agent 钥匙面板：登录之后才能拉列表，所以放在这里而不是 boot。
  agentKeys = createAgentKeysPanel({ api, notify: toast })

  realtime = new RealtimeClient(
    {
      onChange: (change) => bus.emitChange(change),
      onDeleted: (docId, path) => bus.emitDeleted(docId, path),
      onTreeChanged: (path) => {
        bus.emitTreeChanged(path)
        void refreshPanel()
      },
      onStatus: (status) => {
        if (status === 'offline') toast('连接断开，正在重连…')
        if (status === 'online') toast('已连接')
      },
      onError: (message) => toast(message)
    },
    `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`
  )

  store = new RemoteDocumentStore(api, () => realtime.id)

  bus.onChange((change) => void applyExternalChange(change))
  bus.onDeleted((docId, path) => void handleExternalDelete(docId, path))

  // 本地文档链接（`路径.md#锚点`）在网页版由自己处理：桌面端走主进程，
  // 那边能按真实文件系统解析相对路径；网页版的路径是服务端的虚拟路径。
  setLocalDocumentHandler(handleLocalDocument)

  // 文档链接（`/d/<文档 id>`）：网页版有稳定的文档 id，桌面端没有
  // （本地磁盘上的文件只有路径，改个名链接就失效了）。
  setLinkableDocumentProvider(listLinkableDocuments)
  // 正文里的分享链接：点了就在这儿打开，不再开新标签页。
  setShareLinkHandler((code) => void openFromShareLink(code))
  setDocumentByIdHandler(handleDocumentLink)

  // AI 改写：只有网页版有（桌面端没有服务端，也没有存 Agent 配置的地方）。
  //
  // 入口是正文右下角那台小电脑（`createPet`），不是右键菜单。
  // 右键菜单里那两个 AI 入口已经删掉——小电脑是唯一入口，
  // 两个入口会让用户不知道该点哪个（design.md：同一类问题只允许一种主要解决方式）。
  createPet({
    host: document.getElementById('editor-body') as HTMLElement,
    api,
    notify: toast
  })

  // 编辑器一开始是空的：网页版的「没有文档」是常态，
  // 不该凭空给用户塞一份欢迎文件。占位提示告诉用户这里能写。
  await createEditor(
    'editor',
    () => {
      if (applyingProgrammaticChange) return
      setDirty()
      // 正文改了，右边那份大纲跟着改（标题打一半时先攒一下，别每按一键都重算）。
      queueOutline()
      // 只有预览开着才需要取全文刷新；源码模式下每次按键都 toString 一遍是白花钱。
      if (htmlPreviewIsOn()) refreshHtmlPreview(getMarkdown())
    },
    undefined,
    {
      doc: '',
      // 还没有打开任何文档：先锁着，等 openDocument 解锁。
      editable: false,
      placeholder: isChinese() ? EMPTY_EDITOR_PLACEHOLDER.zh : EMPTY_EDITOR_PLACEHOLDER.en
    }
  )

  // HTML 预览切换：内容来源就是编辑器当前文本；用户手动切时把模式记进标签。
  setupHtmlPreview()
  setHtmlPreviewContentProvider(() => getMarkdown())
  setHtmlPreviewModeHandler((on) => {
    const tab = activeTab()
    if (tab) tab.htmlPreview = on
  })

  panel = new FilePanel({
    listAll: () => store.listAll(),
    create: async (path) => {
      const doc = await store.create(path, '')
      await openDocument(doc)
      await panel.refresh()
      focusEditor()
      return doc
    },
    rename: async (docId, path) => {
      const doc = await store.rename(docId, path)
      applyRenamedDoc(doc)
      if (!batchDepth) await panel.refresh()
      return doc
    },
    remove: async (docId) => {
      if (!await flushTab(docId)) return
      const wasOpen = tabs.some((tab) => tab.docId === docId)
      if (wasOpen) localDeletes.add(docId)
      await store.remove(docId)
      await closeTab(docId)
      if (!batchDepth) await panel.refresh()
    },
    open: (path, options) => void openByPath(path, options?.newTab ?? false),
    pickFiles: () => {
      pickFilesToUpload()
    },
    // 文件行旁边那颗箭头要读这篇文档的正文，用来画它自己的大纲。
    // 正在编辑的那篇拿编辑器里的实时内容：用户刚改的标题还没存进库。
    docContent: async (path) => {
      const tab = tabs.find((item) => item.path === path)
      if (tab && tab.id === activeTabId) return getMarkdown()
      try {
        const doc = await api.readDocumentByPath(path)
        return doc?.content ?? null
      } catch {
        return null
      }
    },
    // 在大纲里点了某个标题：可能这篇还没打开，先打开再跳行。
    revealHeading: (path, line) => {
      void openByPath(path, false).then(() => {
        // 等编辑器真的换成这篇了再跳。这里用定时器而不是 rAF：
        // 窗口在后台时 rAF 会被挂起，回调永远不来，点了就像没反应。
        const target = tabs.find((tab) => tab.path === path)?.id
        let tries = 0
        const tick = (): void => {
          const settled = !target || activeTabId === target
          if (settled || tries++ > 30) {
            jumpToLine(line)
            return
          }
          setTimeout(tick, 40)
        }
        setTimeout(tick, 0)
      })
    },
    error: (message) => toast(message),
    notify: (message) => toast(message),
    batch: async (fn: () => Promise<void>) => {
      batchDepth++
      try { await fn() } finally { batchDepth-- }
      await panel.refresh()
    },
    // 导出 Markdown：拿到用户电脑上去。
    exportDoc: (path: string) => void exportDocumentAsMarkdown(path),
    // 右键菜单里的「分享（只读）」：生成一串分享码给同事。
    share: (docId: string) => void openShareDialog(docId),
    // 「共享」标签只在真有人加入过之后才挂：只建了链接、还没人进来，不算共享。
    sharedOutIds: () =>
      new Set(
        ownedKbShares.filter((item) => item.memberCount > 0).map((item) => item.documentId)
      ),
    // 右键菜单里的「复制分享链接」：直接给一条别人点开就能读的网址。
    copyShareLink: (docId: string) => void copyShareLinkOf(docId)
  })

  trashPanel = new TrashPanel({
    list: () => store.listTrash(),
    restore: async (docId) => {
      await store.restore(docId)
      // 恢复后这份文档回到文件树里了：文件面板要跟着重画。
      await panel.refresh()
    },
    purge: async (docId) => {
      await store.purge(docId)
    },
    restoreMany: async (docIds) => {
      const result = await store.restoreMany(docIds)
      // 有成功恢复的条目，文件树要跟着重画。
      if (result.restored.length > 0) await panel.refresh()
      return result
    },
    purgeMany: async (docIds) => store.purgeMany(docIds),
    purgeAllTrash: async () => store.purgeAllTrash(),
    error: (message) => toast(message)
  })

  const search = new SearchPanel()
  search.setLanguage(isChinese() ? 'zh' : 'en')
  searchPanel = search
  setupKeyboardShortcuts()
  setupShortcutRecorder()
  ;(document.getElementById('search-btn') as HTMLButtonElement).addEventListener('click', () => {
    search.show()
  })

  applyTheme(loadSavedTheme())

  // WS 每次连接都取一次有效令牌，过期了自动刷新。
  realtime.connect(() => api.getAccessToken())

  await panel.refresh()
  // 深链接（?d=<id>）优先：地址里点了哪篇就开哪篇。
  // 没有深链接就回到上次写的那篇（没记录取第一篇）——
  // 右边是常驻的编辑器，一进来就对着空白说不过去。

  // 深链接（`?d=<文档 id>`）在这里处理，而不是在 boot 里：
  // 未登录时地址要留着，等用户登录完再打开那篇文档——
  // 否则登录之后那条地址里的 id 就丢了。
  await handleDeepLink()
  if (!activeTabId) await ensureEditorDoc()
  // 共享库那棵树和右上角那颗「成员」要数据：进来先拉一次。
  await refreshSharedKbs()
}

// ─── 快捷键 ──────────────────────────────────────────────────────────────────

/**
 * 应用级快捷键。键位跟桌面端菜单保持一致（见 src/main/index.ts）；
 * 网页版没有菜单栏，这里在 document 上统一听一次。
 *
 * 输入框 / 下拉框里不抢快捷键——CodeMirror 的隐藏 textarea 是编辑器内部，
 * 格式命令照常走。
 */
function setupKeyboardShortcuts(): void {
  document.addEventListener('keydown', (event) => {
    const target = event.target
    if (
      target instanceof HTMLElement &&
      target.closest('input, textarea, select, [contenteditable="true"]') &&
      !target.closest('.cm-editor')
    ) {
      return
    }
    const id = matchCommand(event)
    if (!id) return
    event.preventDefault()
    dispatchShortcut(id)
  })
}

/** 按命令 id 分发到既有动作：复用顶栏按钮 / 格式命令 / 字号函数。 */
function dispatchShortcut(id: ShortcutId): void {
  switch (id) {
    case 'save':
      void saveActiveTab()
      break
    case 'new':
      document.getElementById('new-doc-btn')?.click()
      break
    case 'closeTab':
      if (activeTabId) void closeTabById(activeTabId)
      break
    case 'find':
      searchPanel?.show()
      break
    case 'bold':
      runFormatCommand('bold')
      break
    case 'italic':
      runFormatCommand('italic')
      break
    case 'inlineCode':
      runFormatCommand('inlineCode')
      break
    case 'strikethrough':
      runFormatCommand('strikethrough')
      break
    case 'link':
      runFormatCommand('link')
      break
    case 'bulletList':
      runFormatCommand('bulletList')
      break
    case 'orderedList':
      runFormatCommand('orderedList')
      break
    case 'togglePanel':
      document.getElementById('file-toggle-btn')?.click()
      break
    case 'zoomIn':
      stepEditorFontSize(1)
      break
    case 'zoomOut':
      stepEditorFontSize(-1)
      break
    case 'zoomReset':
      resetEditorFontSize()
      break
  }
}

interface Recorder {
  id: ShortcutId
  button: HTMLButtonElement
  onKeyDown: (event: KeyboardEvent) => void
}

let recorder: Recorder | null = null

/** 把组合键画进一颗按钮：mod 占位按 UA 换成 ⌘ / Ctrl。 */
function renderKeyLabels(container: HTMLElement, combo: KeyCombo): void {
  container.replaceChildren()
  const mod = /Mac/i.test(navigator.userAgent) ? '⌘' : 'Ctrl'
  const labels = comboLabels(combo)
  labels.forEach((label, index) => {
    const kbd = document.createElement('kbd')
    kbd.textContent = label === 'mod' ? mod : label
    if (label === 'mod') kbd.classList.add('mod-key')
    container.appendChild(kbd)
    if (index < labels.length - 1) {
      const sep = document.createElement('span')
      sep.className = 'shortcut-sep'
      sep.textContent = '+'
      container.appendChild(sep)
    }
  })
}

/** 重画设置页快捷键列表：可点录键，改过的给单项恢复钮。 */
function paintShortcutList(): void {
  const list = document.getElementById('shortcut-list')
  if (!list) return
  const zh = isChinese()
  list.replaceChildren()

  for (const cmd of SHORTCUT_COMMANDS) {
    const row = document.createElement('div')
    row.className = 'shortcut-row' + (isOverridden(cmd.id) ? ' modified' : '')

    const label = document.createElement('span')
    label.className = 'shortcut-label'
    label.textContent = zh ? cmd.zh : cmd.en
    row.appendChild(label)

    const right = document.createElement('span')
    right.className = 'shortcut-right'

    const keys = document.createElement('button')
    keys.type = 'button'
    keys.className = 'shortcut-keys'
    keys.dataset.command = cmd.id
    keys.title = zh ? '点击修改快捷键，Esc 取消' : 'Click to change, Esc to cancel'
    renderKeyLabels(keys, getBinding(cmd.id))
    right.appendChild(keys)

    if (isOverridden(cmd.id)) {
      const reset = document.createElement('button')
      reset.type = 'button'
      reset.className = 'shortcut-reset'
      reset.textContent = zh ? '恢复默认' : 'Reset'
      reset.addEventListener('click', () => {
        resetShortcut(cmd.id)
        paintShortcutList()
      })
      right.appendChild(reset)
    }

    row.appendChild(right)
    list.appendChild(row)
  }

  const resetAll = document.getElementById('shortcut-reset-all') as HTMLButtonElement | null
  if (resetAll) {
    resetAll.hidden = !hasOverride()
    resetAll.textContent = zh ? '全部恢复默认' : 'Reset all'
  }
}

/** 列表点击：点到某颗键位按钮进入录制态；全部恢复默认也在这里绑。 */
function setupShortcutRecorder(): void {
  const list = document.getElementById('shortcut-list')
  if (list) {
    list.addEventListener('click', (event) => {
      const keys = (event.target as HTMLElement).closest('button.shortcut-keys') as HTMLButtonElement | null
      if (!keys) return
      const id = keys.dataset.command as ShortcutId
      startRecording(id, keys)
    })
  }

  const resetAll = document.getElementById('shortcut-reset-all') as HTMLButtonElement | null
  resetAll?.addEventListener('click', () => {
    resetAllShortcuts()
    paintShortcutList()
  })
}

function startRecording(id: ShortcutId, button: HTMLButtonElement): void {
  stopRecording()
  recorder = {
    id,
    button,
    onKeyDown: (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        stopRecording()
        paintShortcutList()
        return
      }
      const combo = comboFromEvent(event)
      if (!combo) return
      if (!combo.mod && !combo.alt) {
        flashRecording(button, isChinese() ? '需配 Ctrl/⌘ 或 Alt' : 'Need Ctrl/⌘ or Alt')
        return
      }
      const result = bindShortcut(id, combo)
      if (!result.ok) {
        const conflict = SHORTCUT_COMMANDS.find((cmd) => cmd.id === result.conflictWith)
        const reason = conflict
          ? isChinese() ? `与「${conflict.zh}」冲突` : `Conflicts: ${conflict.en}`
          : isChinese() ? '快捷键冲突' : 'Shortcut conflict'
        flashRecording(button, reason)
        return
      }
      stopRecording()
      paintShortcutList()
    }
  }
  setRecording(id)
  button.classList.add('recording')
  button.replaceChildren()
  const kbd = document.createElement('kbd')
  kbd.textContent = isChinese() ? '按键…' : 'Press…'
  button.appendChild(kbd)
  document.addEventListener('keydown', recorder.onKeyDown, true)
}

function stopRecording(): void {
  if (!recorder) return
  document.removeEventListener('keydown', recorder.onKeyDown, true)
  setRecording(null)
  recorder = null
}

function flashRecording(button: HTMLButtonElement, text: string): void {
  button.replaceChildren()
  const kbd = document.createElement('kbd')
  kbd.className = 'conflict'
  kbd.textContent = text
  button.appendChild(kbd)
}

// ─── 上传 ──────────────────────────────────────────────────────────────────

/**
 * 打开文件选择框。
 *
 * 选完的文件由 `handleUploadInput` 处理。上传并进「新建」菜单，不单独占一颗按钮：
 * 它跟新建是同一类动作（往文件列表里加东西）。
 */
function pickFilesToUpload(): void {
  const input = document.getElementById('file-upload-input') as HTMLInputElement
  input.value = ''
  input.click()
}

/**
 * 处理一批文件（选择框和拖拽进来的都走这里）。
 *
 * 一次上传多个文件时，逐个处理：一个失败不挡住后面的——用户选了五个文件，
 * 第四个格式不对，不能让前三个白传。
 */
async function uploadFiles(files: File[]): Promise<void> {
  if (files.length === 0) return

  const rejected = files.filter((file) => !canUpload(file.name))
  const accepted = files.filter((file) => canUpload(file.name))

  for (const file of rejected) {
    toast(isChinese()
      ? `「${file.name}」这个格式不支持`
      : `"${file.name}" is not a supported format`)
  }
  if (accepted.length === 0) return

  let uploaded = 0
  for (const file of accepted) {
    try {
      const { name, content } = await readUpload(file)
      const result = await store.upload(name, content)
      uploaded++
      // 撞名时服务端会改名（`报告.md` → `报告 (2).md`），
      // 用它返回的最终路径，不要用原始文件名。
      if (result.path !== name) {
        toast(isChinese()
          ? `「${name}」已存在，改名为「${result.path}」`
          : `"${name}" already existed, renamed to "${result.path}"`)
      }
      // 传完第一个就打开它：用户传文件是为了看它。
      if (uploaded === 1) await openDocument(result.document)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    }
  }
  await panel.refresh()
}

async function handleUploadInput(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  await uploadFiles(Array.from(input.files ?? []))
}

// ─── 拖拽上传 ────────────────────────────────────────────────────────────────

/**
 * 把文件直接拖进窗口上传。
 *
 * 拖进应用任意位置都接收：判断 dataTransfer 里有没有文件，没有（比如拖的是
 * 网页链接、文字）就不拦。 dragover 必须 preventDefault，否则浏览器会用默认行为
 * 打开文件、把当前页面顶掉。进入时给一层提示遮罩，松开或离开后去掉。
 */
function setupDragUpload(): void {
  let dragDepth = 0

  const overlay = document.createElement('div')
  overlay.id = 'drop-overlay'
  overlay.hidden = true
  overlay.textContent = isChinese() ? '松开即可上传到知识库' : 'Drop to upload to the library'
  document.body.append(overlay)

  const hasFiles = (event: DragEvent): boolean =>
    Array.from(event.dataTransfer?.types ?? []).includes('Files')

  document.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    dragDepth++
    overlay.hidden = false
  })
  document.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  })
  document.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0) overlay.hidden = true
  })
  document.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return
    event.preventDefault()
    dragDepth = 0
    overlay.hidden = true
    const files = Array.from(event.dataTransfer?.files ?? [])
    void uploadFiles(files)
  })
}

// ─── 文档打开与切换 ────────────────────────────────────────────────────────

/** 上次打开过的那一篇。侧栏树在，用户回来时不该再从空白开始。 */
const LAST_DOC_KEY = 'colamd:last-doc'

function rememberLastDoc(path: string): void {
  try {
    localStorage.setItem(LAST_DOC_KEY, path)
  } catch {
    // 存不下就算了，下次退回「取第一篇」。
  }
}

function lastDocPath(): string | null {
  try {
    return localStorage.getItem(LAST_DOC_KEY)
  } catch {
    return null
  }
}

/**
 * 手上没有开着的文档时，替用户挑一篇打开。
 *
 * 右边是常驻的编辑器，点「知识库」要的是「能写」，不是先对着一片空白找入口。
 * 打开过哪篇就回哪篇，没记录取列表第一篇；一篇都没有就停在空编辑器上，
 * 那里本来就有占位提示——不替用户往列表里塞东西。
 */
async function ensureEditorDoc(): Promise<void> {
  // 手上开着共享库时点「知识库」，要换回自己那篇：否则左边列着自己的文件、
  // 右边还是别人那篇，看着像串了。
  const current = activeTab()
  if (activeTabId && current && !current.shared) {
    focusEditor()
    return
  }
  const ownTab = tabs.find((tab) => !tab.shared && !tab.dirty) ?? tabs.find((tab) => !tab.shared)
  if (ownTab) {
    await activateTab(ownTab.id)
    return
  }
  if (activeTabId) {
    // 自己的库里一篇都没开着：下面会从列表里挑，挑不到就先停在这一篇上。
    focusEditor()
    return
  }
  try {
    const docs = await store.listAll()
    const remembered = lastDocPath()
    const picked = docs.find((doc) => doc.path === remembered) ?? docs[0]
    if (!picked) {
      await panel.refresh()
      return
    }
    await openByPath(picked.path, false)
  } catch {
    // 读不出来就停在空编辑器上，占位提示还在。
  }
}

async function openDocument(
  doc: DocumentRecord,
  newTab = false,
  shared?: SharedDocumentInfo
): Promise<void> {
  // 打开文档一定回到正文页：用户要的是「能写」，不该停在设置或回收站上。
  // 共享来的文档也一样：能读，只是写不进去。
  showMainView?.('files')
  const existing = tabs.find((tab) => tab.docId === doc.id)
  if (existing && !newTab) {
    await activateTab(existing.id)
    return
  }

  const tab: WebTab = {
    id: `tab-${nextTabId++}`,
    docId: doc.id,
    path: doc.path,
    title: doc.title,
    version: doc.version,
    dirty: false,
    editorState: null,
    savedContent: doc.content,
    htmlPreview: false,
    shared: shared !== undefined,
    readOnly: shared?.readOnly ?? false,
    ownerName: shared?.ownerName
  }
  tabs.push(tab)
  rememberLastDoc(tab.path)
  await activateTab(tab.id)
  // 共享来的库不订阅实时通道：订阅是按主人身份放行的，用成员身份去订
  // 服务端只会回一句「文档不存在」，在用户眼前变成一条莫名其妙的报错。
  // 刷新交给「重新打开」——共享页本来也不需要跟着别人边写边跳。
  // 注意这里判的是 shared，不是 readOnly：可编辑档位的库也是别人的。
  if (!tab.shared) realtime.subscribe(doc.id, doc.version)
  if (tab.readOnly) {
    toast(
      isChinese()
        ? `「${tab.ownerName ?? '同事'}」共享的知识库，只能查看`
        : `Shared by ${tab.ownerName ?? 'a teammate'} — read-only`
    )
  } else if (tab.shared) {
    toast(
      isChinese()
        ? `「${tab.ownerName ?? '同事'}」共享的知识库，你可以改`
        : `Shared by ${tab.ownerName ?? 'a teammate'} — you can edit`
    )
  }
}

async function activateTab(id: string): Promise<void> {
  if (id === activeTabId) return
  const target = tabs.find((tab) => tab.id === id)
  if (!target) return

  captureActiveTab()
  // 离开前先把手上的改动存掉，跟桌面端同一条纪律：切走不能丢字。
  await saveActiveTab()

  applyingProgrammaticChange = true
  try {
    // 连格式一起换：JSON、HTML 走源码模式，markdown 走所见即所得。
    setDocument(target.savedContent, extensionOf(target.path), true)
  } finally {
    applyingProgrammaticChange = false
  }

  activeTabId = target.id
  dirty = target.dirty
  documentRevision = 0
  conflictPending = false

  if (target.editorState) {
    applyingProgrammaticChange = true
    try {
      restoreEditorState(target.editorState)
    } finally {
      applyingProgrammaticChange = false
    }
  }

  renderTabBar()
  updateSaveStatus()
  updateWordCount()
  renderOutline()
  updateFileTitle()
  panel.setActivePath(target.path)
  syncEditorEditable()
  // 预览切换按这份文档自己的模式呈现：非 HTML 会自动收起。
  applyHtmlPreview(target.path, target.htmlPreview, getMarkdown())
  focusEditor()
}

/**
 * 编辑器能不能打字。
 *
 * 没有打开文档时要锁：空编辑器里能打字，但没有文档可存，用户打的字会显示成
 * 「未保存」，却哪儿都存不下去，看着像存了其实丢了。
 */
function syncEditorEditable(): void {
  const tab = activeTab()
  // 共享来的库只读：光标进不去，用户就不会以为能改。
  setEditorEditable(activeTabId !== null && !tab?.readOnly)
}

function captureActiveTab(): void {
  const tab = activeTab()
  if (!tab) return
  tab.dirty = dirty
  tab.editorState = getEditorState()
  tab.savedContent = getMarkdown()
  tab.htmlPreview = htmlPreviewIsOn()
}

/** 标签左侧的小文档图标：HTML 用代码角标，其余用普通文档。 */
function tabIconSvg(tab: WebTab): string {
  const ext = extensionOf(tab.path)
  if (ext === '.html' || ext === '.htm') {
    return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 5.5 3 8l2.5 2.5M10.5 5.5 13 8l-2.5 2.5M8.7 4.8 7.3 11.2"/></svg>'
  }
  return '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>'
}

function renderTabBar(): void {
  const bar = tabBarEl()
  bar.innerHTML = ''
  for (const tab of tabs) {
    const entry = document.createElement('div')
    entry.className = 'tab-entry'
    entry.dataset.tabId = tab.id
    entry.setAttribute('role', 'tab')
    if (tab.id === activeTabId) {
      entry.classList.add('active')
      entry.setAttribute('aria-selected', 'true')
    }
    if (tab.dirty) entry.classList.add('dirty')
    const icon = document.createElement('span')
    icon.className = 'tab-entry-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = tabIconSvg(tab)
    const name = document.createElement('span')
    name.className = 'tab-entry-name'
    name.textContent = tab.title
    name.title = tab.path
    // 关闭按钮：常显浅灰，悬停加深；浮在卡片右侧，不占位。
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'tab-entry-close'
    close.setAttribute('aria-label', isChinese() ? '关闭标签页' : 'Close tab')
    close.append(closeGlyph())
    entry.append(icon, name)
    // 共享来的库在标签上也标一句「只读」：点进去之前就知道改不了。
    if (tab.readOnly) {
      const badge = document.createElement('span')
      badge.className = 'tab-entry-badge'
      badge.textContent = isChinese() ? '只读' : 'Read-only'
      entry.append(badge)
    }
    // 只开着一篇时不给叉：那是用户正在写的知识库，关掉就回到空白页面。
    // 要离开就点左边的「返回知识库」，两件事分开。
    if (tabs.length > 1) entry.append(close)
    entry.addEventListener('click', (event) => {
      // 点的是关闭键就别顺手把标签切过去：关了就没了。
      if ((event.target as HTMLElement).closest('.tab-entry-close')) {
        void closeTabById(tab.id)
        return
      }
      void activateTab(tab.id)
    })
    bar.append(entry)
  }
  // 标签一换，右上角那颗「成员」就该跟着换：这一篇到底是不是共享库。
  paintPeopleButton()
}

/** 关闭键上的叉。跟桌面端同一份画法。 */
function closeGlyph(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('width', '9')
  svg.setAttribute('height', '9')
  svg.setAttribute('viewBox', '0 0 9 9')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.3')
  svg.setAttribute('stroke-linecap', 'round')
  for (const [x1, y1, x2, y2] of [['1.6', '1.6', '7.4', '7.4'], ['7.4', '1.6', '1.6', '7.4']]) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line')
    line.setAttribute('x1', x1); line.setAttribute('y1', y1); line.setAttribute('x2', x2); line.setAttribute('y2', y2)
    svg.append(line)
  }
  return svg
}

/**
 * 关掉一个标签页。
 *
 * 先把没存的字存掉再关：用户可能刚打完字就来点关闭，
 * 那几个字要是没落库就关了，等于白打。
 */
async function closeTabById(tabId: string): Promise<void> {
  const tab = tabs.find((item) => item.id === tabId)
  if (!tab) return
  if (!await flushTab(tab.docId)) return
  await closeTab(tab.docId)
}

// ─── 保存 ──────────────────────────────────────────────────────────────────

function setDirty(): void {
  documentRevision += 1
  dirty = true
  markActiveTabDirty()
  updateSaveStatus()
  scheduleAutosave()
}

function markActiveTabDirty(): void {
  const tab = activeTab()
  if (!tab) return
  tab.dirty = dirty
  const entry = tabBarEl().querySelector(`.tab-entry[data-tab-id="${tab.id}"]`)
  entry?.classList.toggle('dirty', dirty)
}

function updateSaveStatus(): void {
  const el = saveStatusEl()
  el.classList.remove('pending', 'saved')
  const tab = activeTab()
  if (tab?.readOnly) {
    el.textContent = isChinese() ? '只读 · 共享库' : 'Read-only · shared'
    el.classList.add('saved')
    return
  }
  if (dirty) {
    el.textContent = isChinese() ? '未保存' : 'Unsaved'
    el.classList.add('pending')
  } else {
    el.textContent = ''
  }
}

/** 保存文档。 */
async function scopeSave(
  docId: string,
  content: string,
  baseVersion: number
): Promise<{ ok: boolean; document?: DocumentRecord; conflict?: { baseVersion: number; currentVersion: number; content: string } }> {
  return store.save(docId, content, baseVersion)
}

/** 串行化保存：同一时刻只有一个在进行，顺序不乱。 */
function enqueueSave<T>(operation: () => Promise<T>): Promise<T> {
  const next = saveQueue.then(operation, operation)
  saveQueue = next.then(() => undefined, () => undefined)
  return next
}

function scheduleAutosave(): void {
  const tab = activeTab()
  if (!tab) return
  // 冲突待处理时暂停自动保存：用户还没决定留哪一份，不能替他存。
  if (conflictPending) return
  if (autosaveTimer) window.clearTimeout(autosaveTimer)
  autosaveTimer = window.setTimeout(() => {
    autosaveTimer = null
    void runAutosave()
  }, 1000)
}

async function runAutosave(): Promise<void> {
  const tab = activeTab()
  if (!tab || !dirty || tab.readOnly) return
  const revision = documentRevision
  const content = getMarkdown()
  const result = await enqueueSave(() => scopeSave(tab.docId, content, tab.version))
  if (revision !== documentRevision) {
    // 保存期间用户又改了：这份内容已经过时，等下一次自动保存。
    scheduleAutosave()
    return
  }
  if (!result.ok) {
    if (result.conflict) {
      raiseConflict(result.conflict)
      return
    }
    toast(isChinese() ? '保存失败' : 'Save failed')
    return
  }
  tab.version = result.document!.version
  tab.savedContent = content
  dirty = false
  markActiveTabDirty()
  updateSaveStatus()
  realtime.reportVersion(tab.docId, tab.version)
}

/** 切走标签前把手上的改动存掉。 */
async function saveActiveTab(): Promise<void> {
  const tab = activeTab()
  if (!tab || !dirty || tab.readOnly) return
  const content = getMarkdown()
  const result = await enqueueSave(() => scopeSave(tab.docId, content, tab.version))
  if (!result.ok) {
    if (result.conflict) {
      raiseConflict(result.conflict)
      return
    }
    toast(isChinese() ? '保存失败' : 'Save failed')
    return
  }
  tab.version = result.document!.version
  tab.savedContent = content
  dirty = false
  markActiveTabDirty()
  updateSaveStatus()
  realtime.reportVersion(tab.docId, tab.version)
}

/**
 * 存掉某个标签里还没落库的改动。
 *
 * 删文档前要调：用户可能刚打完字就点了删除，那几个字要是没存就丢了。
 * 返回 false 表示没存成（冲突或出错），这时不该继续删。
 */
async function flushTab(docId: string): Promise<boolean> {
  const tab = tabs.find((item) => item.docId === docId)
  if (!tab || !tab.dirty) return true
  // 共享库没有「我的改动」要存，直接放行后面的动作（比如关标签）。
  if (tab.readOnly) return true
  const content = tab.id === activeTabId ? getMarkdown() : tab.savedContent
  const result = await enqueueSave(() => scopeSave(tab.docId, content, tab.version))
  if (!result.ok) {
    if (result.conflict) raiseConflict(result.conflict)
    else toast(isChinese() ? '保存失败，没删' : 'Save failed, not deleted')
    return false
  }
  tab.version = result.document!.version
  tab.savedContent = content
  tab.dirty = false
  if (tab.id === activeTabId) {
    dirty = false
    markActiveTabDirty()
    updateSaveStatus()
  }
  realtime.reportVersion(tab.docId, tab.version)
  return true
}

// ─── 冲突 ──────────────────────────────────────────────────────────────────

interface PendingConflict {
  docId: string
  mine: string
  theirs: string
  theirVersion: number
}

let pendingConflict: PendingConflict | null = null

/**
 * 冲突：两份内容都在，用户自己选。
 *
 * 这条纪律来自 PRINCIPLES.md 第 2 条：数据丢失类问题优先级最高。
 * 所以这里绝不静默覆盖——既不用服务器的覆盖用户的，也不用用户的覆盖服务器的。
 */
function raiseConflict(conflict: { baseVersion: number; currentVersion: number; content: string }): void {
  const tab = activeTab()
  if (!tab) return
  conflictPending = true
  if (autosaveTimer) {
    window.clearTimeout(autosaveTimer)
    autosaveTimer = null
  }
  // mine 只存快照作兜底：弹窗期间用户可能继续打字，真正提交时以编辑器当前内容为准。
  pendingConflict = {
    docId: tab.docId,
    mine: getMarkdown(),
    theirs: conflict.content,
    theirVersion: conflict.currentVersion
  }
  const dialog = document.getElementById('conflict-dialog') as HTMLElement
  dialog.hidden = false
}

/** 取冲突时「我的」内容：冲突标签仍在前台就读编辑器当前内容，否则用快照兜底。 */
function resolveMine(conflict: PendingConflict): string {
  const tab = activeTab()
  if (tab && tab.docId === conflict.docId) return getMarkdown()
  return conflict.mine
}

function setupConflictDialog(): void {
  const dialog = document.getElementById('conflict-dialog') as HTMLElement
  const close = document.getElementById('conflict-close') as HTMLButtonElement
  const keepMine = document.getElementById('conflict-keep-mine') as HTMLButtonElement
  const takeTheirs = document.getElementById('conflict-take-theirs') as HTMLButtonElement

  const hide = (): void => {
    dialog.hidden = true
    pendingConflict = null
    conflictPending = false
  }

  close.addEventListener('click', hide)

  keepMine.addEventListener('click', () => {
    const conflict = pendingConflict
    hide()
    if (!conflict) return
    // 保留我的：以服务器当前版本号为基准重新提交，把我的内容盖上去。
    // 用 resolveMine 而非 conflict.mine：弹窗期间继续打的字也要保留。
    const mine = resolveMine(conflict)
    const tab = tabs.find((item) => item.docId === conflict.docId)
    if (!tab) return
    tab.version = conflict.theirVersion
    void enqueueSave(() => scopeSave(tab.docId, mine, tab.version)).then((result) => {
      if (!result.ok) {
        toast(isChinese() ? '覆盖失败，请重试' : 'Overwrite failed')
        return
      }
      tab.version = result.document!.version
      // 存的是 mine（弹窗时的真实内容），savedContent 也要跟着它走。
      // 写成 conflict.mine 就把弹窗期间继续打的字抹掉了。
      tab.savedContent = mine
      if (tab.id === activeTabId) {
        dirty = false
        markActiveTabDirty()
        updateSaveStatus()
      }
    })
  })

  takeTheirs.addEventListener('click', () => {
    const conflict = pendingConflict
    hide()
    if (!conflict) return
    const tab = tabs.find((item) => item.docId === conflict.docId)
    if (!tab) return
    // 用服务器的：我的那份先存成副本，不丢。
    tab.version = conflict.theirVersion
    if (tab.id === activeTabId) {
      applyingProgrammaticChange = true
      try {
        // 同样连格式一起换：这份文档可能不是 markdown。
        setDocument(conflict.theirs, extensionOf(tab.path), true)
      } finally {
        applyingProgrammaticChange = false
      }
      dirty = false
      markActiveTabDirty()
      updateSaveStatus()
      if (htmlPreviewIsOn()) refreshHtmlPreview(getMarkdown())
    }
    tab.savedContent = conflict.theirs
    void store
      .create(`冲突备份/${tab.title}-${Date.now()}.md`, resolveMine(conflict))
      .catch(() => undefined)
  })
}

// ─── 外部变更 ──────────────────────────────────────────────────────────────

/**
 * 处理服务端推来的变更。
 *
 * 关键：**回声不算外部变更**。自己提交的内容也会被广播回来，
 * 认出来就跳过，否则每保存一次就把编辑器内容重置一次。
 */
async function applyExternalChange(change: {
  docId: string
  content: string
  version: number
  echo: boolean
}): Promise<void> {
  const tab = tabs.find((item) => item.docId === change.docId)
  if (!tab) return

  // 回声：我自己刚提交的，内容已经在了，只需要更新版本号。
  if (change.echo) {
    if (change.version > tab.version) {
      tab.version = change.version
      if (tab.id === activeTabId && !dirty) {
        tab.savedContent = change.content
      }
    }
    return
  }

  // 真的外部改动（另一台设备，或 Agent）。
  if (tab.id === activeTabId && dirty) {
    // 本地有未保存的内容：先问用户，不静默覆盖。
    raiseConflict({
      baseVersion: tab.version,
      currentVersion: change.version,
      content: change.content
    })
    return
  }

  tab.version = change.version
  tab.savedContent = change.content
  if (tab.id !== activeTabId) return

  applyingProgrammaticChange = true
  try {
    // 同样连格式一起换：外部改的可能是 JSON、HTML。
    setDocument(change.content, extensionOf(tab.path), true)
  } finally {
    applyingProgrammaticChange = false
  }
  dirty = false
  markActiveTabDirty()
  updateSaveStatus()
  renderOutline()
  if (htmlPreviewIsOn()) refreshHtmlPreview(getMarkdown())
}

/**
 * 关掉一个标签。
 *
 * 删掉当前标签时要把编辑器切到别的标签上。注意 activateTab 开头有
 * 「已经是当前标签就返回」的短路，所以这里先把 activeTabId 置空，
 * 否则 activateTab 会直接返回，编辑器还留着刚删掉的那篇内容。
 */
async function closeTab(docId: string): Promise<void> {
  const index = tabs.findIndex((tab) => tab.docId === docId)
  if (index === -1) return
  const removed = tabs[index]
  tabs.splice(index, 1)
  realtime.unsubscribe(docId)
  // 只有被关掉的正是当前标签时才切换。关掉一个后台标签不该抢走焦点。
  if (removed.id !== activeTabId) {
    // 但标签栏还是要重画：那一行没了。
    renderTabBar()
    return
  }
  activeTabId = null
  const next = tabs[0]
  if (next) await activateTab(next.id)
  else {
    dirty = false
    updateSaveStatus()
    // 最后一个标签关掉了：编辑器又变成空的，锁回去。
    // 正文也要清掉——留着上一篇的内容，用户会以为它还在。
    applyingProgrammaticChange = true
    try {
      setDocument('', '.md', true)
    } finally {
      applyingProgrammaticChange = false
    }
    renderTabBar()
    renderOutline()
    updateFileTitle()
    syncEditorEditable()
  }
}

async function handleExternalDelete(docId: string, path: string): Promise<void> {
  const index = tabs.findIndex((tab) => tab.docId === docId)
  if (index === -1) return
  await closeTab(docId)
  // 本机自己删的：不用再告诉用户「被删了」，他刚点的。
  if (localDeletes.delete(docId)) return
  toast(isChinese() ? `文档已被删除：${path}` : `Document deleted: ${path}`)
  await refreshPanel()
}

// ─── 文件面板 ──────────────────────────────────────────────────────────────

/** 重新拉面板。目录树变了（别的设备改了文件）时会走到这里。 */
async function refreshPanel(): Promise<void> {
  if (!panel) return
  await panel.refresh()
  syncTabPaths()
  // 回收站停在屏幕上时也要跟着变：别的设备删了文件，这边的回收站得有。
  if (panelMode === 'trash') void trashPanel?.refresh()
}

/**
 * 标签页的路径与标题跟服务端对齐。
 *
 * 服务端改名只广播 tree:changed，不广播文档级事件，所以别的设备改了名，
 * 这边的标签页标题会停在旧名字。这里按 id 重新查一遍，改掉对不上的。
 */
function syncTabPaths(): void {
  let changed = false
  for (const tab of tabs) {
    const doc = panel.getDocument(tab.docId)
    if (!doc) continue
    if (tab.path === doc.path && tab.title === doc.title) continue
    tab.path = doc.path
    tab.title = doc.title
    changed = true
  }
  if (!changed) return
  renderTabBar()
  updateFileTitle()
}

/** 本机改名后，把标签页的路径与标题换成新的。 */
function applyRenamedDoc(doc: DocumentRecord): void {
  const tab = tabs.find((item) => item.docId === doc.id)
  if (!tab) return
  tab.path = doc.path
  tab.title = doc.title
  renderTabBar()
  updateFileTitle()
  panel.setActivePath(doc.path)
}

/** 按路径打开文档。 */
async function openByPath(path: string, newTab = false): Promise<void> {
  try {
    const doc = await api.readDocumentByPath(path)
    if (!doc) {
      toast(isChinese() ? '找不到这份文档' : 'Document not found')
      return
    }
    await openDocument(doc, newTab)
  } catch (error) {
    // 打开失败必须说出来。用户点了文件却什么都没发生（连报错都没有），
    // 是最难排查的一种坏：他会以为程序卡死了。
    toast(error instanceof Error ? error.message : String(error))
  }
}

/**
 * 相对路径按当前文档的目录解析。
 *
 * 链接写的是 `其他文档.md`，它相对于**当前这篇**文档，不是相对于根目录。
 * 当前文档在 `docs/笔记/` 时，`其他文档.md` 指的就是 `docs/笔记/其他文档.md`。
 */
function resolveRelativePath(href: string): string {
  const current = activeTab()?.path ?? ''
  const slash = current.lastIndexOf('/')
  const base = slash < 0 ? '' : current.slice(0, slash + 1)
  const segments = (base + href).split('/').filter((s) => s.length > 0)
  const out: string[] = []
  for (const segment of segments) {
    if (segment === '.') continue
    if (segment === '..') {
      // 越出根目录就停住：路径穿越在这里没有意义，也不该被接受。
      if (out.length === 0) return ''
      out.pop()
      continue
    }
    out.push(segment)
  }
  return out.join('/')
}

/**
 * 打开本地文档链接（`路径.md` 或 `路径.md#锚点`）。
 *
 * 网页版没有文件系统，路径是服务端的虚拟路径，所以这条路由由网页版自己处理：
 * 桌面端那边走主进程（那边能按真实文件系统解析相对路径）。
 */
function handleLocalDocument(href: string, fragment: string): void {
  const path = resolveRelativePath(href)
  if (!path) {
    toast(isChinese() ? '找不到这份文档' : 'Document not found')
    return
  }
  void openByPath(path, true).then(() => {
    // 文档开完再跳锚点：跳早了编辑器里还没有那篇文档的内容。
    if (!fragment) return
    requestAnimationFrame(() => requestAnimationFrame(() => {
      jumpToAnchor(fragment)
    }))
  })
}

/**
 * 列出可以链接的文档，给「链接到文档」菜单用。
 */
async function listLinkableDocuments(): Promise<LinkableDocument[]> {
  const docs = await store.listAll()
  return docs.map((doc) => ({ id: doc.id, title: doc.title, path: doc.path }))
}

/**
 * 打开一篇文档（按 id）。
 *
 * id 是文档的稳定身份：改名不换、换目录不换。用它寻址，
 * 文档链接才不会在改名之后集体失效。
 */
function handleDocumentLink(id: string): void {
  void openById(id, true)
}

/** 按 id 打开文档。 */
async function openById(id: string, newTab = false): Promise<void> {
  try {
    const { document: doc, shared } = await api.readDocumentInfo(id)
    await openDocument(doc, newTab, shared)
  } catch (error) {
    // 打不开要说出来：静默失败会让用户以为链接坏了而不是链接没权限。
    toast(error instanceof Error ? error.message : String(error))
  }
}

/**
 * 深链接：`/d/<文档 id>`。
 *
 * 这条地址可以直接分享给别人。服务端会把 `/d/<id>` 重定向到 `/?d=<id>`
 * （见 src/server/app.ts：网页版的产物用相对路径引用资源，在 `/d/<id>`
 * 那个路径下相对路径会解析到 `/d/assets/...`，资源加载不出来），
 * 所以这里从查询串里取 id。
 */
async function handleDeepLink(): Promise<void> {
  const params = new URLSearchParams(location.search)
  const id = params.get('d')
  const shareCode = params.get('s')
  if (!id && !shareCode) return
  // 地址栏换回根路径：内容已经在标签页里打开，地址栏留着 ?d= / ?s=
  // 会让人以为刷新一下就能回到它（其实是另一个页面）。
  history.replaceState(null, '', '/')
  if (id) await openById(id, false)
  if (shareCode) await openFromShareLink(shareCode)
}

/**
 * 分享出去的网址：带上分享码，对方在浏览器里点开就能加入并看到内容。
 *
 * 用 location.origin 而不是写死域名：同一份代码在 8093 反代、直连 8787、
 * 以后上域名时都不用改。
 */
function shareLinkOf(code: string): string {
  return `${location.origin}/s/${code}`
}

/**
 * 从分享链接进来：先加入，再加入后打开那篇库。
 *
 * 三种情况都要走通：
 * - 还没加入：join 建成员关系，然后打开；
 * - 已经加入：join 是幂等的，照常返回同一条库，直接打开（刷新链接不会报错）；
 * - 码是自己发出去的：后端不允许加自己的库，这里按自己的库打开，不给红字。
 */
/**
 * 复制一条「别人点开就能读」的分享链接。右键菜单的「复制链接」就是它。
 *
 * 跟正文互链语法（`[标题](/d/<id>)`，只在编辑器里被画成链接）不是一回事：
 * 这条是完整网址，粘到哪儿都能直接打开。
 *
 * 还没分享过就当场建一条：点了「复制链接」却只回一句「先去分享」，
 * 等于让人白点一次。公开本来就发生在有人要用这条链接的时候，
 * 复制时顺手建出来，语义是一致的。
 */
async function copyShareLinkOf(documentId: string): Promise<void> {
  let link = ''
  const owned = ownedKbShares.find((item) => item.documentId === documentId)
  if (owned) {
    link = shareLinkOf(owned.code)
  } else {
    let created: KbShareView
    try {
      created = await api.createKbShare(documentId)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
      return
    }
    link = shareLinkOf(created.code)
    // 分享树和顶栏的成员入口要跟着长出来，别等下次刷新才看见。
    await refreshSharedKbs()
  }
  if (await copyText(link)) {
    toast(isChinese() ? '链接已复制' : 'Link copied')
    return
  }
  selectManualCopy(link)
}

async function openFromShareLink(rawCode: string): Promise<void> {
  const code = decodeURIComponent(rawCode).trim()
  const zh = isChinese()
  try {
    const kb = await api.joinKb(code)
    await refreshSharedKbs()
    toast(zh
      ? `已加入「${kb.title}」，${kb.role === 'write' ? '可编辑' : '只能查看'}`
      : `Joined "${kb.title}" — ${kb.role === 'write' ? 'editable' : 'read-only'}`)
    await openSharedEntry({
      documentId: kb.documentId,
      title: kb.title,
      path: kb.path,
      owned: null,
      joined: kb
    })
    return
  } catch (error) {
    // 自己分享出去的库：码在自己名下，join 会当「自己的库」拒掉。
    const owned = (await api.listKbShares().catch(() => [])).find((item) => item.code === code)
    if (owned) {
      toast(zh ? '这是你自己的知识库，已为你打开' : 'That is your own library — opened it')
      await openById(owned.documentId, false)
      return
    }
    toast(error instanceof Error ? error.message : String(error))
  }
}

// ─── 大纲 ──────────────────────────────────────────────────────────────────

/**
 * 大纲跟着当前文档走。
 *
 * 它不再是侧栏里的一页：每篇文件右边有自己的箭头，展开出来的就是那篇文档的
 * 标题列表（面板自己画）。这里只负责把最新内容交回去——
 * 用户改了个标题，展开着的大纲要跟着变，否则看起来像坏了。
 */
let outlineTimer: number | undefined

/**
 * 大纲抽屉开没开。
 *
 * 它现在是浮在正文左边的抽屉，不是正文左边的一列。所以默认收着——
 * 正文完整地占住左边那一段，要看目录再把它拉出来。
 */
let outlineVisible = false

/** 打字时的大纲重算：攒 200ms，停下来才扫一遍全文。 */
function queueOutline(): void {
  if (outlineTimer !== undefined) window.clearTimeout(outlineTimer)
  outlineTimer = window.setTimeout(() => {
    outlineTimer = undefined
    renderOutline()
    // 字数统计也在正文底下这一条里，跟着一起刷新。
    updateWordCount()
  }, 200)
}

function renderOutline(): void {
  if (panelMode === 'trash') return
  const box = document.getElementById('editor-outline') as HTMLElement | null
  const list = document.getElementById('editor-outline-list') as HTMLElement | null
  if (!box || !list) return
  const tab = activeTab()
  if (!tab) {
    list.innerHTML = ''
    box.hidden = true
    return
  }
  const content = getMarkdown()
  panel?.refreshOutlineFor(tab.path, content)
  const items = sourceOutline(content, outlineKindFor(tab.path))
  // 抽屉是浮层：收起用 transform 滑出去，不用 display:none——
  // display:none 会把它从无障碍树里摘掉，滑出去则还在，只是不在那儿。
  box.hidden = false
  box.classList.toggle('open', outlineVisible)
  list.innerHTML = ''
  if (items.length === 0) {
    const note = document.createElement('li')
    note.className = 'editor-outline-note'
    note.textContent = isChinese() ? '还没有标题' : 'No headings'
    list.append(note)
    return
  }
  for (const item of items) {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = item.title
    btn.title = item.title
    btn.style.paddingLeft = `${10 + (item.level - 1) * 10}px`
    if (item.line !== undefined) {
      btn.addEventListener('click', () => jumpToLine(item.line as number))
    }
    li.append(btn)
    list.append(li)
  }
}

// ─── 其它界面 ──────────────────────────────────────────────────────────────

function updateWordCount(): void {
  const text = getMarkdown()
  const chars = text.replace(/\s/g, '').length
  const words = text.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]|[A-Za-z]+(?:['’\-][A-Za-z]+)*|\d+(?:[.,]\d+)*/g)?.length ?? 0
  const paragraphs = text.replace(/\r\n?/g, '\n').trim()
    ? text.replace(/\r\n?/g, '\n').trim().split(/\n\s*\n+/).filter((block) => block.trim()).length
    : 0
  const tip = document.querySelector('.word-count-tip')
  if (tip) {
    tip.textContent = isChinese()
      ? `${chars} 字 · ${words} 词 · ${paragraphs} 段`
      : `${chars} chars · ${words} words · ${paragraphs} paragraphs`
  }
}

function updateFileTitle(): void {
  const tab = activeTab()
  document.title = tab ? `${tab.title} · 明应开物` : '明应开物'
}

const THEMES = [
  'light', 'elegant', 'notion', 'writer', 'bear', 'sepia',
  'dark', 'midnight', 'solarized-dark', 'nord', 'gruvbox', 'dracula'
]

/**
 * 12 套主题的色样。
 *
 * 色值抄的是 `renderer/themes/base.css` 与 `premium.css` 里每个 `body.theme-x`
 * 的三颗变量（--bg-color / --text-color / --link-color）。这里只能写字面值：
 * 那些变量挂在 `body.theme-x` 上，套在一个小色块上不生效，得先取出来再画。
 * 将来改主题色，这几行要跟着改。
 */
const THEME_INFO: {
  key: string
  zh: string
  en: string
  bg: string
  text: string
  accent: string
}[] = [
  { key: 'light', zh: '明亮', en: 'Light', bg: '#ffffff', text: '#24292f', accent: '#0969da' },
  { key: 'elegant', zh: '素雅', en: 'Elegant', bg: '#f0edea', text: '#2c2c2c', accent: '#bc4424' },
  { key: 'notion', zh: '简白', en: 'Notion', bg: '#ffffff', text: '#37352f', accent: '#37352f' },
  { key: 'writer', zh: '作家', en: 'Writer', bg: '#fcfcfa', text: '#1a1a1a', accent: '#3b6ec4' },
  { key: 'bear', zh: '熊红', en: 'Bear', bg: '#ffffff', text: '#262626', accent: '#d43d2a' },
  { key: 'sepia', zh: '羊皮纸', en: 'Sepia', bg: '#f6efe0', text: '#4f4032', accent: '#9c5e29' },
  { key: 'dark', zh: '深色', en: 'Dark', bg: '#0d1117', text: '#e6edf3', accent: '#58a6ff' },
  { key: 'midnight', zh: '午夜', en: 'Midnight', bg: '#000000', text: '#d6d6d6', accent: '#0a84ff' },
  { key: 'solarized-dark', zh: '夜航', en: 'Solarized Dark', bg: '#002b36', text: '#c2d5d7', accent: '#3093da' },
  { key: 'nord', zh: '极地', en: 'Nord', bg: '#2e3440', text: '#d8dee9', accent: '#88c0d0' },
  { key: 'gruvbox', zh: '暖木', en: 'Gruvbox', bg: '#282828', text: '#ebdbb2', accent: '#83a598' },
  { key: 'dracula', zh: '德古拉', en: 'Dracula', bg: '#282a36', text: '#f8f8f2', accent: '#bd93f9' }
]

/** 给当前选中的那套打勾。主题一换就重画一次。 */
function paintThemeGrid(): void {
  const grid = document.getElementById('theme-grid')
  if (!grid) return
  const current = loadSavedTheme()
  for (const button of Array.from(grid.querySelectorAll<HTMLButtonElement>('.theme-swatch'))) {
    const on = button.dataset.theme === current
    button.classList.toggle('selected', on)
    button.setAttribute('aria-checked', String(on))
  }
}

/**
 * 设置页里的主题选块：12 个格子，点哪个是哪个。
 *
 * 以前是「点一下换下一套」的循环按钮——用户得记住自己按到第几个了，
 * 想回到某一套只能一圈圈点回去。现在一次性摆出来。
 */
function setupThemeGrid(): void {
  const grid = document.getElementById('theme-grid') as HTMLElement | null
  if (!grid) return
  grid.innerHTML = ''
  for (const info of THEME_INFO) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'theme-swatch'
    button.dataset.theme = info.key
    button.setAttribute('role', 'radio')
    button.style.setProperty('--swatch-bg', info.bg)
    button.style.setProperty('--swatch-text', info.text)
    button.style.setProperty('--swatch-accent', info.accent)

    const preview = document.createElement('span')
    preview.className = 'theme-swatch-preview'
    const aa = document.createElement('span')
    aa.className = 'theme-swatch-aa'
    aa.textContent = 'Aa'
    const dot = document.createElement('span')
    dot.className = 'theme-swatch-dot'
    preview.append(aa, dot)

    const name = document.createElement('span')
    name.className = 'theme-swatch-name'
    name.textContent = isChinese() ? info.zh : info.en

    button.append(preview, name)
    button.addEventListener('click', () => {
      applyTheme(info.key)
      paintThemeGrid()
    })
    grid.append(button)
  }
  paintThemeGrid()
}

/** 语言切了：色块下面的名字要跟着换（「素雅」→「Elegant」）。 */
function repaintThemeGridNames(): void {
  const grid = document.getElementById('theme-grid')
  if (!grid) return
  for (const button of Array.from(grid.querySelectorAll<HTMLButtonElement>('.theme-swatch'))) {
    const info = THEME_INFO.find((item) => item.key === button.dataset.theme)
    const name = button.querySelector('.theme-swatch-name')
    if (info && name) name.textContent = isChinese() ? info.zh : info.en
  }
  paintThemeGrid()
}

/**
 * 切换界面语言。
 *
 * 三层文案各走各的：
 *
 * 1. 写在 HTML 里的（按钮、面板 tab、冲突弹窗）——按 data-i18n 标记替换。
 * 2. 现算的（面板空列表提示、右键菜单、toast）——问 isChinese() 就有答案，
 *    所以要把用得到它们的面板重画一遍。
 * 3. 编辑器的占位提示——它自己画在文档里，得单独换。
 *
 * 用户的正文一个字都不动：语言是外壳的事，不是文档的事。
 */
function setUiLang(lang: WebLang): void {
  setUiLanguage(lang)
  saveLang(lang)
  applyStaticCopy(lang)
  paintShortcutList()
  applyAuthCopy?.()
  searchPanel?.setLanguage(lang)
  panel?.repaint()
  trashPanel?.repaint()
  // 大纲那一页的空提示也是现算的。
  renderOutline()
  setEditorPlaceholder(isChinese() ? EMPTY_EDITOR_PLACEHOLDER.zh : EMPTY_EDITOR_PLACEHOLDER.en)
  updateSaveStatus()
  updateWordCount()
  renderLangButton()
  repaintThemeGridNames()
  repaintHtmlPreview()
  agentKeys?.repaint()
  paintSharedTree()
  paintPeopleButton()
}

/**
 * 语言按钮上写的是「切过去的那种语言」。
 *
 * 登录页与顶栏各有一颗，两颗都要跟着换。
 */
function renderLangButton(): void {
  const next = isChinese() ? 'EN' : '中'
  for (const id of ['lang-btn', 'lang-btn-auth']) {
    const button = document.getElementById(id) as HTMLButtonElement | null
    const label = button?.querySelector('.lang-label')
    if (label) label.textContent = next
  }
}

function setupLangButton(): void {
  for (const id of ['lang-btn', 'lang-btn-auth']) {
    const button = document.getElementById(id) as HTMLButtonElement | null
    button?.addEventListener('click', () => {
      setUiLang(isChinese() ? 'en' : 'zh')
    })
  }
  renderLangButton()
}

/**
 * 字号的两颗按钮与快捷键。
 *
 * 调的是**正文字号**，不是整页缩放：界面保持原尺寸，只让文档跟着变大变小。
 * 这跟桌面端是一条纪律（见 renderer/editor/font-settings.ts 的说明）——
 * 整页缩放会把顶栏一起放大，而顶栏是系统画的那几个窗口按钮的家，放大之后就不对齐了。
 *
 * 字号记在本地，下次打开还在。
 */
function setupZoomButtons(): void {
  const zoomIn = document.getElementById('zoom-in-btn') as HTMLButtonElement
  const zoomOut = document.getElementById('zoom-out-btn') as HTMLButtonElement
  zoomIn.addEventListener('click', () => stepEditorFontSize(1))
  zoomOut.addEventListener('click', () => stepEditorFontSize(-1))
}

/**
 * 主区当前显示的是什么。
 *
 * - `files`：可以编辑的正文。右侧永远是它，库列表收在侧栏那一项下面
 * - `trash` / `settings`：各自一页，盖在正文上面
 *
 * 这样「回收站」「设置」不会再挂在一张能写字的文档下面——
 * 那会让人以为回收站页面上也能输入。
 */
type MainView = 'files' | 'trash' | 'settings'

/** 切主区视图。setupPanel 里装好，别处（打开文档）直接叫它。 */
let showMainView: ((view: MainView) => void) | null = null

/** 打开「用分享码加入」的弹窗。顶部「添加」按钮触发，setupSharing 里装好。 */

let revealFileList: (() => void) | null = null

/**
 * 侧栏与主区的切换：知识库 / 回收站 / 设置。
 *
 * 共享库不再单开一栏——并入「知识库」列表，名字后面挂「共享」标签。
 * 点哪一栏，侧栏树和右半边主区就跟到哪一栏；这是外壳唯一的视图开关。
 */
function setupPanel(): void {
  const panelEl = document.getElementById('file-panel') as HTMLElement
  const toggle = document.getElementById('file-toggle-btn') as HTMLButtonElement
  const filesTab = document.getElementById('file-panel-files') as HTMLButtonElement
  const trashTab = document.getElementById('file-panel-trash') as HTMLButtonElement
  const settingsTab = document.getElementById('file-panel-settings') as HTMLButtonElement
  const fileList = document.getElementById('file-list') as HTMLElement
  const sharedList = document.getElementById('shared-list') as HTMLElement
  const pages = document.getElementById('main-pages') as HTMLElement
  const pageTrash = document.getElementById('main-trash') as HTMLElement
  const pageSettings = document.getElementById('main-settings') as HTMLElement

  const setShown = (shown: boolean): void => {
    document.body.classList.toggle('show-file-panel', shown)
    panelEl.hidden = !shown
    toggle.classList.toggle('active', shown)
    toggle.setAttribute('aria-expanded', String(shown))
  }

  toggle.addEventListener('click', () => {
    setShown(!document.body.classList.contains('show-file-panel'))
  })

  // 网页版的面板默认是打开的：它是这台机器上唯一的导航，
  // 藏在按钮后面等于让用户先猜一次。
  setShown(true)

  // 启动就停在正文：库列表在侧栏，右边直接是能写字的地方。
  let view: MainView = 'files'

  const paint = (): void => {
    const filesOn = view === 'files'

    filesTab.classList.toggle('active', filesOn)
    filesTab.classList.toggle('expanded', filesOn)
    filesTab.setAttribute('aria-selected', String(filesOn))
    filesTab.setAttribute('aria-expanded', String(filesOn))
    fileList.hidden = !filesOn
    sharedList.hidden = !filesOn

    trashTab.classList.toggle('active', view === 'trash')
    trashTab.classList.toggle('expanded', view === 'trash')
    trashTab.setAttribute('aria-selected', String(view === 'trash'))
    trashTab.setAttribute('aria-expanded', String(view === 'trash'))

    settingsTab.classList.toggle('active', view === 'settings')
    settingsTab.classList.toggle('expanded', view === 'settings')
    settingsTab.setAttribute('aria-selected', String(view === 'settings'))
    settingsTab.setAttribute('aria-expanded', String(view === 'settings'))

    // 主区：只有 files 是编辑器，其余几页盖在它上面。
    const alt = view !== 'files'
    document.body.classList.toggle('main-alt', alt)
    pages.hidden = !alt
    pageTrash.hidden = view !== 'trash'
    pageSettings.hidden = view !== 'settings'
    if (alt) {
      // 编辑器还留在下面（不删不重建，切回来立刻能用），但焦点得交出去，
      // 否则在设置页上敲键盘会写进看不见的那篇文档。
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    }

    panelMode = view === 'trash' ? 'trash' : 'files'
    // 搜索框筛的是侧栏那棵树：树没露出来，它就没有筛的对象。
    panel?.setSearchVisible(filesOn)
    if (view === 'trash') void trashPanel?.refresh()
    // 钥匙列表可能在别的标签页里被改过（比如你在另一台设备上吊销了），进页面就重拉一次。
    if (view === 'settings') void agentKeys?.refresh()
  }

  showMainView = (next: MainView): void => {
    if (next === view) {
      paint()
      return
    }
    view = next
    paint()
  }

  // 大纲抽屉的两个开关：顶栏那颗图标、抽屉右上角那颗 «。
  // 两边共用一个状态：顶栏那颗拉出来，抽屉里那颗推回去。
  const outlineCollapse = document.getElementById('editor-outline-collapse') as HTMLButtonElement | null
  const outlineToggle = document.getElementById('outline-toggle-btn') as HTMLButtonElement | null
  const setOutlineVisible = (next: boolean): void => {
    outlineVisible = next
    outlineCollapse?.setAttribute('aria-pressed', String(next))
    outlineToggle?.setAttribute('aria-pressed', String(next))
    // 抽屉展开时正文要给它让出那一段（app.css 里的 --outline-inset）。
    document.body.classList.toggle('outline-open', next)
    renderOutline()
  }
  outlineCollapse?.addEventListener('click', () => setOutlineVisible(!outlineVisible))
  outlineToggle?.addEventListener('click', () => setOutlineVisible(!outlineVisible))

  // 点「知识库」：右边直接是编辑器。手上没开着文档就替用户挑一篇，
  // 打开过哪篇就回哪篇，没记录就取列表第一篇；一篇都没有就停在空编辑器上。
  filesTab.addEventListener('click', () => {
    view = 'files'
    paint()
    void ensureEditorDoc()
  })

  // 回收站：整页搬去主区，侧栏这一栏只留高亮。
  trashTab.addEventListener('click', () => {
    view = 'trash'
    paint()
  })

  // 设置：12 套主题、语言、退出都在主区那一页上。
  settingsTab.addEventListener('click', () => {
    view = 'settings'
    paint()
  })

  revealFileList = () => {
    view = 'files'
    paint()
  }

  paint()
}

function setupToolbar(): void {
  // 「新建」打开一张卡：上面建自己的库，下面拿链接收别人的库。
  const newKbDialog = document.getElementById('kb-create-dialog') as HTMLElement
  const newKbName = document.getElementById('new-kb-name') as HTMLInputElement
  const newKbOk = document.getElementById('new-kb-ok') as HTMLButtonElement
  const joinCode = document.getElementById('join-kb-code') as HTMLInputElement
  const joinError = document.getElementById('join-kb-error') as HTMLElement
  const closeNewKb = (): void => {
    newKbDialog.hidden = true
    joinError.hidden = true
  }
  /** 把弹窗里填的名字落成一篇新的空知识库，然后打开它。 */
  const submitNewKb = async (): Promise<void> => {
    const typed = newKbName.value.trim()
    if (typed.length === 0) {
      newKbName.focus()
      return
    }
    // 没写扩展名就补 .md：知识库在这套产品里就是一篇顶层文档。
    const name = /\.md$/i.test(typed) ? typed : `${typed}.md`
    newKbOk.disabled = true
    try {
      const doc = await store.create(name, '')
      closeNewKb()
      showMainView?.('files')
      await openDocument(doc)
      await panel.refresh()
      focusEditor()
    } catch (error) {
      newKbOk.disabled = newKbName.value.trim().length === 0
      toast(error instanceof Error ? error.message : String(error))
    }
  }
  /**
   * 打开这张卡：两栏都先清干净。
   *
   * 剪贴板里如果正好躺着一条分享链接（别人刚发来的那种），替人填进下栏、
   * 光标也放过去——他这一步只想点「加入」，不该再让他粘一次。
   * 读剪贴板要权限，读不到就算了，别让一次失败把面板卡住。
   */
  const openCreateDialog = (): void => {
    newKbName.value = ''
    newKbOk.disabled = true
    joinCode.value = ''
    joinError.hidden = true
    newKbDialog.hidden = false
    newKbName.focus()
    void (async () => {
      try {
        // http 下 navigator.clipboard 整个是 undefined，连 .then 都会炸；
        // 整段包进 try，读不到就当没有剪贴板，面板照常能用。
        const clip = await navigator.clipboard?.readText()
        const text = (clip ?? '').trim()
        if (!text || !shareCodeIn(text)) return
        joinCode.value = text
        joinCode.focus()
        joinCode.select()
      } catch {
        // 没有剪贴板权限：保持光标在名字框，用户自己粘。
      }
    })()
  }
  ;(document.getElementById('new-doc-btn') as HTMLButtonElement).addEventListener('click', () => {
    openCreateDialog()
  })
  ;(document.getElementById('kb-create-close') as HTMLButtonElement).addEventListener('click', closeNewKb)
  ;(newKbDialog.querySelector('.dialog-card') as HTMLElement).addEventListener('click', (event) => {
    event.stopPropagation()
  })
  // 上传：知识库页标题右边那颗按钮。
  ;(document.getElementById('upload-files-btn') as HTMLButtonElement).addEventListener('click', () => {
    panel?.pickFiles()
  })
  newKbDialog.addEventListener('click', closeNewKb)
  newKbName.addEventListener('input', () => {
    newKbOk.disabled = newKbName.value.trim().length === 0
  })
  newKbName.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void submitNewKb()
    }
  })
  newKbOk.addEventListener('click', () => void submitNewKb())
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !newKbDialog.hidden) closeNewKb()
  })
  ;(document.getElementById('file-upload-input') as HTMLInputElement).addEventListener(
    'change',
    (event) => void handleUploadInput(event)
  )
  setupDragUpload()
  // 退出登录要先问一句：点错一次就得重新登录，代价太大。
  const logoutDialog = document.getElementById('logout-confirm') as HTMLElement
  const logoutOk = document.getElementById('logout-ok') as HTMLButtonElement
  const logoutCancel = document.getElementById('logout-cancel') as HTMLButtonElement
  ;(document.getElementById('logout-btn') as HTMLButtonElement).addEventListener('click', () => {
    logoutOk.disabled = false
    logoutDialog.hidden = false
    logoutCancel.focus()
  })
  logoutCancel.addEventListener('click', () => {
    logoutDialog.hidden = true
  })
  ;(logoutDialog.querySelector('.dialog-card') as HTMLElement).addEventListener('click', (event) => {
    event.stopPropagation()
  })
  logoutDialog.addEventListener('click', () => {
    logoutDialog.hidden = true
  })
  logoutOk.addEventListener('click', () => {
    logoutOk.disabled = true
    void api.logout().finally(() => {
      try { realtime.close() } catch { /* 还没进应用 */ }
      location.reload()
    })
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !logoutDialog.hidden) logoutDialog.hidden = true
  })
  // 修改昵称：内联输入框，保存后就地刷新账号行。
  const profileEdit = document.getElementById('profile-edit') as HTMLElement | null
  const profileEditBtn = document.getElementById('profile-edit-btn') as HTMLButtonElement | null
  const profileInput = document.getElementById('profile-name-input') as HTMLInputElement | null
  const profileSave = document.getElementById('profile-save') as HTMLButtonElement | null
  const profileCancel = document.getElementById('profile-cancel') as HTMLButtonElement | null

  const closeProfileEdit = (): void => {
    if (profileEdit) profileEdit.hidden = true
  }

  async function saveProfile(): Promise<void> {
    const name = (profileInput?.value ?? '').trim()
    if (!name) {
      toast(isChinese() ? '昵称不能为空' : 'Nickname cannot be empty')
      return
    }
    if (profileSave) profileSave.disabled = true
    try {
      currentUser = await api.updateProfile(name)
      paintAccount()
      closeProfileEdit()
      toast(isChinese() ? '昵称已更新' : 'Nickname updated')
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    } finally {
      if (profileSave) profileSave.disabled = false
    }
  }

  if (profileEditBtn && profileEdit && profileInput && profileSave && profileCancel) {
    profileEditBtn.addEventListener('click', () => {
      profileInput.value = currentUser?.displayName ?? ''
      profileEdit.hidden = false
      profileInput.focus()
    })
    profileCancel.addEventListener('click', closeProfileEdit)
    profileSave.addEventListener('click', () => void saveProfile())
    profileInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void saveProfile()
      if (event.key === 'Escape') closeProfileEdit()
    })
  }
  setupThemeGrid()
  setupLangButton()
  setupZoomButtons()
  setupPanel()
  setupConflictDialog()
  setupSharing()
}

// ─── 共享知识库：侧栏树 + 成员与权限 ───────────────────────────────────────
//
// 共享库不是「另一页」，它跟自己的库同一种形态：侧栏一栏、下面一棵树、
// 右边是编辑器。区别只在「这是谁的东西」——树上的行带一小截标签
// （我分享 / 只读 / 可编辑），正文右上角多一颗「成员」，点开看谁在用、谁能改。

/** 别人分享给我、我已经加入的库。 */
let joinedKbs: JoinedKbView[] = []
/** 我分享出去的库（我是主人）。 */
let ownedKbShares: KbShareView[] = []

/** 树上一行：同一篇库可能既是我分享的、我也在里面用，合成一行。 */
interface SharedEntry {
  documentId: string
  title: string
  path: string
  owned: KbShareView | null
  joined: JoinedKbView | null
}

function sharedEntries(): SharedEntry[] {
  const byDoc = new Map<string, SharedEntry>()
  for (const share of ownedKbShares) {
    byDoc.set(share.documentId, {
      documentId: share.documentId,
      title: share.title,
      path: share.path,
      owned: share,
      joined: null
    })
  }
  for (const kb of joinedKbs) {
    const known = byDoc.get(kb.documentId)
    if (known) {
      known.joined = kb
      continue
    }
    byDoc.set(kb.documentId, {
      documentId: kb.documentId,
      title: kb.title,
      path: kb.path,
      owned: null,
      joined: kb
    })
  }
  return [...byDoc.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/** 只取别人分享给我、我加入的库：自己的库已经在文件面板那棵列表里了，不重复挂。 */
function incomingEntries(): SharedEntry[] {
  return sharedEntries().filter((entry) => entry.joined && !entry.owned)
}

/** 本机记住「这份共享库读到哪个版本」：key 为文档 id，value 为已读版本号。 */
const SEEN_VERSIONS_KEY = 'colamd:shared-seen-versions'

function readSeenVersions(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SEEN_VERSIONS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

/** 打开这份共享库后，把当前版本记成「已读」，红点随之消掉。 */
function markSharedSeen(docId: string, version: number): void {
  const map = readSeenVersions()
  map[docId] = version
  try {
    localStorage.setItem(SEEN_VERSIONS_KEY, JSON.stringify(map))
  } catch {
    // 记不住不影响使用
  }
}

/**
 * 别人改过、而我还没读到新版本：列表名右上角要亮一颗小红点。
 * 从没记录过已读版本的库先不亮——第一次打开不算「有未读更新」。
 */
function hasUnseenUpdate(entry: SharedEntry): boolean {
  if (!entry.joined) return false
  const seen = readSeenVersions()[entry.documentId]
  if (seen === undefined) return false
  return entry.joined.version > seen
}

/**
 * 重画共享来的库那一段（接在自己的库列表下面）。
 *
 * 没有加入的共享库时这一段留空，不摆占位提示。
 */
function paintSharedTree(): void {
  const list = document.getElementById('shared-list') as HTMLElement | null
  if (!list) return
  list.innerHTML = ''
  const entries = incomingEntries()
  if (entries.length === 0) return

  const activeId = activeTab()?.docId ?? null
  for (const entry of entries) {
    const row = document.createElement('li')
    row.className = 'file-row'

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.dataset.sharedDoc = entry.documentId
    btn.title = entry.joined
      ? (isChinese()
        ? `${entry.title} · 来自 ${entry.joined.ownerName || '一位同事'}`
        : `${entry.title} · from ${entry.joined.ownerName || 'a teammate'}`)
      : entry.path

    const icon = document.createElement('span')
    icon.className = 'file-entry-icon shared'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = '<svg viewBox="0 0 16 16"><circle cx="6" cy="5.4" r="2.1"/><path d="M2.3 12.2c0-2 1.7-3.1 3.7-3.1s3.7 1.1 3.7 3.1"/><circle cx="11.3" cy="5.9" r="1.6"/><path d="M11.3 9.4c1.5 0 2.7.9 2.7 2.5"/></svg>'

    const name = document.createElement('span')
    name.className = 'file-entry-name'
    name.textContent = entry.title || entry.path

    const tag = document.createElement('span')
    tag.className = 'kb-tree-tag'
    tag.textContent = isChinese() ? '共享' : 'Shared'

    const unseen = hasUnseenUpdate(entry) && entry.documentId !== activeId
    const kids: HTMLElement[] = [icon, name]
    if (unseen) {
      const dot = document.createElement('span')
      dot.className = 'kb-unseen-dot'
      dot.setAttribute('aria-hidden', 'true')
      kids.push(dot)
    }
    kids.push(tag)
    btn.append(...kids)
    if (entry.documentId === activeId) btn.classList.add('active')
    btn.addEventListener('click', () => void openSharedEntry(entry))
    row.append(btn)
    list.append(row)
  }
}

/**
 * 粘贴一条分享链接，正文里显示成文档的名字。
 *
 * 飞书里贴文档链接就是这个手感：地址收起来，只留标题，点一下才跳。
 * 这里做的是同一件事的 markdown 版——把裸地址换成 `[标题](地址)`，
 * 编辑器那层装饰本来就会把地址藏起来、只画链接文字。
 *
 * 只在整段剪贴板就是一条分享链接时才接管：一段话里夹着链接的正常粘贴
 * 照旧走默认行为，不能因为粘了段文字就去改话里的片段。
 * 标题查不到（链接已撤销、断网）就按原地址贴，至少还能用。
 */
function installShareLinkPaste(): void {
  // 挂在 document 上而不是编辑器元素上：编辑器实例比这里晚一步才成型，
  // 挂在自己身上会扑空；命中时再惰性取当前那个 view。
  document.addEventListener(
    'paste',
    (event: ClipboardEvent) => {
      const view = getEditorView()
      if (!view) return
      const target = event.target
      if (!(target instanceof Node) || !view.dom.contains(target)) return
      const text = event.clipboardData?.getData('text/plain')?.trim() ?? ''
      const code = shareCodeIn(text)
      if (!code) return
      // 先拦下默认粘贴：否则会先贴一坨地址，再被改成链接，光标跟着乱跳。
      event.preventDefault()
      event.stopPropagation()
      void (async () => {
        let label = ''
        try {
          const res = await fetch('/api/share-meta?code=' + encodeURIComponent(code))
          if (res.ok) {
            const meta = (await res.json()) as { title?: string; path?: string }
            label = shareTitleText(meta.title || meta.path || '')
          }
        } catch {
          // 查不到就用地址本身，别让一次粘贴把内容吞掉。
        }
        insertTextAtCursor(label ? `[${label}](${text})` : text)
        focusEditor()
      })()
    },
    true
  )
}

// 模块加载时就装上：粘贴监听跟编辑器的创建时机无关，早装上才不会漏。
installShareLinkPaste()

/** 剪贴板里整段就是一条分享链接时，抠出分享码；夹在别的话里就返回 null。 */
function shareCodeIn(text: string): string | null {
  if (text.length === 0 || /\s/.test(text)) return null
  const hit = /\/s\/(myk_[A-Za-z0-9_-]{4,})\/?$/.exec(text)
  return hit ? hit[1] : null
}

/** 链接文字不该写成「xxx.html」：去掉目录和扩展名，只留文件名。 */
function shareTitleText(raw: string): string {
  const base = (raw.trim().split(/[\\/]/).pop() ?? '').replace(/\.(md|markdown|txt|html?)$/i, '')
  return base || raw.trim()
}

/** 拉一次共享库数据（我加入的 + 我分享的），再把两段列表和右上角那颗按钮重画。 */
async function refreshSharedKbs(): Promise<void> {
  try {
    const [joined, owned] = await Promise.all([api.listJoinedKbs(), api.listKbShares()])
    joinedKbs = joined
    ownedKbShares = owned
  } catch (error) {
    // 拉不出来就把上一次的留着，再说一句原因——不要把树整棵清空。
    toast(error instanceof Error ? error.message : String(error))
    return
  }
  paintSharedTree()
  paintPeopleButton()
  // 自己那棵列表里「已分享」的标签跟着刷新。
  panel?.repaint()
}

/** 顶栏那颗「成员」：只在当前这篇是共享库时露出来，主人那档顺手带上人数。 */
function paintPeopleButton(): void {
  const btn = document.getElementById('kb-people-btn') as HTMLButtonElement | null
  const label = document.getElementById('kb-people-label') as HTMLElement | null
  if (!btn || !label) return
  const tab = activeTab()
  const owned = tab ? ownedKbShares.find((item) => item.documentId === tab.docId) ?? null : null
  const joined = tab ? joinedKbs.find((item) => item.documentId === tab.docId) ?? null : null
  btn.hidden = !owned && !joined
  if (btn.hidden) return
  if (owned) {
    label.textContent = owned.memberCount > 0
      ? (isChinese() ? `成员 ${owned.memberCount}` : `${owned.memberCount} members`)
      : (isChinese() ? '成员' : 'Members')
  } else {
    label.textContent = isChinese() ? '共享库' : 'Shared'
  }
}

/** 点树上一行：打开这份库。共享来的会顺手带回 shared 段（只读与否在里面）。 */
async function openSharedEntry(entry: SharedEntry): Promise<void> {
  try {
    const { document, shared } = await api.readDocumentInfo(entry.documentId)
    await openDocument(document, false, shared)
    // 读到当前版本后记为已读，列表上的红点随即消掉。
    markSharedSeen(entry.documentId, document.version)
    paintSharedTree()
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
    // 打不开多半是分享被撤了：重拉一次，树跟着变。
    await refreshSharedKbs()
  }
}

let shareDialogShareId: string | null = null
let shareDialogRole: KbRole = 'read'

/** 把一组两格档位画成「选中的实心」。分享弹窗和成员弹窗共用同一套 DOM。 */
function paintRoleGroup(group: HTMLElement | null, role: KbRole): void {
  if (!group) return
  for (const btn of group.querySelectorAll<HTMLButtonElement>('.share-role-opt')) {
    const on = btn.dataset.role === role
    btn.classList.toggle('active', on)
    btn.setAttribute('aria-checked', String(on))
  }
}

function paintShareRole(role: KbRole): void {
  shareDialogRole = role
  paintRoleGroup(document.querySelector<HTMLElement>('#share-kb-dialog .share-role-opts'), role)
}

/**
 * 换档位：先画上去再发请求，失败就退回原样。
 *
 * 分享码本身不变——改的是「凭它进来的人能做什么」，所以不用重新发码，
 * 已经发出去的那串码继续有效，老成员各保各档。
 */
async function setShareDialogRole(next: KbRole): Promise<void> {
  if (!shareDialogShareId || next === shareDialogRole) return
  const shareId = shareDialogShareId
  const previous = shareDialogRole
  const group = document.querySelector<HTMLElement>('#share-kb-dialog .share-role-opts')
  paintRoleGroup(group, next)
  shareDialogRole = next
  try {
    await api.setKbShareRole(shareId, next)
    toast(next === 'write'
      ? (isChinese() ? '凭这条链接进来的人现在可以编辑' : 'People joining with this link can now edit')
      : (isChinese() ? '凭这条链接进来的人改为只读' : 'People joining with this link are read-only now'))
    await refreshSharedKbs()
  } catch (error) {
    paintRoleGroup(group, previous)
    shareDialogRole = previous
    toast(error instanceof Error ? error.message : String(error))
  }
}

/** 生成分享码的弹窗：码放进只读输入框并全选，旁边再给一颗「复制」。 */
async function openShareDialog(docId: string): Promise<void> {
  const dialog = document.getElementById('share-kb-dialog') as HTMLElement | null
  const codeInput = document.getElementById('share-kb-code') as HTMLInputElement | null
  if (!dialog || !codeInput) return
  try {
    const share = await api.createKbShare(docId)
    shareDialogShareId = share.id
    codeInput.value = shareLinkOf(share.code)
    paintShareRole(share.role)
    dialog.hidden = false
    codeInput.focus()
    codeInput.select()
    // 一分享，树上就该多一行、「成员」也该出现——不等用户切页才刷新。
    await refreshSharedKbs()
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
  }
}

// ─── 成员与权限 ─────────────────────────────────────────────────────────────

/** 成员弹窗现在对着哪一篇。请人出去、改档位之后靠它重画整张单子。 */
let peopleDialogDocId: string | null = null

/**
 * 打开「成员与权限」。两个视角共用一张卡：
 *
 * - 我是主人：上面是分享码和凭码档位，下面是成员名单（逐人改档、请出去），
 *   底部还能撤销分享；
 * - 我是被分享的人：只告诉我这一档是什么、随时能退出。成员名单是主人家的
 *   东西，服务端也不给外人看。
 */
async function openKbPeopleDialog(documentId: string): Promise<void> {
  const dialog = document.getElementById('kb-members-dialog') as HTMLElement | null
  if (!dialog) return
  const titleEl = document.getElementById('kbm-title') as HTMLElement | null
  const subEl = document.getElementById('kbm-sub') as HTMLElement | null
  const list = document.getElementById('kbm-list') as HTMLElement | null
  const empty = document.getElementById('kbm-empty') as HTMLElement | null
  const ownerTools = document.getElementById('kbm-owner-tools') as HTMLElement | null
  const myRole = document.getElementById('kbm-myrole') as HTMLElement | null
  const leaveBtn = document.getElementById('kbm-leave') as HTMLButtonElement | null
  const revokeBtn = document.getElementById('kbm-revoke') as HTMLButtonElement | null
  const codeInput = document.getElementById('kbm-code') as HTMLInputElement | null
  if (!titleEl || !subEl || !list) return

  const owned = ownedKbShares.find((item) => item.documentId === documentId) ?? null
  const joined = joinedKbs.find((item) => item.documentId === documentId) ?? null
  if (!owned && !joined) return
  peopleDialogDocId = documentId

  const tab = tabs.find((item) => item.docId === documentId)
  titleEl.textContent = owned?.title || joined?.title || tab?.title || ''

  if (ownerTools) ownerTools.hidden = !owned
  if (owned) {
    paintRoleGroup(dialog.querySelector<HTMLElement>('.share-role-opts'), owned.role)
    if (codeInput) {
      codeInput.value = shareLinkOf(owned.code)
    }
    subEl.textContent = isChinese()
      ? `${owned.memberCount} 人已加入`
      : `${owned.memberCount} joined`
  } else {
    subEl.textContent = isChinese()
      ? `来自 ${joined?.ownerName || '一位同事'}`
      : `From ${joined?.ownerName || 'a teammate'}`
  }
  if (myRole) {
    myRole.hidden = !!owned
    myRole.textContent = isChinese()
      ? `你在这份库里：${joined?.role === 'write' ? '可编辑' : '只读'}`
      : `Your access: ${joined?.role === 'write' ? 'can edit' : 'read-only'}`
  }
  if (leaveBtn) leaveBtn.hidden = !!owned
  if (revokeBtn) {
    revokeBtn.hidden = !owned
    revokeBtn.classList.remove('confirm')
    revokeBtn.textContent = isChinese() ? '撤销分享' : 'Revoke'
  }

  list.innerHTML = ''
  if (empty) empty.hidden = true
  dialog.hidden = false

  if (!owned) {
    if (empty) {
      empty.hidden = false
      empty.textContent = isChinese()
        ? '成员名单只有库主人能看到。'
        : 'Only the owner can see the member list.'
    }
    return
  }

  try {
    const members = await api.listKbMembers(owned.id)
    if (empty) {
      empty.hidden = members.length > 0
      empty.textContent = isChinese()
        ? '还没有人加入。把上面那串码发给同事。'
        : 'Nobody has joined yet — send them the code.'
    }
    for (const member of members) list.append(memberRow(owned, member))
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
  }
}

/** 成员名单里的一行。 */
function memberRow(share: KbShareView, member: KbMemberView): HTMLElement {
  const row = document.createElement('li')
  row.className = 'kbm-row'

  const who = document.createElement('div')
  who.className = 'kbm-who'
  const name = document.createElement('span')
  name.className = 'kbm-name'
  name.textContent = member.name || member.email
  const mail = document.createElement('span')
  mail.className = 'kbm-mail'
  mail.textContent = member.email
  who.append(name, mail)

  const select = document.createElement('select')
  select.className = 'kbm-role'
  select.setAttribute('aria-label', isChinese() ? '成员权限' : 'Member permission')
  const options: Array<[string, string, string]> = [
    ['read', '只读', 'Read-only'],
    ['write', '可编辑', 'Can edit']
  ]
  for (const [value, zh, en] of options) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = isChinese() ? zh : en
    select.append(option)
  }
  select.value = member.role
  select.addEventListener('change', () => {
    const role = select.value === 'write' ? 'write' : 'read'
    void api
      .setKbMemberRole(share.id, member.id, role)
      .then(() => {
        toast(isChinese()
          ? `${member.name || member.email} 现在是${role === 'write' ? '可编辑' : '只读'}`
          : `${member.name || member.email} is now ${role === 'write' ? 'editable' : 'read-only'}`)
      })
      .catch((error: unknown) => {
        // 改失败要把下拉框放回去，否则界面和服务端说的不是一件事。
        select.value = member.role
        toast(error instanceof Error ? error.message : String(error))
      })
  })

  const kick = document.createElement('button')
  kick.type = 'button'
  kick.className = 'kbm-kick'
  kick.textContent = isChinese() ? '移除' : 'Remove'
  kick.addEventListener('click', () => {
    void api
      .removeKbMember(share.id, member.id)
      .then(async () => {
        row.remove()
        toast(isChinese()
          ? `已把 ${member.name || member.email} 请出去`
          : `Removed ${member.name || member.email}`)
        // 人数写在弹窗顶上、树上的「成员」也带着它：拉一次数据再重画这张单子。
        await refreshSharedKbs()
        await openKbPeopleDialog(share.documentId)
      })
      .catch((error: unknown) => {
        toast(error instanceof Error ? error.message : String(error))
      })
  })

  row.append(who, select, kick)
  return row
}

/** 撤销一份分享：码作废、成员一起清掉。自己的文档还开着，不用关标签。 */
async function revokeOwnedShare(share: KbShareView): Promise<void> {
  try {
    await api.revokeKbShare(share.id)
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
    return
  }
  const dialog = document.getElementById('kb-members-dialog') as HTMLElement | null
  if (dialog) dialog.hidden = true
  await refreshSharedKbs()
  toast(isChinese() ? `已撤销「${share.title}」的分享` : `Revoked sharing of "${share.title}"`)
}

/** 退出一份别人分享给我的库；正开着的那篇也一起关掉，不然还能接着读。 */
async function leaveJoinedKb(kb: JoinedKbView): Promise<void> {
  try {
    await api.leaveKb(kb.shareId)
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
    return
  }
  const dialog = document.getElementById('kb-members-dialog') as HTMLElement | null
  if (dialog) dialog.hidden = true
  if (tabs.some((tab) => tab.docId === kb.documentId)) await closeTab(kb.documentId)
  await refreshSharedKbs()
  toast(isChinese() ? `已退出「${kb.title}」` : `Left "${kb.title}"`)
}

/** 成员弹窗里换档位：只影响之后凭码进来的人，已在名单里的人不动。 */
async function setRoleFromPeopleDialog(shareId: string, next: KbRole): Promise<void> {
  const share = ownedKbShares.find((item) => item.id === shareId)
  if (!share || share.role === next) return
  const previous = share.role
  const group = document.querySelector<HTMLElement>('#kb-members-dialog .share-role-opts')
  paintRoleGroup(group, next)
  try {
    await api.setKbShareRole(shareId, next)
    toast(next === 'write'
      ? (isChinese() ? '凭这条链接进来的人现在可以编辑' : 'People joining with this link can now edit')
      : (isChinese() ? '凭这条链接进来的人改为只读' : 'People joining with this link are read-only now'))
    await refreshSharedKbs()
    paintRoleGroup(group, next)
  } catch (error) {
    paintRoleGroup(group, previous)
    toast(error instanceof Error ? error.message : String(error))
  }
}

// ─── 三个弹窗的接线 ─────────────────────────────────────────────────────────

function setupSharing(): void {
  paintSharedTree()
  setupJoinKbDialog()
  setupShareDialog()
  setupPeopleDialog()
}

/** 「用分享码加入」：只问一串码，回车就走。 */
function setupJoinKbDialog(): void {
  // 和「新建」共用同一张卡（kb-create-dialog），这里只管下栏那两件元素。
  const dialog = document.getElementById('kb-create-dialog') as HTMLElement | null
  const codeInput = document.getElementById('join-kb-code') as HTMLInputElement | null
  const ok = document.getElementById('join-kb-ok') as HTMLButtonElement | null
  const errorEl = document.getElementById('join-kb-error') as HTMLElement | null
  if (!dialog || !codeInput || !ok) return

  const showError = (message: string | null): void => {
    if (!errorEl) return
    errorEl.textContent = message ?? ''
    errorEl.hidden = !message
  }
  const hide = (): void => {
    dialog.hidden = true
    showError(null)
  }

  const submit = (): void => {
    const code = codeInput.value.trim()
    if (!code) {
      codeInput.focus()
      return
    }
    ok.disabled = true
    showError(null)
    void api
      .joinKb(code)
      .then(async (kb) => {
        hide()
        codeInput.value = ''
        toast(isChinese()
          ? `已加入「${kb.title}」，${kb.role === 'write' ? '可编辑' : '只能查看'}`
          : `Joined "${kb.title}" — ${kb.role === 'write' ? 'editable' : 'read-only'}`)
        await refreshSharedKbs()
        // 刚加进来就带他看这篇：不用再回树上找。
        await openSharedEntry({
          documentId: kb.documentId,
          title: kb.title,
          path: kb.path,
          owned: null,
          joined: kb
        })
      })
      .catch((error: unknown) => {
        showError(error instanceof ApiError ? error.message : String(error))
      })
      .finally(() => {
        ok.disabled = false
      })
  }

  ok.addEventListener('click', submit)
  codeInput.addEventListener('input', () => showError(null))
  codeInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      submit()
    }
  })
  dialog.addEventListener('click', hide)
  ;(dialog.querySelector('.dialog-card') as HTMLElement | null)?.addEventListener('click', (event) => {
    event.stopPropagation()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dialog.hidden) hide()
  })
}

/** 分享弹窗：档位两格、复制、关闭。 */
function setupShareDialog(): void {
  const dialog = document.getElementById('share-kb-dialog') as HTMLElement | null
  const shareCode = document.getElementById('share-kb-code') as HTMLInputElement | null
  const copyBtn = document.getElementById('share-kb-copy') as HTMLButtonElement | null
  const closeBtn = document.getElementById('share-kb-close') as HTMLButtonElement | null
  if (!dialog || !shareCode || !copyBtn || !closeBtn) return

  // 档位两格。点哪一格就把这串码的默认权限改成哪一档。
  for (const btn of dialog.querySelectorAll<HTMLButtonElement>('.share-role-opt')) {
    btn.addEventListener('click', () => {
      const role = btn.dataset.role === 'write' ? 'write' : 'read'
      void setShareDialogRole(role)
    })
  }
  const hide = (): void => {
    dialog.hidden = true
  }
  closeBtn.addEventListener('click', hide)
  dialog.addEventListener('click', hide)
  ;(dialog.querySelector('.dialog-card') as HTMLElement | null)?.addEventListener('click', (event) => {
    event.stopPropagation()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dialog.hidden) hide()
  })
  copyBtn.addEventListener('click', () => {
    const code = shareCode.value
    if (!code) return
    void copyText(code).then((done) => {
      copyBtn.textContent = done
        ? (isChinese() ? '已复制' : 'Copied')
        : (isChinese() ? '复制失败，请手动选中' : 'Copy failed — select manually')
      window.setTimeout(() => {
        copyBtn.textContent = isChinese() ? '复制' : 'Copy'
      }, 1600)
    })
  })
}

/** 成员与权限弹窗：顶栏那颗按钮打开它，里面改档、请人、撤销、退出。 */
function setupPeopleDialog(): void {
  const dialog = document.getElementById('kb-members-dialog') as HTMLElement | null
  const closeBtn = document.getElementById('kbm-close') as HTMLButtonElement | null
  const peopleBtn = document.getElementById('kb-people-btn') as HTMLButtonElement | null
  const copyBtn = document.getElementById('kbm-copy') as HTMLButtonElement | null
  const codeInput = document.getElementById('kbm-code') as HTMLInputElement | null
  const revokeBtn = document.getElementById('kbm-revoke') as HTMLButtonElement | null
  const leaveBtn = document.getElementById('kbm-leave') as HTMLButtonElement | null
  if (!dialog || !closeBtn) return

  const hide = (): void => {
    dialog.hidden = true
    peopleDialogDocId = null
  }

  peopleBtn?.addEventListener('click', () => {
    const docId = activeTab()?.docId
    if (docId) void openKbPeopleDialog(docId)
  })

  for (const btn of dialog.querySelectorAll<HTMLButtonElement>('.share-role-opt')) {
    btn.addEventListener('click', () => {
      const share = ownedKbShares.find((item) => item.documentId === peopleDialogDocId)
      if (!share) return
      const role = btn.dataset.role === 'write' ? 'write' : 'read'
      void setRoleFromPeopleDialog(share.id, role)
    })
  }

  copyBtn?.addEventListener('click', () => {
    const code = codeInput?.value ?? ''
    if (!code) return
    void copyText(code).then((done) => {
      copyBtn.textContent = done
        ? (isChinese() ? '已复制' : 'Copied')
        : (isChinese() ? '复制失败，请手动选中' : 'Copy failed — select manually')
      window.setTimeout(() => {
        copyBtn.textContent = isChinese() ? '复制' : 'Copy'
      }, 1600)
    })
  })

  // 撤销是不可逆的（码立刻作废、成员一起清掉），所以要点两下：
  // 第一下把按钮变成「确认撤销」，3 秒内不再点就退回原样。
  revokeBtn?.addEventListener('click', () => {
    const share = ownedKbShares.find((item) => item.documentId === peopleDialogDocId)
    if (!share) return
    if (!revokeBtn.classList.contains('confirm')) {
      revokeBtn.classList.add('confirm')
      revokeBtn.textContent = isChinese() ? '确认撤销' : 'Confirm revoke'
      window.setTimeout(() => {
        if (!revokeBtn.isConnected) return
        revokeBtn.classList.remove('confirm')
        revokeBtn.textContent = isChinese() ? '撤销分享' : 'Revoke'
      }, 3000)
      return
    }
    void revokeOwnedShare(share)
  })

  leaveBtn?.addEventListener('click', () => {
    const joined = joinedKbs.find((item) => item.documentId === peopleDialogDocId)
    if (joined) void leaveJoinedKb(joined)
  })

  closeBtn.addEventListener('click', hide)
  dialog.addEventListener('click', hide)
  ;(dialog.querySelector('.dialog-card') as HTMLElement | null)?.addEventListener('click', (event) => {
    event.stopPropagation()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dialog.hidden) hide()
  })
}

// ─── 启动 ──────────────────────────────────────────────────────────────────

/**
 * 左上角那个方形标记：换成像素小电脑（明仔）。
 *
 * 它是纯装饰（aria-hidden），所以图片走 background 铺满那块方框，
 * 圆角由 CSS 的 border-radius 裁出来——比插一个 <img> 少一层元素。
 */
function setupBrandMark(): void {
  const mark = document.querySelector('.ws-mark') as HTMLElement | null
  if (mark) mark.style.backgroundImage = `url("${avatarUrl}")`
}

async function boot(): Promise<void> {
  // 语言先定下来：登录页、顶栏、按钮都要按它画。
  // 优先用用户上次选的（记在本地），没选过才按浏览器语言猜。
  const lang = detectLang()
  setUiLanguage(lang)
  applyStaticCopy(lang)
  paintShortcutList()
  setupBrandMark()
  // 上次调过的字号要还原：用户放大过正文，下次打开还是那样大。
  applyEditorFont(loadSavedEditorFont())
  setupAuthScreen()
  setupToolbar()

  api.onSessionExpired = () => {
    location.reload()
  }

  if (api.restore()) {
    try {
      await enterApp()
      return
    } catch {
      // 会话失效了，回到登录页。
      api.clear()
    }
  }
  ;(document.getElementById('auth-screen') as HTMLElement).hidden = false
}

// ─── 导出 Markdown ───────────────────────────────────────────────────────────

/**
 * 把一篇文档导出成 .md，存到用户电脑上。
 *
 * 走浏览器原生的 Blob + <a download>，不经过服务端：导出的就是用户
 * 浏览器里这一份字节，跟编辑器里看到的完全一致。
 *
 * 两件事不能含糊：
 *
 * 1. **导出的内容要是用户看到的那一份。** 正在编辑的那篇要拿编辑器里的
 *    实时内容——用户改完还没存进库的那部分也得带上。导出的是旧的库版本
 *    就等于「导出丢了我刚写的东西」。
 * 2. **文件名要带扩展名。** 没有 .md 后缀的文件双击打不开，用户会以为
 *    导出坏了。
 */
async function exportDocumentAsMarkdown(path: string): Promise<void> {
  const tab = tabs.find((item) => item.path === path)
  let content: string | null = null
  if (tab && tab.id === activeTabId) {
    content = getMarkdown()
  } else {
    try {
      const doc = await api.readDocumentByPath(path)
      content = doc?.content ?? null
    } catch {
      content = null
    }
  }

  if (content == null) {
    toast(isChinese() ? '读不到这份文档，导出失败' : 'Could not read this document')
    return
  }

  // 文件名用路径的最后一段。路径里带目录的，目录不进文件名——
  // 下载对话框里带斜杠的名字会被浏览器当成路径的一部分，落在奇怪的地方。
  const slash = path.lastIndexOf('/')
  const name = safeFileName(slash === -1 ? path : path.slice(slash + 1))
  const filename = name.toLowerCase().endsWith('.md') ? name : `${name}.md`

  if (!downloadText(filename, content)) {
    toast(isChinese() ? '导出失败，浏览器没让网页存文件' : 'Export failed: the browser blocked the download')
  }
}

// setupAddKnowledgeDialog 已在 setupToolbar 里绑定过了。这里再调一次会绑出
// 第二个监听器——点一下弹两个叠在一起的弹窗。
void boot()
