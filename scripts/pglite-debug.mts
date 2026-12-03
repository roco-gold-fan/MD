// 带 debug 日志启动 PGlite，看 Postgres 在 abort 前最后说了什么。
import { PGlite } from '@electric-sql/pglite'

const db = new PGlite('./.colamd-data', {
  debug: 5,
  onStdout: (t) => { console.log('STDOUT:', t); return true },
  onStderr: (t) => { console.error('STDERR:', t); return true }
})
try {
  await db.query('SELECT 1')
  console.log('STARTED OK')
} catch (e) {
  console.error('FAILED:', e?.message ?? e)
} finally {
  try { await db.close() } catch {}
}
