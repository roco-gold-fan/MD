// 客户端与服务端之间的 WebSocket 消息协议。
//
// 这个协议要接住桌面端 `fs.watch` 的语义（外部改了文件 → 编辑器自动刷新），
// 但多一个来源：Agent 在服务端改文档。所以每条消息都带 `authorType`，
// 客户端才知道「这是我自己的提交回声」还是「真的外部改动」。
//
// 回声这件事必须做对：桌面端 `src/main/index.ts:531` 记着一条教训——
// 「我们自己的写入会通过文件监听回弹，在内部保存窗口关闭之后很久才回来；
//   重新加载它们会撤销编辑器并抹掉保存之后敲的字。」
// 网页版的等价物是：自己 PUT 保存成功后，服务端通过 WS 把这条变更广播回来。
// 客户端不认这条，就会每保存一次就把编辑器内容重置一次。

/** 谁改的。 */
export type AuthorType = 'user' | 'agent' | 'system'

/** 服务端推给客户端的消息。 */
export type ServerMessage =
  | {
      /**
       * 连接建立后的第一帧，告诉客户端这条连接的 id。
       *
       * 客户端要把它带上（HTTP 头的 `X-Client-Id`），
       * 服务端才知道「这次保存来自哪条连接」，从而把回声标成 `echo: true`。
       * 同一用户可能在多台设备上开着同一份文档，只有发起方该收到回声。
       */
      type: 'connected'
      connectionId: string
    }
  | {
      type: 'doc:changed'
      docId: string
      path: string
      content: string
      version: number
      lineEnding: string
      authorType: AuthorType
      /**
       * 这是**发起方自己**的提交回声。
       *
       * true  = 客户端刚 PUT 上去的那一条，不要当外部改动处理
       * false = 真的外部改动（另一台设备，或 Agent）
       *
       * 判据用提交时的请求 id，不用「是不是我」这种模糊判断：同一用户可能
       * 在两台设备上开着同一份文档，两边都是「我」，但只有回声那台该忽略。
       */
      echo: boolean
      /** 提交请求 id。只有 echo 为 true 时有值。 */
      echoId?: string
    }
  | {
      type: 'doc:deleted'
      docId: string
      path: string
    }
  | {
      type: 'tree:changed'
      /** 变了的那条路径。客户端据此刷新文件面板。 */
      path: string
    }
  | {
      type: 'error'
      message: string
    }

/** 客户端发给服务端的消息。 */
export type ClientMessage =
  | {
      type: 'subscribe'
      /** 要监听的文档 id。 */
      docId: string
    }
  | {
      type: 'unsubscribe'
      docId: string
    }
  | {
      /**
       * 报告客户端手上的版本号。
       *
       * 服务端发现客户端落后了，就主动推一份全量过去。
       * 这是**必须的**：WebSocket 会断（网络切换、笔记本休眠），
       * 重连时不能假设自己没漏消息。
       */
      type: 'sync'
      docId: string
      version: number
    }

/** 消息类型名，字符串联合，防止手写错字。 */
export const SERVER_MESSAGE_TYPES = ['connected', 'doc:changed', 'doc:deleted', 'tree:changed', 'error'] as const
export const CLIENT_MESSAGE_TYPES = ['subscribe', 'unsubscribe', 'sync'] as const

export function isServerMessage(value: unknown): value is ServerMessage {
  if (!value || typeof value !== 'object') return false
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' && (SERVER_MESSAGE_TYPES as readonly string[]).includes(type)
}

export function isClientMessage(value: unknown): value is ClientMessage {
  if (!value || typeof value !== 'object') return false
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' && (CLIENT_MESSAGE_TYPES as readonly string[]).includes(type)
}
