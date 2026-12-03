﻿// WebSocket 网关：把服务端的数据变更推给正在看的客户端。
//
// 核心是**回声**。客户端自己提交的内容也会被广播回来，
// 客户端必须能认出「这是我刚提交的」，否则每保存一次就会把编辑器内容重置一次
// （这是桌面端踩过的坑，见 src/main/index.ts:531）。
//
// 认回声的办法不是「是不是我」，而是**连接 id**：
// 每条 WS 连接有唯一 id，客户端在 HTTP 保存请求里带上 `X-Client-Id`，
// 服务端就知道这次保存来自哪条连接，只有那条连接收到的消息标 `echo: true`。
// 同一用户可能在两台设备上开着同一份文档，两边都是「我」，但只有发起方该收到回声。
//
// 鉴权走 `Sec-WebSocket-Protocol`：浏览器的 WebSocket API 不能带自定义头，
// 而 query string 会把令牌写进 access log。协议头不会。

import { randomUUID } from 'node:crypto'
import type { Server as HttpServer, IncomingMessage } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import type { AuthUser } from './auth'
import { verifyAccessToken } from './auth'
import type { DocumentService } from './documents'
import type { AuthorType, ClientMessage, ServerMessage } from '../shared/protocol'
import { isClientMessage } from '../shared/protocol'

/** 子协议前缀。客户端用 `colamd, bearer <token>` 建立连接。 */
const SUBPROTOCOL = 'colamd'
const AUTH_SUBPROTOCOL_PREFIX = 'bearer.'

interface Connection {
  id: string
  user: AuthUser
  socket: WebSocket
  /** 这条连接订阅了哪些文档。 */
  subscriptions: Set<string>
  /** 心跳：上次收到 pong 的时间。 */
  alive: boolean
}

/** 广播时带上「来自哪条连接」，用来标 echo。 */
export interface BroadcastOrigin {
  /** 发起方的连接 id。等于 undefined 表示是服务端自己改的（Agent / 定时任务）。 */
  connectionId?: string
  /** 发起方的请求 id，回声帧带它，客户端可用来确认是哪次提交。 */
  requestId?: string
  authorType: AuthorType
}

export class RealtimeHub {
  private readonly connections = new Map<string, Connection>()
  private readonly wss: WebSocketServer
  /** 客户端连接 WebSocket 时用的地址路径。 */
  readonly path: string

  constructor(
    private readonly options: {
      secret: string
      documents: DocumentService
      path?: string
    }
  ) {
    this.path = options.path ?? '/api/ws'
    this.wss = new WebSocketServer({ noServer: true })
  }

  /**
   * 接管 http server 的 Upgrade 事件。
   *
   * 单独一个方法而不是构造函数参数，是为了解决装配顺序：
   * hub 要先建好（app 的路由闭包要捕获它），http server 要后建。
   */
  attach(server: HttpServer): void {
    server.on('upgrade', (request, socket, head) => {
      this.handleUpgrade(request, socket, head)
    })
  }

  /**
   * 处理 HTTP Upgrade。
   *
   * 只放行目标路径 + 鉴权通过 + 带上子协议的连接，其余一律拒绝。
   */
  private handleUpgrade(request: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    const url = request.url ?? ''
    const pathname = url.split('?')[0]
    if (pathname !== this.path) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }

    const token = this.readToken(request)
    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    const user = verifyAccessToken(token, this.options.secret)
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.register(ws, user)
    })
  }

  /**
   * 从子协议头里取令牌。
   *
   * 形如 `Sec-WebSocket-Protocol: colamd, bearer.<jwt>`。
   * 令牌只出现在这一个头里，不进 URL。
   */
  private readToken(request: IncomingMessage): string | null {
    const header = request.headers['sec-websocket-protocol']
    if (!header) return null
    const values = Array.isArray(header) ? header : [header]
    for (const value of values) {
      for (const part of value.split(',')) {
        const item = part.trim()
        if (item.startsWith(AUTH_SUBPROTOCOL_PREFIX)) {
          return item.slice(AUTH_SUBPROTOCOL_PREFIX.length)
        }
      }
    }
    return null
  }

  /** 建立连接后的初始化。 */
  private register(socket: WebSocket, user: AuthUser): void {
    const connection: Connection = {
      id: randomUUID(),
      user,
      socket,
      subscriptions: new Set(),
      alive: true
    }
    this.connections.set(connection.id, connection)

    // 告诉客户端这条连接的 id，它要带上后续的保存请求。
    this.send(connection, { type: 'connected', connectionId: connection.id })

    socket.on('pong', () => {
      connection.alive = true
    })

    socket.on('message', (raw) => {
      void this.onMessage(connection, raw.toString())
    })

    socket.on('close', () => {
      this.connections.delete(connection.id)
    })

    socket.on('error', () => {
      this.connections.delete(connection.id)
    })
  }

  /** 处理客户端消息。 */
  private async onMessage(connection: Connection, raw: string): Promise<void> {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.send(connection, { type: 'error', message: '消息不是合法 JSON' })
      return
    }
    if (!isClientMessage(parsed)) {
      this.send(connection, { type: 'error', message: `未知的消息类型` })
      return
    }
    const message = parsed as ClientMessage

    switch (message.type) {
      case 'subscribe': {
        // 只允许订阅自己的文档。
        const doc = await this.options.documents.read({ kind: 'owner', userId: connection.user.id }, message.docId)
        if (!doc) {
          this.send(connection, { type: 'error', message: '文档不存在' })
          return
        }
        connection.subscriptions.add(message.docId)
        return
      }
      case 'unsubscribe': {
        connection.subscriptions.delete(message.docId)
        return
      }
      case 'sync': {
        await this.handleSync(connection, message.docId, message.version)
        return
      }
    }
  }

  /**
   * 客户端报告自己的版本号。
   *
   * 服务端发现客户端落后了，就推一份全量过去。
   * 这一步是必须的：WebSocket 会断（网络切换、笔记本休眠），
   * 重连时不能假设自己没漏消息。
   */
  private async handleSync(connection: Connection, docId: string, version: number): Promise<void> {
    const doc = await this.options.documents.read({ kind: 'owner', userId: connection.user.id }, docId)
    if (!doc) {
      this.send(connection, { type: 'error', message: '文档不存在' })
      return
    }
    connection.subscriptions.add(docId)
    if (doc.version <= version) return
    this.send(connection, {
      type: 'doc:changed',
      docId: doc.id,
      path: doc.path,
      content: doc.content,
      version: doc.version,
      lineEnding: doc.lineEnding,
      authorType: 'system',
      echo: false
    })
  }

  /** 给一条连接发消息。 */
  private send(connection: Connection, message: ServerMessage): void {
    if (connection.socket.readyState !== WebSocket.OPEN) return
    connection.socket.send(JSON.stringify(message))
  }

  /**
   * 广播文档变更。
   *
   * 只发给订阅了该文档的连接，且必须是同一个用户的连接。
   * 发起方那条收到的消息带 `echo: true`，其余带 `echo: false`。
   */
  broadcastDocumentChanged(
    doc: {
      id: string
      ownerId: string
      path: string
      content: string
      version: number
      lineEnding: string
    },
    origin: BroadcastOrigin
  ): void {
    for (const connection of this.connections.values()) {
      if (connection.user.id !== doc.ownerId) continue
      if (!connection.subscriptions.has(doc.id)) continue
      const isEcho = origin.connectionId === connection.id
      this.send(connection, {
        type: 'doc:changed',
        docId: doc.id,
        path: doc.path,
        content: doc.content,
        version: doc.version,
        lineEnding: doc.lineEnding,
        authorType: origin.authorType,
        echo: isEcho,
        ...(isEcho && origin.requestId ? { echoId: origin.requestId } : {})
      })
    }
  }

  /** 广播文档删除。 */
  broadcastDocumentDeleted(
    doc: { id: string; path: string; ownerId: string },
    _origin: BroadcastOrigin
  ): void {
    for (const connection of this.connections.values()) {
      if (connection.user.id !== doc.ownerId) continue
      if (!connection.subscriptions.has(doc.id)) continue
      this.send(connection, { type: 'doc:deleted', docId: doc.id, path: doc.path })
    }
  }

  /** 广播目录树变化。发给该用户的全部连接（文件面板要刷新）。 */
  broadcastTreeChanged(ownerId: string, path: string): void {
    for (const connection of this.connections.values()) {
      if (connection.user.id !== ownerId) continue
      this.send(connection, { type: 'tree:changed', path })
    }
  }

  /** 当前连接数。给健康检查用。 */
  get connectionCount(): number {
    return this.connections.size
  }

  /** 关闭所有连接。 */
  close(): Promise<void> {
    for (const connection of this.connections.values()) {
      connection.socket.close()
    }
    this.connections.clear()
    return new Promise((resolve) => this.wss.close(() => resolve()))
  }
}
