// 编辑器状态层：文本优先核心中不依赖 DOM 的那一半。
//
// 为什么要把这一半单独拿出来：验收脚本（scripts/verify-markdown.mjs）要在纯 Node 里
// 证明「打开一份文件、不做修改、保存，字节不变」。要证的是**字节**，而字节的真相在
// EditorState 里，不在 EditorView 里——view 管的是排版、光标、滚动，全都要真实布局
// 测量，在 Node 里既造不出来、也与保真无关。
//
// 所以状态层的边界是：**能进 harness 的都必须无 DOM**。
// 装饰层（live-preview）不在这里，它是画的事；它只画不写，装不装都不影响字节。

import { EditorState, Compartment, type Extension } from '@codemirror/state'
import { history, historyKeymap, defaultKeymap, indentWithTab } from '@codemirror/commands'
import { commonmarkLanguage } from '@codemirror/lang-markdown'
import { GFM, type MarkdownParser } from '@lezer/markdown'
import { languages } from '@codemirror/language-data'
import { indentOnInput, bracketMatching, syntaxHighlighting, Language } from '@codemirror/language'
import { keymap } from '@codemirror/view'
import { markdownHighlightStyle } from './source-theme'
import { frontmatterRange } from './math-scan'
import { renumberLists } from './list-renumber'
import { languageSupportFor } from './document-language'

/** 可编辑性放在一个 compartment 里，方便运行时切换而不重建编辑器。 */
export const editableCompartment = new Compartment()

/**
 * 语言支持放在一个 compartment 里：换文件时切换，不用重建编辑器。
 *
 * 为什么需要切换：编辑器不只编辑 markdown。JSON、HTML 这些格式也存得进来，
 * 但它们**不能**套 markdown 的解析器（markdown 装饰层靠 markdown 语法树工作，
 * 拿它解析 JSON 会把 JSON 认成「段落 + 链接」，解析 HTML 会把整份文件认成一个
 * HTMLBlock 然后画成一个 widget——用户看到的就不是自己写的代码了）。
 *
 * 所以每种格式各有自己的语言支持，换文件时换掉这一个 compartment。
 */
export const languageCompartment = new Compartment()

/** 这份 parser 也拿给 list-renumber 用：它要单独解析改动所在的那一段。 */
export { markdownParser } from './document-language'

/**
 * 状态层的扩展集合：语言解析、语法高亮、撤销栈、缩进、快捷键。
 *
 * 这里的解析「只用于决定怎么画」，不参与决定写什么——文件写回去的是缓冲区里的原始
 * 字节，跟解析结果无关。这就是为什么解析器可以随便换、解析错了也不会伤到文件。
 */
export function stateExtensions(): Extension {
  return [
    history(),
    indentOnInput(),
    bracketMatching(),
    // 不挂 highlightSelectionMatches()（#144）：选中一个字，全文同字都被框，
    // 看着像渲染故障。查找替换的高亮是 search 扩展自己的，不在这里。
    // 增删有序列表项时把序号排一遍（见 list-renumber.ts）。它是**写文件**的一层，
    // 所以只认用户自己的编辑，打开文件、外部写入、导出都不碰。
    renumberLists,
    // 语言支持放在 compartment 里，换文件时换掉这一段即可，不必重建编辑器。
    // 默认是 markdown：桌面端一直编辑 markdown，网页版的第一个文件通常也是。
    languageCompartment.of(languageSupportFor('.md')),
    syntaxHighlighting(markdownHighlightStyle),
    // 这里**不装** `searchKeymap`：它会绑 Cmd+F 打开 CodeMirror 自带的那块检索面板，
    // 那块面板只有英文、也不跟主题走，和我们自己的检索面板（有中英文、按主题上色）撞在
    // 一起。查找是应用级功能，入口在菜单的「查找」上（Cmd+F 由菜单的快捷键发
    // `editor:search`），面板在 editor/search-panel.ts。
    keymap.of([
      ...defaultKeymap.filter(binding => binding.key !== 'Mod-/'),
      ...historyKeymap,
      indentWithTab,
    ]),
  ]
}

/** 用一份文本建一个编辑器状态。换文件（flush）时用它，撤销栈随之清空。 */
export function createState(doc: string): EditorState {
  return EditorState.create({ doc, selection: { anchor: bodyStart(doc) }, extensions: stateExtensions() })
}

/**
 * 打开一份文件时光标应该落在哪。
 *
 * 属性区是收起来的（见 live-preview 的 collectFrontmatter）。光标停在收起来的那几行里，
 * 敲下去的字会落进看不见的地方，所以有属性区时把光标放到它后面第一行。
 * 反过来说，光标任何时候被移到里面去，那一块就会露出来。
 */
export function bodyStart(doc: string): number {
  const front = frontmatterRange(doc)
  if (!front) return 0
  const lineBreak = doc.indexOf('\n', front.to)
  return lineBreak === -1 ? doc.length : lineBreak + 1
}
