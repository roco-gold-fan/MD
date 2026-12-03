// 段落锚点的两个动作：生成链接（把一段变成被指向的目标）、放置链接（把一段变成引用）。
//
// 这两个动作改的是**用户文件里的字节**，不是装饰。所以规矩跟别处一样：
// 走 CodeMirror 的 transaction，撤销栈自然能管住；不进撤销栈的只有「换文件」那类操作。
//
// 生成的形态是 markdown 原生语法：
//   生成：`这是那段话。{#要点}`      —— 标记挂在段末
//   放置：`看这段[要点](#要点)`      —— 普通链接，文字一个字不动
//
// 这样做的好处：文件里看得见、能手改、别的工具也认；坏处是标记会露在正文里，
// 所以渲染层把它藏起来（2026-11-05，光标落到那一行时才露出来）。

import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  ANCHOR_DEF_RE,
  anchorLinkAt,
  anchorLinkByHref,
  lineOfCaret,
  referenceableAnchors,
  suggestAnchorId,
  type AnchorLink
} from './block-anchor'
import { wordAt } from './word-at'

/** 锚点操作的结果。调用方据此给用户一句反馈（成功、没得做、还是出错了）。 */
export type AnchorOpResult =
  | { ok: true; message: string }
  | {
      ok: false
      reason: 'no-anchors' | 'nothing-selected' | 'invalid' | 'not-a-link'
      message: string
    }

/**
 * 「生成链接」：把光标所在的那一段标成锚点。
 *
 * 段落取的是光标所在的那一行（不含空行）。段落末尾已经有锚点标记时就地改它的名字，
 * 不重复追加。
 */
export function createAnchorAt(view: EditorView, name?: string): AnchorOpResult {
  const state = view.state
  const line = state.doc.lineAt(state.selection.main.head)
  const text = line.text

  // 这一行已经有锚点标记：就地改名，不追加第二个。
  const existing = ANCHOR_DEF_RE.exec(text)
  if (existing) {
    const id = name?.trim() || existing[1]
    if (!id) return { ok: false, reason: 'invalid', message: '锚点名不能为空' }
    const from = line.from + existing.index
    const to = from + existing[0].length
    view.dispatch({ changes: { from, to, insert: `{#${id}}` } })
    view.focus()
    return { ok: true, message: `锚点已改名为「${id}」` }
  }

  // 名字从这一段的文字里取，查重仍跟全篇比（见 suggestAnchorId 的注释）。
  const id = suggestAnchorId(state.doc.toString(), name, text)
  if (!id) return { ok: false, reason: 'invalid', message: '锚点名不能为空' }
  // 插在段末。段落末尾如果是空格，留一个空格再放标记，读起来不挤。
  const trimmed = text.replace(/\s+$/, '')
  const insert = trimmed.length === 0 ? `{#${id}}` : ` {#${id}}`
  const at = line.from + trimmed.length
  view.dispatch({
    changes: { from: at, to: at, insert },
    selection: EditorSelection.cursor(at + insert.length),
  })
  view.focus()
  return { ok: true, message: `已生成锚点「${id}」` }
}

/**
 * 「放置链接」：把选中的文字变成指向某个锚点的链接。
 *
 * 文字一个字都不改：只是在它外面包上 `[` `]` 与 `(#锚点名)`。
 * 没有选区时用光标所在的那个词（中文按词切，英文按空白切）。
 */
export function placeAnchorLink(view: EditorView, anchorId: string): AnchorOpResult {
  const state = view.state
  const selection = state.selection.main
  let from = selection.from
  let to = selection.to

  // 没有选区：取光标所在的词
  if (from === to) {
    const word = wordAt(state, from)
    if (!word) return { ok: false, reason: 'nothing-selected', message: '先选中一段文字' }
    from = word.from
    to = word.to
  }

  const selected = state.doc.sliceString(from, to)
  // 已经是一个链接了：不再套一层
  if (/^\[.*\]\(.*\)$/.test(selected.trim())) {
    return { ok: false, reason: 'invalid', message: '这一段已经是链接了' }
  }

  const insert = `[${selected}](#${anchorId})`
  view.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.cursor(from + insert.length),
  })
  view.focus()
  return { ok: true, message: `已链接到「${anchorId}」` }
}

/**
 * 可以被「放置链接」引用的锚点，供菜单列出来。
 *
 * 「放置链接」是「我要引用某个锚点」：光标在 B 段，目标是 A 段的锚点。
 * 所以这里列的是**别处**的锚点，把光标自己那一段排除掉（2026-11-05）。
 */
export function referenceableAnchorsAtCaret(
  markdown: string,
  caret: number
): { id: string; preview: string }[] {
  const caretLine = lineOfCaret(markdown, caret)
  return referenceableAnchors(markdown, caretLine).map(({ id, preview }) => ({ id, preview }))
}

/**
 * 光标所在的那个锚点链接（`[文字](#id)`）。
 *
 * 放好链接之后还能改，就靠它找到链接的范围。没有它的话，用户放错了只能
 * 去源码模式手改 markdown。
 */
export function anchorLinkAtCaret(
  view: EditorView
): AnchorLink | null {
  const selection = view.state.selection.main
  return anchorLinkAt(view.state.doc.toString(), selection.from, selection.to)
}

/**
 * 当前操作的那个链接：优先光标所在的那个，没有就按地址找。
 *
 * 右键点在渲染出来的链接上时，光标可能还没落进链接文字里（渲染层画的是
 * 装饰，DOM 位置与源码位置没有一一对应）。这时按 `data-href` 里的地址
 * 找回去：同一个地址的链接在文档里通常只有一个。
 */
export function activeAnchorLink(
  view: EditorView,
  href?: string
): AnchorLink | null {
  const atCaret = anchorLinkAtCaret(view)
  if (atCaret) return atCaret
  if (!href) return null
  return anchorLinkByHref(view.state.doc.toString(), href)
}

/**
 * 「取消链接」：把 `[文字](#id)` 还原成纯文字 `文字`。
 *
 * 文字一个字都不改，只拆掉链接的壳。这跟「加粗再按一次取消」是同一个路子。
 */
export function removeAnchorLink(view: EditorView, href?: string): AnchorOpResult {
  const link = activeAnchorLink(view, href)
  if (!link) {
    return { ok: false, reason: 'not-a-link', message: '光标不在链接里' }
  }
  const text = view.state.doc.sliceString(link.textFrom, link.textTo)
  view.dispatch({
    changes: { from: link.from, to: link.to, insert: text },
    selection: { anchor: link.from, head: link.from + text.length },
  })
  view.focus()
  return { ok: true, message: '已取消链接' }
}

/**
 * 「更改指向」：把链接换成指向另一个锚点。
 *
 * 文字不动，只换地址。换了之后链接还是链接，只是跳去别处。
 */
export function retargetAnchorLink(
  view: EditorView,
  anchorId: string,
  href?: string
): AnchorOpResult {
  const link = activeAnchorLink(view, href)
  if (!link) {
    return { ok: false, reason: 'not-a-link', message: '光标不在链接里' }
  }
  const text = view.state.doc.sliceString(link.textFrom, link.textTo)
  const insert = `[${text}](#${anchorId})`
  view.dispatch({
    changes: { from: link.from, to: link.to, insert },
    selection: { anchor: link.from, head: link.from + insert.length },
  })
  view.focus()
  return { ok: true, message: `已改为指向「${anchorId}」` }
}
