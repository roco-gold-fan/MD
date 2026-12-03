// 清理截图与验证脚本留下的测试账号。
//
// 这些账号都是自动化流程注册的（邮箱是 shots-/conflict-/up-/dom-/lang- 前缀），
// 它们名下还有演示文档。不清掉的话，数据库里会留一堆看不出是谁的东西。
//
// 用服务端自己的 createDb 打开，不是直接 new PGlite：PGlite 是「一次只能一个
// 进程打开」的嵌入式库，走同一条打开路径才能拿到同一个库。
//   node scripts/cleanup-test-accounts.mjs --apply
import { createDb } from '../src/server/db.ts'

const apply = process.argv.includes('--apply')
// 参数里除了 --apply 就是数据目录。不这么取的话，`--apply` 会被当成目录名，
// PGlite 会拿它新建一个空库，看着像「数据全没了」。
const dataDir = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'd:/MD/ColaMD/.colamd-data'

// 前缀清单：每一个都是某个自动化流程注册账号时用的。
const PREFIXES = ['shots', 'conflict', 'up', 'dom', 'lang', 'lang2', 'lang3', 'langfin', 'cws', 'feat', 'hov', 'dirty', 'verify', 'pub', 'a', 'b', 'c']
const pattern = `^(${PREFIXES.join('|')})-`

const db = await createDb({ dataDir })

const result = await db.query(`
  SELECT u.id, u.email,
         (SELECT count(*) FROM documents d WHERE d.owner_id = u.id) AS docs
  FROM users u
  WHERE u.email ~ $1
  ORDER BY u.created_at
`, [pattern])

console.log('待删账号:')
for (const row of result.rows) {
  console.log(`  ${row.email}  (${row.docs} 份文档)`)
}
console.log('共', result.rows.length, '个')

if (apply) {
  // documents.owner_id 上没有 ON DELETE CASCADE（只有 document_revisions 和
  // refresh_tokens 有），所以得先删文档，再删用户。顺序反了会撞外键。
  const docs = await db.query(
    `DELETE FROM documents WHERE owner_id IN (
       SELECT id FROM users WHERE email ~ $1
     )`,
    [pattern]
  )
  console.log('已删除文档数:', docs.rowCount)
  const del = await db.query(`DELETE FROM users WHERE email ~ $1`, [pattern])
  console.log('已删除用户数:', del.rowCount)
  const left = await db.query(`SELECT count(*)::int AS n FROM users`)
  console.log('库里还剩', left.rows[0].n, '个用户')
  const docCount = await db.query(`SELECT count(*)::int AS n FROM documents`)
  console.log('库里还剩', docCount.rows[0].n, '份文档')
}

await db.close()
