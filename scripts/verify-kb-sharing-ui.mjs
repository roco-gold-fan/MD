// 「添加知识库」界面验收：真浏览器、真账号、真分享码。
//
// 用法：node scripts/verify-kb-sharing-ui.mjs [baseUrl]
// 默认打 http://127.0.0.1:8787。它会自己起一个 headless Edge/Chrome，
// 但服务端要已经起好——和 verify-webapp 一样，不负责拉进程。
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = process.argv[2] ?? process.env.E2E_BASE ?? 'http://127.0.0.1:8787/'
const API = BASE.replace(/\/$/, '')
const PORT = 22187 + Math.floor(Math.random() * 200)

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
]
function browserBinary() {
  for (const p of CANDIDATES) if (existsSync(p)) return p
  throw new Error('找不到 Edge/Chrome')
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
let passed = 0
function check(name, cond, detail) {
  if (!cond) {
    console.error('FAIL ' + name + ': ' + JSON.stringify(detail))
    process.exitCode = 1
    throw new Error(name)
  }
  passed++
  console.log('PASS ' + name)
}

async function api(method, path, token, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

// ── 先备好两个账号与一份分享 ────────────────────────────────────────────────
const stamp = Date.now().toString(36)
const a = await api('POST', '/api/auth/register', null, {
  email: `ui-a-${stamp}@example.test`,
  password: 'password123',
  displayName: '小艾'
})
const b = await api('POST', '/api/auth/register', null, {
  email: `ui-b-${stamp}@example.test`,
  password: 'password123',
  displayName: '小博'
})
check('账号就绪', a.status === 201 && b.status === 201)

const doc = await api('POST', '/api/documents', a.body.token, {
  path: '共享验收.md',
  content: '# 共享验收\n\n这段只该被读，不该被改。\n'
})
const docId = doc.body.document.id
const share = await api('POST', '/api/kb-shares', a.body.token, { documentId: docId })
const code = share.body.share.code

// ── 起浏览器 ────────────────────────────────────────────────────────────────
const profile = mkdtempSync(join(tmpdir(), 'colamd-share-ui-'))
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
    message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id
    const timer = setTimeout(() => reject(new Error('CDP 超时：' + method)), 30000)
    pending.set(requestId, { resolve, reject, timer })
    ws.send(JSON.stringify({ id: requestId, method, params }))
  })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }
  const reloadAs = async (token, refresh, name) => {
    await evaluate(`(() => {
      localStorage.setItem('colamd-web-access', ${JSON.stringify(token)})
      localStorage.setItem('colamd-web-refresh', ${JSON.stringify(refresh)})
      localStorage.setItem('colamd-web-user', ${JSON.stringify(name)})
      location.href = ${JSON.stringify(API + '/')}
      return true
    })()`)
    await pause(3200)
    // location.href 之后 evaluate 的上下文可能换过，再等一次稳定。
    await pause(800)
  }

  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url: BASE })
  await pause(1800)

  // ── B：进「添加知识库」，凭码加入，再打开它 ──────────────────────────────
  await reloadAs(b.body.token, b.body.refreshToken, '小博')

  const nav = await evaluate(`({
    items: Array.from(document.querySelectorAll('.ws-nav-item')).map((x) => x.textContent.trim()),
    hasAddKb: !!document.querySelector('#file-panel-add-kb')
  })`)
  check('侧栏有「添加知识库」', nav.hasAddKb === true && nav.items.includes('添加知识库'), nav)

  await evaluate(`document.querySelector('#file-panel-add-kb').click()`)
  await pause(700)
  const emptyPage = await evaluate(`({
    pageHidden: document.querySelector('#main-add-kb').hidden,
    emptyHidden: document.querySelector('#joined-empty').hidden,
    navActive: document.querySelector('#file-panel-add-kb').classList.contains('active')
  })`)
  check('空账号看到空提示', emptyPage.pageHidden === false && emptyPage.emptyHidden === false && emptyPage.navActive === true, emptyPage)

  await evaluate(`(() => {
    const input = document.querySelector('#ak-code')
    input.value = ${JSON.stringify(code)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('#ak-ok').click()
    return true
  })()`)
  await pause(1600)
  const joined = await evaluate(`({
    toast: document.querySelector('#toast').textContent,
    cards: Array.from(document.querySelectorAll('#joined-kb-list .joined-kb-card')).map((c) => ({
      title: c.querySelector('.joined-kb-title').textContent,
      meta: c.querySelector('.joined-kb-meta').textContent
    })),
    emptyHidden: document.querySelector('#joined-empty').hidden,
    errorHidden: document.querySelector('#ak-error').hidden
  })`)
  check('凭码加入后列表里出现这张卡', joined.cards.length === 1 && joined.cards[0].title === '共享验收', joined)
  check('卡片标出主人与只读', joined.cards[0].meta.includes('小艾') && joined.cards[0].meta.includes('只读'), joined)
  check('加入后空提示收起、无报错', joined.emptyHidden === true && joined.errorHidden === true, joined)

  await evaluate(`document.querySelector('#joined-kb-list .joined-kb-title').click()`)
  await pause(1600)
  const opened = await evaluate(`({
    badge: document.querySelector('.tab-entry-badge')?.textContent ?? null,
    tabNames: Array.from(document.querySelectorAll('.tab-entry-name')).map((n) => n.textContent),
    saveStatus: document.querySelector('#save-status')?.textContent ?? '',
    editable: document.querySelector('#editor .cm-content')?.getAttribute('contenteditable'),
    editorVisible: (() => {
      const el = document.querySelector('#editor')
      return !!el && el.offsetParent !== null
    })(),
    toast: document.querySelector('#toast')?.textContent ?? ''
  })`)
  check('标签上写着「只读」', opened.badge === '只读' && opened.tabNames.includes('共享验收'), opened)
  check('保存状态说清是只读', opened.saveStatus.includes('只读'), opened)
  check('编辑器进不去（contenteditable=false）', opened.editable === 'false', opened)
  check('打开共享库回到正文区（编辑器可见）', opened.editorVisible === true, opened)
  check('打开时提示了一句', opened.toast.includes('只能查看'), opened)

  // ── A：自己的库右键分享，弹窗里就是那串码 ──────────────────────────────
  await reloadAs(a.body.token, a.body.refreshToken, '小艾')
  await evaluate(`(async () => {
    const btn = document.querySelector('#file-list button[data-path="共享验收.md"]')
    if (!btn) return false
    const rect = btn.getBoundingClientRect()
    btn.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: rect.left + 8, clientY: rect.top + 8, button: 2
    }))
    await new Promise((r) => setTimeout(r, 400))
    return true
  })()`)
  await pause(600)
  const menu = await evaluate(`({
    hidden: document.querySelector('#context-menu').hidden,
    labels: Array.from(document.querySelectorAll('#context-menu button')).map((b) => b.textContent.trim())
  })`)
  check('右键菜单里有「分享（只读）」', menu.hidden === false && menu.labels.some((l) => l.includes('分享')), menu)

  await evaluate(`(async () => {
    const target = Array.from(document.querySelectorAll('#context-menu button'))
      .find((b) => b.textContent.includes('分享'))
    target.click()
    await new Promise((r) => setTimeout(r, 500))
    return true
  })()`)
  await pause(900)
  const dialog = await evaluate(`({
    hidden: document.querySelector('#share-kb-dialog').hidden,
    code: document.querySelector('#share-kb-code').value,
    selected: document.querySelector('#share-kb-code').selectionEnd === document.querySelector('#share-kb-code').value.length
  })`)
  check('分享弹窗打开且码已填入', dialog.hidden === false && dialog.code === code, dialog)
  check('码是自动全选的（方便直接 Ctrl+C）', dialog.selected === true, dialog)

  console.log(`\n界面验收通过：${passed} 项`)
} finally {
  child.kill()
  await pause(500)
  rmSync(profile, { recursive: true, force: true })
}
