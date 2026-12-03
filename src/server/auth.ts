// 鉴权：密码哈希、令牌签发与校验。
//
// 三条约定：
// 1. 密码用 argon2id。哈希参数交给 argon2 默认值（memoryCost 65536），
//    不自己调低——离线爆破的成本必须高。
// 2. access token 是 JWT，短时效（默认 15 分钟），服务端不查库就能验。
// 3. refresh token 是随机串，服务端只存它的 sha256。吊销 = 删一行。
//    JWT 不能当 refresh 用，因为 JWT 没法单独吊销。

import { createHash, randomBytes } from 'node:crypto'
import argon2 from 'argon2'
import jwt from 'jsonwebtoken'
import type { Db } from './db'
import { UNAUTHORIZED_STATUS } from '../shared/types'

export interface AuthUser {
  id: string
  email: string
  displayName: string
}

export interface TokenPair {
  accessToken: string
  refreshToken: string
  expiresIn: number
}

export interface JwtPayload {
  sub: string
  email: string
  displayName: string
}

const ISSUER = 'colamd-web'

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id })
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password)
  } catch {
    // 哈希串本身损坏时，argon2 会抛。视为不匹配，不要把 500 泄给调用方。
    return false
  }
}

/** refresh token 的存储形式：只存 sha256，不存原文。 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function signAccessToken(user: AuthUser, secret: string, ttlSeconds: number): string {
  const payload: JwtPayload = { sub: user.id, email: user.email, displayName: user.displayName }
  return jwt.sign(payload, secret, {
    expiresIn: ttlSeconds,
    issuer: ISSUER
  })
}

export function verifyAccessToken(token: string, secret: string): AuthUser | null {
  try {
    const decoded = jwt.verify(token, secret, { issuer: ISSUER }) as JwtPayload
    if (!decoded?.sub) return null
    return { id: decoded.sub, email: decoded.email, displayName: decoded.displayName }
  } catch {
    return null
  }
}

export function generateRefreshToken(): string {
  return randomBytes(48).toString('base64url')
}

/**
 * 用 refresh token 换一对新令牌。
 *
 * 命中后**轮换**：旧的立即删除。refresh token 泄漏了也只能被用一次。
 */
export async function rotateRefreshToken(
  db: Db,
  token: string,
  secret: string,
  accessTtl: number,
  refreshTtl: number
): Promise<{ user: AuthUser; tokens: TokenPair } | null> {
  const tokenHash = hashToken(token)
  const result = await db.query<{
    id: string
    user_id: string
    email: string
    display_name: string
  }>(
    `SELECT rt.id, rt.user_id, u.email, u.display_name
     FROM refresh_tokens rt
     JOIN users u ON u.id = rt.user_id
     WHERE rt.token_hash = $1 AND rt.expires_at > now()`,
    [tokenHash]
  )

  const row = result.rows[0]
  if (!row) return null

  // 轮换：先删旧的，再发新的。
  await db.query(`DELETE FROM refresh_tokens WHERE id = $1`, [row.id])

  const user: AuthUser = {
    id: row.user_id,
    email: row.email,
    displayName: row.display_name
  }
  const tokens = await issueTokens(db, user, secret, accessTtl, refreshTtl)
  return { user, tokens }
}

/**
 * 签发一对令牌，并把 refresh token 落库。
 *
 * 落库这一步不能省：refresh token 是「服务端记得、客户端拿着」的东西，
 * 服务端不记住它就吊销不了。
 */
export async function issueTokens(
  db: Db,
  user: AuthUser,
  secret: string,
  accessTtl: number,
  refreshTtl: number
): Promise<TokenPair> {
  const accessToken = signAccessToken(user, secret, accessTtl)
  const refreshToken = generateRefreshToken()
  await db.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3::int))`,
    [user.id, hashToken(refreshToken), refreshTtl]
  )
  return { accessToken, refreshToken, expiresIn: accessTtl }
}

/**
 * 校验 refresh token，返回它属于谁。
 *
 * 供「登出」用：拿到原文 token，删掉库里那一行，令牌立即失效。
 */
export async function revokeRefreshToken(db: Db, token: string): Promise<boolean> {
  const tokenHash = hashToken(token)
  const result = await db.query<{ id: string }>(
    `SELECT id FROM refresh_tokens WHERE token_hash = $1`,
    [tokenHash]
  )
  const row = result.rows[0]
  if (!row) return false
  await db.query(`DELETE FROM refresh_tokens WHERE id = $1`, [row.id])
  return true
}

/** 从 Authorization 头里取 Bearer token。 */
export function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : null
}

export { UNAUTHORIZED_STATUS }
