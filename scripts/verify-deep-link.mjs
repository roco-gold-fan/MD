// 深链接验收：`/d/<文档 id>` 在浏览器里直接打开，应该就是那篇文档。
//
// 为什么单独一个脚本：深链接要走完「服务端重定向 → 入口页 → 前端认地址 →
// 打开文档」这一整条链，别的脚本都不覆盖它。
//
// 前提：服务端已经起好（npm run server:start，端口 8787）。
// 用法：node scripts/verify-deep-link.mjs
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = process.env.WEBAPP_URL ?? 'http://127.0.0.1:8787/'
const PORT = 23187 + Math.floor(Math.random() * 200)

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chromium',
  '/usr/bin/chromium'
]

function browserBinary() {
  for (const path of CANDIDATES) if (existsSync(path)) return path
  throw new Error('找不到可用的浏览器（Edge 或 Chrome）。')
}

const results = []
const check = (name, ok, detail) => {
  results.push({ name, passed: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + JSON.stringify(detail)}`)
}

const profile = mkdtempSync(join(tmpdir(), 'colamd-deeplink-'))
const child = spawn(browserBinary(), [
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] })

let browserLog = ''
child.stderr.on('data', (d) => { browserLog += d.toString() })
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function findPage() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find((t) => t.type === 'page')
      if (page) return page
    } catch {}
    await pause(150)
  }
  throw new Error('未启动测试页面：' + browserLog.slice(-500))
}

try {
  const page = await findPage()
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    clearTimeout(waiter.timer)
    message.error
      ? waiter.reject(new Error(JSON.stringify(message.error)))
      : waiter.resolve(message.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id
    const timer = setTimeout(() => {
      pending.delete(requestId)
      reject(new Error('CDP 请求超时：' + method))
    }, 30000)
    pending.set(requestId, { resolve, reject, timer })
    ws.send(JSON.stringify({ id: requestId, method, params }))
  })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true
    })
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }

  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url: BASE })
  await pause(2500)

  // 注册账号，建一篇文档，拿到它的 id。
  const email = `deeplink-${Date.now()}@example.com`
  const password = 'verify-pass-2026'
  const docId = await evaluate(`(async () => {
    const toggle = document.querySelector('#auth-toggle')
    if (toggle.textContent.includes('注册')) toggle.click()
    await new Promise((r) => setTimeout(r, 200))
    document.querySelector('#auth-email').value = ${JSON.stringify(email)}
    document.querySelector('#auth-password').value = ${JSON.stringify(password)}
    document.querySelector('#auth-form').dispatchEvent(
      new Event('submit', { cancelable: true, bubbles: true })
    )
    await new Promise((r) => setTimeout(r, 3500))
    const headers = {
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access'),
      'content-type': 'application/json'
    }
    const res = await fetch('/api/documents', {
      method: 'POST', headers,
      body: JSON.stringify({ path: '深链接目标.md', content: '# 深链接目标\\n\\n这一篇是通过链接打开的。\\n' })
    })
    const json = await res.json()
    return json.document?.id ?? null
  })()`)
  check('目标文档建好了', !!docId, String(docId))

  // 直接访问深链接（带 hash 的是浏览器不会发给服务器的，所以只用路径）。
  await send('Page.navigate', { url: `${BASE.replace(/\/$/, '')}/d/${docId}` })
  await pause(4000)

  const opened = await evaluate(`({
    title: document.title,
    tabs: Array.from(document.querySelectorAll('.tab-entry')).map((t) => t.textContent.trim()),
    doc: document.querySelector('#editor .cm-content')?.cmTile?.root?.view?.state?.doc?.toString() ?? null,
    path: location.pathname
  })`)
  check('深链接打开了那篇文档', String(opened.title).includes('深链接目标'), opened)
  check('正文是那篇文档的内容', String(opened.doc).includes('这一篇是通过链接打开的'), opened)
  check('地址栏换回了根路径', opened.path === '/', opened)

  // 分享出去的地址在**没登录**的时候也应该能打开：
  // 服务端对非 /api 的 GET 一律返回入口页，登录由前端处理。
  const fresh = mkdtempSync(join(tmpdir(), 'colamd-deeplink-anon-'))
  const anon = spawn(browserBinary(), [
    `--remote-debugging-port=${PORT + 1}`,
    `--user-data-dir=${fresh}`,
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    let anonPage = null
    for (let i = 0; i < 100 && !anonPage; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT + 1}/json/list`)).json()
        anonPage = list.find((t) => t.type === 'page')
      } catch {}
      if (!anonPage) await pause(150)
    }
    const anonWs = new WebSocket(anonPage.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      anonWs.addEventListener('open', resolve)
      anonWs.addEventListener('error', reject)
    })
    let anonId = 0
    const anonPending = new Map()
    anonWs.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      const waiter = anonPending.get(message.id)
      if (!waiter) return
      anonPending.delete(message.id)
      clearTimeout(waiter.timer)
      message.error
        ? waiter.reject(new Error(JSON.stringify(message.error)))
        : waiter.resolve(message.result)
    })
    const anonSend = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = ++anonId
      const timer = setTimeout(() => {
        anonPending.delete(requestId)
        reject(new Error('CDP 请求超时：' + method))
      }, 30000)
      anonPending.set(requestId, { resolve, reject, timer })
      anonWs.send(JSON.stringify({ id: requestId, method, params }))
    })
    await anonSend('Page.enable')
    await anonSend('Runtime.enable')
    await anonSend('Page.navigate', { url: `${BASE.replace(/\/$/, '')}/d/${docId}` })
    await pause(3500)
    const anonState = await anonSend('Runtime.evaluate', {
      expression: `({
        authHidden: document.querySelector('#auth-screen')?.hidden ?? null,
        title: document.title,
        path: location.pathname,
        search: location.search
      })`,
      returnByValue: true
    })
    const state = anonState.result.value
    check('未登录时深链接返回入口页而不是 404', state.authHidden === false, state)
    // 服务端把 /d/<id> 重定向到 /?d=<id>，所以 id 在查询串里。
    // 未登录时这个查询串要留着：用户登录完之后还要用它打开那篇文档。
    check('未登录时 id 留在地址里（登录后能接着打开）', state.search === `?d=${docId}`, state)
    anonWs.close()
  } finally {
    anon.kill()
    // 浏览器可能还没完全释放 profile 目录：删不掉不是测试失败。
    await pause(800)
    try { rmSync(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  }

  const passed = results.filter((r) => r.passed).length
  console.log(`\n${passed}/${results.length} 通过`)
  if (passed !== results.length) process.exitCode = 1
} catch (error) {
  console.error('验收脚本出错：', error.message)
  console.error(browserLog.slice(-800))
  process.exitCode = 1
} finally {
  try { child.kill() } catch {}
  await pause(800)
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
}
