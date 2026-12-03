// 光标所在的词。
//
// 「放置链接」这类动作在用户没有选中任何东西时，会取光标所在的那个词
// 当作要加链接的文字。段落锚点与文档链接两个动作都要用，所以放在一起。
//
// 中文按词切（用空白与标点分界），英文按空白切。

import type { EditorState } from '@codemirror/state'

/** 光标所在的词的范围。取不到就返回 null。 */
export function wordAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const line = state.doc.lineAt(pos)
  const text = line.text
  const offset = pos - line.from
  const isWordChar = (ch: string): boolean => /[\p{L}\p{N}]/u.test(ch)
  if (offset >= text.length || !isWordChar(text[offset] ?? '')) {
    // 光标不在词上：看它右边紧邻的那个词
    const ahead = text.slice(offset).match(/^[\p{L}\p{N}]+/u)
    if (!ahead) return null
    return { from: line.from + offset, to: line.from + offset + ahead[0].length }
  }
  let start = offset
  while (start > 0 && isWordChar(text[start - 1])) start--
  let end = offset
  while (end < text.length && isWordChar(text[end])) end++
  return { from: line.from + start, to: line.from + end }
}
