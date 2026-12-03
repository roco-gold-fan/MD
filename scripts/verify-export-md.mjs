#!/usr/bin/env node
// 验收：网页版能导出 .md 文件。
//
// 验的是「用户真拿到手的东西」，不是「代码调了 downloadText」：
//   1. 文件列表右键菜单里确实有「导出 Markdown」这一项；
//   2. 点了它之后浏览器真的下载了一个文件（不是点了没反应）；
//   3. 下载下来的字节跟文档原文一模一样（一个字都不差）；
//   4. 正在编辑的那篇，导出的是编辑器里的实时内容——
//      用户改完还没存进库的那部分也得带上。
//
// 跑法：node scripts/verify-export-md.mjs
// 前提：服务端已经起好（端口 8787）。
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = process.env.WEBAPP_URL ?? 'http://127.0.0.1:8787/'
const PORT = 23200 + Math.floor(Math.random() * 200)
const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
]
const browser = CANDIDATES.find((p) => existsSync(p))
if (!browser) {
  console.error('找不到浏览器（Edge / Chrome）')
  process.exit(1)
}

const profile = mkdtempSync(join(tmpdir(), 'colamd-export-'))
const downloads = join(profile, 'downloads')
// 浏览器把下载放到这个目录，用 CDP 打开下载行为。
const child = spawn(browser, [
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1440,900', 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] })
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

let passed = 0
const check = (name, ok, detail) => {
  if (ok) { passed++; console.log(`PASS ${name}`) }
  else { console.log(`FAIL ${name}: ${JSON.stringify(detail)}`); process.exitCode = 1 }
}

try {
  let page = null
  for (let i = 0; i < 150 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      page = list.find((t) => t.type === 'page')
    } catch {}
    if (!page) await pause(150)
  }
  if (!page) throw new Error('浏览器没起来')

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej) })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    const w = pending.get(m.id)
    if (!w) return
    pending.delete(m.id); clearTimeout(w.t)
    m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result)
  })
  const send = (method, params = {}) => new Promise((res, rej) => {
    const rid = ++id
    const t = setTimeout(() => { pending.delete(rid); rej(new Error('超时 ' + method)) }, 30000)
    pending.set(rid, { res, rej, t })
    ws.send(JSON.stringify({ id: rid, method, params }))
  })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result.value
  }
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Browser.setDownloadBehavior', {
    behavior: 'allow', downloadPath: downloads, eventsEnabled: true
  })

  // 记录下载事件
  const downloaded = []
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.method === 'Browser.downloadWillBegin') {
      downloaded.push({ suggested: m.params.suggestedFilename, state: 'begin' })
    }
    if (m.method === 'Browser.downloadProgress') {
      const last = downloaded[downloaded.length - 1]
      if (last) last.state = m.params.state
    }
  })

  await send('Page.navigate', { url: BASE })
  await pause(3000)

  // 注册、建文档、打开
  const source = '# 导出验证\n\n第一段原文。\n\n## 二级标题\n\n- 列表项一\n- 列表项二\n\n```js\nconst a = 1;\n```\n'
  await evaluate(`(async () => {
    const wait = async (sel) => { for (let i=0;i<60;i++){ const e=document.querySelector(sel); if(e) return e; await new Promise(r=>setTimeout(r,250)) } return null }
    await wait('#auth-email')
    const tg = document.querySelector('#auth-toggle')
    if (tg && tg.textContent.includes('注册')) tg.click()
    await new Promise(r=>setTimeout(r,400))
    await wait('#auth-email')
    document.querySelector('#auth-email').value = 'export-${Date.now()}@example.com'
    document.querySelector('#auth-password').value = 'verify-pass-2026'
    document.querySelector('#auth-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
    await new Promise(r=>setTimeout(r,4500))
    const token = localStorage.getItem('colamd-web-access')
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
    await fetch('/api/documents', { method:'POST', headers, body: JSON.stringify({
      path: '导出验证.md', content: ${JSON.stringify(source)}
    }) })
    const raw = await (await fetch('/api/documents/all', { headers })).json()
    for (const d of (raw.documents ?? [])) {
      if (d.path !== '导出验证.md') continue
      const btn = Array.from(document.querySelectorAll('#file-list button, #file-list [data-path]')).find(b=>b.dataset.path===d.path)
      if (btn) { btn.click(); await new Promise(r=>setTimeout(r,1800)) }
    }
    return true
  })()`)
  await pause(1500)

  // ─── 1. 右键菜单里有「导出 Markdown」 ───────────────────────────────
  const menu = await evaluate(`(async () => {
    const btn = Array.from(document.querySelectorAll('#file-list button[data-path]'))
      .find(b => b.dataset.path === '导出验证.md')
    if (!btn) return { found: false }
    const r = btn.getBoundingClientRect()
    btn.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: r.left + 20, clientY: r.bottom - 4, button: 2
    }))
    await new Promise(r2=>setTimeout(r2,400))
    const items = [...document.querySelectorAll('#context-menu button')].map(b => (b.textContent||'').trim())
    return { found: true, items }
  })()`)
  check('右键菜单打开了', menu.found === true, menu)
  check(
    '菜单里有「导出 Markdown」',
    (menu.items ?? []).some((t) => /导出\s*Markdown/i.test(t)),
    menu
  )
  check(
    '菜单里原有那些项还在',
    ['打开', '复制链接', '重命名', '删除'].every((t) => (menu.items ?? []).includes(t)),
    menu
  )

  // ─── 2. 点它，浏览器真的下载了 ────────────────────────────────────
  const clicked = await evaluate(`(async () => {
    const item = [...document.querySelectorAll('#context-menu button')]
      .find(b => /导出\\s*Markdown/i.test(b.textContent || ''))
    if (!item) return { clicked: false }
    item.click()
    await new Promise(r=>setTimeout(r,1500))
    return { clicked: true }
  })()`)
  check('点到了「导出 Markdown」', clicked.clicked === true, clicked)

  // 等文件落盘
  let files = []
  for (let i = 0; i < 30; i++) {
    await pause(400)
    if (existsSync(downloads)) {
      files = readdirSync(downloads).filter((f) => !f.endsWith('.crdownload'))
      if (files.length) break
    }
  }
  check('浏览器下载到了文件', files.length > 0, { files, downloaded })

  const file = files[0]
  const bytes = file ? readFileSync(join(downloads, file)) : Buffer.alloc(0)
  const text = bytes.toString('utf8')
  // 带 BOM 的话第一个字节是 EF BB BF，比较正文时去掉。
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text

  check('文件名带 .md 后缀', !!file && file.toLowerCase().endsWith('.md'), { file })
  check('文件名就是文档名', file === '导出验证.md', { file })
  check('下载的字节跟原文一致', body === source, {
    got: body.slice(0, 200),
    want: source.slice(0, 200),
    gotLen: body.length,
    wantLen: source.length
  })

  // ─── 3. 正在编辑的那篇，导出的是实时内容 ──────────────────────────
  // 在编辑器里改一笔（不存），然后导出，导出结果要带上这笔改动。
  const live = await evaluate(`(async () => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    // 在末尾追加一行，模拟「改了还没存」
    view.dispatch({ changes: { from: view.state.doc.length, to: view.state.doc.length, insert: '\\n未保存的一行。\\n' } })
    await new Promise(r=>setTimeout(r,300))
    // 打开右键菜单（编辑器里那份是锚点菜单，得用文件列表那份）
    const btn = Array.from(document.querySelectorAll('#file-list button[data-path]'))
      .find(b => b.dataset.path === '导出验证.md')
    const r = btn.getBoundingClientRect()
    btn.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.bottom - 4, button: 2
    }))
    await new Promise(r2=>setTimeout(r2,400))
    const item = [...document.querySelectorAll('#context-menu button')]
      .find(b => /导出\\s*Markdown/i.test(b.textContent || ''))
    if (!item) return { ok: false, why: 'no menu item' }
    item.click()
    await new Promise(r2=>setTimeout(r2,1500))
    return { ok: true, editorText: view.state.doc.toString() }
  })()`)
  check('编辑器里改完能导出', live.ok === true, live)

  // 第二次下载。
  // 同名文件浏览器要么覆盖、要么自己加「 (1)」——两种都算落盘了，
  // 所以判据是「浏览器报告又完成了一次下载」，不是「目录里多了几个文件」。
  let completed = 0
  for (let i = 0; i < 30; i++) {
    completed = downloaded.filter((d) => d.state === 'completed').length
    if (completed >= 2) break
    await pause(400)
  }
  check('第二次下载也完成了', completed >= 2, { downloaded })

  // 内容取最新落盘的那份（覆盖或改名都算）。
  const files2 = existsSync(downloads)
    ? readdirSync(downloads).filter((f) => !f.endsWith('.crdownload'))
    : []
  const second = files2.find((f) => f !== file)
  const secondText = second
    ? readFileSync(join(downloads, second)).toString('utf8')
    : readFileSync(join(downloads, file)).toString('utf8')
  const secondBody = secondText.charCodeAt(0) === 0xfeff ? secondText.slice(1) : secondText
  check(
    '导出的是编辑器里的实时内容（未存的那笔也在）',
    secondBody.includes('未保存的一行。'),
    { got: secondBody.slice(-160), secondFile: second }
  )

  ws.close()
  console.log(`\n${passed} 条通过`)
} catch (e) {
  console.error('验收脚本出错：', e.message)
  process.exitCode = 1
} finally {
  try { child.kill() } catch {}
  await pause(600)
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
}
