// WebSocket 客户端：接住服务端推来的变更。
//
// 三件事：
// 1. **鉴权走子协议**。浏览器的 WebSocket API 不能带自定义头，
//    而令牌放 query string 会进 access log。子协议头不会。
// 2. **回声识别**。自己提交的内容也会被广播回来，认出来就跳过，
//    否则每保存一次就把编辑器内容重置一次。
// 3. **断线重连**。重连后把每个打开中的文档的版本号报上去，
//    服务端发现客户端落后了会主动推一份全量过来。

import type { ClientMessage, ServerMessage } from '../shared/protocol'
import { isServerMessage } from '../shared/protocol'

export interface DocumentChange {
  docId: string
  path: string
  content: string
  version: number
  lineEnding: string
  authorType: 'user' | 'agent' | 'system'
  /** 这是发起方自己的提交回声。 */
  echo: boolean
  echoId?: string
}

export interface RealtimeHandlers {
  /** 外部改动（另一台设备，或 Agent）。 */
  onChange(change: DocumentChange): void
  /** 文档被删除。 */
  onDeleted(docId: string, path: string): void
  /** 目录树变了，文件面板要刷新。 */
  onTreeChanged(path: string): void
  /** 连接状态变了。 */
  onStatus(status: 'connecting' | 'online' | 'offline'): void
  /** 出错了（用来在界面上给个提示）。 */
  onError(message: string): void
}

export class RealtimeClient {
  private socket: WebSocket | null = null
  /** 这条连接的 id。服务端在 connected 帧里给。 */
  private connectionId: string | null = null
  private reconnectTimer: number | null = null
  private reconnectDelay = 1000
  private closed = false
  /** 每次连接/重连都取一次新令牌（可能触发刷新）。 */
  private getToken: (() => Promise<string | null>) | null = null
  /** 订阅中的文档与本地版本号，重连后据此补齐。 */
  private readonly versions = new Map<string, number>()

  constructor(
    private readonly handlers: RealtimeHandlers,
    private readonly url: string
  ) {}

  get id(): string | null {
    return this.connectionId
  }

  /**
   * 建立连接。每次连接（含重连）都重新取令牌，
   * 避免 access token 过期后一直用旧令牌重连失败。
   */
  connect(getToken: () => Promise<string | null>): void {
    this.closed = false
    this.getToken = getToken
    void this.attemptConnect()
  }

  private async attemptConnect(): Promise<void> {
    if (!this.getToken) return
    const token = await this.getToken()
    if (!token) {
      // 没令牌了（登出或刷新失败），不重连。
      return
    }
    this.handlers.onStatus('connecting')
    const socket = new WebSocket(this.url, ['colamd', `bearer.${token}`])
    this.socket = socket

    socket.addEventListener('open', () => {
      this.reconnectDelay = 1000
      this.handlers.onStatus('online')
    })

    socket.addEventListener('message', (event) => {
      this.handleMessage(String(event.data))
    })

    socket.addEventListener('close', () => {
      this.socket = null
      this.connectionId = null
      if (this.closed) return
      this.handlers.onStatus('offline')
      this.scheduleReconnect()
    })

    socket.addEventListener('error', () => {
      this.handlers.onError('实时连接出错')
    })
  }

  private handleMessage(raw: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!isServerMessage(parsed)) return
    const message = parsed as ServerMessage

    switch (message.type) {
      case 'connected': {
        this.connectionId = message.connectionId
        // 重连后立刻报一次本地版本：服务端发现我们落后了就推全量过来。
        for (const [docId, version] of this.versions) {
          this.send({ type: 'sync', docId, version })
        }
        return
      }
      case 'doc:changed': {
        this.versions.set(message.docId, message.version)
        this.handlers.onChange({
          docId: message.docId,
          path: message.path,
          content: message.content,
          version: message.version,
          lineEnding: message.lineEnding,
          authorType: message.authorType,
          echo: message.echo,
          ...(message.echoId ? { echoId: message.echoId } : {})
        })
        return
      }
      case 'doc:deleted': {
        this.versions.delete(message.docId)
        this.handlers.onDeleted(message.docId, message.path)
        return
      }
      case 'tree:changed': {
        this.handlers.onTreeChanged(message.path)
        return
      }
      case 'error': {
        this.handlers.onError(message.message)
        return
      }
    }
  }

  /** 订阅一份文档。 */
  subscribe(docId: string, version: number): void {
    this.versions.set(docId, version)
    this.send({ type: 'subscribe', docId })
  }

  /** 取消订阅。 */
  unsubscribe(docId: string): void {
    this.versions.delete(docId)
    this.send({ type: 'unsubscribe', docId })
  }

  /** 报告本地版本号（保存成功后调用，让服务端知道我们到哪了）。 */
  reportVersion(docId: string, version: number): void {
    this.versions.set(docId, version)
  }

  private send(message: ClientMessage): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return
    this.socket.send(JSON.stringify(message))
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      void this.attemptConnect()
    }, this.reconnectDelay)
    // 退避到最多 15 秒：断网久了就不该一直敲用户的机器。
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15000)
  }

  /** 关闭连接，不再重连。 */
  close(): void {
    this.closed = true
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.socket?.close()
    this.socket = null
    this.connectionId = null
  }
}
