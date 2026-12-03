// 大纲：从源码文本里读标题。
//
// 为什么从文本读，不从渲染后的 DOM 里找：CodeMirror 不把标题渲成真的
// <h1> 标签，标题只是带上装饰的一行文本。从文本解析本来就更该是对的做法，
// 它跟「怎么画」无关，网页版与桌面版能用同一份逻辑。
//
// 这个模块是共享的：桌面端（src/renderer/main.ts）与网页版（src/webapp/）
// 都要用它，抽出来是为了让两边永远给出一致的大纲。

export interface OutlineItem {
  level: number
  title: string
  line?: number
}

/** 大纲用哪种语法找标题：Markdown 的 `#`，还是 HTML 的 `<h1>`…`<h6>`。 */
export type OutlineKind = 'markdown' | 'html'

/** 按后缀判断一篇文档该用哪种大纲。 */
export function outlineKindFor(path: string | undefined | null): OutlineKind {
  return path && /\.(?:html?|xhtml)$/i.test(path) ? 'html' : 'markdown'
}

/**
 * 从 Markdown 文本里取出标题列表。
 *
 * 代码围栏里的 `#` 是注释，不是标题（#137：Python、shell、YAML 的注释都进过大纲）。
 * 记一下当前在不在围栏里，以及是哪种围栏、多长：```` 开头的块里出现 ``` 不算闭合。
 */
function markdownOutline(content: string): OutlineItem[] {
  const items: OutlineItem[] = []
  let fence: { char: string; length: number } | null = null
  content.split(/\r?\n/).forEach((line, index) => {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!fence) {
        fence = { char: marker[0], length: marker.length }
      } else if (marker[0] === fence.char && marker.length >= fence.length) {
        fence = null
      }
      return
    }
    if (fence) return
    const match = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line)
    if (!match) return
    const title = match[2].replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1').replace(/[*_`]/g, '').trim()
    if (title) items.push({ level: match[1].length, title, line: index })
  })
  return items
}

/** 把注释、script、style 里的字符换成空格：位置不变，<h1> 不会从它们里面冒出来。 */
function maskSilentBlocks(content: string): string {
  return content.replace(/<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>/gi, (block) =>
    block.replace(/[^\n]/g, ' ')
  )
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' '
}

/** 标题里可能嵌着 <span>、<code> 或者 &amp;：留文字，别把标签带上大纲。 */
function htmlishTitle(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (entity) => ENTITIES[entity] ?? ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 从 HTML 文本里取出标题列表（<h1>…<h6>）。
 *
 * HTML 篇幅常常很大，一次正则扫全文比逐行判断稳：标题允许跨行写。
 * line 是标题起始标签所在的 0 基行号，点大纲那一项才能落到正文那一段。
 */
function htmlOutline(content: string): OutlineItem[] {
  const masked = maskSilentBlocks(content)
  const heading = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi
  const items: OutlineItem[] = []
  let match: RegExpExecArray | null
  while ((match = heading.exec(masked)) !== null) {
    const title = htmlishTitle(match[2])
    if (!title) continue
    const before = masked.slice(0, match.index)
    const line = before.split('\n').length - 1
    items.push({ level: Number(match[1]), title: truncate(title, 90), line })
  }
  return items
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * 取出这篇文档的标题列表。
 *
 * kind 省掉时按 Markdown 处理——桌面端的老调用没有第二种文档。
 */
export function sourceOutline(content: string, kind: OutlineKind = 'markdown'): OutlineItem[] {
  return kind === 'html' ? htmlOutline(content) : markdownOutline(content)
}
