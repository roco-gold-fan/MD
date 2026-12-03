// 桌面端与网页端之间唯一的一座桥。
//
// 为什么需要这个文件：编辑器内核（src/renderer/editor/）要跟两端共用，所以它不能直接
// 调 `window.electronAPI`——那个对象只有 Electron 的 preload 会注入，网页版里它是
// undefined，直接访问属性会抛 TypeError（"Cannot read properties of undefined"）。
//
// 以前这个文件不存在，于是内核里有五处各写各的判断，写的还是同一种意思。这里把它收口：
// **要一个桌面能力，就在这里问一次。** 网页版缺哪个能力，就在这里降级，不让调用点分心。
//
// 三条规矩：
// 1. 内核不直接碰 `window.electronAPI`，一律走这里的函数。
// 2. 桌面端的行为不能变（这是给现有用户的东西），网页端只做降级。
// 3. 网页版拿不到的能力要**明确降级**，不能假装成功。

/** Electron 的注入对象。网页版里它是 undefined，这就是两端的分界线。 */
function electron(): Window['electronAPI'] | undefined {
  return typeof window !== 'undefined' ? window.electronAPI : undefined
}

/** 现在跑在桌面端吗？ */
export function isDesktop(): boolean {
  return electron() !== undefined
}

/**
 * 在外部打开一个链接。
 *
 * 桌面端交给系统（`shell.openExternal`），本地 Markdown 链接也会走这条路，在新标签页打开。
 * 网页版没有系统外壳，用浏览器的新标签页。
 *
 * 返回是否处理了：false 表示这个链接不该由这里打开。
 */
export function openExternal(href: string): boolean {
  const api = electron()
  if (api) {
    api.openExternal(href)
    return true
  }
  // noopener：别让新开的页面反过来操纵本页（window.opener）。
  window.open(href, '_blank', 'noopener')
  return true
}

/**
 * 打开一个本地 Markdown 链接（`路径.md` 或 `路径.md#锚点`）。
 *
 * 与 openExternal 分开，是因为两者的落地方式完全不同：外部链接交给系统或浏览器，
 * 本地 Markdown 链接要**在编辑器里打开**，并且跳到锚点。
 *
 * 桌面端走主进程：那边能把相对路径按当前文件解析成绝对路径，再开标签页。
 * 网页版没有文件系统，路径是服务端的虚拟路径，所以由网页版自己注册处理函数。
 *
 * 返回是否处理了：false 表示这个链接不该由这里打开（调用方可以再降级）。
 */
export type LocalDocumentHandler = (href: string, fragment: string) => void

let localDocumentHandler: LocalDocumentHandler | null = null

/** 网页版注册「怎么打开本地文档」。桌面端不需要——它走主进程。 */
export function setLocalDocumentHandler(handler: LocalDocumentHandler | null): void {
  localDocumentHandler = handler
}

export function openLocalDocument(href: string, fragment: string): boolean {
  if (localDocumentHandler) {
    localDocumentHandler(href, fragment)
    return true
  }
  const api = electron()
  if (!api) return false
  // 主进程认得 `路径.md#锚点` 这种写法：它会拆出路径与锚点，按当前文件解析路径，
  // 再开一个标签页并跳到锚点。
  api.openExternal(fragment ? `${href}#${fragment}` : href)
  return true
}

/**
 * 可被链接的文档。给「文档链接」菜单列出来用。
 */
export interface LinkableDocument {
  /** 文档 id。放进链接里的是它，不是路径。 */
  id: string
  /** 标题。菜单里显示这个。 */
  title: string
  /** 路径。副标题用，也是没有标题时的兜底。 */
  path: string
}

/**
 * 列出可以链接的文档。
 *
 * 为什么要有这一层：编辑器内核是桌面端与网页版共用的，它不知道「文档」这个概念
 * 在两端分别存在哪里——桌面端是本地磁盘上的文件，网页版是服务器上的记录。
 * 内核只问「有哪些文档可以链接」，谁来实现由外壳决定。
 *
 * 桌面端没有这一层能力：本地磁盘上的文件没有稳定 id（路径会变），
 * 所以桌面端返回空数组——菜单里会明说「这里没有可链接的文档」，不假装有。
 */
export type LinkableDocumentProvider = () => Promise<LinkableDocument[]>

let linkableDocumentProvider: LinkableDocumentProvider | null = null

/** 网页版注册「有哪些文档可以链接」。桌面端不注册。 */
export function setLinkableDocumentProvider(provider: LinkableDocumentProvider | null): void {
  linkableDocumentProvider = provider
}

/** 列出可链接的文档。没有 provider 时返回空数组，不报错。 */
export async function listLinkableDocuments(): Promise<LinkableDocument[]> {
  if (!linkableDocumentProvider) return []
  try {
    const docs = await linkableDocumentProvider()
    return Array.isArray(docs) ? docs : []
  } catch {
    // 拉不到就当没有：菜单里给一句解释，而不是让整个右键菜单弹不出来。
    return []
  }
}

/**
 * 打开一篇文档（按 id）。
 *
 * 与 openLocalDocument 分开：那边是「按路径找文件」，这边是「按身份找文档」。
 * 路径会变，id 不会。
 *
 * 返回是否处理了：false 表示这个链接不该由这里打开（调用方可以再降级）。
 */
export type DocumentByIdHandler = (id: string) => void

let documentByIdHandler: DocumentByIdHandler | null = null

/** 网页版注册「怎么按 id 打开文档」。桌面端不注册。 */
export function setDocumentByIdHandler(handler: DocumentByIdHandler | null): void {
  documentByIdHandler = handler
}

export function openDocumentById(id: string): boolean {
  if (!documentByIdHandler) return false
  documentByIdHandler(id)
  return true
}

/**
 * 读剪贴板里的文本。
 *
 * 桌面端走系统剪贴板（可以读到富文本以外的纯文本）。
 * 网页版用 Clipboard API：只在 HTTPS 或 localhost 下可用，而且要用户手势触发。
 * 读不到就返回 null，调用方自己决定怎么办，不假装读到了空串。
 */
/**
 * 打开一条分享链接（`/s/<分享码>`）。
 *
 * 网页版里它就是一篇文档，点开应该**在应用内**打开，别把读者甩到浏览器新标签。
 * 桌面端没有这套，注册不了，调用方会退回原来的跳转方式。
 *
 * 返回是否处理了：false 表示这个链接不该由这里打开。
 */
export type ShareLinkHandler = (code: string) => void

let shareLinkHandler: ShareLinkHandler | null = null

/** 网页版注册「怎么打开分享链接」。桌面端不注册。 */
export function setShareLinkHandler(handler: ShareLinkHandler | null): void {
  shareLinkHandler = handler
}

export function openShareLink(code: string): boolean {
  if (!shareLinkHandler) return false
  shareLinkHandler(code)
  return true
}

export async function readClipboardText(): Promise<string | null> {
  const api = electron()
  if (api) return api.readClipboardText()
  try {
    return await navigator.clipboard.readText()
  } catch {
    // 没有权限、不在安全上下文、或者浏览器拒绝了。一律当作读不到。
    return null
  }
}

/**
 * 列出系统里可用的字体。
 *
 * 桌面端能枚举（Electron 拿得到系统字体清单）。
 * 网页版**枚举不了**：浏览器没有这个 API，也不允许网页读用户装了什么字体。
 * 所以返回空数组，调用方按「没有候选列表」处理（用户仍然可以手输字体名）。
 */
export async function listSystemFonts(): Promise<string[]> {
  const api = electron()
  if (!api) return []
  const fonts = await api.listSystemFonts()
  return Array.isArray(fonts) ? fonts : []
}

/**
 * 把编辑器字体设置同步给系统（桌面端的窗口、菜单要跟着变）。
 *
 * 网页版没有这一层：字体只影响本页的 CSS 变量，改完立刻生效。
 */
export function syncEditorFont(prefs: { family: string; size: number }): void {
  const api = electron()
  if (!api) return
  void api.setEditorFont?.(prefs)
}

/**
 * 告诉主进程「主题换了」。
 *
 * 桌面端要它更新菜单里的勾选状态，以及把颜色回报给系统画的那三个窗口按钮。
 * 网页版没有标题栏，也不需要菜单，这一步是空的。
 */
export function reportTheme(theme: string): void {
  const api = electron()
  if (!api) return
  void api.reportTheme?.(theme)
}

/**
 * 把标题栏的颜色回报给系统。
 *
 * 只有桌面端有标题栏，网页版直接跳过。
 */
export function reportTitlebarColors(colors: { background: string; symbol: string }): void {
  const api = electron()
  if (!api) return
  void api.reportTitlebarColors?.(colors)
}
