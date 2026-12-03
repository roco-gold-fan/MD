// 知识库共享。
//
// 这套产品里「知识库 = 一篇顶层文档」，所以共享直接挂在文档上，
// 没有单独的「库」实体要维护。第一版只做**只读**共享：
//
//   1. 库主人生成一串分享码（`myk_` 开头），发给同事；
//   2. 同事在自己的「添加知识库」页里粘贴这串码；
//   3. 服务端记一条成员关系，之后这位同事就能读这篇文档，但写不进去。
//
// 为什么不给写权限：两个人同时改一篇文档，冲突得有人收拾。
// 现在只有乐观锁把后来的那次保存打回去，没有一个「谁赢了」的界面，
// 放开写权限等于把冲突丢给用户自己猜。等协作界面做出来再说。
//
// 撤销：库主人撤销分享，成员关系一起删掉。已经打开着的那一页会在
// 下一次保存/刷新时打不开——这是有意的，撤销就得立刻生效。

import { randomBytes } from 'node:crypto'
import type { Db } from './db'
import type { JoinedKbView, KbMemberView, KbShareView } from '../shared/types'
import type { PublicShareView } from './public-share'

/** 分享码前缀。看见这一串就知道是明应开物的分享码，不是别的什么码。 */
const CODE_PREFIX = 'myk_'

/** 从用户粘贴的一整段话里把分享码抠出来。 */
export function normalizeShareCode(input: string): string {
  const text = input.trim()
  if (text.length === 0) return ''
  const found = text.match(/myk_[A-Za-z0-9_-]{4,}/)
  if (found) return found[0]
  // 没带前缀的裸码也认：去掉粘贴时带进来的标点和空白。
  return text.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
}

function newCode(): string {
  return `${CODE_PREFIX}${randomBytes(9).toString('base64url')}`
}

/** 加入的结果。失败时用 reason 区分「码不对」和「这是你自己的库」。 */
export type JoinOutcome =
  | { ok: true; kb: JoinedKbView }
  | { ok: false; reason: 'invalid' | 'own' }

interface ShareRow {
  id: string
  token: string
  document_id: string
  path: string
  title: string
  role: string
  member_count: number | string
  created_at: string
}

/** 成员能做什么：只能看，还是也能改。 */
export type KbMemberRole = 'read' | 'write'

interface JoinedRow {
  share_id: string
  document_id: string
  path: string
  title: string
  display_name: string
  role: string
  created_at: string
  version: number | string
  updated_at: string
}

function toRole(value: string): KbMemberRole {
  return value === 'write' ? 'write' : 'read'
}

function toKbView(row: JoinedRow): JoinedKbView {
  return {
    shareId: row.share_id,
    documentId: row.document_id,
    path: row.path,
    title: row.title,
    ownerName: row.display_name,
    role: toRole(row.role),
    joinedAt: row.created_at,
    version: Number(row.version),
    updatedAt: row.updated_at
  }
}

export class SharingService {
  constructor(private readonly db: Db) {}

  /**
   * 给一篇自己的文档生成分享码。
   *
   * 同一篇文档已经有未撤销的分享时直接复用那一串：一个人点两次「分享」，
   * 不该得到两串不同的码，否则他自己都记不清发出去的是哪一串。
   * 复用时档位也保持原样——这里不接受「顺手把它改掉」。
   * 文档不是自己的、或者已经删了，返回 null（路由据此回 404）。
   */
  async createShare(
    ownerId: string,
    documentId: string,
    role: KbMemberRole = 'read'
  ): Promise<KbShareView | null> {
    const doc = await this.db.query<{ id: string; path: string; title: string }>(
      `SELECT id, path, title FROM documents
       WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL`,
      [documentId, ownerId]
    )
    const target = doc.rows[0]
    if (!target) return null

    const existing = await this.db.query<ShareRow>(
      `SELECT s.id, s.token, s.document_id, d.path, d.title, s.role, s.created_at,
              (SELECT count(*) FROM kb_members m WHERE m.share_id = s.id) AS member_count
       FROM kb_shares s
       JOIN documents d ON d.id = s.document_id
       WHERE s.document_id = $1 AND s.owner_id = $2 AND s.revoked_at IS NULL
       ORDER BY s.created_at DESC
       LIMIT 1`,
      [documentId, ownerId]
    )
    const hit = existing.rows[0]
    if (hit) {
      return {
        id: hit.id,
        code: hit.token,
        documentId: hit.document_id,
        path: hit.path,
        title: hit.title,
        memberCount: Number(hit.member_count),
        role: toRole(hit.role),
        createdAt: hit.created_at
      }
    }

    const inserted = await this.db.query<ShareRow>(
      `WITH s AS (
         INSERT INTO kb_shares (document_id, owner_id, token, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, token, document_id, role, created_at
       )
       SELECT s.id, s.token, s.document_id, $5::text AS path, $6::text AS title,
              s.role, 0 AS member_count, s.created_at
       FROM s`,
      [documentId, ownerId, newCode(), role, target.path, target.title]
    )
    const row = inserted.rows[0]
    return {
      id: row.id,
      code: row.token,
      documentId: row.document_id,
      path: row.path,
      title: row.title,
      memberCount: 0,
      role: toRole(row.role),
      createdAt: row.created_at
    }
  }

  /** 我发出去、还没撤销的分享。 */
  async listShares(ownerId: string): Promise<KbShareView[]> {
    const result = await this.db.query<ShareRow>(
      `SELECT s.id, s.token, s.document_id, d.path, d.title, s.role, s.created_at,
              (SELECT count(*) FROM kb_members m WHERE m.share_id = s.id) AS member_count
       FROM kb_shares s
       JOIN documents d ON d.id = s.document_id
       WHERE s.owner_id = $1 AND s.revoked_at IS NULL AND d.deleted_at IS NULL
       ORDER BY s.created_at DESC`,
      [ownerId]
    )
    return result.rows.map((row) => ({
      id: row.id,
      code: row.token,
      documentId: row.document_id,
      path: row.path,
      title: row.title,
      memberCount: Number(row.member_count),
      role: toRole(row.role),
      createdAt: row.created_at
    }))
  }

  /** 撤销一份分享：写 revoked_at，并清掉已经加入的成员。 */
  async revokeShare(ownerId: string, shareId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE kb_shares SET revoked_at = now()
       WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL`,
      [shareId, ownerId]
    )
    if (result.rowCount === 0) return false
    await this.db.query(`DELETE FROM kb_members WHERE share_id = $1`, [shareId])
    return true
  }

  /**
   * 改这串码的档位：之后凭它加入的人拿到什么权限。
   *
   * 只影响后来的加入者。已经在名单里的人各有各的档位，
   * 要改他们在成员名单里一个一个改——不然「把码降回只读」会顺手把
   * 之前特意开给某个人的编辑权也收掉。
   */
  async setShareRole(ownerId: string, shareId: string, role: KbMemberRole): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE kb_shares SET role = $3
       WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL`,
      [shareId, ownerId, role]
    )
    return result.rowCount > 0
  }

  /**
   * 凭分享码加入。返回的 kb 直接给前端列表用。
   *
   * 幂等：同一串码加两次，第二次只是把已有那条再返回一遍，不报错——
   * 用户连点两下按钮不该看见红色提示。
   */
  async join(userId: string, rawCode: string): Promise<JoinOutcome> {
    const code = normalizeShareCode(rawCode)
    if (code.length === 0) return { ok: false, reason: 'invalid' }

    const share = await this.db.query<{
      id: string
      owner_id: string
      document_id: string
      path: string
      title: string
      display_name: string
      role: string
      version: number | string
      updated_at: string
      revoked_at: string | null
      deleted_at: string | null
    }>(
      `SELECT s.id, s.owner_id, s.document_id, s.role, s.revoked_at,
              d.path, d.title, d.version, d.updated_at, d.deleted_at,
              u.display_name
       FROM kb_shares s
       JOIN documents d ON d.id = s.document_id
       JOIN users u ON u.id = s.owner_id
       WHERE s.token = $1
       LIMIT 1`,
      [code]
    )
    const hit = share.rows[0]
    if (!hit || hit.revoked_at || hit.deleted_at) return { ok: false, reason: 'invalid' }
    if (hit.owner_id === userId) return { ok: false, reason: 'own' }

    // 新成员拿的是这串码现在的档位；已经加过的人保持自己那一档
    // （ON CONFLICT DO NOTHING），库主人后来单独给他开的权限不会被覆盖。
    await this.db.query(
      `INSERT INTO kb_members (share_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (share_id, user_id) DO NOTHING`,
      [hit.id, userId, toRole(hit.role)]
    )

    const joined = await this.db.query<JoinedRow>(
      `SELECT m.share_id, s.document_id, d.path, d.title, u.display_name, m.role,
              m.created_at, d.version, d.updated_at
       FROM kb_members m
       JOIN kb_shares s ON s.id = m.share_id
       JOIN documents d ON d.id = s.document_id
       JOIN users u ON u.id = s.owner_id
       WHERE m.share_id = $1 AND m.user_id = $2`,
      [hit.id, userId]
    )
    return { ok: true, kb: toKbView(joined.rows[0]) }
  }

  /**
   * 公开只读：凭链接就能读到的内容。
   *
   * 这一条**不查用户**，也不建成员关系——它就是给没登录的人看的。
   * 所以只返回正文和三个元信息，绝不带任何属于库主人账号的东西
   * （邮箱、成员名单、其他文档的路径）。分享被撤销、文档被删，立刻返回 null。
   */
  async publicRead(rawCode: string): Promise<PublicShareView | null> {
    const code = normalizeShareCode(rawCode)
    if (code.length === 0) return null
    const result = await this.db.query<{
      token: string
      title: string
      path: string
      content: string
      updated_at: string
      display_name: string
    }>(
      `SELECT s.token, d.title, d.path, d.content, d.updated_at, u.display_name
       FROM kb_shares s
       JOIN documents d ON d.id = s.document_id
       JOIN users u ON u.id = s.owner_id
       WHERE s.token = $1 AND s.revoked_at IS NULL AND d.deleted_at IS NULL
       LIMIT 1`,
      [code]
    )
    const row = result.rows[0]
    if (!row) return null
    return {
      code: row.token,
      title: row.title,
      path: row.path,
      ownerName: row.display_name,
      updatedAt: row.updated_at,
      content: row.content
    }
  }

  /**
   * 只取标题：把一条分享网址换个名字显示时用。
   *
   * 不碰正文。这个接口唯一的用途就是「这条链接叫什么」，
   * 多返回一个字都是白白多一份暴露。
   */
  async publicMeta(rawCode: string): Promise<{ title: string; path: string } | null> {
    const code = normalizeShareCode(rawCode)
    if (code.length === 0) return null
    const result = await this.db.query<{ title: string; path: string }>(
      `SELECT d.title, d.path
       FROM kb_shares s
       JOIN documents d ON d.id = s.document_id
       WHERE s.token = $1 AND s.revoked_at IS NULL AND d.deleted_at IS NULL
       LIMIT 1`,
      [code]
    )
    return result.rows[0] ?? null
  }

  /** 我加入的别人的知识库。撤销过、或原文档删了的，不列出。 */
  async listJoined(userId: string): Promise<JoinedKbView[]> {
    const result = await this.db.query<JoinedRow>(
      `SELECT m.share_id, s.document_id, d.path, d.title, u.display_name, m.role,
              m.created_at, d.version, d.updated_at
       FROM kb_members m
       JOIN kb_shares s ON s.id = m.share_id
       JOIN documents d ON d.id = s.document_id
       JOIN users u ON u.id = s.owner_id
       WHERE m.user_id = $1 AND s.revoked_at IS NULL AND d.deleted_at IS NULL
       ORDER BY m.created_at DESC`,
      [userId]
    )
    return result.rows.map(toKbView)
  }

  /** 退出一个共享知识库。 */
  async leave(userId: string, shareId: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM kb_members WHERE user_id = $1 AND share_id = $2`,
      [userId, shareId]
    )
    return result.rowCount > 0
  }

  /**
   * 这个用户对这份文档有没有共享访问权限，以及是什么档位。
   *
   * 路由里只在「按 owner 读不到」之后才问这一句，所以它只负责回答
   * 「是不是共享给我的」；是不是存在、有没有删，由随后的读取去判断。
   */
  async readAccess(
    userId: string,
    documentId: string
  ): Promise<{ shareId: string; ownerId: string; ownerName: string; role: KbMemberRole } | null> {
    const result = await this.db.query<{
      share_id: string
      owner_id: string
      display_name: string
      role: string
    }>(
      `SELECT s.id AS share_id, s.owner_id, u.display_name, m.role
       FROM kb_members m
       JOIN kb_shares s ON s.id = m.share_id
       JOIN users u ON u.id = s.owner_id
       WHERE m.user_id = $1 AND s.document_id = $2 AND s.revoked_at IS NULL
       LIMIT 1`,
      [userId, documentId]
    )
    const row = result.rows[0]
    if (!row) return null
    return {
      shareId: row.share_id,
      ownerId: row.owner_id,
      ownerName: row.display_name,
      role: toRole(row.role)
    }
  }

  /** 我自己发出去的那份分享的成员名单。不是自己的分享返回 null。 */
  async listMembers(ownerId: string, shareId: string): Promise<KbMemberView[] | null> {
    const share = await this.db.query(
      `SELECT id FROM kb_shares WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL`,
      [shareId, ownerId]
    )
    // 注意：PGlite 对 SELECT 也会给 affectedRows=0，db 层用 `??` 兜不住，
    // 拿 rowCount 判断「查没查到」会误判成没有。这里按 rows 判断。
    if (share.rows.length === 0) return null

    const result = await this.db.query<{
      id: string
      display_name: string
      email: string
      role: string
      created_at: string
    }>(
      `SELECT m.id, u.display_name, u.email, m.role, m.created_at
       FROM kb_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.share_id = $1
       ORDER BY m.created_at ASC`,
      [shareId]
    )
    return result.rows.map((row) => ({
      id: row.id,
      name: row.display_name,
      email: row.email,
      role: toRole(row.role),
      joinedAt: row.created_at
    }))
  }

  /** 改某个成员的档位。只能改自己分享里的成员。 */
  async setMemberRole(
    ownerId: string,
    shareId: string,
    memberId: string,
    role: KbMemberRole
  ): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE kb_members m SET role = $3
       FROM kb_shares s
       WHERE m.id = $1 AND m.share_id = $2 AND s.id = m.share_id
         AND s.owner_id = $4 AND s.revoked_at IS NULL`,
      [memberId, shareId, role, ownerId]
    )
    return result.rowCount > 0
  }

  /** 把某个成员请出去。对方下次刷新就看不到了。 */
  async removeMember(ownerId: string, shareId: string, memberId: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM kb_members m
       USING kb_shares s
       WHERE m.id = $1 AND m.share_id = $2 AND s.id = m.share_id AND s.owner_id = $3`,
      [memberId, shareId, ownerId]
    )
    return result.rowCount > 0
  }
}
