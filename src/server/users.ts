// 用户服务：注册、登录、查用户。
//
// 邮箱是登录名，大小写不敏感：注册时统一转小写存，
// 否则 `A@x.com` 和 `a@x.com` 会是两个账号，而用户以为是同一个。

import type { Db } from './db'
import { hashPassword, verifyPassword } from './auth'
import type { AuthUser } from './auth'

interface UserRow {
  id: string
  email: string
  password_hash: string
  display_name: string
}

export type AuthResult =
  | { ok: true; user: AuthUser }
  | { ok: false; reason: 'email-taken' | 'bad-credentials' | 'bad-email' | 'bad-password' }

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/** 邮箱格式校验。刻意宽松：只要有 @、有域名、没空格就放过。 */
export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)
}

/** 密码长度下限。再短的话离线爆破基本无门槛。 */
const MIN_PASSWORD_LENGTH = 8

/** 昵称长度上限。只做展示用，太长会把侧栏和头像挤坏。 */
export const MAX_DISPLAY_NAME = 30

export class UserService {
  constructor(private readonly db: Db) {}

  async register(
    email: string,
    password: string,
    displayName: string
  ): Promise<AuthResult> {
    const normalized = normalizeEmail(email)
    if (!isValidEmail(normalized)) return { ok: false, reason: 'bad-email' }
    if (password.length < MIN_PASSWORD_LENGTH) return { ok: false, reason: 'bad-password' }

    const passwordHash = await hashPassword(password)
    try {
      const result = await this.db.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, display_name)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [normalized, passwordHash, displayName.trim() || normalized.split('@')[0]]
      )
      return {
        ok: true,
        user: {
          id: result.rows[0].id,
          email: normalized,
          displayName: displayName.trim() || normalized.split('@')[0]
        }
      }
    } catch (error) {
      // 唯一索引撞了 = 邮箱已被注册。
      if (isUniqueViolation(error)) return { ok: false, reason: 'email-taken' }
      throw error
    }
  }

  async login(email: string, password: string): Promise<AuthResult> {
    const normalized = normalizeEmail(email)
    const result = await this.db.query<UserRow>(
      `SELECT id, email, password_hash, display_name FROM users WHERE email = $1`,
      [normalized]
    )
    const row = result.rows[0]
    if (!row) {
      // 邮箱不存在时也要走一次哈希验证，否则响应时间会泄露「这个邮箱没注册」。
      await verifyPassword(DUMMY_HASH, password)
      return { ok: false, reason: 'bad-credentials' }
    }
    const matches = await verifyPassword(row.password_hash, password)
    if (!matches) return { ok: false, reason: 'bad-credentials' }
    return {
      ok: true,
      user: { id: row.id, email: row.email, displayName: row.display_name }
    }
  }

  async findById(id: string): Promise<AuthUser | null> {
    const result = await this.db.query<UserRow>(
      `SELECT id, email, password_hash, display_name FROM users WHERE id = $1`,
      [id]
    )
    const row = result.rows[0]
    if (!row) return null
    return { id: row.id, email: row.email, displayName: row.display_name }
  }

  /**
   * 修改当前用户昵称。
   *
   * 空串不接受（回退用邮箱前缀，而不是把名字抹成空白）；超长截断由路由层
   * 先挡一道，这里再 trim 一次。用户不存在返回 null，路由回 401。
   */
  async updateDisplayName(id: string, displayName: string): Promise<AuthUser | null> {
    const name = displayName.trim().slice(0, MAX_DISPLAY_NAME)
    if (!name) return null
    const result = await this.db.query<UserRow>(
      `UPDATE users SET display_name = $2 WHERE id = $1
       RETURNING id, email, password_hash, display_name`,
      [id, name]
    )
    const row = result.rows[0]
    if (!row) return null
    return { id: row.id, email: row.email, displayName: row.display_name }
  }
}

/** 一个真实的哈希常量，用来在「用户不存在」时消耗同样的时间。 */
const DUMMY_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$6Ovf/touqzIW5AbwcHh6IA$c29yN+sSz6Si5elG6FKloGniEKQixe740aqOtnAIG4I'

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  )
}
