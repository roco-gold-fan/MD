// HTML 文档的「预览 / 源码」切换。
//
// 为什么放在 webapp 外壳而不是编辑器内核：这是网页版独有的能力。桌面端要预览
// HTML 直接用系统浏览器打开即可，而且内核不区分「我的文档在哪个运行时」。
//
// 预览的安全边界：iframe 带 sandbox，只给 allow-scripts（页面里的脚本要能跑，
// 否则大量页面看起来是坏的），**不给 allow-same-origin**。于是预览文档跑在一个
// 唯一的不透明 origin 下：读不到父页面、localStorage、cookie，也无法操作编辑器。
// 两个属性不能同时给——同时给等于没沙箱。
//
// 编辑器实例始终活着：预览只是盖在上面。切回源码时选区、撤销栈原样保留，
// 保存逻辑也完全不经过这里。
//
// 为什么每次渲染都换一个新的 iframe 元素，而不是重赋 srcdoc：
// 实测（headless Edge，2026-11-09）同一个 iframe 第二次赋 srcdoc 不再触发导航。
// 第一份 HTML 能正常预览，之后所有 HTML 的预览都是空白，连手动再赋一次 srcdoc
// 也救不回来；换一个新 iframe 元素、或改用 blob URL 的 src 才恢复渲染。
// 换元素是确定性的，所以走这条路：每次内容变了就造一个新 iframe，塞好 srcdoc
// 再替换旧的，永远落在「第一次加载」这条可靠路径上。

import { extensionOf } from '../shared/types'
import { isChinese } from '../renderer/ui-language'

/** 哪些文档允许出现这个切换。只给 HTML：JSON、CSS 这些「渲染」没有意义。 */
function isPreviewable(path: string): boolean {
  const ext = extensionOf(path)
  return ext === '.html' || ext === '.htm'
}

let toggleEl: HTMLElement | null = null
let sourceBtn: HTMLButtonElement | null = null
let previewBtn: HTMLButtonElement | null = null
let frame: HTMLIFrameElement | null = null
let currentPath: string | null = null
let previewOn = false
let refreshTimer: number | null = null
let modeHandler: ((on: boolean) => void) | null = null
/** 上一次真正渲染的内容。相同就不重刷：整页重载会丢滚动位置。 */
let lastRendered: string | null = null

/** 外壳挂一个回调：用户手动切换时把模式记进当前标签。 */
export function setHtmlPreviewModeHandler(handler: (on: boolean) => void): void {
  modeHandler = handler
}

/** 建一次：切换条挂顶栏，预览 iframe 盖在正文上。 */
export function setupHtmlPreview(): void {
  const region = document.getElementById('editor-region')
  const titlebar = document.getElementById('titlebar')
  if (!region || toggleEl) return

  toggleEl = document.createElement('div')
  toggleEl.id = 'html-view-toggle'
  toggleEl.hidden = true

  sourceBtn = makeButton('source', isChinese() ? '源码' : 'Source')
  previewBtn = makeButton('preview', isChinese() ? '预览' : 'Preview')
  toggleEl.append(sourceBtn, previewBtn)
  sourceBtn.addEventListener('click', () => setHtmlPreviewMode(false))
  previewBtn.addEventListener('click', () => setHtmlPreviewMode(true))

  mountFrame(null, true)
  if (frame) region.append(frame)
  if (titlebar) titlebar.append(toggleEl)
}


/**
 * 给预览 HTML 注入链接守卫。
 *
 * 必须注入的原因：srcdoc 文档跑在不透明 origin 下、没有自己的 base URL，
 * 里面的相对链接（含 `#锚点`）会按父页面地址解析。一点这种链接，iframe
 * 就把整个明应开物应用重新加载进来，而 iframe 没有登录态，用户看到的
 * 就是「点页内 tab → 跳进登录界面」。
 *
 * 守卫规则（捕获阶段，对动态插入的链接同样生效）：
 * - `#id` 锚点：preventDefault，就地滚动到目标元素并更新 hash；
 * - http(s) 绝对链接：允许，新窗口打开（沙箱给了 allow-popups）；
 * - 其余相对链接：一律拦截，预览页无法跳出自身。
 */
export function injectLinkGuard(html: string): string {
  const guard = `
<script data-cola-preview-guard>
(function () {
  // 加载信标：测试用它确认守卫脚本真的执行了（srcdoc 里有字符串不代表跑过）。
  try { parent.postMessage('PVGUARD-LOADED', '*'); } catch (e) {}
  function scrollToHash(id) {
    if (!id) { window.scrollTo(0, 0); return; }
    var target = document.getElementById(id);
    if (!target) {
      try { target = document.querySelector('[name="' + CSS.escape(id) + '"]'); }
      catch (e) { target = null; }
    }
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  document.addEventListener('click', function (event) {
    var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    var raw = anchor.getAttribute('href');
    if (raw == null) return;
    if (raw.charAt(0) === '#') {
      event.preventDefault();
      scrollToHash(raw.slice(1));
      try { history.replaceState(null, '', raw); } catch (e) {}
      return;
    }
    var url = null;
    try { url = new URL(raw, location.href); } catch (e) { url = null; }
    if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
      if (!anchor.target) {
        event.preventDefault();
        window.open(url.href, '_blank', 'noopener');
      }
      return;
    }
    // 相对路径、其他协议（javascript: 等）：拦截，禁止导航。
    event.preventDefault();
  }, true);
})();
</script>`
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + guard)
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => m + guard)
  return guard + html
}

/** 造一个新的预览 iframe。sandbox 只给脚本/表单/弹窗，不给同源：见文件头说明。 */
function createFrame(): HTMLIFrameElement {
  const el = document.createElement('iframe')
  el.id = 'html-preview-frame'
  el.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups')
  el.setAttribute('title', isChinese() ? 'HTML 预览' : 'HTML preview')
  el.hidden = true
  return el
}

/**
 * 用一个新的 iframe 把旧内容换掉。
 *
 * 见文件头：同一个 iframe 的第二次 srcdoc 赋值不生效，所以每次渲染都换元素。
 * content 为 null 表示只要一个空的占位 iframe（启动时用）。
 * keepHidden 表示这次只准备内容、先不显示。
 */
function mountFrame(content: string | null, keepHidden: boolean): void {
  const region = document.getElementById('editor-region')
  if (!region) return
  const next = createFrame()
  if (content !== null) next.srcdoc = injectLinkGuard(content)
  if (frame) {
    next.hidden = keepHidden ? true : frame.hidden
    frame.replaceWith(next)
  } else {
    next.hidden = true
    region.append(next)
  }
  frame = next
  lastRendered = content
}

/** 拆掉预览 iframe。切到非 HTML 文档时用：隐藏着它也是负担。 */
function unmountFrame(): void {
  if (!frame) return
  frame.remove()
  frame = null
  lastRendered = null
}

function makeButton(kind: string, label: string): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.dataset.htmlView = kind
  btn.textContent = label
  return btn
}

/** 切换到一份文档时调用：不是 HTML 就收起来并复位；是 HTML 就按它存的模式呈现。 */
export function applyHtmlPreview(path: string, mode: boolean, content: string): void {
  currentPath = path
  if (!isPreviewable(path)) {
    toggleEl && (toggleEl.hidden = true)
    // 离开 HTML 文档就把 iframe 拆掉：留一个隐藏的预览页在那儿，
    // 它里面的脚本和排版仍然占内存，用户也看不到。
    unmountFrame()
    previewOn = false
    return
  }
  toggleEl && (toggleEl.hidden = false)
  setButtons(mode)
  previewOn = mode
  if (mode) {
    renderIntoFrame(content)
  } else if (frame) {
    frame.hidden = true
  }
}

/** 手动切。mode=true 进预览，false 回源码。 */
export function setHtmlPreviewMode(on: boolean): void {
  if (!toggleEl || toggleEl.hidden) return
  previewOn = on
  setButtons(on)
  modeHandler?.(on)
  if (on) {
    renderIntoFrame(latestContent())
  } else if (frame) {
    frame.hidden = true
  }
}

/** 当前文档是不是正停在预览模式。供外壳把状态记进标签。 */
export function htmlPreviewIsOn(): boolean {
  return previewOn
}

/** 预览模式下文档内容变了：防抖刷新。非预览模式什么都不做。 */
export function refreshHtmlPreview(content: string): void {
  if (!previewOn || !frame) return
  if (refreshTimer) window.clearTimeout(refreshTimer)
  // 停顿久一点再整页重载：连续打字时不被 iframe 刷新抢主线程。
  refreshTimer = window.setTimeout(() => {
    refreshTimer = null
    if (frame && previewOn) renderIntoFrame(content)
  }, 800)
}

/**
 * 渲染一份内容并显示出来。
 *
 * 内容没变、iframe 也在屏幕上，就不动（省一次整页重载）；
 * 变了就换一个新的 iframe 元素——同一个 iframe 第二次赋 srcdoc 不生效，见文件头。
 */
function renderIntoFrame(content: string): void {
  if (frame && !frame.hidden && content === lastRendered) return
  mountFrame(content, false)
  if (frame) frame.hidden = false
}

/** 界面语言切换时重画按钮与标题。 */
export function repaintHtmlPreview(): void {
  if (sourceBtn) sourceBtn.textContent = isChinese() ? '源码' : 'Source'
  if (previewBtn) previewBtn.textContent = isChinese() ? '预览' : 'Preview'
  frame?.setAttribute('title', isChinese() ? 'HTML 预览' : 'HTML preview')
}

function setButtons(on: boolean): void {
  sourceBtn?.classList.toggle('active', !on)
  previewBtn?.classList.toggle('active', on)
  sourceBtn?.setAttribute('aria-pressed', String(!on))
  previewBtn?.setAttribute('aria-pressed', String(on))
}

// 取最新内容这一动作放在模块外注入，避免本模块反向依赖编辑器内核。
let contentProvider: (() => string) | null = null

export function setHtmlPreviewContentProvider(provider: () => string): void {
  contentProvider = provider
}

function latestContent(): string {
  return contentProvider ? contentProvider() : ''
}

/** 供测试查看当前挂的是哪份文档。 */
export function htmlPreviewPath(): string | null {
  return currentPath
}
