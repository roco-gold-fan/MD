// 文件格式 → 编辑器语言支持。
//
// 为什么要单独一个模块：编辑器不只编辑 markdown。JSON、HTML 这些格式也存得进来，
// 但它们**不能**套 markdown 的解析器：
//
//   · markdown 解析器拿到 JSON，会把它认成「段落 + 链接」——JSON 里的 "key": "value"
//     被当成一段普通文字和几个链接
//   · markdown 解析器拿到 HTML，会把**整份文件**认成一个 HTMLBlock，
//     然后装饰层把它当成一个 widget 画出来：用户看到的是渲染后的网页，
//     不是自己写的代码。那不是「编辑 HTML」，那是「把 HTML 变成一张图」
//
// 所以每种格式各有自己的语言支持。这里是唯一决定「某个扩展名用哪套语言」的地方，
// 桌面端与网页版共用（两边都从 shared/types.ts 的扩展名清单拿格式名）。
//
// 一条纪律贯穿全文件：**语言只决定怎么画，不决定写什么。** 缓冲区里存的仍然是
// 用户写的原文，保存时一个字节都不动（理由见 docs/editor-architecture.md）。

import { markdown } from '@codemirror/lang-markdown'
import { json } from '@codemirror/lang-json'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { css } from '@codemirror/lang-css'
import { xml } from '@codemirror/lang-xml'
import { yaml } from '@codemirror/lang-yaml'
import { python } from '@codemirror/lang-python'
import { sql } from '@codemirror/lang-sql'
import { languages } from '@codemirror/language-data'
import type { Extension } from '@codemirror/state'
import type { LanguageSupport } from '@codemirror/language'
import { commonmarkLanguage } from '@codemirror/lang-markdown'
import { GFM, type MarkdownParser } from '@lezer/markdown'
import { Language } from '@codemirror/language'

/**
 * 基准语法：CommonMark 加 GFM，就这些。
 *
 * 为什么不用 `@codemirror/lang-markdown` 直接给的 `markdownLanguage`：它比 GFM 还多
 * 带三个扩展（Subscript、Superscript、Emoji），而这三个节点这个软件一个都不渲染，
 * 多出来的只有副作用。Emoji 最典型：它把「冒号 + 数字 + 冒号」也当短代码，于是时间
 * 轴里的 `00:00:17` 中间那段被语法着色当成字符字面量，而 character 是 string 的子
 * 标签，正好命中代码块里那条 string 着色规则，于是时间戳中间绿了一段。
 *
 * 保留 GFM，因为表格、删除线、任务列表、裸链接都是要渲染的。
 */
const markdownParser: MarkdownParser = (commonmarkLanguage.parser as MarkdownParser).configure([GFM])

/** 这份 parser 也拿给 list-renumber 用：它要单独解析改动所在的那一段。 */
export { markdownParser }

const markdownBase = new Language(
  commonmarkLanguage.data,
  // `Language` 只把 parser 当 CodeMirror 自己的 Parser 接口看，不带 configure；
  // 实际对象是 @lezer/markdown 的 MarkdownParser，上一层扩展要在这里换掉。
  markdownParser,
  [],
  'markdown'
)

/** markdown 的语言支持。代码块里的语言由 `codeLanguages` 接进来（装了哪些就认哪些）。 */
export function markdownSupport(): LanguageSupport {
  return markdown({ base: markdownBase, codeLanguages: languages, addKeymap: false })
}

/**
 * 各格式的语言支持。
 *
 * 查不到就用纯文本（`[]`），不报错：文件能存就该能打开，打不开比显示成纯文本更糟。
 */
function supportFor(extension: string): LanguageSupport | null {
  switch (extension) {
    case '.json':
      return json()
    case '.html':
    case '.htm':
      return html()
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return javascript()
    case '.ts':
    case '.tsx':
      return javascript({ typescript: true })
    case '.css':
      return css()
    case '.xml':
    case '.svg':
      return xml()
    case '.yaml':
    case '.yml':
      return yaml()
    case '.py':
      return python()
    case '.sql':
      return sql()
    default:
      return null
  }
}

/**
 * 这个扩展名的语言支持。
 *
 * markdown 走 markdownSupport()，其余按扩展名查表。查不到就给纯文本：
 * 文件存进来了就得能打开、能看到内容，只是没有语法高亮而已。
 */
export function languageSupportFor(extension: string): Extension {
  if (isMarkdownExtension(extension)) return markdownSupport()
  return supportFor(extension) ?? []
}

/**
 * 这个扩展名是不是 markdown。
 *
 * 只有 markdown 才画所见即所得。别的格式走源码模式。
 *
 * 判断放在这里而不是直接查 shared/types 的清单：renderer 那边不引 shared/types
 * （桌面端的 renderer 跑在 Electron 里，不跟服务端共享代码路径），而且这里要的
 * 只是「是不是 markdown」这一件事。两份清单内容一致，改一处要改两处——
 * 但它们的分歧只可能来自新增格式，而新增格式时这两处本来就要一起看。
 */
export function isMarkdownExtension(extension: string): boolean {
  return extension === '.md' || extension === '.markdown' || extension === '.mdown' || extension === '.mkd'
}
