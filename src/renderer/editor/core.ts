// 编辑器核心：源码缓冲区是唯一真相。
//
// 这个文件取代了原来的 milkdown/ProseMirror 核心。设计原则见
// docs/editor-architecture.md，一句话：**缓冲区里存的就是文件的字节，渲染是叠在
// 它上面的一层装饰。** 保存时把缓冲区原样写回，不做任何序列化。
//
// 由此得到一条可以在 CI 里断言的纪律：用户没改过的字节，保存时不变。
//
// 这一层需要 DOM（EditorView 要做布局测量）。不依赖 DOM 的那一半在 state.ts 里，
// 验收脚本直接消费那一半，所以保真的证明不需要真实浏览器。

import { EditorState, RangeSet, Compartment } from '@codemirror/state'
import { EditorView, drawSelection, dropCursor, highlightSpecialChars, rectangularSelection, crosshairCursor, Decoration, placeholder as placeholderExtension } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { undo, redo } from '@codemirror/commands'
import { livePreview, setEditorFocus } from './live-preview'
import { listInput } from './list-input'
import { searchHighlightField } from './search-highlight'
import { stateExtensions, editableCompartment, languageCompartment, bodyStart } from './state'
import { languageSupportFor, isMarkdownExtension } from './document-language'
import { editorTheme } from './source-theme'
import { cursorColors } from './cursor-colors'

/**
 * 所见即所得装饰层放在一个 compartment 里。
 *
 * 只有 markdown 才装它。JSON、HTML 这些格式走源码模式：装饰层靠 markdown 语法树
 * 工作，拿它画 JSON 会把 JSON 认成「段落 + 链接」，画 HTML 会把整份文件当成一个
 * widget 渲染出来——用户看到的就不是自己写的代码了。
 */
export const previewCompartment = new Compartment()

/**
 * 占位提示单独一个 compartment。
 *
 * 它是一段会变的文案：界面语言切了，空文档上那句提示也得跟着换。
 * 装进 compartment 是为了能就地重配——重新建整个状态会清掉撤销栈，
 * 那不该因为切了个语言就发生。
 */
export const placeholderCompartment = new Compartment()

export interface EditorOptions {
  /** 初始文本。就是文件的字节。 */
  doc?: string
  /** 文档变化时回调，参数是当前完整文本。 */
  onChange?: (markdown: string) => void
  /** 是否可编辑（放映幻灯片时会锁住）。 */
  editable?: boolean
  /**
   * 空文档时显示的占位提示。
   *
   * 只给「编辑器里没有打开任何文档」的场景用：桌面端永远打开着某个文件，
   * 网页版第一次登录时文件可能是空的。提示文字只是提示，不会进缓冲区，
   * 所以不违反「用户没改过的字节不许变」。
   */
  placeholder?: string
  /** 初始文件的扩展名（含点，如 '.md'）。决定用哪套语言与装饰层。 */
  extension?: string
}

/** 编辑器对外句柄。外壳只认这个，不认 CodeMirror。 */export interface EditorHandle {
  /** 当前缓冲区内容，即文件应有的字节。 */
  getText(): string
  /** 用新文本替换整个文档（换文件、外部改动）。会清空撤销栈。 */
  setText(text: string, clearHistory?: boolean): void
  /**
   * 用新文本替换整个文档，并切换到某个格式。
   *
   * 换文件时用：语言支持与装饰层都要跟着文件格式换（JSON 走源码模式，
   * markdown 走所见即所得）。只换文本不换语言的话，JSON 会被 markdown 的
   * 装饰层画成「段落 + 链接」，HTML 会被画成一个 widget——用户看到的不是代码。
   */
  setDocument(text: string, extension: string, clearHistory?: boolean): void
  /** 把光标放到文档末尾的下一行（追加内容用）。 */
  appendText(text: string): void
  /** 聚焦。 */
  focus(): void
  /** 设置是否可编辑。 */
  setEditable(editable: boolean): void
  /** 换掉空文档时那句占位提示。传空串表示不显示。 */
  setPlaceholder(text: string): void
  /** 撤销 / 重做。 */
  undo(): void
  redo(): void
  /** 拿到底层 view（装饰层、搜索面板需要）。 */
  getView(): EditorView
  /** 销毁。 */
  destroy(): void
}

let handle: EditorHandle | null = null

export function getEditorHandle(): EditorHandle | null {
  return handle
}

/**
 * 任务项的方框（`[ ]` / `[x]`）当作原子区间。
 *
 * 它被换成了一个 checkbox widget，但替换本身不拦光标：不声明的话光标能停在两个方框
 * 之间那一格里，看不见自己在哪，按左右键要一格一格试（#164）。声明成原子区间后，
 * 左右键一次跨过整个复选框。
 *
 * 范围从语法树上取，所以只覆盖眼下已经解析过的那一段；远处的任务项滚过去、被解析
 * 之后才变成原子，而光标本来也去不了没解析的地方，这个精度够用。
 */
const taskMarkerAtomicRanges = EditorView.atomicRanges.of((view) => {
  const doc = view.state.doc
  const ranges: { from: number; to: number }[] = []
  syntaxTree(view.state).iterate({
    enter: (node) => {
      if (node.name !== 'TaskMarker') return
      const line = doc.lineAt(node.from)
      // 行的前缀（`- ` / `* ` / `1. `）也算进来：光标停在 `-` 和 `[` 之间打字，
      // 列表标记就没了；停在 `]` 和正文之间打字，`[x]` 后面不再跟空格，任务语法也拆了。
      // 两种都是 `TaskMarker` 看着还在、下一帧就变回源码的那种怪事（#164）。
      const prefix = doc.sliceString(line.from, node.from)
      const from = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+$/.test(prefix) ? line.from : node.from
      const trailing = doc.sliceString(node.to, Math.min(node.to + 1, line.to)) === ' ' ? node.to + 1 : node.to
      ranges.push({ from, to: trailing })
    },
  })
  // 这个值不参与绘制，只借 Range 的形状把位置报上去。
  return RangeSet.of(ranges.map((r) => ATOMIC_MARK.range(r.from, r.to)), true)
})

const ATOMIC_MARK = Decoration.replace({})

export function createEditorCore(parent: HTMLElement, options: EditorOptions = {}): EditorHandle {
  const changeListener = options.onChange
  const extension = options.extension ?? '.md'

  const extensionList = [
    // 状态层：语言、高亮、撤销栈、缩进、快捷键（无 DOM，可进 harness）
    stateExtensions(),
    // 以下是 view 层：选区绘制、拖放光标、特殊字符、主题
    drawSelection(),
    cursorColors,
    // 自动换行。CodeMirror 默认**不换行**，长行会横向滚动；markdown 正文必须换行。
    EditorView.lineWrapping,
    dropCursor(),
    highlightSpecialChars(),
    rectangularSelection(),
    crosshairCursor(),
    editorTheme,
    // 装饰层：把源码画成所见即所得。它只画不写，所以装在这里不会影响
    // 「没改过的字节不许变」这条纪律。
    //
    // 放在 compartment 里：非 markdown 的格式（JSON、HTML…）要把它关掉。
    // 见 setDocument 的说明。
    previewCompartment.of(livePreview),
    // 焦点变化要重算装饰：只有**正在编辑**的那一行才显示源码（见 live-preview 的 setEditorFocus）。
    // 用 DOM 事件而不是 EditorView.focusChangeEffect，是因为后者在创建时就已带焦点的编辑器上
    // 不会触发；下面创建完 view 之后补了一次初始值。
    EditorView.domEventHandlers({
      focus: (_event, view) => {
        if (view.dom.isConnected) view.dispatch({ effects: setEditorFocus.of(true) })
        return false
      },
      blur: (_event, view) => {
        if (view.dom.isConnected) view.dispatch({ effects: setEditorFocus.of(false) })
        return false
      },
    }),
    // 回车续列表。这是编辑器的输入手感，与渲染无关，所以单独一个模块。
    listInput,
    // 检索高亮。面板靠 effect 改它，而 effect 得有 StateField 接住；
    // 不装这一条，检索面板会以为高亮画上了，实际什么也没发生。
    searchHighlightField,
    // 任务项的复选框是一个 replace widget，但没声明成原子区间时，光标能停在
    // `[ ]` 两个方框之间那一格里：左右键要一格一格挪过去，停在里面打字又把
    // `- [ ]` 敲成 `- [x]` 之类的残骸（#164）。声明成原子区间后，光标一次跨过它。
    taskMarkerAtomicRanges,
    editableCompartment.of(EditorView.editable.of(options.editable ?? true)),
    // 占位提示只在空文档时露出来。它是装饰，不是内容：缓冲区里没有它，
    // 用户一打字就被顶掉。
    placeholderCompartment.of(options.placeholder ? placeholderExtension(options.placeholder) : []),
    // 文档变化的唯一出口：把新文本交给外壳
    EditorView.updateListener.of((update) => {
      if (update.docChanged && changeListener) {
        changeListener(update.state.doc.toString())
      }
    }),
  ]

  const view = new EditorView({
    state: EditorState.create({ doc: options.doc ?? '', extensions: extensionList }),
    parent,
  })

  // 创建时就已经带焦点的编辑器不会触发 focus 事件（它一直是焦点），这里补一次初始值。
  // 不做这一步，用户一打开文件就打字，标记却不会显形。
  if (view.hasFocus) view.dispatch({ effects: setEditorFocus.of(true) })

  const api: EditorHandle = {
    getText: () => view.state.doc.toString(),

    setText(text: string, clearHistory = false): void {
      if (view.state.doc.toString() === text) return
      // 换文件时必须把撤销栈清掉，否则撤销会跨文档串味。光标也要落到正文开头：
      // 属性区是收起来的，停在它里面敲出来的字会看不见（见 state.ts 的 bodyStart）。
      const next = clearHistory
        ? EditorState.create({ doc: text, selection: { anchor: bodyStart(text) }, extensions: extensionList })
        : view.state.update({ changes: { from: 0, to: view.state.doc.length, insert: text } }).state
      view.setState(next)
    },

    setDocument(text: string, ext: string, clearHistory = true): void {
      // 语言支持与装饰层一起换：这两样都得跟着文件格式走。
      //   · 语言：JSON 要用 JSON 的解析器，markdown 的解析器会把 JSON 认成「段落 + 链接」
      //   · 装饰层：只有 markdown 才画所见即所得。JSON、HTML 走源码模式
      //
      // 先建新状态（撤销栈随之清空：换文件不能让撤销够到别的文档的内容），
      // 再用一笔 update 应用 compartment 的重配置。EditorState.create 不吃 effects，
      // 重配置只能走 update。
      const created = EditorState.create({
        doc: text,
        selection: { anchor: bodyStart(text) },
        extensions: extensionList
      })
      const next = created.update({
        effects: [
          languageCompartment.reconfigure(languageSupportFor(ext)),
          previewCompartment.reconfigure(isMarkdownExtension(ext) ? livePreview : [])
        ]
      }).state
      view.setState(next)
    },

    appendText(text: string): void {
      const end = view.state.doc.length
      const needsBreak = end > 0 && !view.state.doc.toString().endsWith('\n')
      view.dispatch({
        changes: { from: end, insert: (needsBreak ? '\n' : '') + text },
        selection: { anchor: end + (needsBreak ? 1 : 0) + text.length },
      })
      view.focus()
    },

    focus: () => view.focus(),
    setEditable(editable: boolean): void {
      view.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(editable)) })
    },
    setPlaceholder(text: string): void {
      view.dispatch({ effects: placeholderCompartment.reconfigure(text ? placeholderExtension(text) : []) })
    },
    undo: () => { undo(view) },
    redo: () => { redo(view) },
    getView: () => view,
    destroy(): void {
      view.destroy()
      handle = null
    },
  }

  handle = api
  return api
}
