// 第三方 Agent 接入：钥匙表 + 对外接口 + MCP 端点。
//
// 为什么单独一个模块：app.ts 已经装了网页那一整套路由，把「给机器用的入口」
// 混进去会让两套鉴权纠缠（网页认 JWT、机器认 API key）。这里自成一块，
// 只在 createApp 末尾挂一次。
//
// 三层结构：
//   1. /api/agent-tokens*  网页登录态管理钥匙（创建 / 列出 / 吊销）
//   2. /api/v1/*           机器用的 REST（Bearer API key 或 JWT）
//   3. /mcp                MCP（JSON-RPC）：给豆包连接器 / Claude / Cursor 这类客户端
//
// 读写一律复用 DocumentService，版本检查、冲突处理、实时广播都走原来那条路，
// 不另写一份——否则「网页里改」和「Agent 改」迟早出现两套语义。

import type { Express, NextFunction, Request, Response } from 'express'
import { Router } from 'express'
import type { ServerConfig } from './config'
import type { Db } from './db'
import type { AgentIdentity, AgentScope, AgentTokenService } from './agent-tokens'
import type { DocumentService } from './documents'
import { isSupportedPath, normalizePath } from './documents'
import type { RealtimeHub } from './ws'
import type { AuthUser } from './auth'
import { extractBearerToken, verifyAccessToken } from './auth'
import { BAD_REQUEST_STATUS, CONFLICT_STATUS, UNAUTHORIZED_STATUS } from '../shared/types'

interface AgentRequest extends Request {
  user?: AuthUser
  agent?: AgentIdentity
}

const FORBIDDEN_STATUS = 403
const NOT_FOUND_STATUS = 404

/** 接口层的错误：带状态码，最外层统一转成 JSON。 */
class AgentApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra?: Record<string, unknown>
  ) {
    super(message)
  }
}

function scopeOf(identity: AgentIdentity) {
  return { kind: 'owner' as const, userId: identity.userId }
}

/** 路径前缀白名单：空数组表示不限。 */
function pathAllowed(identity: AgentIdentity, path: string): boolean {
  if (identity.allowPaths.length === 0) return true
  return identity.allowPaths.some(
    (prefix) => prefix.length > 0 && (path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))
  )
}

function summaryOf(doc: { id: string; path: string; title: string }) {
  return { id: doc.id, path: doc.path, title: doc.title }
}

export interface AgentApiDeps {
  config: ServerConfig
  db: Db
  documents: DocumentService
  agentTokens: AgentTokenService
  hub: RealtimeHub
}

/**
 * 挂上第三方 Agent 的全部入口。
 *
 * 必须在静态资源中间件之前调用：/mcp 与 /api/v1 都要先经过鉴权，
 * 不能被「非 /api 的 GET 一律返回入口页」那条兜底吃掉。
 */
export function mountAgentApi(app: Express, deps: AgentApiDeps): void {
  const { config, db, documents, agentTokens, hub } = deps

  // ─── 鉴权 ───────────────────────────────────────────────────────────────

  /** 网页登录态：只认 JWT。给钥匙管理用。 */
  function requireSession(req: AgentRequest, res: Response, next: NextFunction): void {
    const token = extractBearerToken(req.headers.authorization)
    if (!token) {
      res.status(UNAUTHORIZED_STATUS).json({ error: '缺少访问令牌' })
      return
    }
    const user = verifyAccessToken(token, config.jwtSecret)
    if (!user) {
      res.status(UNAUTHORIZED_STATUS).json({ error: '访问令牌无效或已过期' })
      return
    }
    req.user = user
    next()
  }

  /**
   * 机器入口：先认 API key，再认 JWT（方便你在网页里用同一套接口调试）。
   * need 是调用这条路由必须具备的能力。
   */
  function requireAgent(need: AgentScope) {
    return async (req: AgentRequest, res: Response, next: NextFunction): Promise<void> => {
      const token = extractBearerToken(req.headers.authorization)
      if (!token) {
        res.status(UNAUTHORIZED_STATUS).json({ error: '缺少访问令牌' })
        return
      }
      if (token.startsWith('colamd_')) {
        const identity = await agentTokens.verify(token)
        if (!identity) {
          res.status(UNAUTHORIZED_STATUS).json({ error: '访问令牌无效、已吊销或已过期' })
          return
        }
        if (!identity.scopes.includes(need)) {
          res.status(FORBIDDEN_STATUS).json({ error: `这把钥匙没有 ${need} 权限` })
          return
        }
        req.agent = identity
        req.user = { id: identity.userId, email: '', displayName: 'agent' }
        next()
        return
      }
      const user = verifyAccessToken(token, config.jwtSecret)
      if (!user) {
        res.status(UNAUTHORIZED_STATUS).json({ error: '访问令牌无效或已过期' })
        return
      }
      req.user = user
      req.agent = {
        tokenId: 'session',
        userId: user.id,
        scopes: ['docs:read', 'docs:write', 'docs:delete'],
        allowPaths: []
      }
      next()
    }
  }

  /** 把 AgentApiError 转成响应；其它异常交给全局兜底。 */
  function fail(res: Response, error: unknown): void {
    if (error instanceof AgentApiError) {
      res.status(error.status).json({ error: error.message, ...(error.extra ?? {}) })
      return
    }
    throw error
  }

  // ─── 数据操作（REST 与 MCP 共用） ──────────────────────────────────────

  async function listDocuments(identity: AgentIdentity) {
    const docs = await documents.listAll(scopeOf(identity))
    return docs.filter((doc) => pathAllowed(identity, doc.path)).map(summaryOf)
  }

  async function readDocument(identity: AgentIdentity, target: { path?: string; id?: string }) {
    if (!target.id && !target.path) throw new AgentApiError(BAD_REQUEST_STATUS, '缺少 path 或 id')
    const doc = target.id
      ? await documents.read(scopeOf(identity), target.id)
      : await documents.readByPath(scopeOf(identity), target.path as string)
    if (!doc) throw new AgentApiError(NOT_FOUND_STATUS, '文档不存在')
    if (!pathAllowed(identity, doc.path)) throw new AgentApiError(FORBIDDEN_STATUS, '这个路径不在这把钥匙的范围内')
    return doc
  }

  async function searchDocuments(identity: AgentIdentity, query: string) {
    const term = `%${query.trim()}%`
    const result = await db.query<{ id: string; path: string; title: string }>(
      `SELECT id, path, title FROM documents
        WHERE owner_id = $1 AND deleted_at IS NULL
          AND (title ILIKE $2 OR path ILIKE $2 OR content ILIKE $2)
        ORDER BY updated_at DESC
        LIMIT 20`,
      [identity.userId, term]
    )
    return result.rows.filter((doc) => pathAllowed(identity, doc.path))
  }

  async function createDocument(identity: AgentIdentity, rawPath: string, content: string) {
    if (!identity.scopes.includes('docs:write')) throw new AgentApiError(FORBIDDEN_STATUS, '这把钥匙没有 docs:write 权限')
    const path = normalizePath(rawPath)
    if (!path) throw new AgentApiError(BAD_REQUEST_STATUS, `路径不合法：${rawPath}`)
    if (!isSupportedPath(path)) throw new AgentApiError(BAD_REQUEST_STATUS, `不支持的文档类型：${path}`)
    if (!pathAllowed(identity, path)) throw new AgentApiError(FORBIDDEN_STATUS, '这个路径不在这把钥匙的范围内')
    if (await documents.readByPath(scopeOf(identity), path)) {
      throw new AgentApiError(CONFLICT_STATUS, `已存在同名文档：${path}`)
    }
    const doc = await documents.create(scopeOf(identity), path, content)
    if (!doc) throw new AgentApiError(CONFLICT_STATUS, `已存在同名文档：${path}`)
    hub.broadcastTreeChanged(identity.userId, doc.path)
    hub.broadcastDocumentChanged(
      {
        id: doc.id,
        ownerId: identity.userId,
        path: doc.path,
        content: doc.content,
        version: doc.version,
        lineEnding: doc.lineEnding
      },
      { authorType: 'agent' }
    )
    return doc
  }

  async function updateDocument(
    identity: AgentIdentity,
    target: { id?: string; path?: string },
    content: string,
    baseVersion?: number
  ) {
    if (!identity.scopes.includes('docs:write')) throw new AgentApiError(FORBIDDEN_STATUS, '这把钥匙没有 docs:write 权限')
    const doc = await readDocument(identity, target)
    const expected = typeof baseVersion === 'number' ? baseVersion : doc.version
    const outcome = await documents.save(scopeOf(identity), doc.id, content, expected)
    if (!outcome.ok) {
      if (outcome.conflict) {
        throw new AgentApiError(CONFLICT_STATUS, '版本对不上：文档在别处被改过，请合并后重试', {
          conflict: outcome.conflict
        })
      }
      throw new AgentApiError(NOT_FOUND_STATUS, '文档不存在')
    }
    const saved = outcome.document!
    hub.broadcastTreeChanged(identity.userId, saved.path)
    hub.broadcastDocumentChanged(
      {
        id: saved.id,
        ownerId: identity.userId,
        path: saved.path,
        content: saved.content,
        version: saved.version,
        lineEnding: saved.lineEnding
      },
      { authorType: 'agent' }
    )
    return saved
  }

  async function deleteDocument(identity: AgentIdentity, id: string) {
    if (!identity.scopes.includes('docs:delete')) throw new AgentApiError(FORBIDDEN_STATUS, '这把钥匙没有 docs:delete 权限')
    const doc = await documents.read(scopeOf(identity), id)
    if (!doc) throw new AgentApiError(NOT_FOUND_STATUS, '文档不存在')
    if (!pathAllowed(identity, doc.path)) throw new AgentApiError(FORBIDDEN_STATUS, '这个路径不在这把钥匙的范围内')
    const removed = await documents.remove(scopeOf(identity), id)
    if (!removed) throw new AgentApiError(NOT_FOUND_STATUS, '文档不存在')
    hub.broadcastTreeChanged(identity.userId, doc.path)
    hub.broadcastDocumentDeleted({ id: doc.id, path: doc.path, ownerId: identity.userId }, { authorType: 'agent' })
  }

  // ─── 1. 钥匙管理（网页登录态） ──────────────────────────────────────────

  const tokenRouter = Router()

  /** 创建一把钥匙。明文只在这一次返回，之后库里只有 hash。 */
  tokenRouter.post('/', requireSession, async (req: AgentRequest, res) => {
    const body = (req.body ?? {}) as {
      name?: string
      scopes?: unknown
      allowPaths?: unknown
      expiresInDays?: number
    }
    try {
      const created = await agentTokens.create(req.user!.id, {
        name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : '未命名设备',
        scopes: Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === 'string') : undefined,
        allowPaths: Array.isArray(body.allowPaths)
          ? body.allowPaths.filter((p): p is string => typeof p === 'string')
          : undefined,
        expiresInDays: typeof body.expiresInDays === 'number' ? body.expiresInDays : undefined
      })
      res.status(201).json(created)
    } catch (error) {
      fail(res, error)
    }
  })

  tokenRouter.get('/', requireSession, async (req: AgentRequest, res) => {
    res.json({ tokens: await agentTokens.list(req.user!.id) })
  })

  tokenRouter.delete('/:id', requireSession, async (req: AgentRequest, res) => {
    const id = req.params.id
    const revoked = await agentTokens.revoke(req.user!.id, typeof id === 'string' ? id : '')
    if (!revoked) {
      res.status(NOT_FOUND_STATUS).json({ error: '没有这把钥匙' })
      return
    }
    res.json({ ok: true })
  })

  app.use('/api/agent-tokens', tokenRouter)

  // ─── 2. 对外 REST /api/v1 ──────────────────────────────────────────────

  const v1 = Router()

  v1.get('/documents', requireAgent('docs:read'), async (req: AgentRequest, res) => {
    try {
      res.json({ documents: await listDocuments(req.agent!) })
    } catch (error) {
      fail(res, error)
    }
  })

  v1.get('/documents/by-path', requireAgent('docs:read'), async (req: AgentRequest, res) => {
    const path = typeof req.query.path === 'string' ? req.query.path : ''
    try {
      const doc = await readDocument(req.agent!, { path })
      res.json({ document: doc })
    } catch (error) {
      fail(res, error)
    }
  })

  v1.get('/documents/:id', requireAgent('docs:read'), async (req: AgentRequest, res) => {
    try {
      const doc = await readDocument(req.agent!, { id: String(req.params.id) })
      res.json({ document: doc })
    } catch (error) {
      fail(res, error)
    }
  })

  v1.get('/documents/:id/revisions', requireAgent('docs:read'), async (req: AgentRequest, res) => {
    try {
      const doc = await readDocument(req.agent!, { id: String(req.params.id) })
      res.json({ revisions: await documents.listRevisions(scopeOf(req.agent!), doc.id) })
    } catch (error) {
      fail(res, error)
    }
  })

  v1.post('/documents', requireAgent('docs:write'), async (req: AgentRequest, res) => {
    const body = (req.body ?? {}) as { path?: unknown; content?: unknown }
    if (typeof body.path !== 'string' || typeof body.content !== 'string') {
      res.status(BAD_REQUEST_STATUS).json({ error: '需要 path 与 content 两个字符串字段' })
      return
    }
    try {
      const doc = await createDocument(req.agent!, body.path, body.content)
      res.status(201).json({ document: doc })
    } catch (error) {
      fail(res, error)
    }
  })

  v1.put('/documents/:id', requireAgent('docs:write'), async (req: AgentRequest, res) => {
    const body = (req.body ?? {}) as { content?: unknown; baseVersion?: unknown }
    if (typeof body.content !== 'string') {
      res.status(BAD_REQUEST_STATUS).json({ error: '需要 content 字段' })
      return
    }
    try {
      const doc = await updateDocument(
        req.agent!,
        { id: String(req.params.id) },
        body.content,
        typeof body.baseVersion === 'number' ? body.baseVersion : undefined
      )
      res.json({ document: doc })
    } catch (error) {
      fail(res, error)
    }
  })

  v1.delete('/documents/:id', requireAgent('docs:delete'), async (req: AgentRequest, res) => {
    try {
      await deleteDocument(req.agent!, String(req.params.id))
      res.json({ ok: true })
    } catch (error) {
      fail(res, error)
    }
  })

  v1.get('/search', requireAgent('docs:read'), async (req: AgentRequest, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q : ''
    if (!query.trim()) {
      res.status(BAD_REQUEST_STATUS).json({ error: '需要 q 参数' })
      return
    }
    try {
      res.json({ documents: await searchDocuments(req.agent!, query) })
    } catch (error) {
      fail(res, error)
    }
  })

  app.use('/api/v1', v1)

  // ─── 3. MCP（JSON-RPC over HTTP） ──────────────────────────────────────

  const TOOLS = [
    {
      name: 'list_documents',
      description: '列出当前知识库里的全部文档（只给 id、路径、标题）。不知道有哪些文档时先调这个。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'search_documents',
      description: '按关键词搜文档，匹配标题、路径与正文，最多返回 20 条摘要。',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: '关键词' } },
        required: ['query'],
        additionalProperties: false
      }
    },
    {
      name: 'read_document',
      description: '读一篇文档的完整正文，返回 path、content 与 version（version 改的时候要带上）。用 path 或 id 指定。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文档路径，如 会议/周会.md' },
          id: { type: 'string', description: '文档 id（UUID），已知 id 时比 path 稳' }
        },
        additionalProperties: false
      }
    },
    {
      name: 'create_document',
      description: '新建一篇文档。同名已存在会报错，不会覆盖。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文档路径，建议带 .md 后缀' },
          content: { type: 'string', description: '完整正文（Markdown）' }
        },
        required: ['path', 'content'],
        additionalProperties: false
      }
    },
    {
      name: 'update_document',
      description: '改写一篇已有文档。会带版本检查：传 baseVersion 且与当前版本不一致时返回冲突，不覆盖别人的改动。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文档路径' },
          id: { type: 'string', description: '文档 id' },
          content: { type: 'string', description: '新的完整正文（整篇替换，不是追加）' },
          baseVersion: { type: 'number', description: '上次读到的 version；不填则用当前版本' }
        },
        required: ['content'],
        additionalProperties: false
      }
    }
  ] as const

  type ToolName = (typeof TOOLS)[number]['name']

  function argsOf(input: unknown): Record<string, unknown> {
    return typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
  }

  function requireString(args: Record<string, unknown>, key: string): string {
    const value = args[key]
    if (typeof value !== 'string' || !value.length) {
      throw new AgentApiError(BAD_REQUEST_STATUS, `缺少参数 ${key}`)
    }
    return value
  }

  async function runTool(identity: AgentIdentity, name: string, rawArgs: unknown): Promise<string> {
    const args = argsOf(rawArgs)
    switch (name as ToolName) {
      case 'list_documents':
        return JSON.stringify({ documents: await listDocuments(identity) }, null, 2)
      case 'search_documents':
        return JSON.stringify({ documents: await searchDocuments(identity, requireString(args, 'query')) }, null, 2)
      case 'read_document':
        return JSON.stringify(
          { document: await readDocument(identity, { path: args.path as string | undefined, id: args.id as string | undefined }) },
          null,
          2
        )
      case 'create_document': {
        const doc = await createDocument(identity, requireString(args, 'path'), requireString(args, 'content'))
        return JSON.stringify({ ok: true, document: summaryOf(doc), version: doc.version }, null, 2)
      }
      case 'update_document': {
        if (typeof args.content !== 'string') throw new AgentApiError(BAD_REQUEST_STATUS, '缺少参数 content')
        const doc = await updateDocument(
          identity,
          { path: args.path as string | undefined, id: args.id as string | undefined },
          args.content,
          typeof args.baseVersion === 'number' ? args.baseVersion : undefined
        )
        return JSON.stringify({ ok: true, document: summaryOf(doc), version: doc.version }, null, 2)
      }
      default:
        throw new AgentApiError(BAD_REQUEST_STATUS, `没有这个工具：${name}`)
    }
  }

  function rpcError(id: unknown, code: number, message: string) {
    return { jsonrpc: '2.0' as const, id: id ?? null, error: { code, message } }
  }

  app.post('/mcp', requireAgent('docs:read'), async (req: AgentRequest, res) => {
    const payload = (req.body ?? {}) as { jsonrpc?: string; id?: unknown; method?: string; params?: unknown }
    const id = payload.id ?? null

    if (payload.method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mingying-kaiwu', version: '1.0.0' }
        }
      })
      return
    }

    if (payload.method === 'notifications/initialized' || payload.method === 'notifications/cancelled') {
      res.status(202).end()
      return
    }

    if (payload.method === 'ping') {
      res.json({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (payload.method === 'tools/list') {
      res.json({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }

    if (payload.method === 'tools/call') {
      const params = argsOf(payload.params)
      const name = typeof params.name === 'string' ? params.name : ''
      try {
        const text = await runTool(req.agent!, name, params.arguments)
        res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } })
      } catch (error) {
        // 工具执行失败要按 MCP 的约定回 isError，而不是 JSON-RPC error——
        // 模型需要看到失败原因，才能自己修正参数重试。
        const message = error instanceof Error ? error.message : String(error)
        res.json({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `调用失败：${message}` }], isError: true }
        })
      }
      return
    }

    res.status(200).json(rpcError(id, -32601, `不认识的方法：${payload.method ?? '(空)'}`))
  })

  // 有些客户端会先用 GET 探 SSE。这里不提供流式通道，明确告诉他们只支持 POST。
  app.get('/mcp', (_req, res) => {
    res.setHeader('Allow', 'POST')
    res.status(405).json({ error: '这个 MCP 端点只接受 POST（Streamable HTTP）' })
  })
}
