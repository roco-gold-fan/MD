﻿﻿﻿﻿// HTTP 接口层。
//
// 路由清单（与 docs/web-server-migration-plan.md 的接口草案一致）：
//
//   POST   /api/auth/register          注册
//   POST   /api/auth/login             登录，返回 access + refresh
//   POST   /api/auth/refresh            用 refresh 换新令牌（轮换）
//   POST   /api/auth/logout             吊销 refresh
//   GET    /api/me                      当前用户
//
//   GET    /api/documents?path=...      列出目录下的条目（文件面板）
//   GET    /api/documents/:id           读文档，返回 content + version
//   POST   /api/documents               新建文档 { path, content }
//   PUT    /api/documents/:id           保存 { content, baseVersion }
//   DELETE /api/documents/:id           软删除
//   GET    /api/documents/:id/revisions  版本历史
//
//   GET    /api/agent/config             取当前生效的 Agent 接口配置（不含密钥）
//   PUT    /api/agent/config             保存 Agent 接口配置
//   DELETE /api/agent/config             删除自己的配置，回到全局兜底
//   POST   /api/agent/rewrite            改写一段文字 { text, instruction }
//
// 鉴权：除注册与登录外，全部要 `Authorization: Bearer <access token>`。
// 跨用户访问一律 404（不是 403）：403 会泄露「这个文档存在」。

import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import compression from 'compression'
import cors from 'cors'
import type { Db } from './db'
import type { ServerConfig } from './config'
import type { AuthUser } from './auth'
import {
  extractBearerToken,
  issueTokens,
  revokeRefreshToken,
  rotateRefreshToken,
  verifyAccessToken
} from './auth'
import type { DocumentService } from './documents'
import { isSupportedPath, normalizePath, uniquePath } from './documents'
import type { UserService } from './users'
import { MAX_DISPLAY_NAME } from './users'
import type { AgentService } from './agent'
import type { AgentTokenService } from './agent-tokens'
import { SharingService } from './sharing'
import { renderShareMissing, renderSharePage } from './public-share'
import { mountAgentApi } from './agent-api'
import { AgentError } from './agent'
import type { RealtimeHub } from './ws'
import {
  BAD_REQUEST_STATUS,
  CONFLICT_STATUS,
  UNAUTHORIZED_STATUS
} from '../shared/types'

/** 没有权限。共享库只读，写请求撞上它时回这个。 */
const FORBIDDEN_STATUS = 403

/** 扩展 Express 的 Request，让路由里能直接拿到当前用户。 */
interface AuthedRequest extends Request {
  user?: AuthUser
}

/**
 * 取路径参数。
 *
 * Express 5 的类型把 `:id` 推成 `string | string[]`（它支持重复参数段），
 * 实际运行时一定是单个字符串。这里统一收口，免得每个路由都写一遍断言。
 */
function param(req: Request, name: string): string {
  const value = (req.params as Record<string, string | string[] | undefined>)[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0] ?? ''
  return ''
}

export interface AppDeps {
  config: ServerConfig
  db: Db
  users: UserService
  documents: DocumentService
  agent: AgentService
  agentTokens: AgentTokenService
  hub: RealtimeHub
}

export function createApp(deps: AppDeps): Express {
  const { config, users, documents, agent, agentTokens, hub } = deps
  // 共享复用同一套 Db：路由层不关心它是 PGlite 还是托管 PostgreSQL。
  const sharing = new SharingService(deps.db)
  const app = express()

  app.disable('x-powered-by')
  app.use(cors({ origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',') }))
  app.use(express.json({ limit: '32mb' }))

  // 压缩响应体。
  //
  // 为什么必须有：编辑器内核打成一个 1MB 的包，直接发过去在有些链路上会被
  // 截断（实测走公网隧道只收到前 180KB，页面于是停在半加载状态——
  // 界面出来了，但按钮全都不响应，因为模块还没执行完）。
  // 压到 340KB 之后就稳了。
  //
  // 静态资源本来就该压：内容是可重复的文本，浏览器与服务端都认 Content-Encoding。
  app.use(compression())

  // ─── 健康检查 ────────────────────────────────────────────────────────────

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, connections: hub.connectionCount })
  })

  // ─── 鉴权 ───────────────────────────────────────────────────────────────

  /**
   * 校验 access token，通过就挂上 req.user。
   *
   * 失败一律 401，不区分「令牌过期」和「令牌伪造」——
   * 区分开等于给攻击者一个探针。
   */
  function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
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

  // ─── 账号 ───────────────────────────────────────────────────────────────

  app.post('/api/auth/register', async (req, res) => {
    const { email, password, displayName } = (req.body ?? {}) as {
      email?: string
      password?: string
      displayName?: string
    }
    if (!email || !password) {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少邮箱或密码' })
      return
    }
    const result = await users.register(email, password, displayName ?? '')
    if (!result.ok) {
      const messages: Record<string, string> = {
        'email-taken': '该邮箱已被注册',
        'bad-email': '邮箱格式不对',
        'bad-password': '密码至少 8 位'
      }
      res.status(result.reason === 'email-taken' ? CONFLICT_STATUS : BAD_REQUEST_STATUS).json({
        error: messages[result.reason] ?? '注册失败'
      })
      return
    }
    const tokens = await issueTokens(
      deps.db,
      result.user,
      config.jwtSecret,
      config.accessTtl,
      config.refreshTtl
    )
    res.status(201).json({
      token: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      user: result.user
    })
  })

  app.post('/api/auth/login', async (req, res) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string }
    if (!email || !password) {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少邮箱或密码' })
      return
    }
    const result = await users.login(email, password)
    if (!result.ok) {
      res.status(UNAUTHORIZED_STATUS).json({ error: '邮箱或密码不对' })
      return
    }
    const tokens = await issueTokens(
      deps.db,
      result.user,
      config.jwtSecret,
      config.accessTtl,
      config.refreshTtl
    )
    res.json({
      token: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      user: result.user
    })
  })

  app.post('/api/auth/refresh', async (req, res) => {
    const { refreshToken } = (req.body ?? {}) as { refreshToken?: string }
    if (!refreshToken) {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少 refresh token' })
      return
    }
    const result = await rotateRefreshToken(
      deps.db,
      refreshToken,
      config.jwtSecret,
      config.accessTtl,
      config.refreshTtl
    )
    if (!result) {
      res.status(UNAUTHORIZED_STATUS).json({ error: 'refresh token 无效或已过期' })
      return
    }
    res.json({
      token: result.tokens.accessToken,
      refreshToken: result.tokens.refreshToken,
      expiresIn: result.tokens.expiresIn,
      user: result.user
    })
  })

  app.post('/api/auth/logout', async (req, res) => {
    const { refreshToken } = (req.body ?? {}) as { refreshToken?: string }
    if (refreshToken) await revokeRefreshToken(deps.db, refreshToken)
    res.json({ ok: true })
  })

  app.get('/api/me', requireAuth, async (req: AuthedRequest, res) => {
    const user = await users.findById(req.user!.id)
    if (!user) {
      res.status(UNAUTHORIZED_STATUS).json({ error: '用户不存在' })
      return
    }
    res.json({ user })
  })

  /** 修改当前用户昵称。只改展示名，不动邮箱与密码。 */
  app.patch('/api/me', requireAuth, async (req: AuthedRequest, res) => {
    const { displayName } = (req.body ?? {}) as { displayName?: unknown }
    if (typeof displayName !== 'string' || !displayName.trim()) {
      res.status(BAD_REQUEST_STATUS).json({ error: '昵称不能为空' })
      return
    }
    if (displayName.trim().length > MAX_DISPLAY_NAME) {
      res.status(BAD_REQUEST_STATUS).json({ error: `昵称不能超过 ${MAX_DISPLAY_NAME} 个字符` })
      return
    }
    const user = await users.updateDisplayName(req.user!.id, displayName)
    if (!user) {
      res.status(UNAUTHORIZED_STATUS).json({ error: '用户不存在' })
      return
    }
    res.json({ user })
  })

  // ─── 文档 ───────────────────────────────────────────────────────────────

  /**
   * 列出全部文档（id + 路径 + 标题）。
   *
   * 2026-11-09 起没有「列目录」这条路由了：界面不再有文件夹，
   * 面板是一个扁平的文档列表，列表与搜索都用这一份数据。
   * （旧的 `GET /api/documents?path=` 按目录返回树状节点，已下线。）
   */
  app.get('/api/documents/all', requireAuth, async (req: AuthedRequest, res) => {
    const items = await documents.listAll({ kind: 'owner', userId: req.user!.id })
    res.json({ documents: items })
  })

  /**
   * 按路径读文档。
   *
   * 文件面板点开一个文件时走这里：面板手里只有路径，
   * 保存要的是 id，中间这一步省不掉，就让它在服务端做。
   */
  app.get('/api/documents/by-path', requireAuth, async (req: AuthedRequest, res) => {
    const raw = typeof req.query.path === 'string' ? req.query.path : ''
    const path = normalizePath(raw)
    if (!path) {
      res.status(BAD_REQUEST_STATUS).json({ error: '路径不合法' })
      return
    }
    const doc = await documents.readByPath({ kind: 'owner', userId: req.user!.id }, path)
    if (!doc) {
      res.status(404).json({ error: '文档不存在' })
      return
    }
    res.json({ document: doc })
  })

  /**
   * 回收站列表。
   *
   * 只给摘要不给正文：回收站是个列表，不是编辑器。
   *
   * 这条路由必须排在 `/api/documents/:id` 前面：Express 按注册顺序匹配，
   * 排在后面的话 "trash" 会被当成文档 id 读掉。
   */
  app.get('/api/documents/trash', requireAuth, async (req: AuthedRequest, res) => {
    const items = await documents.listTrash({ kind: 'owner', userId: req.user!.id })
    res.json({ documents: items })
  })

  app.get('/api/documents/:id', requireAuth, async (req: AuthedRequest, res) => {
    const id = param(req, 'id')
    const own = await documents.read({ kind: 'owner', userId: req.user!.id }, id)
    if (own) {
      res.json({ document: own })
      return
    }
    // 自己的读不到，再问一句「是不是共享给我的」。
    // 共享来的只读，响应里带上 share 信息，前端据此锁编辑器。
    const access = await sharing.readAccess(req.user!.id, id)
    if (!access) {
      res.status(404).json({ error: '文档不存在' })
      return
    }
    const sharedDoc = await documents.read({ kind: 'owner', userId: access.ownerId }, id)
    if (!sharedDoc) {
      res.status(404).json({ error: '文档不存在' })
      return
    }
    res.json({
      document: sharedDoc,
      // write 档位的成员也能改：readOnly 只是给编辑器看的锁，不是安全边界。
      shared: {
        shareId: access.shareId,
        ownerName: access.ownerName,
        readOnly: access.role !== 'write'
      }
    })
  })

  app.get('/api/documents/:id/revisions', requireAuth, async (req: AuthedRequest, res) => {
    const id = param(req, 'id')
    const own = await documents.read({ kind: 'owner', userId: req.user!.id }, id)
    if (own) {
      const revisions = await documents.listRevisions({ kind: 'owner', userId: req.user!.id }, id)
      res.json({ revisions })
      return
    }
    // 共享给我的：版本历史是库主人的那份，只读地看着就行。
    const access = await sharing.readAccess(req.user!.id, id)
    if (!access) {
      res.status(404).json({ error: '文档不存在' })
      return
    }
    const revisions = await documents.listRevisions({ kind: 'owner', userId: access.ownerId }, id)
    res.json({ revisions })
  })

  app.post('/api/documents', requireAuth, async (req: AuthedRequest, res) => {
    const { path, content } = (req.body ?? {}) as { path?: string; content?: string }
    const normalized = typeof path === 'string' ? normalizePath(path) : null
    if (!normalized) {
      res.status(BAD_REQUEST_STATUS).json({ error: '路径不合法' })
      return
    }
    if (!isSupportedPath(normalized)) {
      res.status(BAD_REQUEST_STATUS).json({ error: '不支持这种文件格式' })
      return
    }
    const existing = await documents.readByPath({ kind: 'owner', userId: req.user!.id }, normalized)
    if (existing) {
      res.status(CONFLICT_STATUS).json({ error: '同一路径已有文档' })
      return
    }
    try {
      const doc = await documents.create({ kind: 'owner', userId: req.user!.id }, normalized, content ?? '')
      hub.broadcastTreeChanged(req.user!.id, normalized)
      res.status(201).json({ document: doc })
    } catch (error) {
      // 并发建同名文档：唯一索引兜住了。
      res.status(CONFLICT_STATUS).json({ error: '同一路径已有文档' })
    }
  })

  /**
   * 上传文件。
   *
   * 与「新建」的区别：**同名不覆盖**。上传是用户从自己电脑上拿文件进来，
   * 万一跟已有的文件撞名，覆盖掉就等于把用户的东西弄没了。所以撞名时
   * 自动改成「名字 (2)」这样的新名字，把两份都留着。
   *
   * 这条路由必须排在 `/api/documents/:id` 前面：Express 按注册顺序匹配，
   * 排在后面的话 "upload" 会被当成文档 id 读掉。
   */
  app.post('/api/documents/upload', requireAuth, async (req: AuthedRequest, res) => {
    const { path, content } = (req.body ?? {}) as { path?: string; content?: string }
    const normalized = typeof path === 'string' ? normalizePath(path) : null
    if (!normalized) {
      res.status(BAD_REQUEST_STATUS).json({ error: '路径不合法' })
      return
    }
    if (!isSupportedPath(normalized)) {
      res.status(BAD_REQUEST_STATUS).json({ error: '不支持这种文件格式' })
      return
    }
    if (typeof content !== 'string') {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少内容' })
      return
    }

    // 撞名就改名：`报告.md` → `报告 (2).md`。不覆盖用户已有的文件。
    let target = normalized
    let counter = 2
    while (await documents.readByPath({ kind: 'owner', userId: req.user!.id }, target)) {
      target = uniquePath(normalized, counter)
      counter++
      if (counter > 999) {
        res.status(CONFLICT_STATUS).json({ error: '同名文件太多了' })
        return
      }
    }

    try {
      const doc = await documents.create({ kind: 'owner', userId: req.user!.id }, target, content)
      hub.broadcastTreeChanged(req.user!.id, target)
      res.status(201).json({ document: doc, path: target })
    } catch (error) {
      res.status(CONFLICT_STATUS).json({ error: '同一路径已有文档' })
    }
  })

  app.put('/api/documents/:id', requireAuth, async (req: AuthedRequest, res) => {
    const { content, baseVersion } = (req.body ?? {}) as {
      content?: string
      baseVersion?: number
    }
    if (typeof content !== 'string') {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少内容' })
      return
    }
    if (typeof baseVersion !== 'number' || !Number.isFinite(baseVersion)) {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少版本号' })
      return
    }
    // 共享来的库能不能写，看成员档位：
    //   read  → 403（用户已经看得见这篇，明说「不能改」比假装不存在更像句人话）
    //   write → 放行，但写进的是**库主人**那份文档，版本号也还是那份的，
    //           乐观锁照旧管两个人的并发，后保存的一方拿到 409。
    const id = param(req, 'id')
    const own = await documents.read({ kind: 'owner', userId: req.user!.id }, id)
    let saveOwnerId = req.user!.id
    if (!own) {
      const access = await sharing.readAccess(req.user!.id, id)
      if (access) {
        if (access.role !== 'write') {
          res.status(FORBIDDEN_STATUS).json({ error: '共享知识库只能查看，不能修改' })
          return
        }
        saveOwnerId = access.ownerId
      }
    }
    const outcome = await documents.save({ kind: 'owner', userId: saveOwnerId }, id, content, baseVersion)
    if (!outcome.ok) {
      if (!outcome.conflict) {
        res.status(404).json({ error: '文档不存在' })
        return
      }
      res.status(CONFLICT_STATUS).json({
        error: '文档已被其他设备修改',
        conflict: outcome.conflict
      })
      return
    }
    const doc = outcome.document!
    // 广播给订阅了这份文档的连接。发起方那条标成 echo，
    // 客户端据此避免把编辑器内容重置一次。
    hub.broadcastDocumentChanged(
      {
        id: doc.id,
        ownerId: saveOwnerId,
        path: doc.path,
        content: doc.content,
        version: doc.version,
        lineEnding: doc.lineEnding
      },
      {
        connectionId: typeof req.headers['x-client-id'] === 'string' ? req.headers['x-client-id'] : undefined,
        requestId: typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined,
        authorType: 'user'
      }
    )
    res.json({ ok: true, document: doc })
  })

  app.delete('/api/documents/:id', requireAuth, async (req: AuthedRequest, res) => {
    const doc = await documents.read({ kind: 'owner', userId: req.user!.id }, param(req, 'id'))
    if (!doc) {
      res.status(404).json({ error: '文档不存在' })
      return
    }
    await documents.remove({ kind: 'owner', userId: req.user!.id }, param(req, 'id'))
    hub.broadcastDocumentDeleted(
      { id: doc.id, path: doc.path, ownerId: req.user!.id },
      { authorType: 'user' }
    )
    hub.broadcastTreeChanged(req.user!.id, doc.path)
    res.json({ ok: true })
  })

  /**
   * 从回收站恢复。
   *
   * 路径上已经有活着的文档时回 409：不能悄悄换个路径恢复，
   * 那样用户会以为恢复的是原来那份。
   */
  app.post('/api/documents/:id/restore', requireAuth, async (req: AuthedRequest, res) => {
    const id = param(req, 'id')
    const current = await documents.readTrashed({ kind: 'owner', userId: req.user!.id }, id)
    if (!current) {
      res.status(404).json({ error: '回收站里没有这份文档' })
      return
    }
    const existing = await documents.readByPath({ kind: 'owner', userId: req.user!.id }, current.path)
    if (existing && existing.id !== id) {
      res.status(CONFLICT_STATUS).json({ error: '同一路径已有文档' })
      return
    }
    const doc = await documents.restore({ kind: 'owner', userId: req.user!.id }, id)
    if (!doc) {
      res.status(404).json({ error: '回收站里没有这份文档' })
      return
    }
    hub.broadcastTreeChanged(req.user!.id, doc.path)
    res.json({ document: doc })
  })

  /**
   * 彻底删除：这一行真的没了，不可逆。
   *
   * 只能删已经在回收站里的文档——还在的文件要走 DELETE 进回收站。
   */
  app.delete('/api/documents/:id/permanent', requireAuth, async (req: AuthedRequest, res) => {
    const ok = await documents.purge({ kind: 'owner', userId: req.user!.id }, param(req, 'id'))
    if (!ok) {
      res.status(404).json({ error: '回收站里没有这份文档' })
      return
    }
    res.json({ ok: true })
  })

  /**
   * 鎵归噺鎭㈠鍥炴敹绔欐潯鐩€?   *
   * 璺緞鎾炶溅鐨勬潯鐩笉鎭㈠锛屽崟鐙洖鍦?conflicts 閲岋紱鍝嶅簲閲屽甫涓婃暟閲忥紝
   * 鍓嶇鎹鍐冲畾鏄彁绀恒€屽凡鎭㈠ N 浠姐€嶈繕鏄€孧 浠借矾寰勫啿绐併€嶃€?   */
  app.post('/api/documents/trash/restore', requireAuth, async (req: AuthedRequest, res) => {
    const { ids } = (req.body ?? {}) as { ids?: string[] }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id)) {
      res.status(BAD_REQUEST_STATUS).json({ error: 'ids 蹇呴』鏄枃妗?id 鏁扮粍' })
      return
    }
    const result = await documents.restoreMany({ kind: 'owner', userId: req.user!.id }, ids)
    result.restored.forEach((id) => hub.broadcastTreeChanged(req.user!.id, id))
    res.json(result)
  })

  /** 鎵归噺褰诲簳鍒犻櫎鍥炴敹绔欐潯鐩€傚彧鍒犲洖鏀剁珯锛屾椿鐫€鐨勬枃妗ｄ笉纰般€?*/
  app.post('/api/documents/trash/purge', requireAuth, async (req: AuthedRequest, res) => {
    const { ids } = (req.body ?? {}) as { ids?: string[] }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id)) {
      res.status(BAD_REQUEST_STATUS).json({ error: 'ids 蹇呴』鏄枃妗?id 鏁扮粍' })
      return
    }
    const result = await documents.purgeMany({ kind: 'owner', userId: req.user!.id }, ids)
    res.json(result)
  })

  /** 娓呯┖鍥炴敹绔欙細褰撳墠鐢ㄦ埛鎵€鏈夊凡杞垹闄ょ殑鏂囨。褰诲簳鍒犻櫎銆?*/
  app.delete('/api/documents/trash/all', requireAuth, async (req: AuthedRequest, res) => {
    const count = await documents.purgeAll({ kind: 'owner', userId: req.user!.id })
    res.json({ ok: true, count })
  })
  app.post('/api/documents/:id/rename', requireAuth, async (req: AuthedRequest, res) => {
    const { path } = (req.body ?? {}) as { path?: string }
    const normalized = typeof path === 'string' ? normalizePath(path) : null
    if (!normalized) {
      res.status(BAD_REQUEST_STATUS).json({ error: '路径不合法' })
      return
    }
    if (!isSupportedPath(normalized)) {
      res.status(BAD_REQUEST_STATUS).json({ error: '不支持这种文件格式' })
      return
    }
    const existing = await documents.readByPath({ kind: 'owner', userId: req.user!.id }, normalized)
    if (existing && existing.id !== param(req, 'id')) {
      res.status(CONFLICT_STATUS).json({ error: '同一路径已有文档' })
      return
    }
    const doc = await documents.rename({ kind: 'owner', userId: req.user!.id }, param(req, 'id'), normalized)
    if (!doc) {
      res.status(404).json({ error: '文档不存在' })
      return
    }
    hub.broadcastTreeChanged(req.user!.id, doc.path)
    res.json({ document: doc })
  })

  // ─── 知识库共享 ─────────────────────────────────────────────────────────
  //
  // 第一版只读：分享方生成一串码，别人凭码加进自己的列表，能看不能改。
  // 「我的库」与「我加入的库」是两份数据：前者仍在 /api/documents/all 里，
  // 后者走 /api/kb-members，不混在一起——扁平列表里两条同路径的文档
  // 会让「点开哪一个」变成猜谜。

  /** 给一篇自己的文档生成分享码。同一篇已有未撤销的分享时复用那一串。 */
  app.post('/api/kb-shares', requireAuth, async (req: AuthedRequest, res) => {
    const { documentId, role } = (req.body ?? {}) as { documentId?: string; role?: string }
    if (typeof documentId !== 'string' || documentId.trim() === '') {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少文档 id' })
      return
    }
    if (role !== undefined && role !== 'read' && role !== 'write') {
      res.status(BAD_REQUEST_STATUS).json({ error: '档位只能填 read 或 write' })
      return
    }
    const share = await sharing.createShare(req.user!.id, documentId, role === 'write' ? 'write' : 'read')
    if (!share) {
      res.status(404).json({ error: '文档不存在' })
      return
    }
    res.status(201).json({ share })
  })

  /** 我发出去、还没撤销的分享。 */
  app.get('/api/kb-shares', requireAuth, async (req: AuthedRequest, res) => {
    res.json({ shares: await sharing.listShares(req.user!.id) })
  })

  /** 改分享码的档位：之后凭这串码加入的人拿到什么权限。 */
  app.patch('/api/kb-shares/:id', requireAuth, async (req: AuthedRequest, res) => {
    const { role } = (req.body ?? {}) as { role?: string }
    if (role !== 'read' && role !== 'write') {
      res.status(BAD_REQUEST_STATUS).json({ error: '档位只能填 read 或 write' })
      return
    }
    const ok = await sharing.setShareRole(req.user!.id, param(req, 'id'), role)
    if (!ok) {
      res.status(404).json({ error: '分享不存在或已撤销' })
      return
    }
    res.json({ ok: true })
  })

  /** 撤销一份分享：成员关系一起清掉，对方下次刷新就打不开了。 */
  app.delete('/api/kb-shares/:id', requireAuth, async (req: AuthedRequest, res) => {
    const ok = await sharing.revokeShare(req.user!.id, param(req, 'id'))
    if (!ok) {
      res.status(404).json({ error: '分享不存在或已撤销' })
      return
    }
    res.json({ ok: true })
  })

  /** 我加入的别人的知识库。 */
  app.get('/api/kb-members', requireAuth, async (req: AuthedRequest, res) => {
    res.json({ kbs: await sharing.listJoined(req.user!.id) })
  })

  /** 凭分享码加入。重复加入不报错（幂等）。 */
  app.post('/api/kb-members', requireAuth, async (req: AuthedRequest, res) => {
    const { code } = (req.body ?? {}) as { code?: string }
    if (typeof code !== 'string' || code.trim() === '') {
      res.status(BAD_REQUEST_STATUS).json({ error: '请填分享码' })
      return
    }
    const outcome = await sharing.join(req.user!.id, code)
    if (!outcome.ok) {
      if (outcome.reason === 'own') {
        res.status(BAD_REQUEST_STATUS).json({ error: '这是你自己的知识库，不用添加' })
        return
      }
      res.status(404).json({ error: '这条链接已失效，让分享人重新发一条' })
      return
    }
    res.status(201).json({ kb: outcome.kb })
  })

  /** 退出一个共享知识库。 */
  app.delete('/api/kb-members/:shareId', requireAuth, async (req: AuthedRequest, res) => {
    const ok = await sharing.leave(req.user!.id, param(req, 'shareId'))
    if (!ok) {
      res.status(404).json({ error: '没有加入过这个知识库' })
      return
    }
    res.json({ ok: true })
  })

  // ─── 共享知识库：成员管理 ───────────────────────────────────────────────
  //
  // 「共享知识库」不是新造的一类库：一篇共享出去的文档就是一个库，
  // 库主人在这里看谁在用、给谁开可编辑、把谁请出去。

  /** 我分享出去的某一份，现在有哪些成员。 */
  app.get('/api/kb-shares/:id/members', requireAuth, async (req: AuthedRequest, res) => {
    const members = await sharing.listMembers(req.user!.id, param(req, 'id'))
    if (!members) {
      res.status(404).json({ error: '分享不存在或已撤销' })
      return
    }
    res.json({ members })
  })

  /** 改某个成员的档位：read 只读，write 可编辑。 */
  app.patch('/api/kb-shares/:id/members/:memberId', requireAuth, async (req: AuthedRequest, res) => {
    const { role } = (req.body ?? {}) as { role?: string }
    if (role !== 'read' && role !== 'write') {
      res.status(BAD_REQUEST_STATUS).json({ error: '档位只能填 read 或 write' })
      return
    }
    const ok = await sharing.setMemberRole(req.user!.id, param(req, 'id'), param(req, 'memberId'), role)
    if (!ok) {
      res.status(404).json({ error: '成员不存在' })
      return
    }
    res.json({ ok: true })
  })

  /** 把某个成员请出去。对方下一次刷新就看不到了。 */
  app.delete('/api/kb-shares/:id/members/:memberId', requireAuth, async (req: AuthedRequest, res) => {
    const ok = await sharing.removeMember(req.user!.id, param(req, 'id'), param(req, 'memberId'))
    if (!ok) {
      res.status(404).json({ error: '成员不存在' })
      return
    }
    res.json({ ok: true })
  })

  // ─── Agent 接口 ─────────────────────────────────────────────────────────

  /** 取当前生效的配置。不含 api_key——密钥只进不出。 */
  app.get('/api/agent/config', requireAuth, async (req: AuthedRequest, res) => {
    res.json({ config: await agent.view(req.user!.id) })
  })

  /** 保存自己的配置。 */
  app.put('/api/agent/config', requireAuth, async (req: AuthedRequest, res) => {
    const body = (req.body ?? {}) as {
      baseUrl?: string
      apiKey?: string
      model?: string
      systemPrompt?: string
    }
    if (typeof body.baseUrl !== 'string' || typeof body.apiKey !== 'string' || typeof body.model !== 'string') {
      res.status(BAD_REQUEST_STATUS).json({ error: '缺少必要字段' })
      return
    }
    try {
      const config_ = await agent.save(req.user!.id, {
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
        model: body.model,
        systemPrompt: body.systemPrompt
      })
      res.json({ ok: true, config: config_ })
    } catch (error) {
      if (error instanceof AgentError) {
        res.status(BAD_REQUEST_STATUS).json({ error: error.message })
        return
      }
      throw error
    }
  })

  /** 删除自己的配置，回到全局兜底。 */
  app.delete('/api/agent/config', requireAuth, async (req: AuthedRequest, res) => {
    await agent.clear(req.user!.id)
    res.json({ ok: true, config: await agent.view(req.user!.id) })
  })

  /**
   * 改写一段文字。
   *
   * **这一步不改文档。** 返回的是改写后的文本，用户在弹窗里看过、确认了，
   * 才由前端写回去。
   *
   * 为什么不服务端直接改：一是写文档要走版本检查与冲突处理（那一套在
   * documents.save 里），二是「先预览再替换」是这次定下的形状——
   * AI 的输出会覆盖用户写的内容，用户得先看见它。
   */
  app.post('/api/agent/rewrite', requireAuth, async (req: AuthedRequest, res) => {
    const { text, instruction } = (req.body ?? {}) as { text?: string; instruction?: string }
    if (typeof text !== 'string' || !text.trim()) {
      res.status(BAD_REQUEST_STATUS).json({ error: '没有选中要改写的文字' })
      return
    }
    try {
      const rewritten = await agent.rewrite(
        req.user!.id,
        text,
        typeof instruction === 'string' ? instruction : ''
      )
      res.json({ ok: true, text: rewritten })
    } catch (error) {
      if (error instanceof AgentError) {
        // 未配置是用户的状态问题（400），上游出错是上游的问题（502）。
        const status = error.reason === 'not-configured' ? BAD_REQUEST_STATUS : 502
        res.status(status).json({ error: error.message })
        return
      }
      throw error
    }
  })

  // ─── 第三方 Agent：钥匙管理 / /api/v1 / /mcp ────────────────────────────
  //
  // 必须在静态资源与兜底路由之前挂：/mcp 不是 /api 开头，兜底那条
  // 「非 /api 的 GET 一律返回入口页」会把它吃掉。

  mountAgentApi(app, { config, db: deps.db, documents, agentTokens, hub })

  // ─── 静态网页 ───────────────────────────────────────────────────────────

  app.use(express.static(config.webRoot))

  /**
   * 深链接重定向：`/d/<文档 id>` → `/?d=<文档 id>`。
   *
   * 为什么必须重定向，不能直接返回入口页：网页版的产物用**相对路径**引用资源
   * （`./assets/xxx.js`，见 vite.webapp.config.ts 的 base: './'）。在 `/d/<id>`
   * 这个路径下，相对路径解析成 `/d/assets/xxx.js`，那里什么都没有——页面拿到了
   * HTML，脚本却加载不出来，屏幕上是一片空白。
   *
   * 重定向到根路径再把 id 放进查询串，资源就回到 `/assets/xxx.js`，
   * 相对路径照旧解析得对；前端从查询串里取 id 打开那篇文档。
   *
   * 查询串而不是路径段，是因为路径段已经被相对路径的解析规则绑死了。
   */
  app.get(/^\/d\/([0-9a-fA-F-]{36})$/, (req, res) => {
    res.redirect(302, `/?d=${req.params[0]}`)
  })

  /**
   * 分享链接的「名字」：只回标题和路径。
   *
   * 正文里粘贴一条分享链接时，前端拿它把网址换成文档名。
   * 公开页本来就把标题摆在最上面，所以这里不算多泄露什么。
   */
  app.get('/api/share-meta', async (req, res) => {
    const meta = await sharing.publicMeta(String(req.query.code ?? ''))
    if (!meta) {
      res.status(404).json({ error: '这条分享链接已经失效了' })
      return
    }
    res.json({ title: meta.title, path: meta.path })
  })

  /**
   * 分享链接：`/s/<分享码>` 直接返回一张可读的页面。
   *
   * 这里**不再**重定向进网页版。像飞书文档链接那样，谁拿到这条地址、
   * 粘到哪儿、点开就能读：不需要登录，也不需要先「加入知识库」。
   *
   * 页面完全由服务端生成（不依赖 /assets 的脚本），所以路径段的相对路径
   * 问题在这里不存在；正文的 markdown 在 `public-share` 里渲染。
   *
   * 已登录的人在这一页上会被一小段内联脚本送回 `/?s=<码>`，
   * 那边照旧加入并打开——两种身份各走各的入口，互不影响。
   *
   * 撤销立即生效：查不到未撤销的分享就 404，并给一张说人话的失效页。
   */
  app.get(/^\/s\/(myk_[A-Za-z0-9_-]{4,})$/, async (req, res) => {
    // 内容随时会变，撤销随时会生效，别让中间层缓存这一页。
    res.setHeader('Cache-Control', 'no-store, max-age=0')
    const view = await sharing.publicRead(req.params[0])
    if (!view) {
      res.status(404).type('html').send(renderShareMissing())
      return
    }
    res.type('html').send(renderSharePage(view))
  })

  // 兜底路由：非 /api 的 GET 请求一律返回入口页，
  // 这样前端用相对路径引用资源时，刷新任意路径都不会 404。
  app.get(/^(?!\/api\/).*/, (req, res, next) => {
    if (req.method !== 'GET') {
      next()
      return
    }
    res.sendFile('index.html', { root: config.webRoot }, (error) => {
      if (error) next(error)
    })
  })

  // ─── 错误兜底 ───────────────────────────────────────────────────────────

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = error instanceof Error ? error.message : '服务器内部错误'
    res.status(500).json({ error: message })
  })

  return app
}
