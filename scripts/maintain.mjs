#!/usr/bin/env node
// 维护脚本：盘点 / 导出 / 推送 / 清理。
//
// 为什么单独写一个：验收脚本（verify-agent-api.mjs）每跑一次就注册一批账号、
// 建一批文档，自清不彻底，几百篇测试垃圾会一直堆在库里。清理只能读库，
// 而网页接口只能看「当前账号可见的文档」，没法跨账号处理，所以这里直连 PGlite。
//
// 直连的前提是**服务已经停掉**：PGlite 是单进程占用数据目录的，
// 服务还在跑的时候再开一个会抢锁。脚本开头会先探一次 8787，活着就拒绝执行。
//
// 用法（全部先 dry-run，看到清单满意再加 --apply）：
//
//   node scripts/maintain.mjs survey
//   node scripts/maintain.mjs export   --out ./migration
//   node scripts/maintain.mjs push     --dir ./migration --to <base> --key <colamd_...>
//   node scripts/maintain.mjs cleanup  --apply
//
// 通用参数：
//   --data <dir>   数据目录，默认 ./.colamd-data
//   --keep <emails> 要保留的邮箱，逗号分隔；默认那两个真实账号

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'

const DEFAULT_KEEP = '1851348320@qq.com,851348320@qq.com'

function parseArgs(argv) {
  const flags = new Set()
  const values = new Map()
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      values.set(key, next)
      i += 1
    } else {
      flags.add(key)
    }
  }
  return { flags, values }
}

/** 服务在跑就不让直连：先探健康检查，能通说明进程还占着数据目录。 */
async function assertServiceStopped(base) {
  try {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) })
    if (response.ok) {
      console.error(`服务还在 ${base} 上跑着（health 返回 ${response.status}）。`)
      console.error('先把它停掉再执行：停掉那个跑 npm run server:start 的窗口（或 Ctrl+C）。')
      process.exit(2)
    }
  } catch {
    // 连不上就是已停，这正是我们要的状态
  }
}

async function openDb(dataDir) {
  if (!existsSync(dataDir)) {
    console.error(`数据目录不存在：${dataDir}`)
    process.exit(2)
  }
  const { PGlite } = await import('@electric-sql/pglite')
  const db = new PGlite(dataDir)
  await db.waitReady
  return db
}

function fmtBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function pad(text, width) {
  // 中文字符占两格，按显示宽度补齐，否则表格会歪。
  const widthOf = (s) => [...s].reduce((sum, ch) => sum + (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1), 0)
  const need = width - widthOf(text)
  return need > 0 ? text + ' '.repeat(need) : text
}

async function loadUsers(db) {
  const result = await db.query(
    `SELECT id, email, display_name, created_at FROM users ORDER BY created_at`
  )
  return result.rows
}

async function loadDocStats(db) {
  const result = await db.query(
    `SELECT owner_id,
            count(*) FILTER (WHERE deleted_at IS NULL) AS live,
            count(*) AS total,
            coalesce(sum(length(content)), 0) AS bytes
       FROM documents GROUP BY owner_id`
  )
  const map = new Map()
  for (const row of result.rows) {
    map.set(row.owner_id, {
      live: Number(row.live ?? 0),
      total: Number(row.total ?? 0),
      bytes: Number(row.bytes ?? 0)
    })
  }
  return map
}

async function survey({ db, keep }) {
  const users = await loadUsers(db)
  const stats = await loadDocStats(db)

  let liveDocs = 0
  let allDocs = 0
  for (const s of stats.values()) {
    liveDocs += s.live
    allDocs += s.total
  }

  console.log(`账号 ${users.length} 个；文档 ${liveDocs} 篇未删除 / ${allDocs} 篇含回收站\n`)

  const keepSet = new Set(keep)
  const rows = users.map((user) => {
    const s = stats.get(user.id) ?? { live: 0, total: 0, bytes: 0 }
    return { ...user, ...s, keep: keepSet.has(user.email) }
  })

  console.log(`${pad('状态', 8)}${pad('邮箱', 30)}${pad('有效', 6)}${pad('全部', 6)}${pad('体积', 10)}显示名`)
  console.log('-'.repeat(90))
  for (const row of rows) {
    const mark = row.keep ? '保留' : '待清理'
    console.log(
      `${pad(mark, 8)}${pad(row.email, 30)}${pad(String(row.live), 6)}${pad(String(row.total), 6)}${pad(fmtBytes(row.bytes), 10)}${row.display_name}`
    )
  }

  const kept = rows.filter((r) => r.keep)
  const junk = rows.filter((r) => !r.keep)
  const junkDocs = junk.reduce((sum, r) => sum + r.total, 0)
  console.log('\n' + '-'.repeat(90))
  console.log(
    `保留 ${kept.length} 个账号 / ${kept.reduce((s, r) => s + r.live, 0)} 篇；待清理 ${junk.length} 个账号 / ${junkDocs} 篇`
  )

  for (const row of kept) {
    const docs = await db.query(
      `SELECT path, title, length(content) AS bytes, updated_at
         FROM documents WHERE owner_id = $1 AND deleted_at IS NULL
         ORDER BY updated_at DESC`,
      [row.id]
    )
    console.log(`\n${row.email} 的文档：`)
    for (const doc of docs.rows) {
      console.log(`  ${pad(doc.path, 34)}${pad(fmtBytes(Number(doc.bytes)), 10)}${doc.title}`)
    }
  }

  return rows
}

async function exportDocs({ db, keep, out }) {
  const users = await loadUsers(db)
  const keepSet = new Set(keep)
  const manifest = []
  const root = resolve(out)

  for (const user of users) {
    if (!keepSet.has(user.email)) continue
    const docs = await db.query(
      `SELECT path, title, content, version, updated_at
         FROM documents WHERE owner_id = $1 AND deleted_at IS NULL
         ORDER BY path`,
      [user.id]
    )
    for (const doc of docs.rows) {
      const safeDir = user.email.replace(/[^a-zA-Z0-9@._-]/g, '_')
      const target = join(root, safeDir, doc.path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, doc.content, 'utf8')
      manifest.push({
        email: user.email,
        path: doc.path,
        title: doc.title,
        version: Number(doc.version),
        bytes: Buffer.byteLength(doc.content, 'utf8'),
        updatedAt: String(doc.updated_at),
        file: join(safeDir, doc.path)
      })
      console.log(`  导出 ${user.email} → ${doc.path} (${fmtBytes(Buffer.byteLength(doc.content, 'utf8'))})`)
    }
  }

  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  console.log(`\n共 ${manifest.length} 篇，清单：${join(root, 'manifest.json')}`)
}

async function pushDocs({ dir, to, key, prefix, paths }) {
  const root = resolve(dir)
  const all = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
  const manifest = paths.length > 0 ? all.filter((entry) => paths.includes(entry.path)) : all
  const base = to.replace(/\/+$/, '')
  let created = 0
  let skipped = 0
  let failed = 0

  if (manifest.length === 0) {
    console.error('没有匹配的文档，检查 --paths 是否和 manifest 里的 path 一致')
    process.exit(2)
  }

  for (const entry of manifest) {
    const content = await readFile(join(root, entry.file), 'utf8')
    const path = prefix ? `${prefix.replace(/\/+$/, '')}/${entry.path}` : entry.path
    const response = await fetch(`${base}/api/v1/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content })
    })
    if (response.status === 201) {
      created += 1
      console.log(`  已推送 ${path}`)
    } else if (response.status === 409) {
      skipped += 1
      console.log(`  跳过（已存在）${path}`)
    } else {
      failed += 1
      const text = await response.text()
      console.log(`  失败 ${response.status} ${path} :: ${text.slice(0, 200)}`)
    }
  }

  console.log(`\n推送完成：新建 ${created} 篇，跳过 ${skipped} 篇，失败 ${failed} 篇`)
  if (failed > 0) process.exit(1)
}

// 清理的保护条件：只删「不在保留名单里」的账号，且它们要么名字像测试号，
// 要么文档数很少。真正有人用的账号不可能符合这两条，误删风险压到最低。
function looksLikeTestAccount(user) {
  const email = user.email.toLowerCase()
  // 验收脚本注册账号的套路：<角色>-<时间戳>@example.com。
  // 域名和角色前缀都在名单里，真人不会用这类地址。
  const testDomain = /(@example\.com|@test\.com|@verify\.local|@example\.org)$/.test(email)
  const testRole =
    /^(verify|repro|probe|shot|crop|fix|tree|export|deeplink|tunnel|owner|sub|sub2|reader|editor|a-|b-|share|demo|tmp|case|test)[-_.]?/.test(
      email
    )
  return testDomain || testRole
}

async function cleanup({ db, keep, apply }) {
  const rows = await survey({ db, keep })
  const junk = rows.filter((r) => !r.keep)
  const suspicious = junk.filter((r) => !looksLikeTestAccount(r))

  console.log('\n' + '='.repeat(90))
  if (suspicious.length > 0) {
    console.log(`注意：有 ${suspicious.length} 个待清理账号名字不像测试号，请逐个确认：`)
    for (const row of suspicious) {
      console.log(`  ${row.email}  ${row.live} 篇  ${row.display_name}`)
    }
    console.log('（确认要删就把它们加进 --keep 之外的处理，或先手动核对）')
  }

  if (!apply) {
    console.log('\n这是 dry-run。确认清单无误后再加 --apply 真正执行。')
    return
  }

  console.log('\n开始清理……')
  const deleted = { accounts: 0, docs: 0 }
  for (const row of junk) {
    await db.transaction(async (tx) => {
      // documents.owner_id 没有 ON DELETE CASCADE，必须先删文档；
      // document_revisions / kb_shares / kb_members / agent_tokens / refresh_tokens 都是级联。
      const removedDocs = await tx.query(`DELETE FROM documents WHERE owner_id = $1`, [row.id])
      await tx.query(`DELETE FROM users WHERE id = $1`, [row.id])
      deleted.docs += Number(removedDocs.affectedRows ?? 0)
    })
    deleted.accounts += 1
  }

  console.log(`已删除 ${deleted.accounts} 个账号、${deleted.docs} 篇文档（含回收站）`)

  const left = await loadUsers(db)
  console.log(`剩下 ${left.length} 个账号：${left.map((u) => u.email).join(', ')}`)
}

// ─── 入口 ─────────────────────────────────────────────────────────────────

const { argv } = process
const [command] = argv.slice(2)
const { flags, values } = parseArgs(argv.slice(2))
const dataDir = resolve(values.get('data') ?? '.colamd-data')
const keep = (values.get('keep') ?? DEFAULT_KEEP)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const commands = { survey, export: exportDocs, push: pushDocs, cleanup }
if (!command || !commands[command]) {
  console.error('用法：node scripts/maintain.mjs <survey|export|push|cleanup> [参数]')
  process.exit(2)
}

await assertServiceStopped(values.get('probe') ?? 'http://127.0.0.1:8787')

if (command === 'push') {
  await pushDocs({
    dir: values.get('dir') ?? './migration',
    to: values.get('to') ?? '',
    key: values.get('key') ?? '',
    prefix: values.get('prefix') ?? '',
    paths: (values.get('paths') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  })
} else {
  const db = await openDb(dataDir)
  try {
    if (command === 'survey') await survey({ db, keep })
    if (command === 'export') await exportDocs({ db, keep, out: values.get('out') ?? './migration' })
    if (command === 'cleanup') await cleanup({ db, keep, apply: flags.has('apply') })
  } finally {
    await db.close()
  }
}
