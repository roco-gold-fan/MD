// 段落锚点：`{#id}` 定义与对它的引用。
//
// 语法解析器不认这个语法——`{#id}` 在它眼里就是一段普通文字。所以这里用文本扫描解决，
// 跟脚注（footnotes.ts）一个路子：文件里的字节就是真相，扫一遍就得到全部信息。
//
// 为什么不用语法树：语法树按视口惰性解析，文档没滚到的部分没有树，
// 锚点就会漏。与其补一套强制解析，不如直接扫文本。
//
// 两种写法：
//   定义：`这是一段话。{#要点}`      —— 标记挂在段落末尾，定义与内容同处一地
//   引用：`看这段[要点](#要点)`      —— 普通 markdown 链接，地址是 `#锚点名`
//
// 锚点名允许中文、字母、数字、连字符、下划线。

/** 锚点定义：`{#id}`，出现在行尾（前面可有空白）。 */
export const ANCHOR_DEF_RE = /\{#([^\s{}#/]+)\}[ \t]*$/

/** 引用：`[文字](#id)` 里的地址部分。 */
export const ANCHOR_REF_RE = /\]\(#([^\s)]+)\)/g

/** 锚点名合法吗？空名、含 `#` 或空白的都不行。 */
export function isValidAnchorId(id: string): boolean {
  return id.length > 0 && !/[\s{}#/]/.test(id)
}

/**
 * 扫出所有锚点定义。
 *
 * 返回的 Map 保持文件里的先后顺序，「放置链接」菜单要按这个顺序列出来。
 * 键是锚点名，值是它所在的行号（从 0 算）与那一行的文字摘要。
 */
export function anchorDefinitions(text: string): Map<string, { line: number; preview: string }> {
  const definitions = new Map<string, { line: number; preview: string }>()
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const match = ANCHOR_DEF_RE.exec(lines[i])
    if (!match) continue
    const id = match[1]
    if (!isValidAnchorId(id)) continue
    // 同一个锚点名出现两次：第一个赢。后面的引用会指向第一次出现的地方，
    // 这与「重名的标题以第一次为准」的规则一致。
    if (definitions.has(id)) continue
    // 摘要要把标记本身去掉，菜单里显示的是正文。
    const preview = lines[i].slice(0, match.index).trim()
    definitions.set(id, { line: i, preview })
  }
  return definitions
}

/**
 * 找锚点所在的行号。
 *
 * 找不到返回 null——找不到就说找不到，不猜。
 */
export function anchorLine(text: string, id: string): number | null {
  let target = id
  try { target = decodeURIComponent(id) } catch { /* 用字面量 */ }
  const definitions = anchorDefinitions(text)
  const hit = definitions.get(target)
  return hit ? hit.line : null
}

/**
 * 段落的范围：锚点所在行从开头到标记之前。
 *
 * 跳转时把光标落在这一段的起点，而不是标记所在处——落点是内容的起点，
 * 闪一下的时候用户看到的是「这段话」，不是「那个小标记」。
 */
export function anchorParagraphRange(text: string, id: string): { from: number; to: number } | null {
  const line = anchorLine(text, id)
  if (line === null) return null
  const lines = text.split('\n')
  const raw = lines[line] ?? ''
  const match = ANCHOR_DEF_RE.exec(raw)
  const cut = match ? match.index : raw.length
  const from = lines.slice(0, line).reduce((sum, l) => sum + l.length + 1, 0)
  return { from, to: from + cut }
}

/**
 * 文档里已有的锚点名（用于生成新名字时不撞车）。
 */
export function anchorIds(text: string): string[] {
  return [...anchorDefinitions(text).keys()]
}

/**
 * 某一行末尾定义的锚点。
 *
 * 返回 null 表示这一行没有锚点定义。
 */
export function anchorAtLine(text: string, lineNumber: number): { id: string; preview: string } | null {
  const lines = text.split('\n')
  const raw = lines[lineNumber]
  if (raw === undefined) return null
  const match = ANCHOR_DEF_RE.exec(raw)
  if (!match) return null
  const id = match[1]
  if (!isValidAnchorId(id)) return null
  return { id, preview: raw.slice(0, match.index).trim() }
}

/**
 * 可以被「放置链接」引用的锚点：文档里除光标所在那一段以外的全部锚点。
 *
 * 「放置链接」是「我要引用某个锚点」：光标在 B 段，目标是 A 段的锚点。
 * 所以菜单要列的是**别处**的锚点，不是光标自己这一段的。
 *
 * 排除自己这一段有两个理由：
 *   · 自己引用自己没意义，列出来是噪声。
 *   · 菜单里那个「生成链接（设为锚点）」就是给当前段落用的，
 *     同一个锚点再出现在下面一栏里，用户会以为是两件事。
 *
 * 顺序按文件里的先后（anchorDefinitions 就是这个顺序）：刚设的那个通常最靠后，
 * 但列表短的时候顺序不重要，重要的是看得清哪个是哪个。
 */
export function referenceableAnchors(
  text: string,
  caretLine: number
): { id: string; preview: string; line: number }[] {
  const out: { id: string; preview: string; line: number }[] = []
  for (const [id, info] of anchorDefinitions(text)) {
    if (info.line === caretLine) continue
    out.push({ id, preview: info.preview, line: info.line })
  }
  return out
}

/**
 * 光标在第几行（从 0 算）。
 *
 * 「放置链接」要知道光标在哪一段，才能把那一段自己的锚点排除掉。
 */
export function lineOfCaret(text: string, caret: number): number {
  const lines = text.split('\n')
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const end = offset + lines[i].length
    if (caret <= end) return i
    offset = end + 1
  }
  return Math.max(0, lines.length - 1)
}

/** 锚点链接：`[文字](#id)`。整个链接的范围与它指向的锚点名。 */
export interface AnchorLink {
  /** 整个 `[文字](#id)` 的范围。 */
  from: number
  to: number
  /** 链接文字的范围（`[` 与 `]` 之间）。 */
  textFrom: number
  textTo: number
  /** 它指向的锚点名。 */
  id: string
}

/**
 * 光标所在（或选区覆盖）的那个锚点链接。
 *
 * 用于「取消链接」与「更改指向」：用户得能回头改已经放好的链接，
 * 否则放错了就只能去源码模式手改。
 *
 * 判据是**光标落在链接文字里**。选区整个罩住链接也算——
 * 用户可能是拖选整段再点菜单。
 */
export function anchorLinkAt(text: string, from: number, to: number): AnchorLink | null {
  const re = /\[([^\]]*)\]\(#([^\s)]+)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const linkFrom = m.index
    const linkTo = m.index + m[0].length
    const textFrom = linkFrom + 1
    const textTo = linkFrom + 1 + m[1].length
    // 光标在链接文字里（两端含），或者选区把它整个罩住了。
    const caretInside = from >= textFrom && from <= textTo
    const selectionCovers = from <= linkFrom && to >= linkTo
    if (caretInside || selectionCovers) {
      return { from: linkFrom, to: linkTo, textFrom, textTo, id: m[2] }
    }
    if (linkFrom > to) break
  }
  return null
}

/**
 * 按地址找出指向某个锚点的链接。
 *
 * 右键点在渲染出来的链接上时，DOM 上只有 `data-href`，没有源码位置。
 * 但渲染层画出来的每一段链接文字都对应源码里的一段文字，
 * 所以按地址找回去就有了。
 */
export function anchorLinkByHref(text: string, href: string): AnchorLink | null {
  if (!href.startsWith('#')) return null
  const id = href.slice(1)
  const re = /\[([^\]]*)\]\(#([^\s)]+)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m[2] !== id) continue
    const linkFrom = m.index
    return {
      from: linkFrom,
      to: linkFrom + m[0].length,
      textFrom: linkFrom + 1,
      textTo: linkFrom + 1 + m[1].length,
      id: m[2]
    }
  }
  return null
}

/**
 * 造一个不与现有锚点重名的名字。
 *
 * 用户点了「生成链接」却没给名字，那就按内容取一个：取正文里前几个字，
 * 去掉标点，当作锚点名。取不到就用 `anchor`，重了就加数字。
 *
 * `text` 是**整篇文档**：查重必须跟全篇比。`sourceText` 是**用来取名字的那一段**：
 * 名字该来自这一段，不该来自整篇。
 *
 * 早先这两个参数都传整篇文档，于是每个不命名的锚点都取到文档开头那几个字——
 * 同一篇里第二个锚点必然与第一个同名；而 `anchorDefinitions` 遇到重名按「第一个赢」，
 * 新设的那个锚点在菜单里就永远不出现，用户点 A 段生成链接，菜单里列的却是别处那个
 * （2026-11-09 报的正是这个）。
 */
export function suggestAnchorId(text: string, id?: string, sourceText?: string): string {
  const trimmed = (id ?? '').trim()
  if (trimmed) return trimmed
  const definitions = anchorDefinitions(text)
  const existing = new Set(definitions.keys())
  const source = (sourceText ?? text)
    .replace(ANCHOR_DEF_RE, '')
    .replace(/[*_`#>\[\]()!]/g, '')
    .trim()
  const base = source.slice(0, 8).replace(/\s+/g, '-') || 'anchor'
  if (!existing.has(base)) return base
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`
    if (!existing.has(candidate)) return candidate
  }
  return base
}
