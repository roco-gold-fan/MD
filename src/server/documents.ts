﻿﻿﻿﻿﻿﻿﻿// 文档服务层：所有对 documents 表的读写都在这里。
//
// 三条纪律：
// 1. **content 一个字节都不改**。用户写什么就存什么，不解析 Markdown、
//    不重排、不归一化行尾以外的东西（理由见 docs/web-server-migration-plan.md 2.3）。
// 2. **每条 SQL 都带 owner 隔离**。不靠调用方传 owner_id 来做隔离，
//    而是从令牌里解出的 user id 直接进 WHERE 条件。
// 3. **版本号用乐观锁**。客户端提交时带上读到的 version，
//    服务端只在 version 没变时才写入，否则回 409 + 最新内容。
//
// 只有一个 scope：owner —— 用户直接访问自己的文档，SQL 里 WHERE owner_id = $userId。
// 跨用户共享（旧版分享链接）已于 2026-11-18 移除。

import type { Db } from './db'
import type { DocumentRecord, TrashEntry } from '../shared/types'
import { isSupportedPath as isSupportedPathShared } from '../shared/types'

/** 文档操作的访问范围。只支持 owner——跨用户共享已移除。 */
export type AccessScope = { kind: 'owner'; userId: string }

/**
 * 构造 scope 对应的 SQL WHERE 片段 + 参数。
 *
 * 返回的 SQL 片段以 'WHERE' 开头（不是 'AND'），参数顺序按片段里 $1 $2 $3 来。
 * 调用方根据 scope.kind 来决定用哪个片段，不能混用。
 */
function scopeWhere(scope: AccessScope): { sql: string; params: unknown[] } {
  return { sql: 'WHERE owner_id = $1', params: [scope.userId] }
}

/** 数据库里的一行。字段名用 snake_case，映射成 camelCase 后再往外给。 */
interface DocumentRow {
  id: string
  path: string
  title: string
  content: string
  line_ending: string
  version: number
  created_at: Date | string
  updated_at: Date | string
}

function toIso(value: Date | string): string {
  if (value instanceof Date) return value.toISOString()
  return new Date(value).toISOString()
}

function toRecord(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    path: row.path,
    title: row.title,
    content: row.content,
    lineEnding: row.line_ending,
    version: Number(row.version),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at)
  }
}

/**
 * 规范化虚拟路径。
 *
 * 路径是用户可见的字符串，会被拼进 URL，所以要挡住 `..` 穿越和绝对路径。
 * 目录分隔符统一用 `/`（与桌面端的 Windows 路径不同，这是有意的：
 * 服务端不依赖任何本机文件系统）。
 */
export function normalizePath(input: string): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim().replace(/\\/g, '/')
  if (!trimmed) return null
  if (trimmed.startsWith('/')) return null
  const segments = trimmed.split('/').filter((s) => s.length > 0)
  if (segments.length === 0) return null
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return null
    // 路径里的控制字符和冒号会让 URL 变形，直接拒掉。
    if (/[\u0000-\u001f:<>|?*"]/.test(segment)) return null
  }
  const path = segments.join('/')
  if (path.length > 512) return null
  return path
}

/** 路径的父目录。根目录（没有 /）返回 ''。 */
export function parentOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? '' : path.slice(0, index)
}

/** 路径的最后一段。 */
export function baseName(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

/** 文档标题：文件名去掉扩展名，与桌面端的标签页标题一致。 */
export function titleOf(path: string): string {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

/** 是否是允许的文件名（支持 markdown 与若干纯文本格式）。 */
export function isSupportedPath(path: string): boolean {
  return isSupportedPathShared(path)
}

/**
 * 撞名时换个新路径：`报告.md` → `报告 (2).md`。
 *
 * 上传用：用户从电脑上拿文件进来，跟已有的撞名时不能覆盖——
 * 覆盖等于把用户的东西弄没了。改成新名字，两份都留着。
 */
export function uniquePath(path: string, counter: number): string {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  const dir = parentOf(path)
  const next = `${stem} (${counter})${ext}`
  return dir ? `${dir}/${next}` : next
}

/**
 * 探测行尾符。
 *
 * 服务端不改用户的字节，所以行尾要单独存一个字段，
 * 需要原样还原的时候按它拼回去。
 */
export function detectLineEnding(content: string): string {
  const index = content.indexOf('\n')
  if (index === -1) return '\n'
  return content[index - 1] === '\r' ? '\r\n' : '\n'
}

export interface SaveOutcome {
  ok: boolean
  document?: DocumentRecord
  conflict?: { baseVersion: number; currentVersion: number; content: string }
}

export interface RevisionSummary {
  version: number
  authorType: string
  createdAt: string
}

export class DocumentService {
  constructor(private readonly db: Db) {}

  /**
   * 列出用户的所有文档（id + 路径 + 标题，不含内容）。
   *
   * 客户端要按路径找文档时需要 id：列表只给路径，
   * 只给路径的话前端得先猜 id 再读一遍。
   *
   */
  async listAll(scope: AccessScope): Promise<{ id: string; path: string; title: string }[]> {
    const sw = scopeWhere(scope)
    const sql = `SELECT id, path, title FROM documents ${sw.sql} AND deleted_at IS NULL ORDER BY path`
    const result = await this.db.query<{ id: string; path: string; title: string }>(sql, sw.params)
    return result.rows.map((row) => ({ id: row.id, path: row.path, title: row.title }))
  }

  /**
   * 按路径读文档。
   *
   * 文件面板点开一个文件时走这里：面板手里只有路径，
   * 而保存要的是 id，中间这一步省不掉，就让它在服务端做。
   */
  async readByPath(scope: AccessScope, path: string): Promise<DocumentRecord | null> {
    const sw = scopeWhere(scope)
    const sql = `SELECT id, path, title, content, line_ending, version, created_at, updated_at
       FROM documents ${sw.sql} AND path = $${sw.params.length + 1} AND deleted_at IS NULL`
    const result = await this.db.query<DocumentRow>(sql, [...sw.params, path])
    const row = result.rows[0]
    return row ? toRecord(row) : null
  }

  /** 按 id 读文档。不属于当前用户的文档返回 null（不是 403，403 会泄露「存在」）。 */
  async read(scope: AccessScope, id: string): Promise<DocumentRecord | null> {
    const sw = scopeWhere(scope)
    const sql = `SELECT id, path, title, content, line_ending, version, created_at, updated_at
       FROM documents ${sw.sql} AND id = $${sw.params.length + 1} AND deleted_at IS NULL`
    const result = await this.db.query<DocumentRow>(sql, [...sw.params, id])
    const row = result.rows[0]
    return row ? toRecord(row) : null
  }

  /**
   * 新建文档。
   *
   * 同名文档已存在（且没删）时报错——`documents_owner_path_live` 那条
   * 部分唯一索引会兜住并发的两个请求。
   */
  async create(scope: AccessScope, path: string, content: string): Promise<DocumentRecord | null> {
    const lineEnding = detectLineEnding(content)
    const ownerId = scope.userId
    const result = await this.db.query<DocumentRow>(
      `INSERT INTO documents (owner_id, path, title, content, line_ending)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, path, title, content, line_ending, version, created_at, updated_at`,
      [ownerId, path, titleOf(path), content, lineEnding]
    )
    const record = toRecord(result.rows[0])
    await this.writeRevision(record.id, record.version, content, 'user')
    return record
  }

  /**
   * 保存文档（乐观锁）。
   *
   * baseVersion 与当前 version 一致才写入，并且写入和版本递增必须在
   * 同一个事务里——否则两个并发保存会同时通过检查。
   */
  async save(
    scope: AccessScope,
    id: string,
    content: string,
    baseVersion: number
  ): Promise<SaveOutcome> {
    return this.db.transaction(async (tx) => {
      const updated = await tx.query<DocumentRow>(
        `UPDATE documents
         SET content = $1, version = version + 1, updated_at = now()
         WHERE id = $2 AND owner_id = $3 AND version = $4 AND deleted_at IS NULL
         RETURNING id, path, title, content, line_ending, version, created_at, updated_at`,
        [content, id, scope.userId, baseVersion]
      )

      const row = updated.rows[0]
      if (!row) {
        const current = await tx.query<DocumentRow>(
          `SELECT id, path, title, content, line_ending, version, created_at, updated_at
           FROM documents WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL`,
          [id, scope.userId]
        )
        const currentRow = current.rows[0]
        if (!currentRow) return { ok: false }
        return {
          ok: false,
          conflict: {
            baseVersion,
            currentVersion: Number(currentRow.version),
            content: currentRow.content
          }
        }
      }

      const record = toRecord(row)
      await tx.query(
        `INSERT INTO document_revisions (document_id, version, content, author_type)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (document_id, version) DO NOTHING`,
        [record.id, record.version, content, 'user']
      )
      return { ok: true, document: record }
    })
  }

  /** 软删除。文档行留着，恢复时路径不会撞车。 */
  async remove(scope: AccessScope, id: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE documents SET deleted_at = now()
       WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL`,
      [id, scope.userId]
    )
    return result.rowCount > 0
  }

  /**
   * 列出回收站里的文档。
   *
   * 只给摘要不给正文：回收站是个列表，不是编辑器。
   * `deleted_at` 用来算「几天前删的」。
   */
  async listTrash(scope: AccessScope): Promise<TrashEntry[]> {
    const result = await this.db.query<{
      id: string
      path: string
      title: string
      deleted_at: Date | string
    }>(
      `SELECT id, path, title, deleted_at FROM documents
       WHERE owner_id = $1 AND deleted_at IS NOT NULL
       ORDER BY deleted_at DESC`,
      [scope.userId]
    )
    return result.rows.map((row) => ({
      id: row.id,
      path: row.path,
      title: row.title,
      deletedAt: toIso(row.deleted_at)
    }))
  }

  /**
   * 读回收站里的文档（已软删除的）。
   *
   * 跟 `read` 的区别就是 deleted_at 的条件反过来。
   */
  async readTrashed(scope: AccessScope, id: string): Promise<TrashEntry | null> {
    const result = await this.db.query<{
      id: string
      path: string
      title: string
      deleted_at: Date | string
    }>(
      `SELECT id, path, title, deleted_at FROM documents
       WHERE id = $1 AND owner_id = $2 AND deleted_at IS NOT NULL`,
      [id, scope.userId]
    )
    const row = result.rows[0]
    if (!row) return null
    return {
      id: row.id,
      path: row.path,
      title: row.title,
      deletedAt: toIso(row.deleted_at)
    }
  }

  /**
   * 从回收站恢复。
   *
   * 路径冲突（同一个路径上已经有活着的文档）时返回 null，
   * 由调用方决定怎么提示用户——不能悄悄换个路径恢复，
   * 那样用户会以为恢复的是原来那份。
   */
  async restore(scope: AccessScope, id: string): Promise<DocumentRecord | null> {
    const result = await this.db.query<DocumentRow>(
      `UPDATE documents SET deleted_at = NULL, updated_at = now()
       WHERE id = $1 AND owner_id = $2 AND deleted_at IS NOT NULL
       RETURNING id, path, title, content, line_ending, version, created_at, updated_at`,
      [id, scope.userId]
    )
    const row = result.rows[0]
    return row ? toRecord(row) : null
  }

  /**
   * 彻底删除：这一行真的没了。
   *
   * 跟软删除不同，这个不可逆，所以前端要二次确认。
   * 版本历史靠外键级联一起清掉。
   */
  async purge(scope: AccessScope, id: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM documents WHERE id = $1 AND owner_id = $2 AND deleted_at IS NOT NULL`,
      [id, scope.userId]
    )
    return result.rowCount > 0
  }

  /**
   * 批量恢复回收站里的文档。
   *
   * 逐个按「路径上已有活着的文档就算冲突」过滤：返回值分两类——
   * `restored` 是真恢复回来的，`conflicts` 是路径撞车没动的（带原因）。
   * 不悄悄换路径恢复，避免用户以为恢复的是原来那份。
   */
  async restoreMany(
    scope: AccessScope,
    ids: string[]
  ): Promise<{ restored: string[]; conflicts: { id: string; path: string; reason: string }[] }> {
    const restored: string[] = []
    const conflicts: { id: string; path: string; reason: string }[] = []
    for (const id of ids) {
      const current = await this.readTrashed(scope, id)
      if (!current) continue
      const existing = await this.readByPath(scope, current.path)
      if (existing && existing.id !== id) {
        conflicts.push({ id, path: current.path, reason: '同一路径已有文档' })
        continue
      }
      const doc = await this.restore(scope, id)
      if (doc) restored.push(id)
    }
    return { restored, conflicts }
  }

  /** 批量彻底删除回收站里的文档。只删回收站条目，活着的文档不碰。 */
  async purgeMany(scope: AccessScope, ids: string[]): Promise<{ purged: string[]; missing: string[] }> {
    const purged: string[] = []
    const missing: string[] = []
    for (const id of ids) {
      const ok = await this.purge(scope, id)
      if (ok) purged.push(id)
      else missing.push(id)
    }
    return { purged, missing }
  }

  /** 清空回收站：把当前用户所有已软删除的文档彻底删除。 */
  async purgeAll(scope: AccessScope): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM documents WHERE owner_id = $1 AND deleted_at IS NOT NULL`,
      [scope.userId]
    )
    return result.rowCount ?? 0
  }

  /** 重命名：改路径，版本号不动（内容没变）。 */
  async rename(scope: AccessScope, id: string, nextPath: string): Promise<DocumentRecord | null> {
    const result = await this.db.query<DocumentRow>(
      `UPDATE documents SET path = $1, title = $2, updated_at = now()
       WHERE id = $3 AND owner_id = $4 AND deleted_at IS NULL
       RETURNING id, path, title, content, line_ending, version, created_at, updated_at`,
      [nextPath, titleOf(nextPath), id, scope.userId]
    )
    const row = result.rows[0]
    return row ? toRecord(row) : null
  }

  /** 版本历史摘要。 */
  async listRevisions(scope: AccessScope, id: string): Promise<RevisionSummary[]> {
    const rows = await this.db.query<{ version: number; author_type: string; created_at: Date | string }>(
      `SELECT r.version, r.author_type, r.created_at
       FROM document_revisions r
       JOIN documents d ON d.id = r.document_id
       WHERE r.document_id = $1 AND d.owner_id = $2
       ORDER BY r.version DESC`,
      [id, scope.userId]
    )
    return rows.rows.map((row) => ({
      version: Number(row.version),
      authorType: row.author_type,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString()
    }))
  }

  /** 记一条修订。新建文档时也走这里，历史从第一版开始就是全的。 */
  private async writeRevision(
    documentId: string,
    version: number,
    content: string,
    authorType: string
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO document_revisions (document_id, version, content, author_type)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (document_id, version) DO NOTHING`,
      [documentId, version, content, authorType]
    )
  }
}
