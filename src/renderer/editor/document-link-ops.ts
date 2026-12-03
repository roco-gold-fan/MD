// 文档链接的两个动作：放置链接（把一段话变成指向另一篇文档的链接）、取消链接。
//
// 与段落锚点的那两个动作同路子：改的是用户文件里的字节，走 CodeMirror 的
// transaction，撤销栈自然能管住；文字一个字都不动，只在它外面包上链接的壳。
//
// 与段落锚点的关键区别：段落锚点的目标在同一篇文档里，链接是 `#id`；
// 文档链接的目标是另一篇文档，链接是 `/d/<文档 id>`。所以这里没有「生成链接」
// 这一步——文档天生就有身份，不需要在正文里插标记。

import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { documentLink, documentLinkMarkdown, isDocumentLink } from './document-link'
import { wordAt } from './word-at'

/** 文档链接操作的结果。调用方据此给用户一句反馈。 */
export type DocumentLinkOpResult =
  | { ok: true; message: string }
  | { ok: false; reason: 'nothing-selected' | 'invalid' | 'not-a-link'; message: string }

/**
 * 文档链接的范围：`[文字](/d/<id>)`。
 */
export interface DocumentLink {
  /** 整个 `[文字](/d/<id>)` 的范围。 */
  from: number
  to: number
  /** 链接文字的范围（`[` 与 `]` 之间）。 */
  textFrom: number
  textTo: number
  /** 它指向的文档 id。 */
  id: string
}

/**
 * 「放置链接」：在光标处放一条指向某篇文档的链接。
 *
 * 有选区：把选中的文字包成链接，文字一个字都不改。
 * 没有选区：光标所在（或右边紧邻）的那个词当链接文字（中文按词切，英文按空白切）。
 * 连词都没有（空行、行尾、纯标点）：直接用目标文档的标题插一条链接，
 * 光标在哪就插在哪——「放置链接」不该因为光标底下没字就做不到。
 */
export function placeDocumentLink(
  view: EditorView,
  id: string,
  /** 没有词可用时的链接文字，调用方传目标文档的标题。 */
  fallbackText?: string
): DocumentLinkOpResult {
  const state = view.state
  const selection = state.selection.main
  let from = selection.from
  let to = selection.to
  /** 没有词可用，改用目标文档标题当链接文字。 */
  let useFallbackText = false

  // 没有选区：取光标所在的词
  if (from === to) {
    const word = wordAt(state, from)
    if (!word) {
      useFallbackText = true
    } else {
      from = word.from
      to = word.to
    }
  }

  if (!useFallbackText) {
    const selected = state.doc.sliceString(from, to)
    // 已经是一个链接了：不再套一层
    if (/^\[.*\]\(.*\)$/.test(selected.trim())) {
      return { ok: false, reason: 'invalid', message: '这一段已经是链接了' }
    }

    const href = documentLink(id)
    const insert = `[${selected}](${href})`
    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
    })
    view.focus()
    return { ok: true, message: '已链接到该文档' }
  }

  // 没有可用的词：用标题当链接文字，插在光标处。
  // 标题为空就退回一句「链接」：宁可文字普通，也不给一个点不动的空链接。
  const label = (fallbackText ?? '').trim() || '链接'
  const insert = documentLinkMarkdown(label, id)
  view.dispatch({
    changes: { from: selection.from, to: selection.from, insert },
    selection: EditorSelection.cursor(selection.from + insert.length),
  })
  view.focus()
  return { ok: true, message: '已插入链接' }
}

/**
 * 光标所在（或选区覆盖）的那个文档链接。
 *
 * 用于「取消链接」：用户得能回头改已经放好的链接，
 * 否则放错了就只能去源码模式手改 markdown。
 */
export function documentLinkAt(text: string, from: number, to: number): DocumentLink | null {
  const re = /\[([^\]]*)\]\((\/d\/[^)\s]+)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (!isDocumentLink(m[2])) continue
    const linkFrom = m.index
    const linkTo = linkFrom + m[0].length
    const textFrom = linkFrom + 1
    const textTo = linkFrom + 1 + m[1].length
    // 光标在链接文字里（两端含），或者选区把它整个罩住了。
    const caretInside = from >= textFrom && from <= textTo
    const selectionCovers = from <= linkFrom && to >= linkTo
    if (caretInside || selectionCovers) {
      return { from: linkFrom, to: linkTo, textFrom, textTo, id: m[2].slice('/d/'.length) }
    }
    if (linkFrom > to) break
  }
  return null
}

/**
 * 按地址找出指向某篇文档的链接。
 *
 * 右键点在渲染出来的链接上时，DOM 上只有 `data-href`，没有源码位置。
 * 但渲染层画出来的每一段链接文字都对应源码里的一段文字，所以按地址找回去就有了。
 */
export function documentLinkByHref(text: string, href: string): DocumentLink | null {
  if (!isDocumentLink(href)) return null
  const id = href.slice('/d/'.length)
  const re = /\[([^\]]*)\]\((\/d\/[^)\s]+)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m[2] !== href) continue
    const linkFrom = m.index
    return {
      from: linkFrom,
      to: linkFrom + m[0].length,
      textFrom: linkFrom + 1,
      textTo: linkFrom + 1 + m[1].length,
      id
    }
  }
  return null
}

/**
 * 当前操作的那个文档链接：优先光标所在的那个，没有就按地址找。
 */
export function activeDocumentLink(view: EditorView, href?: string): DocumentLink | null {
  const selection = view.state.selection.main
  const atCaret = documentLinkAt(view.state.doc.toString(), selection.from, selection.to)
  if (atCaret) return atCaret
  if (!href) return null
  return documentLinkByHref(view.state.doc.toString(), href)
}

/**
 * 「取消链接」：把 `[文字](/d/<id>)` 还原成纯文字 `文字`。
 *
 * 文字一个字都不改，只拆掉链接的壳。
 */
export function removeDocumentLink(view: EditorView, href?: string): DocumentLinkOpResult {
  const link = activeDocumentLink(view, href)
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
