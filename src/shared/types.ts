// 前后端共享的类型。这是**单一真相源**：服务端与网页版都从这里取类型，
// 改一处两边一起变，不会出现「接口改了、前端还按老形状发」的漂移。
//
// 一条纪律贯穿全文件：**文档内容（content）就是用户写的原文，一个字节都不加工。**
// 服务端不解析 Markdown、不重排、不归一化（理由见 docs/web-server-migration-plan.md 2.3）。

/** 文档在服务端的样子。 */
export interface DocumentRecord {
  id: string
  /** 虚拟路径：'notes/2026/readme.md'。取代桌面端的本地路径。 */
  path: string
  title: string
  /** 用户写的原文。服务端只存，不改。 */
  content: string
  /** 行尾符：桌面端要保留它，否则用户没改过的字节会变。 */
  lineEnding: string
  /** 乐观并发控制：每次写入递增。客户端提交时带上读到的版本号。 */
  version: number
  createdAt: string
  updatedAt: string
}

/**
 * 回收站里的一条。
 *
 * 只给摘要不给正文：回收站是个列表，不是编辑器。
 */
export interface TrashEntry {
  id: string
  /** 原来的虚拟路径。恢复后回到这里。 */
  path: string
  title: string
  /** 什么时候删的，ISO 格式。 */
  deletedAt: string
}

/** 读文档的响应。 */
export interface DocumentResponse {
  document: DocumentRecord
  /** 共享来的文档才有；自己的文档不带这一段。 */
  shared?: SharedDocumentInfo
}

/** 保存的响应。 */
export interface SaveResponse {
  ok: boolean
  document?: DocumentRecord
  /** 冲突时返回服务端最新的内容，让客户端决定怎么办。 */
  conflict?: {
    /** 客户端提交时带的版本号。 */
    baseVersion: number
    /** 服务端当前版本号。 */
    currentVersion: number
    /** 服务端当前内容。 */
    content: string
  }
}

/** 登录 / 注册 / 刷新的响应。 */
export interface AuthResponse {
  /** access token：短期有效（默认 15 分钟），每次请求带在 Authorization 头里。 */
  token: string
  /** refresh token：长期有效（默认 30 天），只用来换新的 access token。 */
  refreshToken: string
  /** access token 还有多少秒过期。 */
  expiresIn: number
  user: { id: string; email: string; displayName: string }
}

/** 一致性错误：客户端带的版本号与服务端不符。HTTP 409。 */
export const CONFLICT_STATUS = 409

/**
 * 支持的文件类型。
 *
 * 「能不能存」与「怎么显示」是两件事：
 *   · **markdown**：所见即所得（live-preview 装饰层把它画成排版后的样子）
 *   · **json / html / 其他**：源码模式，带该语言的语法高亮，但不套 markdown 装饰层
 *
 * 为什么要分开：markdown 装饰层靠 markdown 语法树工作。拿它去解析 JSON，
 * JSON 会被认成「段落 + 链接」；拿它去解析 HTML，整份文件会被认成一个 HTMLBlock，
 * 然后被当成一个 widget 画出来——用户看到的是渲染后的网页，不是自己写的代码。
 * 那不是「编辑 HTML」，那是「把 HTML 变成一张图」。
 *
 * 这是**单一真相源**：服务端校验、前端新建与改名、面板的图标与提示都从这里取，
 * 不各处各写一份扩展名清单（之前就有一份在服务端、一份在前端，改一处忘一处）。
 */
export const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdown', '.mkd']

/** 非 markdown 的纯文本类格式：源码模式编辑，带语法高亮。 */
export const PLAIN_TEXT_EXTENSIONS = [
  '.json',
  '.html',
  '.htm',
  '.css',
  '.js',
  '.ts',
  '.jsx',
  '.tsx',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.svg',
  '.py',
  '.sh',
  '.sql'
]

/** 全部支持的扩展名。 */
export const SUPPORTED_EXTENSIONS = [...MARKDOWN_EXTENSIONS, ...PLAIN_TEXT_EXTENSIONS]

/** 文件属于哪一类。 */
export type FileKind = 'markdown' | 'plain'

/** 路径的小写扩展名（含点），没有扩展名返回空串。 */
export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

/** 这个路径是不是我们支持的格式。 */
export function isSupportedPath(path: string): boolean {
  const ext = extensionOf(path)
  return ext !== '' && SUPPORTED_EXTENSIONS.includes(ext)
}

/** 这个路径是不是 markdown（决定用所见即所得还是源码模式）。 */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.includes(extensionOf(path))
}

/**
 * 路径属于哪一类。
 *
 * 未知扩展名按 plain 处理：存得进去就当普通文本打开，别把它当 markdown 渲染
 * ——渲染一份 JSON 的结果只会让人以为文件坏了。
 */
export function fileKindOf(path: string): FileKind {
  return isMarkdownPath(path) ? 'markdown' : 'plain'
}

/** 鉴权失败。HTTP 401。 */
export const UNAUTHORIZED_STATUS = 401

/** 请求体里没有合法 JSON。HTTP 400。 */
export const BAD_REQUEST_STATUS = 400

/**
 * 登录与注册的请求体。
 * 注册需要 displayName，登录不需要。
 */
export interface AuthRequest {
  email: string
  password: string
  displayName?: string
}

/**
 * 保存文档的请求体。
 *
 * baseVersion 是客户端读到的版本号。服务端只在它等于当前版本时才写入，
 * 否则回 409 并带上最新内容。
 */
export interface SaveRequest {
  content: string
  baseVersion: number
  /** 行尾符。首版由服务端探测，这里留着以后做「另存为」时切换行尾。 */
  lineEnding?: string
}

/** 新建文档的请求体。 */
export interface CreateDocumentRequest {
  path: string
  content?: string
}

/** 通用的错误响应体。 */
export interface ErrorResponse {
  error: string
  /** 冲突时带上最新内容。 */
  conflict?: SaveResponse['conflict']
}

/**
 * Agent 接口配置（前端看到的形状）。
 *
 * **不含 apiKey**：密钥只进不出，服务端不会把它发回浏览器。
 * 前端保存时要把 Key 原样发上去，所以编辑表单里那个字段是「只写」的。
 */
export interface AgentConfigView {
  /** 上游地址，如 `https://api.example.com/v1`。 */
  baseUrl: string
  /** 模型名。 */
  model: string
  /** 系统提示词。留空用服务端默认的。 */
  systemPrompt: string
  /** 有没有可用的配置。false 时「AI 改写」不可用。 */
  configured: boolean
  /** 当前这份配置是谁给的：用户自己配的，还是服务端的全局兜底。 */
  source: 'user' | 'fallback' | 'none'
  /**
   * 服务端存着密钥没有。
   *
   * 密钥只进不出，所以前端拿不到它，只能知道「存了」。
   * 有了这个，编辑表单才能说「留空表示不改」。
   */
  hasKey: boolean
}

/** 保存 Agent 配置的请求体。 */
export interface SaveAgentConfigRequest {
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt?: string
}

/** 改写请求的请求体。 */
export interface RewriteRequest {
  /** 要改写的原文。 */
  text: string
  /** 改写要求，如「润色」「翻译成英文」。 */
  instruction: string
}

/** 改写请求的响应。 */
export interface RewriteResponse {
  ok: boolean
  /** 模型返回的改写结果。 */
  text: string
}

/** 第三方 Agent 钥匙的展示信息。不含明文——明文只在签发那一次返回。 */
export interface AgentTokenView {
  id: string
  name: string
  prefix: string
  scopes: string[]
  allowPaths: string[]
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
  expiresAt: string | null
}

/** 新建钥匙的请求体。scopes 默认只有读和写，删除要显式加。 */
export interface CreateAgentTokenRequest {
  name: string
  scopes?: string[]
  allowPaths?: string[]
  expiresInDays?: number
}

// ─── 知识库共享 ────────────────────────────────────────────────────────────
//
// 这套产品里「知识库 = 一篇顶层文档」。共享有两档：**只读**（默认）与
// **可编辑**（库主人逐个成员开）。多人一起用的库，都归在「共享知识库」里。

/** 成员档位：只能看，还是也能改。 */
export type KbRole = 'read' | 'write'

/** 我发出去的一份分享。 */
export interface KbShareView {
  /** 分享行自己的 id。撤销、让对方退出都用它。 */
  id: string
  /** 分享码。发给同事的就是这一串。 */
  code: string
  /** 被分享的文档 id。 */
  documentId: string
  path: string
  title: string
  /** 已经加入的人数。 */
  memberCount: number
  /** 凭这串码加入的人默认拿到什么权限。 */
  role: KbRole
  createdAt: string
}

/** 我加入的别人的知识库。 */
export interface JoinedKbView {
  /** 所属分享的 id，退出时用它。 */
  shareId: string
  documentId: string
  path: string
  title: string
  /** 库主人的显示名，列表里要写「来自谁」。 */
  ownerName: string
  /** 我在这份库里能做什么。 */
  role: KbRole
  /** 加入时间，ISO 格式。 */
  joinedAt: string
  /** 当前版本号：列表上要显示这份库有没有更新。 */
  version: number
  updatedAt: string
}

/** 库主人视角的成员。 */
export interface KbMemberView {
  /** 成员行 id，改档位、请出去都用它。 */
  id: string
  /** 显示名。 */
  name: string
  /** 邮箱：同名的人靠它区分。 */
  email: string
  role: KbRole
  joinedAt: string
}

/** 读文档时，如果这份是共享来的，响应里会多这一段。 */
export interface SharedDocumentInfo {
  shareId: string
  ownerName: string
  /** 我这份是不是只能看。write 档位为 false。 */
  readOnly: boolean
}
