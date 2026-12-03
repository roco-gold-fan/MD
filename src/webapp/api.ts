// REST 客户端：网页版与服务端之间的全部 HTTP 往来。
//
// 两件事值得说明：
// 1. **令牌自动续期**。access token 15 分钟过期，refresh token 30 天。
//    遇到 401 就先试着用 refresh token 换一对新的，换成了就把原请求重发一次；
//    换不成就真的登出。中间态（多个请求同时 401）用一个共享的 promise 兜住，
//    不然每个请求都会去换一次，refresh token 会被轮换掉，后一个就失败了。
// 2. **所有文档接口都做 owner 隔离**。服务端从令牌里解出用户 id，
//    客户端不传、也不该传。
import type {
  AgentConfigView,
  AgentTokenView,
  AuthResponse,
  CreateAgentTokenRequest,
  DocumentRecord,
  JoinedKbView,
  KbMemberView,
  KbRole,
  KbShareView,
  RewriteResponse,
  SaveAgentConfigRequest,
  SaveResponse,
  SharedDocumentInfo,
  TrashEntry
} from '../shared/types'

const ACCESS_KEY = 'colamd-web-access'
const REFRESH_KEY = 'colamd-web-refresh'
const USER_KEY = 'colamd-web-user'

/** 登录 / 注册 / 刷新后的会话。字段与共享契约里的 AuthResponse 一致。 */
export type Session = AuthResponse

/** 服务端返回的错误。带 HTTP 状态码，调用方要靠它分 401 / 409 / 404。 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly conflict?: SaveResponse['conflict']
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export class ApiClient {
  private accessToken: string | null = null
  private refreshToken: string | null = null
  /** 正在进行的续期。并发 401 时共用它。 */
  private refreshing: Promise<boolean> | null = null
  /** 令牌失效后的回调，由外壳指上去：跳回登录页。 */
  onSessionExpired: (() => void) | null = null

  constructor(private readonly baseUrl = '') {}

  /** 从 localStorage 恢复会话。返回是否还有效的令牌。 */
  restore(): boolean {
    this.accessToken = localStorage.getItem(ACCESS_KEY)
    this.refreshToken = localStorage.getItem(REFRESH_KEY)
    return Boolean(this.accessToken && this.refreshToken)
  }

  private persist(session: Session): void {
    this.accessToken = session.token
    this.refreshToken = session.refreshToken
    localStorage.setItem(ACCESS_KEY, session.token)
    localStorage.setItem(REFRESH_KEY, session.refreshToken)
    // 左侧工作区底部要显示「当前是谁」。令牌本身不含身份，刷新页面
    // 也拿不到登录响应，所以顺手记个名字（昵称优先，退回邮箱）。
    try {
      localStorage.setItem(USER_KEY, session.user?.displayName || session.user?.email || '')
    } catch {
      // 存不下来就算了：底部那行会自己隐藏。
    }
  }

  /** 当前登录者的显示名。没有会话或没记下时是空字符串。 */
  get userLabel(): string {
    try {
      return localStorage.getItem(USER_KEY) || ''
    } catch {
      return ''
    }
  }

  clear(): void {
    this.accessToken = null
    this.refreshToken = null
    localStorage.removeItem(ACCESS_KEY)
    localStorage.removeItem(REFRESH_KEY)
  }

  get hasSession(): boolean {
    return Boolean(this.accessToken)
  }

  /**
   * 取回一个有效 access token；如当前令牌过期则用 refresh token 换一对新的。
   * 给 WebSocket 连接用——WS 没有 401 重发机制，必须在连接前就拿到有效令牌。
   */
  async getAccessToken(): Promise<string | null> {
    if (!this.accessToken) return null
    try {
      // 轻量探活：401 会在 request 内部触发 renew，renew 成功后 accessToken 是新的。
      await this.request('/api/me')
    } catch {
      // 刷新失败或网络错误：accessToken 可能已被 clear() 置空。
      if (!this.accessToken) return null
    }
    return this.accessToken
  }

  private async request<T>(
    path: string,
    options: {
      method?: string
      body?: unknown
      headers?: Record<string, string>
      retryOn401?: boolean
    } = {}
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers: {
        'content-type': 'application/json',
        ...(this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}),
        ...(options.headers ?? {})
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    })

    if (response.status === 401 && options.retryOn401 !== false) {
      const renewed = await this.renew()
      if (renewed) {
        return this.request<T>(path, { ...options, retryOn401: false })
      }
      this.clear()
      this.onSessionExpired?.()
      throw new ApiError(401, '登录已过期，请重新登录')
    }

    const text = await response.text()
    let payload: unknown = null
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = null
      }
    }

    if (!response.ok) {
      const body = payload as { error?: string; conflict?: SaveResponse['conflict'] } | null
      throw new ApiError(
        response.status,
        body?.error ?? `请求失败（${response.status}）`,
        body?.conflict
      )
    }
    return payload as T
  }

  /** 用 refresh token 换一对新令牌。并发调用共用同一次续期。 */
  private async renew(): Promise<boolean> {
    if (!this.refreshToken) return false
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      try {
        const session = await this.request<AuthResponse>(
          '/api/auth/refresh',
          { method: 'POST', body: { refreshToken: this.refreshToken }, retryOn401: false }
        )
        this.persist(session)
        return true
      } catch {
        return false
      } finally {
        this.refreshing = null
      }
    })()
    return this.refreshing
  }

  // ─── 账号 ─────────────────────────────────────────────────────────────────

  async register(email: string, password: string, displayName: string): Promise<Session> {
    const session = await this.request<AuthResponse>('/api/auth/register', {
      method: 'POST',
      body: { email, password, displayName },
      retryOn401: false
    })
    this.persist(session)
    return session
  }

  async login(email: string, password: string): Promise<Session> {
    const session = await this.request<AuthResponse>('/api/auth/login', {
      method: 'POST',
      body: { email, password },
      retryOn401: false
    })
    this.persist(session)
    return session
  }

  /** 当前登录者。左侧工作区底部要显示名字，刷新后靠它兜底。 */
  async me(): Promise<{ id: string; email: string; displayName: string }> {
    const result = await this.request<{ user: { id: string; email: string; displayName: string } }>(
      '/api/me'
    )
    const user = result.user
    try {
      localStorage.setItem(USER_KEY, user?.displayName || user?.email || '')
    } catch {
      // 存不下不影响这一次显示。
    }
    return user
  }

  /** 修改当前用户昵称。保存后同步本地缓存的展示名，侧栏头像与名字立刻跟上。 */
  async updateProfile(displayName: string): Promise<{ id: string; email: string; displayName: string }> {
    const result = await this.request<{ user: { id: string; email: string; displayName: string } }>(
      '/api/me',
      { method: 'PATCH', body: { displayName } }
    )
    const user = result.user
    try {
      localStorage.setItem(USER_KEY, user.displayName || user.email || '')
    } catch {
      // 存不下不影响这次保存。
    }
    return user
  }

  async logout(): Promise<void> {
    const refreshToken = this.refreshToken
    this.clear()
    if (!refreshToken) return
    try {
      await fetch(`${this.baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken })
      })
    } catch {
      // 登出失败不影响本地状态：令牌已从 localStorage 清掉了。
    }
  }

  // ─── 文档 ─────────────────────────────────────────────────────────────────

  /**
   * 列出全部文档（id + 路径 + 标题），不含正文。
   *
   * 文件搜索与「路径 → id」映射靠它：面板手里只有路径，
   * 而重命名、删除的接口要的是 id，中间这一步省不掉。
   */
  async listAll(): Promise<{ id: string; path: string; title: string }[]> {
    const result = await this.request<{
      documents: { id: string; path: string; title: string }[]
    }>('/api/documents/all')
    return result.documents
  }

  async readDocument(id: string): Promise<DocumentRecord> {
    const result = await this.request<{ document: DocumentRecord }>(`/api/documents/${id}`)
    return result.document
  }

  /**
   * 按路径读文档。
   *
   * 文件面板手里只有路径，而保存要的是 id，中间这一步省不掉。
   * 找不到时返回 null，不抛异常：面板点到一个已被删除的条目不该宕在整页。
   */
  async readDocumentByPath(path: string): Promise<DocumentRecord | null> {
    try {
      const result = await this.request<{ document: DocumentRecord }>(
        `/api/documents/by-path?path=${encodeURIComponent(path)}`
      )
      return result.document
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  }

  async createDocument(path: string, content = ''): Promise<DocumentRecord> {
    const result = await this.request<{ document: DocumentRecord }>('/api/documents', {
      method: 'POST',
      body: { path, content }
    })
    return result.document
  }

  /**
   * 上传文件。
   *
   * 与新建的区别：撞名不覆盖，服务端会改成「原名 (2)」这样的新路径，
   * 并在返回值里告诉客户端最终落在哪个路径上。
   */
  async uploadDocument(path: string, content: string): Promise<{ document: DocumentRecord; path: string }> {
    return this.request<{ document: DocumentRecord; path: string }>('/api/documents/upload', {
      method: 'POST',
      body: { path, content }
    })
  }

  /**
   * 保存文档。
   *
   * 版本号对不上时服务端回 409，抛出的 ApiError 里带 conflict（当前版本号与最新内容）。
   */
  async saveDocument(
    id: string,
    content: string,
    baseVersion: number,
    connectionId?: string
  ): Promise<DocumentRecord> {
    const result = await this.request<SaveResponse>(`/api/documents/${id}`, {
      method: 'PUT',
      body: { content, baseVersion },
      // 连接 id 让服务端知道这次保存来自哪条 WS 连接，
      // 从而把回声标成 echo:true，客户端就不会把编辑器内容再重设一遍。
      headers: connectionId ? { 'x-client-id': connectionId } : {}
    })
    return result.document!
  }

  async deleteDocument(id: string): Promise<void> {
    await this.request(`/api/documents/${id}`, { method: 'DELETE' })
  }

  /** 回收站列表。只给摘要不给正文。 */
  async listTrash(): Promise<TrashEntry[]> {
    const result = await this.request<{ documents: TrashEntry[] }>('/api/documents/trash')
    return result.documents
  }

  /**
   * 从回收站恢复。
   *
   * 原路径上已经有活着的文档时服务端回 409，抛出的 ApiError 带 409。
   */
  async restoreDocument(id: string): Promise<DocumentRecord> {
    const result = await this.request<{ document: DocumentRecord }>(
      `/api/documents/${id}/restore`,
      { method: 'POST' }
    )
    return result.document
  }

  /** 彻底删除。不可逆。 */
  async purgeDocument(id: string): Promise<void> {
    await this.request(`/api/documents/${id}/permanent`, { method: 'DELETE' })
  }

  /** 批量恢复。路径撞车的不恢复，回在 conflicts 里。 */
  async restoreDocuments(ids: string[]): Promise<{
    restored: string[]
    conflicts: { id: string; path: string; reason: string }[]
  }> {
    return this.request('/api/documents/trash/restore', { method: 'POST', body: { ids } })
  }

  /** 批量彻底删除。只删回收站条目。 */
  async purgeDocuments(ids: string[]): Promise<{ purged: string[]; missing: string[] }> {
    return this.request('/api/documents/trash/purge', { method: 'POST', body: { ids } })
  }

  /** 清空回收站：彻底删除当前用户全部回收站条目。 */
  async purgeAllTrash(): Promise<{ ok: boolean; count: number }> {
    return this.request('/api/documents/trash/all', { method: 'DELETE' })
  }

  async renameDocument(id: string, path: string): Promise<DocumentRecord> {
    const result = await this.request<{ document: DocumentRecord }>(
      `/api/documents/${id}/rename`,
      { method: 'POST', body: { path } }
    )
    return result.document
  }

  async listRevisions(id: string): Promise<{ version: number; authorType: string; createdAt: string }[]> {
    const result = await this.request<{
      revisions: { version: number; authorType: string; createdAt: string }[]
    }>(`/api/documents/${id}/revisions`)
    return result.revisions
  }

  // ─── 知识库共享 ────────────────────────────────────────────────────────────

  /**
   * 读一篇文档，连带「是不是共享来的」一起拿。
   *
   * 共享来的文档只读：外壳拿到 shared 这一段，就把编辑器锁上。
   * 普通读（readDocument）还是只回内容，别处不用改。
   */
  async readDocumentInfo(id: string): Promise<{ document: DocumentRecord; shared?: SharedDocumentInfo }> {
    return this.request<{ document: DocumentRecord; shared?: SharedDocumentInfo }>(
      `/api/documents/${id}`
    )
  }

  /** 我加入的别人的知识库。 */
  async listJoinedKbs(): Promise<JoinedKbView[]> {
    const result = await this.request<{ kbs: JoinedKbView[] }>('/api/kb-members')
    return result.kbs
  }

  /** 凭分享码加入。已经加入过时服务端把同一条再返回一遍，不算错。 */
  async joinKb(code: string): Promise<JoinedKbView> {
    const result = await this.request<{ kb: JoinedKbView }>('/api/kb-members', {
      method: 'POST',
      body: { code }
    })
    return result.kb
  }

  /** 退出一个共享知识库。 */
  async leaveKb(shareId: string): Promise<void> {
    await this.request(`/api/kb-members/${shareId}`, { method: 'DELETE' })
  }

  /** 我发出去的、还没撤销的分享。 */
  async listKbShares(): Promise<KbShareView[]> {
    const result = await this.request<{ shares: KbShareView[] }>('/api/kb-shares')
    return result.shares
  }

  /** 某一份分享的成员名单。只有库主人拿得到。 */
  async listKbMembers(shareId: string): Promise<KbMemberView[]> {
    const result = await this.request<{ members: KbMemberView[] }>(`/api/kb-shares/${shareId}/members`)
    return result.members
  }

  /** 改某个成员的档位：read 只读，write 可编辑。 */
  async setKbMemberRole(shareId: string, memberId: string, role: 'read' | 'write'): Promise<void> {
    await this.request(`/api/kb-shares/${shareId}/members/${memberId}`, {
      method: 'PATCH',
      body: { role }
    })
  }

  /** 把某个成员请出去。 */
  async removeKbMember(shareId: string, memberId: string): Promise<void> {
    await this.request(`/api/kb-shares/${shareId}/members/${memberId}`, { method: 'DELETE' })
  }

  /** 撤销一份分享：作废链接，成员一起清掉。 */
  async revokeKbShare(shareId: string): Promise<void> {
    await this.request(`/api/kb-shares/${shareId}`, { method: 'DELETE' })
  }

  /** 给一篇自己的文档生成分享码。同一篇已有分享时服务端复用那一条。 */
  async createKbShare(documentId: string, role: KbRole = 'read'): Promise<KbShareView> {
    const result = await this.request<{ share: KbShareView }>('/api/kb-shares', {
      method: 'POST',
      body: { documentId, role }
    })
    return result.share
  }

  /** 改这份码的档位：之后凭它加入的人拿到什么权限。 */
  async setKbShareRole(shareId: string, role: KbRole): Promise<void> {
    await this.request(`/api/kb-shares/${shareId}`, {
      method: 'PATCH',
      body: { role }
    })
  }

  // ─── Agent 接口 ────────────────────────────────────────────────────────────

  /**
   * 取当前生效的 Agent 配置。
   *
   * 返回里**没有 apiKey**：密钥只进不出，编辑表单里那个字段因此是空的，
   * 留空表示不改已有密钥。
   */
  async getAgentConfig(): Promise<AgentConfigView> {
    const result = await this.request<{ config: AgentConfigView }>('/api/agent/config')
    return result.config
  }

  /** 保存 Agent 配置。 */
  async saveAgentConfig(request: SaveAgentConfigRequest): Promise<AgentConfigView> {
    const result = await this.request<{ ok: boolean; config: AgentConfigView }>('/api/agent/config', {
      method: 'PUT',
      body: request
    })
    return result.config
  }

  /** 删除自己的配置，回到服务端的全局兜底。 */
  async clearAgentConfig(): Promise<AgentConfigView> {
    const result = await this.request<{ ok: boolean; config: AgentConfigView }>('/api/agent/config', {
      method: 'DELETE'
    })
    return result.config
  }

  /**
   * 改写一段文字。
   *
   * **这一步不改文档**，只返回改写结果。由用户看过、确认了才写回去。
   */
  async rewriteText(text: string, instruction: string): Promise<string> {
    const result = await this.request<RewriteResponse>('/api/agent/rewrite', {
      method: 'POST',
      body: { text, instruction }
    })
    return result.text
  }

  // ─── 第三方 Agent 钥匙 ────────────────────────────────────────────────────

  /** 我发出去的全部钥匙（只有前缀，没有明文）。 */
  async listAgentTokens(): Promise<AgentTokenView[]> {
    const result = await this.request<{ tokens: AgentTokenView[] }>('/api/agent-tokens')
    return result.tokens
  }

  /**
   * 新建一把钥匙。
   *
   * 返回里的 `token` 是明文，服务端只存哈希，所以要立刻交给用户；
   * 之后再调 listAgentTokens 就看不到它了。
   */
  async createAgentToken(request: CreateAgentTokenRequest): Promise<{ token: string; view: AgentTokenView }> {
    return this.request<{ token: string; view: AgentTokenView }>('/api/agent-tokens', {
      method: 'POST',
      body: request
    })
  }

  /** 吊销一把钥匙。立即失效，不可撤销。 */
  async revokeAgentToken(id: string): Promise<void> {
    await this.request(`/api/agent-tokens/${id}`, { method: 'DELETE' })
  }
}
