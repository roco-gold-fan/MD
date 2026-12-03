// 一次性诊断：把 PGlite 里没删掉的文档全倒出来，看 mimimi.md 里到底写了什么。
// 必须在服务端停掉之后跑：PGlite 同一数据目录只允许一个连接。
import { PGlite } from '@electric-sql/pglite'
import { writeFileSync } from 'node:fs'

const db = new PGlite('./.colamd-data')
try {
  const users = await db.query(`SELECT id, email, display_name FROM users ORDER BY created_at`)
  const docs = await db.query(
    `SELECT id, owner_id, path, title, version, deleted_at, content
       FROM documents
      ORDER BY owner_id, deleted_at NULLS FIRST, path`
  )
  const out = {
    users: users.rows,
    documents: docs.rows.map((r) => ({ ...r }))
  }
  writeFileSync(process.argv[2] ?? './db-dump.json', JSON.stringify(out, null, 2))
  console.log('users', users.rows.length, 'docs', docs.rows.length)
} finally {
  await db.close()
}
