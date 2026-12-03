// 探测 PGlite 数据目录：能不能读、里面有什么。
//
// 为什么需要这个脚本：PGlite 起在 wasm 里，崩溃时只给一行
// `RuntimeError: Aborted()`，看不到真正的原因。这个脚本绕开服务端的
// 建表逻辑，直接打开目录问它几个问题：
//   1. 这个目录能不能被 PGlite 打开
//   2. 打开之后能读到哪些表
//   3. 表里还有多少行
//
// 用法：node scripts/probe-pglite.mjs <dataDir>

import { PGlite } from '@electric-sql/pglite'

const dataDir = process.argv[2] ?? './.colamd-data'

console.log(`探测数据目录：${dataDir}`)

let client
try {
  client = new PGlite(dataDir)
  await client.waitReady
  console.log('  ✓ PGlite 打开成功')
} catch (error) {
  console.log(`  ✗ PGlite 打开失败：${error?.message ?? error}`)
  process.exit(1)
}

try {
  const tables = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' ORDER BY table_name`
  )
  console.log(`  ✓ 读到 ${tables.rows.length} 张表`)
  for (const row of tables.rows) {
    const count = await client.query(`SELECT count(*)::int AS n FROM "${row.table_name}"`)
    console.log(`    ${row.table_name}: ${count.rows[0].n} 行`)
  }
} catch (error) {
  console.log(`  ✗ 查询失败：${error?.message ?? error}`)
}

try {
  await client.close()
} catch {
  // 关不关得掉无所谓，只是探测。
}
