// 第三方 Agent 的钥匙。
//
// 一把钥匙 = 一行记录，对应一台设备或一个客户端（「笔记本-Claude」「台式-Cursor」）。
// 明文只在创建那一刻返回一次，库里只存 sha256——跟 refresh token 同一套取舍：
// 数据库被读也换不出可用钥匙。
//
// 吊销是写 revoked_at 而不是删行：删除会丢失「这把钥匙曾经存在过」这条审计信息。

import { randomBytes } from 'node:crypto'
import type { Db } from './db'
import { hashToken } from './auth'

/** 一把钥匙能做的事。少一个能力就少一类误伤。 */
export const AGENT_SCOPES = ['docs:read', 'docs:write', 'docs:delete'] as const
export type AgentScope = (typeof AGENT_SCOPES)[number]

export interface AgentTokenView {
  id: string
  name: string
  prefix: string
  scopes: AgentScope[]
  allowPaths: string[]
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
  expiresAt: string | null
}

export interface AgentIdentity {
  tokenId: string
  userId: string
  scopes: AgentScope[]
  allowPaths: string[]
}

interface TokenRow {
  id: string
  name: string
  prefix: string
  scopes: string
  allow_paths: string
  created_at: string | Date
  last_used_at: string | Date | null
  revoked_at: string | Date | null
  expires_at: string | Date | null
}

function iso(value: string | Date | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function parseList(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function normalizeScopes(input?: string[]): AgentScope[] {
  const requested = input ?? ['docs:read', 'docs:write']
  const valid = requested.filter((item): item is AgentScope => (AGENT_SCOPES as readonly string[]).includes(item))
  // 一把钥匙至少得能读，否则它什么都做不了。
  return valid.includes('docs:read') ? valid : ['docs:read', ...valid]
}

function toView(row: TokenRow): AgentTokenView {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: normalizeScopes(parseList(row.scopes)),
    allowPaths: parseList(row.allow_paths),
    createdAt: iso(row.created_at) ?? '',
    lastUsedAt: iso(row.last_used_at),
    revokedAt: iso(row.revoked_at),
    expiresAt: iso(row.expires_at)
  }
}

export class AgentTokenService {
  constructor(private readonly db: Db) {}

  /**
   * 发一把新钥匙。
   *
   * 形如 `colamd_` + 64 位十六进制，足够长到无法猜；前缀留给列表页辨认。
   * 明文只在这个返回值里存在，调用方必须立刻交给用户，之后取不回来。
   */
  async create(
    userId: string,
    input: { name: string; scopes?: string[]; allowPaths?: string[]; expiresInDays?: number }
  ): Promise<{ token: string; view: AgentTokenView }> {
    const token = `colamd_${randomBytes(32).toString('hex')}`
    const prefix = token.slice(0, 15)
    const scopes = normalizeScopes(input.scopes)
    const allowPaths = (input.allowPaths ?? []).map((path) => path.trim()).filter((path) => path.length > 0)
    const expiresAt =
      typeof input.expiresInDays === 'number' && input.expiresInDays > 0
        ? new Date(Date.now() + input.expiresInDays * 86400_000).toISOString()
        : null

    const result = await this.db.query<TokenRow>(
      `INSERT INTO agent_tokens (user_id, name, prefix, token_hash, scopes, allow_paths, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, prefix, scopes, allow_paths, created_at, last_used_at, revoked_at, expires_at`,
      [userId, input.name, prefix, hashToken(token), JSON.stringify(scopes), JSON.stringify(allowPaths), expiresAt]
    )
    return { token, view: toView(result.rows[0]) }
  }

  /**
   * 列出自己的钥匙（不含明文，只给前缀）。
   *
   * 已吊销的记录不返回：库里仍保留 revoked_at 做审计，但列表接口只给有效钥匙。
   */
  async list(userId: string): Promise<AgentTokenView[]> {
    const result = await this.db.query<TokenRow>(
      `SELECT id, name, prefix, scopes, allow_paths, created_at, last_used_at, revoked_at, expires_at
         FROM agent_tokens
        WHERE user_id = $1 AND revoked_at IS NULL
        ORDER BY created_at DESC`,
      [userId]
    )
    return result.rows.map(toView)
  }

  /** 吊销一把。已经吊销过的不再重复写，返回 false 让调用方报 404。 */
  async revoke(userId: string, id: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE agent_tokens SET revoked_at = now()
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [id, userId]
    )
    return result.rowCount > 0
  }

  /**
   * 校验一把明文钥匙。
   *
   * 只读一次库：hash 命中、未吊销、未过期，就更新 last_used_at 并返回身份。
   * 任何一项不满足都返回 null——调用方统一报 401，不告诉对方是哪一项不过。
   */
  async verify(token: string): Promise<AgentIdentity | null> {
    const result = await this.db.query<TokenRow>(
      `SELECT id, user_id AS owner, name, prefix, scopes, allow_paths, created_at, last_used_at, revoked_at, expires_at
         FROM agent_tokens WHERE token_hash = $1`,
      [hashToken(token)]
    )
    const row = result.rows[0] as (TokenRow & { owner?: string }) | undefined
    if (!row) return null
    if (row.revoked_at) return null
    if (row.expires_at && new Date(iso(row.expires_at) ?? 0).getTime() < Date.now()) return null

    await this.db.query(`UPDATE agent_tokens SET last_used_at = now() WHERE id = $1`, [row.id])

    return {
      tokenId: row.id,
      userId: row.owner ?? '',
      scopes: normalizeScopes(parseList(row.scopes)),
      allowPaths: parseList(row.allow_paths)
    }
  }
}
