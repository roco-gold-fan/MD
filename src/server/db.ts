// 数据库连接与建表。
//
// 用 PGlite（Postgres 的 WASM 版）做默认后端：它把 Postgres 跑在进程里，
// 不需要装数据库、不需要配连接串，`npm run server:dev` 就能跑起来。
// 部署到云服务器时把 DATABASE_URL 指到真正的 PostgreSQL，同一套 SQL 照样能用
// （见 src/server/index.ts 里两个实现的切换）。
//
// 为什么不用 SQLite：SQLite 没有 `NOW()`、没有 `gen_random_uuid()`、没有
// 部分唯一索引，桌面端那份 PostgreSQL DDL 就得改写。PGlite 是真 Postgres，
// SQL 一份不改，迁移到托管数据库时零改代码。

import { PGlite } from '@electric-sql/pglite'
import pg from 'pg'

// pg 默认把 int8（我们的 version 是 BIGINT）返回成字符串，
// 不改的话前端拿到的 version 会是 '3' 而不是 3，比较时全是坑。
pg.types.setTypeParser(pg.types.builtins.INT8, (value: string) => Number(value))

export interface QueryResult<T> {
  rows: T[]
  rowCount: number
}

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>
  /**
   * 在一个事务里跑一段 SQL。回调收到的是同一个连接上的执行器，
   * 回调抛异常就回滚。
   */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>
  close(): Promise<void>
  readonly kind: 'pglite' | 'postgres'
}

/** 事务里用的执行器。接口和 Db 的 query 一样，但不能用外层连接。 */
export interface Tx {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>
}

// ─── 表结构 ────────────────────────────────────────────────────────────────
//
// 注意那条部分唯一索引：部分唯一索引不能写在 CREATE TABLE 里，要单独建。
// 它约束的是「没删掉的文档」，所以删掉的文档留着，恢复时路径才不会撞车。

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS documents (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES users(id),
  path        TEXT NOT NULL,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL DEFAULT '',
  line_ending TEXT NOT NULL DEFAULT E'\\n',
  version     BIGINT NOT NULL DEFAULT 1,
  deleted_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS documents_owner_path_live
  ON documents (owner_id, path)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS documents_owner_path_prefix
  ON documents (owner_id, path text_pattern_ops);

CREATE TABLE IF NOT EXISTS document_revisions (
  id          BIGSERIAL PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version     BIGINT NOT NULL,
  content     TEXT NOT NULL,
  author_type TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);

-- refresh token 只存 hash：数据库被读也换不出可用令牌。
-- 吊销就是删一行。
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS refresh_tokens_user ON refresh_tokens (user_id);

-- Agent 接口配置：每个用户一份，存他要用哪个模型服务来改写。
--
-- api_key 是**明文**：服务端要拿它去转发给第三方，存哈希就发不出去了。
-- 这是与 api_key 的取舍相同——能取回明文的凭据，就意味着
-- 数据库被读就等于密钥被读。真正的防线是传输层加密与数据库本身。
CREATE TABLE IF NOT EXISTS agent_configs (
  user_id      UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  base_url     TEXT NOT NULL,
  api_key      TEXT NOT NULL,
  model        TEXT NOT NULL,
  system_prompt TEXT NOT NULL DEFAULT '',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 第三方 Agent 的钥匙。
--
-- 一把钥匙对应一台设备或一个客户端。明文不落库，只存 sha256：
-- 数据库被读也换不出可用钥匙（与 refresh_tokens 同一套取舍）。
-- 吊销写 revoked_at 而不是删行，留审计痕迹。
CREATE TABLE IF NOT EXISTS agent_tokens (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL DEFAULT '["docs:read","docs:write"]',
  allow_paths  TEXT NOT NULL DEFAULT '[]',
  expires_at   TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_tokens_user ON agent_tokens (user_id);

-- 知识库共享。
--
-- 一篇顶层文档就是一个知识库，所以共享挂在文档上，不另建「库」实体。
-- token 是分享码，明文存：它本身就是给出去的凭据，拿到码只能只读看一篇；
-- 撤销就是写 revoked_at，不像登录令牌那样需要防「库被读」。
-- kb_members 记「谁把哪份分享加进了自己的列表」，撤销分享时连带清空。
CREATE TABLE IF NOT EXISTS kb_shares (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token       TEXT NOT NULL UNIQUE,
  -- 这串码给凭它加入的人什么权限：read = 只读（默认），write = 可编辑。
  role        TEXT NOT NULL DEFAULT 'read',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS kb_shares_owner ON kb_shares (owner_id);
CREATE INDEX IF NOT EXISTS kb_shares_document ON kb_shares (document_id);

-- 老库升级：分享码的默认档位是后加的列，同样单独补一次。
ALTER TABLE kb_shares ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'read';

CREATE TABLE IF NOT EXISTS kb_members (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  share_id   UUID NOT NULL REFERENCES kb_shares(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- read = 只能看；write = 也能改。默认只读：加进来先看得见，不该先动手。
  role       TEXT NOT NULL DEFAULT 'read',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (share_id, user_id)
);

-- 老库升级：role 是后加的列，CREATE TABLE IF NOT EXISTS 不会补，单独 ALTER 一次。
ALTER TABLE kb_members ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'read';

CREATE INDEX IF NOT EXISTS kb_members_user ON kb_members (user_id);
`

/** PGlite：进程内 Postgres，数据落在磁盘上的一个目录里。 */
class PgliteDb implements Db {
  readonly kind = 'pglite' as const
  private client: PGlite

  constructor(dataDir: string) {
    this.client = new PGlite(dataDir)
  }

  async init(): Promise<void> {
    await this.client.waitReady
    await this.client.exec(SCHEMA)
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const result = await this.client.query<T>(sql, params as never[])
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length }
  }

  async transaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R> {
    return (await this.client.transaction(async (tx) =>
      fn({
        async query<T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
          const result = await tx.query<T>(sql, params as never[])
          return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length }
        }
      })
    )) as R
  }

  async close(): Promise<void> {
    await this.client.close()
  }
}

/** 真正的 PostgreSQL：连托管实例用。 */
class PostgresDb implements Db {
  readonly kind = 'postgres' as const
  private pool: import('pg').Pool

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 10 })
  }

  async init(): Promise<void> {
    await this.pool.query(SCHEMA)
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const result = await this.pool.query(sql, params)
    return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length }
  }

  async transaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await fn({
        async query<T>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
          const res = await client.query(sql, params)
          return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length }
        }
      })
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  async close(): Promise<void> {
    await this.pool.end()
  }
}

/**
 * 按环境变量选后端。
 *
 * 有 DATABASE_URL 就连真 PostgreSQL，没有就用 PGlite 落在本地目录。
 * 两者跑的是同一份 SQL，所以开发时用 PGlite、部署时换 PG，代码一行不改。
 */
export async function createDb(options: { databaseUrl?: string; dataDir?: string } = {}): Promise<Db> {
  if (options.databaseUrl) {
    const db = new PostgresDb(options.databaseUrl)
    await db.init()
    return db
  }
  const db = new PgliteDb(options.dataDir ?? './.colamd-data')
  await db.init()
  return db
}
