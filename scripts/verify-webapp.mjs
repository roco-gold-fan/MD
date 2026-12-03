// 网页版界面验收：用 Edge 的 headless 模式开真浏览器，点真按钮，看真结果。
//
// 为什么不用 Electron：网页版是浏览器里的应用，Electron 跑的是桌面端。
// 桌面端那套 verify:* 脚本开的是 Electron 窗口，验不到网页版。
//
// 为什么不用 Playwright/Puppeteer：这个仓库不装它们（见 package.json），
// 多一个浏览器自动化依赖要背一整套下载与版本匹配。CDP 协议本身很简单，
// 起一个 headless Edge、用 WebSocket 说几句话就够用了。
//
// 前提：服务端已经起好（npm run server:start，端口 8787）。
// 用法：node scripts/verify-webapp.mjs
//
// 它验的是「界面行为对不对」，不是「代码写没写对」：
// 面板有没有那颗多余的「+」、新账号会不会被塞一份欢迎文件、
// 空编辑器能不能打字（不能：没文档可存，打进去也白打）。

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const BASE = process.env.WEBAPP_URL ?? 'http://127.0.0.1:8787/'
const PORT = 21987 + Math.floor(Math.random() * 200)

// 找一个能用的浏览器。Edge 装在 Windows 上是默认的，Chrome 也在常见位置。
const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
]

function browserBinary() {
  for (const path of CANDIDATES) {
    if (existsSync(path)) return path
  }
  throw new Error('找不到可用的浏览器（Edge 或 Chrome）。这台机器上装一个就能跑这个脚本。')
}

const results = []
const check = (name, ok, detail) => {
  results.push({ name, passed: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + JSON.stringify(detail)}`)
}

const profile = mkdtempSync(join(tmpdir(), 'colamd-webapp-verify-'))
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

  /** 在页面里跑一段表达式，返回它的值。页面自己报错就把异常带回来。 */
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    })
    if (result.exceptionDetails) {
      console.error('DIAG 失败的表达式：', expression)
      throw new Error(JSON.stringify(result.exceptionDetails))
    }
    return result.result.value
  }

  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url: BASE })
  await pause(2500)

  // 注册一个新账号：空账号才能看清「登录时会不会被塞一份欢迎文件」。
  const email = `verify-${Date.now()}@example.com`
  const password = 'verify-pass-2026'
  await evaluate(`(async () => {
    const toggle = document.querySelector('#auth-toggle')
    if (toggle.textContent.includes('注册')) toggle.click()
    await new Promise((r) => setTimeout(r, 200))
    document.querySelector('#auth-email').value = ${JSON.stringify(email)}
    document.querySelector('#auth-password').value = ${JSON.stringify(password)}
    document.querySelector('#auth-form').dispatchEvent(
      new Event('submit', { cancelable: true, bubbles: true })
    )
    return true
  })()`)
  await pause(3500)

  const afterLogin = await evaluate(`({
    authHidden: document.querySelector('#auth-screen').hidden,
    title: document.title,
    h1: document.querySelector('#auth-form h1').textContent.trim(),
    panelNewBtn: !!document.querySelector('#file-new-btn'),
    // side nav: knowledge / trash / settings; shared libs live under knowledge
    navItems: Array.from(document.querySelectorAll('.ws-nav-item')).map((b) => b.textContent.trim()),
    fileRows: Array.from(document.querySelectorAll('#file-list button[data-path]')).map((b) => b.dataset.path),
    tabEntries: Array.from(document.querySelectorAll('.tab-entry')).map((t) => t.textContent.trim()),
    editorDoc: document.querySelector('#editor .cm-content')?.cmTile?.root?.view?.state?.doc?.toString() ?? null,
    contenteditable: document.querySelector('#editor .cm-content')?.getAttribute('contenteditable') ?? null,
    placeholder: document.querySelector('#editor .cm-placeholder')?.textContent ?? null
  })`)

  check('登录后进入应用', afterLogin.authHidden === true, afterLogin)
  check('产品名是「明应开物」（登录页）', afterLogin.h1 === '明应开物', afterLogin.h1)
  check('产品名是「明应开物」（标签页）', String(afterLogin.title).includes('明应开物'), afterLogin.title)
  check('文件面板没有「+」新建按钮', afterLogin.panelNewBtn === false, afterLogin)
  check(
    '侧栏三项导航齐全',
    JSON.stringify(afterLogin.navItems) ===
      JSON.stringify(['知识库', '回收站', '设置']),
    afterLogin.navItems
  )

  // 共享来的库并入「知识库」列表：没有加入的库时这一段留空，加入入口是顶部「添加」按钮。

  const sharedPage = await evaluate(`({
    hasAddBtn: !!document.querySelector('#shared-add-btn'),
    addInNav: !!document.querySelector('.ws-nav-actions #shared-add-btn'),
    findInTitlebar: !!document.querySelector('#titlebar #search-btn'),
    sharedListHidden: document.querySelector('#shared-list')?.hidden
  })`)
  check(
    '共享库并入知识库列表（顶部「添加」；查找在顶栏）',
    sharedPage.hasAddBtn === true &&
      sharedPage.addInNav === false &&
      sharedPage.findInTitlebar === true &&
      sharedPage.sharedListHidden === false,
    sharedPage
  )

  await evaluate(`document.querySelector('#file-panel-files').click()`)
  await pause(400)
  check('新账号没有被塞进欢迎文件', afterLogin.fileRows.length === 0, afterLogin.fileRows)
  check('没有自动打开任何文档', afterLogin.tabEntries.length === 0, afterLogin.tabEntries)
  check('编辑器内容为空', afterLogin.editorDoc === '', afterLogin.editorDoc)
  check('空编辑器显示占位提示', !!afterLogin.placeholder, afterLogin.placeholder)
  check('空编辑器只读（没文档可存，打字也白打）', afterLogin.contenteditable === 'false', afterLogin.contenteditable)

  // 新建：侧栏那颗「新建」现在只做一件事——新建一篇空知识库（2026-11-10 改版）。
  // 以前它是弹一个「新建文件 / 上传文件」的菜单，现在弹的是问名字的对话框。
  const newKbDialog = await evaluate(`(async () => {
    document.querySelector('#new-doc-btn').click()
    await new Promise((r) => setTimeout(r, 500))
    const dialog = document.querySelector('#new-kb-dialog')
    return {
      hidden: dialog.hidden,
      hasInput: !!document.querySelector('#new-kb-name')
    }
  })()`)
  check(
    '「新建」弹出新建知识库对话框',
    newKbDialog.hidden === false && newKbDialog.hasInput === true,
    newKbDialog
  )

  await evaluate(`(async () => {
    const input = document.querySelector('#new-kb-name')
    input.value = '验收文档'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('#new-kb-ok').click()
    return true
  })()`)
  await pause(3000)
  const newKbDiag = await evaluate(`({
    toast: document.querySelector('#toast')?.textContent ?? '',
    toastHidden: document.querySelector('#toast')?.hidden,
    dialogHidden: document.querySelector('#new-kb-dialog')?.hidden
  })`)
  if (newKbDiag.toast) console.log('DIAG toast:', JSON.stringify(newKbDiag.toast))

  const afterCreate = await evaluate(`({
    fileRows: Array.from(document.querySelectorAll('#file-list button[data-path]')).map((b) => b.dataset.path),
    tabEntries: Array.from(document.querySelectorAll('.tab-entry')).map((t) => t.textContent.trim()),
    contenteditable: document.querySelector('#editor .cm-content').getAttribute('contenteditable')
  })`)
  check('新建的知识库出现在列表里', afterCreate.fileRows.includes('验收文档.md'), afterCreate.fileRows)
  check('新建后自动打开', afterCreate.tabEntries.includes('验收文档'), afterCreate.tabEntries)
  check('打开文档后编辑器解锁', afterCreate.contenteditable === 'true', afterCreate.contenteditable)

  // ─── 文档切换器在顶栏 ───────────────────────────────────────────────────
  //
  // 2026-11-12：切换器从正文左边那一列挪到顶栏（桌面端标签所在的位置）。
  // 位置这件事要有断言钉住：挪走容易，挪回来没人会发现。
  const switcher = await evaluate(`(() => {
    const inTitlebar = document.querySelector('#titlebar #tab-bar')
    const inOutline = document.querySelector('#editor-outline #tab-bar')
    const tab = document.querySelector('#titlebar #tab-bar .tab-entry')
    const bar = document.querySelector('#titlebar')
    const rect = tab?.getBoundingClientRect()
    const barRect = bar?.getBoundingClientRect()
    return {
      inTitlebar: !!inTitlebar,
      inOutline: !!inOutline,
      count: document.querySelectorAll('#titlebar #tab-bar .tab-entry').length,
      // 标签得真的落在顶栏那条横线上，不能飘在下面
      onTopRow: rect && barRect
        ? rect.top < barRect.bottom && rect.bottom > barRect.top
        : false,
      // 横向排：多个标签的 y 坐标要一样
      sameRow: [...document.querySelectorAll('#titlebar #tab-bar .tab-entry')]
        .map((t) => Math.round(t.getBoundingClientRect().top)),
      tag: tab?.textContent?.trim() ?? null
    }
  })()`)
  check('切换器在顶栏里', switcher.inTitlebar === true, switcher)
  check('切换器不在大纲列里了', switcher.inOutline === false, switcher)
  check('标签落在顶栏那条横线上', switcher.onTopRow === true, switcher)

  // ─── 大纲是浮层抽屉，正文不再被挖掉一列 ───────────────────────────────
  //
  // 2026-11-16：方案 D。大纲从正文左边实打实的一列（210px）改成浮层抽屉。
  // 这条断言盯三件事，每一件都曾经坏过：
  //   1. 大纲不占布局宽度——它一占，正文左边缘就跟标签条错开一整列，
  //      活动标签的纸色柱落在大纲上而不是通向正文；
  //   2. 活动标签的纸色开口正下方是正文；
  //   3. 抽屉展开时正文给它让位，不被盖住。
  const drawer = await evaluate(`(() => {
    const outline = document.querySelector('#editor-outline')
    const editor = document.querySelector('#editor')
    const active = document.querySelector('#titlebar #tab-bar .tab-entry.active')
    const content = document.querySelector('#editor .cm-content')
    const rect = (el) => el ? el.getBoundingClientRect() : null
    const oR = rect(outline)
    const eR = rect(editor)
    const aR = rect(active)
    // 活动标签正下方那一像素属于谁
    let below = null
    if (aR) {
      const x = aR.left + aR.width / 2
      const el = document.elementFromPoint(x, aR.bottom + 4)
      below = el ? (el.id || el.className || el.tagName) : null
    }
    return {
      position: outline ? getComputedStyle(outline).position : null,
      outlineLeft: oR ? Math.round(oR.left) : null,
      editorLeft: eR ? Math.round(eR.left) : null,
      // 抽屉在展开态时应当贴着正文左边缘；收起态则滑出到屏幕外
      open: outline?.classList.contains('open') ?? null,
      bodyOpen: document.body.classList.contains('outline-open'),
      belowActiveTab: below,
      belowIsEditor: !!below && !!editor && (
        below === 'editor' ||
        below === 'cm-editor' ||
        below === 'cm-scroller' ||
        below === 'cm-content' ||
        (typeof below === 'string' && below.indexOf('cm-') === 0)
      ),
      contentLeft: content ? Math.round(content.getBoundingClientRect().left) : null
    }
  })()`)
  check('大纲是浮层，不占布局宽度', drawer.position === 'absolute', drawer)
  check('大纲默认收着', drawer.open === false && drawer.bodyOpen === false, drawer)
  // 收起态的抽屉滑出屏幕外，不该在正文那一列上留着。
  // 这一条盯的是「标签条的起点跟正文左边缘对齐」：大纲不占布局宽度时，
  // 活动标签的纸色柱下方才是正文，而不是大纲。
  check('活动标签的开口正下方是正文', drawer.belowIsEditor === true, drawer)
  check(
    '收起时抽屉不压在正文上',
    drawer.outlineLeft !== null && drawer.editorLeft !== null
      ? drawer.outlineLeft + 240 <= drawer.editorLeft
      : false,
    drawer
  )

  // 展开抽屉，正文要让开
  const opened = await evaluate(`(async () => {
    document.querySelector('#outline-toggle-btn').click()
    await new Promise((r) => setTimeout(r, 500))
    const outline = document.querySelector('#editor-outline')
    const editor = document.querySelector('#editor')
    const content = document.querySelector('#editor .cm-content')
    const oR = outline.getBoundingClientRect()
    const eR = editor.getBoundingClientRect()
    const cR = content.getBoundingClientRect()
    return {
      open: outline.classList.contains('open'),
      bodyOpen: document.body.classList.contains('outline-open'),
      outlineLeft: Math.round(oR.left),
      outlineRight: Math.round(oR.right),
      editorPadLeft: getComputedStyle(editor).paddingLeft,
      contentLeft: Math.round(cR.left),
      contentRight: Math.round(cR.right),
      // 正文文字列不能在抽屉底下：文字列左边缘要落在抽屉右边缘之后
      contentClear: Math.round(cR.left) >= Math.round(oR.right) - 1
    }
  })()`)
  check('点顶栏那颗能把大纲拉出来', opened.open === true && opened.bodyOpen === true, opened)
  check('抽屉展开后正文给它让位', opened.contentClear === true, opened)

  // 再收回去
  const reclosed = await evaluate(`(async () => {
    document.querySelector('#editor-outline-collapse').click()
    await new Promise((r) => setTimeout(r, 500))
    const outline = document.querySelector('#editor-outline')
    const editor = document.querySelector('#editor')
    const content = document.querySelector('#editor .cm-content')
    return {
      open: outline.classList.contains('open'),
      bodyOpen: document.body.classList.contains('outline-open'),
      editorPadLeft: getComputedStyle(editor).paddingLeft,
      contentLeft: Math.round(content.getBoundingClientRect().left)
    }
  })()`)
  check('抽屉里那颗能把它收回去', reclosed.open === false && reclosed.bodyOpen === false, reclosed)
  check('收回去后正文回到原位', reclosed.editorPadLeft === '0px', reclosed)

  // 打字并确认落库，字节一致。
  await evaluate(`(async () => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: '# 验收标题\\n\\n正文一行。\\n' }
    })
    return true
  })()`)
  await pause(2500)

  const saved = await evaluate(`(async () => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const list = await (await fetch('/api/documents/all', { headers })).json()
    const found = list.documents.some((d) => d.path === '验收文档.md')
    const full = await (await fetch('/api/documents/by-path?path=' + encodeURIComponent('验收文档.md'), { headers })).json()
    return {
      editorText: view.state.doc.toString(),
      storedText: full.document ? full.document.content : null,
      found
    }
  })()`)
  check('新文档已入库', saved.found === true, saved)
  check('正文与编辑器字节一致', saved.editorText === saved.storedText, {
    editor: saved.editorText,
    stored: saved.storedText
  })

  // ─── 面板是扁平的，没有文件夹 ─────────────────────────────────────────
  //
  // 2026-11-09 去掉文件夹功能。判据：列表里没有目录节点，
  // 右键菜单里没有「在此文件夹中新建」这类入口。
  const flatPanel = await evaluate(`(async () => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access'), 'content-type': 'application/json' }
    await fetch('/api/documents', {
      method: 'POST', headers,
      body: JSON.stringify({ path: '子目录/里的文档.md', content: '子目录里的内容。\\n' })
    })
    await new Promise((r) => setTimeout(r, 800))
    const btn = Array.from(document.querySelectorAll('#file-list button'))
      .find((b) => b.dataset.path === '验收文档.md')
    btn.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 200, clientY: 200
    }))
    await new Promise((r) => setTimeout(r, 500))
    const menu = document.querySelector('#context-menu')
    return {
      rows: Array.from(document.querySelectorAll('#file-list button')).map((b) => ({
        path: b.dataset.path,
        kind: b.dataset.kind ?? null,
        name: b.querySelector('.file-entry-name')?.textContent ?? '',
        dir: b.querySelector('.file-entry-dir')?.textContent ?? ''
      })),
      menuItems: Array.from(menu.querySelectorAll('button')).map((b) => b.textContent)
    }
  })()`)
  check('列表里没有目录节点', flatPanel.rows.every((r) => r.kind !== 'directory'), flatPanel.rows)
  check('列表里没有「返回上级」', !flatPanel.rows.some((r) => r.kind === 'parent'), flatPanel.rows)
  check('子目录文档也在同一个列表里', flatPanel.rows.some((r) => r.path === '子目录/里的文档.md'), flatPanel.rows)
  check(
    '子目录文档显示所在路径',
    flatPanel.rows.find((r) => r.path === '子目录/里的文档.md')?.dir === '子目录',
    flatPanel.rows
  )
  check(
    '右键菜单里没有文件夹相关项',
    !flatPanel.menuItems.some((t) => t.includes('文件夹')),
    flatPanel.menuItems
  )

  // ─── 文档链接 ───────────────────────────────────────────────────────────
  //
  // 每一篇文档都有一个独有链接（`/d/<id>`）。a 文档的链接放进 b 文档里，
  // 在 b 文档里点它能跳到 a 文档。这一段走的是真实路径：
  // 右键菜单 → 选文档 → 点链接 → 跳过去。
  const docLink = await evaluate(`(async () => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const list = await (await fetch('/api/documents/all', { headers })).json()
    const target = list.documents.find((d) => d.path === '验收文档.md')
    const holder = list.documents.find((d) => d.path === '子目录/里的文档.md')
    return { targetId: target?.id ?? null, holderId: holder?.id ?? null }
  })()`)
  check('两篇文档都有 id', !!docLink.targetId && !!docLink.holderId, docLink)

  // 在 b 文档里选中一段，右键菜单里选「链接到文档」→ 挑 a 文档。
  const placedLink = await evaluate(`(async () => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    // 先打开 b 文档（链接的宿主）
    const btn = Array.from(document.querySelectorAll('#file-list button'))
      .find((b) => b.dataset.path === '子目录/里的文档.md')
    btn.click()
    await new Promise((r) => setTimeout(r, 1500))
    // 选中第一段
    const line = view.state.doc.line(1)
    view.dispatch({ selection: { anchor: line.from, head: line.to } })
    view.focus()
    const coords = view.coordsAtPos(view.state.selection.main.from)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    await new Promise((r) => setTimeout(r, 600))
    const menu = document.querySelector('.anchor-menu')
    const titles = Array.from(menu?.querySelectorAll('.anchor-menu-title') ?? []).map((t) => t.textContent)
    const buttons = Array.from(menu?.querySelectorAll('button') ?? []).map((b) => b.textContent)
    return { hidden: menu?.hidden, titles, buttons }
  })()`)
  check('右键菜单里有「链接到文档」这一组', placedLink.titles.some((t) => t.includes('链接到文档')), placedLink)
  check(
    '「链接到文档」列出了别的文档',
    placedLink.buttons.some((b) => b.includes('验收文档')),
    placedLink.buttons
  )

  const linked = await evaluate(`(async () => {
    const btn = Array.from(document.querySelectorAll('.anchor-menu button'))
      .find((b) => b.textContent.includes('验收文档'))
    if (!btn) throw new Error('菜单里没有那篇文档')
    btn.click()
    await new Promise((r) => setTimeout(r, 800))
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    const text = view.state.doc.toString()
    return {
      text,
      links: Array.from(document.querySelectorAll('#editor .cm-md-link')).map((a) => a.getAttribute('data-href'))
    }
  })()`)
  // 用字符串判断而不是正则：这份脚本里的正则要在模板字符串里再过一层，
  // 转义层级一多就容易写错（之前就栽过一次）。
  check('文字变成了文档链接', linked.text.includes('](/d/'), JSON.stringify(linked.text).slice(0, 200))
  check('链接文字没变', linked.text.includes('子目录里的内容。'), JSON.stringify(linked.text).slice(0, 200))
  check('链接指向那篇文档的 id', linked.links.some((h) => h === '/d/' + docLink.targetId), linked.links)

  // 点链接 → 跳到 a 文档
  const jumped = await evaluate(`(async () => {
    const link = document.querySelector('#editor .cm-md-link')
    if (!link) return { ok: false, reason: 'no link element' }
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await new Promise((r) => setTimeout(r, 2000))
    return {
      ok: true,
      title: document.title,
      tabs: Array.from(document.querySelectorAll('.tab-entry')).map((t) => t.textContent.trim())
    }
  })()`)
  check('点文档链接跳到了那篇文档', jumped.title.includes('验收文档'), jumped)

  // 光标不在任何词上（这里放在正文末尾的空行）也要能放置文档链接：
  // 没有文字可选时，用目标文档的标题当链接文字直接插进去。
  const menuAtEmptyCaret = await evaluate(`(async () => {
    const btn = Array.from(document.querySelectorAll('#file-list button'))
      .find((b) => b.dataset.path === '子目录/里的文档.md')
    btn.click()
    await new Promise((r) => setTimeout(r, 1500))
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    const end = view.state.doc.length
    view.dispatch({ selection: { anchor: end } })
    view.focus()
    const coords = view.coordsAtPos(end)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    await new Promise((r) => setTimeout(r, 1200))
    const menu = document.querySelector('.anchor-menu')
    return {
      hidden: menu?.hidden,
      buttons: Array.from(menu?.querySelectorAll('button') ?? []).map((b) => b.textContent)
    }
  })()`)
  check(
    '光标不在词上时，链接到文档照样可用',
    menuAtEmptyCaret.buttons.some((b) => b.includes('验收文档')),
    menuAtEmptyCaret
  )

  const directInsert = await evaluate(`(async () => {
    const btn = Array.from(document.querySelectorAll('.anchor-menu button'))
      .find((b) => b.textContent.includes('验收文档'))
    if (!btn) throw new Error('菜单里没有那篇文档')
    btn.click()
    await new Promise((r) => setTimeout(r, 800))
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    return {
      text: view.state.doc.toString(),
      links: Array.from(document.querySelectorAll('#editor .cm-md-link')).map((a) => a.getAttribute('data-href'))
    }
  })()`)
  check(
    '没有选中文字时，直接插入标题链接',
    directInsert.text.includes('[验收文档](/d/' + docLink.targetId + ')'),
    JSON.stringify(directInsert.text).slice(-160)
  )

  // ─── 段落锚点：右键点哪段，锚点就设在哪段 ─────────────────────────────────
  //
  // 2026-11-09 报的：光标停在别处时右键 A 段、点「生成链接」，锚点却落在了
  // 上一次光标所在的地方；接着在 B 段「放置链接」，菜单里根本没有 A 段。
  // 两个原因叠在一起：右键不落光标（菜单里的动作只认 selection.head），
  // 以及不给名字时拿整篇文档开头当名字——同一篇里两个锚点必然重名，
  // 而重名按「第一个赢」，后设的那个等于不存在。
  const anchorFlow = await evaluate(`(async () => {
    const headers = {
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access'),
      'content-type': 'application/json'
    }
    const body = '# 标题\\n\\n第一段是甲的正文内容，用来当锚点。\\n\\n第二段是乙的正文内容，用来放链接。\\n'
    await fetch('/api/documents', {
      method: 'POST', headers,
      body: JSON.stringify({ path: '锚点测试.md', content: body })
    })
    await new Promise((r) => setTimeout(r, 800))
    const entry = Array.from(document.querySelectorAll('#file-list button'))
      .find((b) => b.dataset.path === '锚点测试.md')
    if (!entry) return { ok: false, reason: 'no doc entry' }
    entry.click()
    await new Promise((r) => setTimeout(r, 1600))
    const view = document.querySelector('#editor .cm-content').cmTile.root.view

    const rightClickLine = async (n) => {
      const line = view.state.doc.line(n)
      const pos = line.from + Math.min(2, line.length)
      const coords = view.coordsAtPos(pos)
      const el = document.elementFromPoint(coords.left, coords.top + 4) || view.contentDOM
      el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.top + 4, button: 2
      }))
      await new Promise((r) => setTimeout(r, 900))
    }
    const clickMenu = (needle) => {
      const btn = Array.from(document.querySelectorAll('.anchor-menu button'))
        .find((b) => b.textContent.includes(needle))
      if (!btn) return false
      btn.click()
      return true
    }
    const ids = () => {
      const text = view.state.doc.toString()
      const out = []
      const re = /\\{#([^}]+)\\}/g
      let m = null
      while ((m = re.exec(text)) !== null) {
        out.push({ id: m[1], line: text.slice(0, m.index).split('\\n').length })
      }
      return out
    }

    // 光标先停在第二段，再去第一段右键：模拟「上一次光标在别处」。
    const second = view.state.doc.line(5)
    view.dispatch({ selection: { anchor: second.from + 2 } })
    await rightClickLine(3)
    const caretAfterRightClick = view.state.doc.lineAt(view.state.selection.main.head).number
    const madeFirst = clickMenu('生成链接')
    await new Promise((r) => setTimeout(r, 700))
    const firstIds = ids()

    // 同一篇里再给第二段生成一个锚点，同样不命名。
    await rightClickLine(5)
    const madeSecond = clickMenu('生成链接')
    await new Promise((r) => setTimeout(r, 700))
    const allIds = ids()

    // 回到第二段右键，看菜单里有没有第一段那个锚点。
    await rightClickLine(5)
    const menuButtons = Array.from(document.querySelectorAll('.anchor-menu button')).map((b) => b.textContent)
    const placed = clickMenu('第一段')
    await new Promise((r) => setTimeout(r, 700))
    return {
      ok: true,
      caretAfterRightClick,
      madeFirst,
      madeSecond,
      placed,
      firstIds,
      allIds,
      menuButtons,
      finalText: view.state.doc.toString()
    }
  })()`)
  check(
    '右键就把光标落到点到的那一段',
    anchorFlow.caretAfterRightClick === 3,
    anchorFlow.caretAfterRightClick
  )
  check(
    '锚点设在了右键点的那一段',
    (anchorFlow.firstIds ?? []).some((item) => item.line === 3),
    anchorFlow.firstIds
  )
  check(
    '同一篇里两个不命名的锚点不会重名',
    (anchorFlow.allIds ?? []).length === 2 && anchorFlow.allIds[0].id !== anchorFlow.allIds[1].id,
    anchorFlow.allIds
  )
  check(
    'B 段右键能看到 A 段的锚点',
    (anchorFlow.menuButtons ?? []).some((b) => b.includes('第一段')),
    anchorFlow.menuButtons
  )
  check(
    '放置链接指向 A 段的锚点',
    (anchorFlow.allIds ?? []).length === 2 &&
      String(anchorFlow.finalText ?? '').includes('](#' + anchorFlow.allIds[0].id + ')'),
    JSON.stringify(anchorFlow.finalText ?? '').slice(-200)
  )

  // 右键菜单：打开、重命名、删除、复制链接都在。
  const contextMenu = await evaluate(`(async () => {
    const btn = Array.from(document.querySelectorAll('#file-list button'))
      .find((b) => b.dataset.path === '验收文档.md')
    btn.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 200, clientY: 200
    }))
    await new Promise((r) => setTimeout(r, 500))
    const menu = document.querySelector('#context-menu')
    return {
      hidden: menu.hidden,
      items: Array.from(menu.querySelectorAll('button')).map((b) => b.textContent)
    }
  })()`)
  check('文件右键菜单正常', contextMenu.hidden === false && contextMenu.items.length >= 4, contextMenu)

  // ─── 复制链接 ─────────────────────────────────────────────────────────────
  //
  // 文件面板右键里的「复制链接」复制的是一整段 markdown 链接，
  // 粘到别的文档里就是一个能点的链接。判据有三层：
  // 菜单里是「复制链接」而不是「复制路径」；
  // 剪贴板里确实是一段指向那篇文档的链接，且不带锚点；
  // 把它放进另一篇文档，点了能跳过去。
  //
  // 剪贴板要读写权限：headless 默认不给，用 CDP 授一次。
  await send('Browser.grantPermissions', {
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
    origin: new URL(BASE).origin
  })
  await send('Page.bringToFront')

  const copied = await evaluate(`(async () => {
    const btn = Array.from(document.querySelectorAll('#file-list button'))
      .find((b) => b.dataset.path === '验收文档.md')
    btn.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 200, clientY: 200
    }))
    await new Promise((r) => setTimeout(r, 500))
    const menu = document.querySelector('#context-menu')
    const items = Array.from(menu.querySelectorAll('button')).map((b) => b.textContent)
    const item = Array.from(menu.querySelectorAll('button')).find((b) => b.textContent.includes('复制链接'))
    if (!item) return { items, clip: '' }
    item.click()
    await new Promise((r) => setTimeout(r, 800))
    let clip = ''
    try {
      clip = await navigator.clipboard.readText()
    } catch (error) {
      clip = 'CLIPBOARD_ERROR:' + error.message
    }
    return { items, clip }
  })()`)
  check('文件右键菜单里有「复制链接」', copied.items.some((t) => t.includes('复制链接')), copied.items)
  check('文件右键菜单里没有「复制路径」', !copied.items.some((t) => t.includes('复制路径')), copied.items)
  check(
    '剪贴板里是一段指向那篇文档的 markdown 链接',
    copied.clip.includes('](/d/' + docLink.targetId + ')'),
    copied.clip
  )
  check('文档链接不带锚点', !copied.clip.includes('#'), copied.clip)

  // ─── 复制被拦时的兜底 ──────────────────────────────────────────────────
  //
  // 在内嵌浏览器里 navigator.clipboard.writeText 会被拒（实测就是这样）。
  // 只写这一个 API 的话，用户拿到的是「复制失败，链接是 …」——剪贴板里还是空的。
  // 判据：把自动复制那几条路全堵死之后，链接仍要有去处——
  // 也就是弹出手动复制窗，把链接选中摆在用户面前。
  //
  // 为什么连 execCommand 也一起堵：headless 里 execCommand('copy') 会
  // 「返回成功却没真写进剪贴板」，只堵 writeText 的话，代码以为复制成功了，
  // 手动复制窗就不会弹——测出来的是环境的毛病，不是产品的毛病。
  // 两条都堵死，测的才是第三级兜底本身。
  const blockedCopy = await evaluate(`(async () => {
    const clip = navigator.clipboard
    const realWrite = clip.writeText.bind(clip)
    const realExec = document.execCommand.bind(document)
    const marker = 'prefill-' + Date.now()
    try {
      await realWrite(marker)
    } catch {}
    Object.defineProperty(clip, 'writeText', {
      configurable: true,
      value: () => Promise.reject(new Error('blocked by test'))
    })
    document.execCommand = () => false
    try {
      const btn = Array.from(document.querySelectorAll('#file-list button'))
        .find((b) => b.dataset.path === '验收文档.md')
      btn.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: 200, clientY: 200
      }))
      await new Promise((r) => setTimeout(r, 500))
      const item = Array.from(document.querySelectorAll('#context-menu button'))
        .find((b) => b.textContent.includes('复制链接'))
      if (!item) return { ok: false, reason: 'no copy item' }
      item.click()
      await new Promise((r) => setTimeout(r, 800))
      let text = ''
      try {
        text = await clip.readText()
      } catch (error) {
        text = 'READ_ERROR:' + error.message
      }
      // 手动复制窗是后插进 body 的，页面里另有几张静态的 .dialog-mask，
      // 按 class 找会抓到别的卡片——按那颗输入框的 id 找。
      const manual = document.querySelector('#manual-copy-text')?.value ?? null
      return { text, marker, manual, toast: document.querySelector('#toast')?.textContent ?? '' }
    } finally {
      delete clip.writeText
      clip.writeText = realWrite
      document.execCommand = realExec
      // 收尾：关掉手动复制窗，把剪贴板复原成那条链接。
      document.querySelector('#manual-copy-close')?.click()
      try {
        await realWrite('[验收文档](/d/' + ${JSON.stringify(docLink.targetId)} + ')')
      } catch {}
    }
  })()`)
  // 判据：手动复制窗里摆着那条链接就算过（自动那两条路都被堵死了）。
  check(
    'Clipboard API 被拦时，链接仍有去处',
    (blockedCopy.manual ?? '').includes('](/d/' + docLink.targetId + ')'),
    blockedCopy
  )
  check(
    '被拦时不再只说「复制失败」',
    !String(blockedCopy.toast).includes('复制失败'),
    blockedCopy.toast
  )

  // 把剪贴板里的链接放进一篇空文档，点它，看它跳不跳得过去。
  // 用新文档做宿主：里面只有这一条链接，点了能跳过去就说明是这条链接管用。
  const pasted = await evaluate(`(async () => {
    const headers = {
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access'),
      'content-type': 'application/json'
    }
    await fetch('/api/documents', {
      method: 'POST', headers,
      body: JSON.stringify({ path: '粘贴宿主.md', content: '' })
    })
    await new Promise((r) => setTimeout(r, 1200))
    const btn = Array.from(document.querySelectorAll('#file-list button'))
      .find((b) => b.dataset.path === '粘贴宿主.md')
    if (!btn) return { ok: false, reason: 'no host doc' }
    btn.click()
    await new Promise((r) => setTimeout(r, 1500))
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    const text = await navigator.clipboard.readText()
    // 真粘贴：带剪贴板内容的 paste 事件。
    const dt = new DataTransfer()
    dt.setData('text/plain', text)
    view.contentDOM.dispatchEvent(new ClipboardEvent('paste', {
      clipboardData: dt, bubbles: true, cancelable: true
    }))
    await new Promise((r) => setTimeout(r, 800))
    let doc = view.state.doc.toString()
    // 有些环境不派发合成的 paste 事件，兜底直接写入同样的字节。
    if (!doc.includes('](/d/')) {
      view.dispatch({ changes: { from: 0, insert: text } })
      await new Promise((r) => setTimeout(r, 800))
      doc = view.state.doc.toString()
    }
    return {
      ok: true,
      doc,
      links: Array.from(document.querySelectorAll('#editor .cm-md-link')).map((a) => a.getAttribute('data-href'))
    }
  })()`)
  check('复制来的链接进了宿主文档', pasted.ok === true && pasted.doc.includes('](/d/' + docLink.targetId + ')'), pasted)
  check('宿主文档里画出来的是文档链接', (pasted.links ?? []).includes('/d/' + docLink.targetId), pasted.links)

  const jumpedByPaste = await evaluate(`(async () => {
    const link = document.querySelector('#editor .cm-md-link')
    if (!link) return { ok: false, reason: 'no link element' }
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await new Promise((r) => setTimeout(r, 2000))
    return { ok: true, title: document.title }
  })()`)
  check('点复制来的链接跳到了那篇文档', jumpedByPaste.title.includes('验收文档'), jumpedByPaste)

  // 回收站：第三个 tab 还在，切过去能加载，搜索框要藏起来。
  const trashState = await evaluate(`(async () => {
    document.querySelector('#file-panel-trash').click()
    await new Promise((r) => setTimeout(r, 800))
    const list = document.querySelector('#trash-list')
    return {
      hidden: list.hidden,
      searchHidden: document.querySelector('#file-search-wrap').hidden
    }
  })()`)
  check('回收站 tab 可切换', trashState.hidden === false, trashState)
  check('切到回收站时搜索框隐藏', trashState.searchHidden === true, trashState)

  // ─── 多格式 ──────────────────────────────────────────────────────────────
  //
  // 关键点：JSON / HTML 必须走**源码模式**。
  // 如果还套着 markdown 的所见即所得装饰层，JSON 会被画成「段落 + 链接」，
  // HTML 会被整块渲染成一个 widget——用户看到的就不是自己写的代码了。
  // 判据：编辑器里出现的是原始文本（能看到 `<`、`{`、引号这些字符），
  // 而且没有 markdown 的渲染标记（.cm-md-* 那批类）。

  await evaluate(`(async () => {
    document.querySelector('#file-panel-files').click()
    await new Promise((r) => setTimeout(r, 300))
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access'), 'content-type': 'application/json' }
    await fetch('/api/documents', {
      method: 'POST', headers,
      body: JSON.stringify({ path: '数据.json', content: '{\\n  "名称": "明应开物",\\n  "版本": 2\\n}\\n' })
    })
    await fetch('/api/documents', {
      method: 'POST', headers,
      body: JSON.stringify({ path: '页面.html', content: '<!DOCTYPE html>\\n<html>\\n<body><h1>标题</h1><p>段落</p></body>\\n</html>\\n' })
    })
    return true
  })()`)
  await pause(1500)

  const jsonView = await evaluate(`(async () => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const res = await fetch('/api/documents/by-path?path=' + encodeURIComponent('数据.json'), { headers })
    const json = await res.json()
    // 直接打开：走前端的 openDocument 路径（点列表里的条目）
    const btn = Array.from(document.querySelectorAll('#file-list button')).find((b) => b.dataset.path === '数据.json')
    btn.click()
    await new Promise((r) => setTimeout(r, 1500))
    const content = document.querySelector('#editor .cm-content')
    const view = content.cmTile.root.view
    return {
      text: view.state.doc.toString(),
      stored: json.document.content,
      // markdown 装饰层的痕迹：有就说明套错层了
      mdClasses: Array.from(content.querySelectorAll('[class*="cm-md-"]')).length,
      // 源码模式下应该有该语言的高亮 span
      highlightSpans: content.querySelectorAll('span[class*="ͼ"]').length,
      lineTexts: Array.from(content.querySelectorAll('.cm-line')).map((l) => l.textContent)
    }
  })()`)
  check('JSON 打开后正文原样', jsonView.text === jsonView.stored, {
    shown: jsonView.text,
    stored: jsonView.stored
  })
  // 「显示原始字符」看的是整份渲染出来的文本：JSON 是多行的，
  // 不能要求某一行里同时出现 `{` 和 `"`（`{` 单独占一行）。
  const jsonShown = jsonView.lineTexts.join('\n')
  check(
    'JSON 显示原始字符（不是渲染后的样子）',
    jsonShown.includes('{') && jsonShown.includes('"名称"'),
    jsonView.lineTexts
  )
  check('JSON 没套 markdown 装饰层', jsonView.mdClasses === 0, { mdClasses: jsonView.mdClasses })
  check('JSON 有语法高亮', jsonView.highlightSpans > 0, { spans: jsonView.highlightSpans })

  const htmlView = await evaluate(`(async () => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const res = await fetch('/api/documents/by-path?path=' + encodeURIComponent('页面.html'), { headers })
    const json = await res.json()
    const btn = Array.from(document.querySelectorAll('#file-list button')).find((b) => b.dataset.path === '页面.html')
    btn.click()
    await new Promise((r) => setTimeout(r, 1500))
    const content = document.querySelector('#editor .cm-content')
    const view = content.cmTile.root.view
    return {
      text: view.state.doc.toString(),
      stored: json.document.content,
      mdClasses: Array.from(content.querySelectorAll('[class*="cm-md-"]')).length,
      // HTML 被 markdown 认成 HTMLBlock 时会渲染成一个 widget：那就没有 .cm-line 了
      lineCount: content.querySelectorAll('.cm-line').length,
      lineTexts: Array.from(content.querySelectorAll('.cm-line')).map((l) => l.textContent)
    }
  })()`)
  check('HTML 打开后正文原样', htmlView.text === htmlView.stored, {
    shown: htmlView.text,
    stored: htmlView.stored
  })
  check('HTML 显示源码而不是渲染结果', htmlView.lineTexts.some((l) => l.includes('<h1>')), htmlView.lineTexts)
  check('HTML 没套 markdown 装饰层', htmlView.mdClasses === 0, { mdClasses: htmlView.mdClasses })
  check('HTML 没有被渲染成单个 widget', htmlView.lineCount > 3, { lines: htmlView.lineCount })

  // 改 JSON 的内容并保存，确认字节一致（这条纪律对所有格式都一样）。
  const jsonSaved = await evaluate(`(async () => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    // 先切回 JSON
    const btn = Array.from(document.querySelectorAll('#file-list button')).find((b) => b.dataset.path === '数据.json')
    btn.click()
    await new Promise((r) => setTimeout(r, 1500))
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '{\\n  "改过了": true\\n}\\n' } })
    await new Promise((r) => setTimeout(r, 2500))
    const res = await fetch('/api/documents/by-path?path=' + encodeURIComponent('数据.json'), { headers })
    const json = await res.json()
    return {
      editorText: view.state.doc.toString(),
      storedText: json.document.content
    }
  })()`)
  check('JSON 改动能存进去且字节一致', jsonSaved.editorText === jsonSaved.storedText, {
    editor: jsonSaved.editorText,
    stored: jsonSaved.storedText
  })

  // 切标签：markdown ↔ JSON 来回切，格式必须跟着文档走。
  //
  // 这条专门盯一个坑：切标签时编辑器状态是存下来再恢复的
  // （captureActiveTab / restoreEditorState）。如果恢复的那份状态里
  // 带着上一个文档的装饰层，切回来的 JSON 就会被 markdown 装饰层画一遍。
  const tabSwitch = await evaluate(`(async () => {
    const content = document.querySelector('#editor .cm-content')
    const view = content.cmTile.root.view
    const clickPath = async (path) => {
      const btn = Array.from(document.querySelectorAll('#file-list button')).find((b) => b.dataset.path === path)
      btn.click()
      await new Promise((r) => setTimeout(r, 1500))
    }
    const snapshot = () => ({
      text: view.state.doc.toString(),
      mdClasses: content.querySelectorAll('[class*="cm-md-"]').length
    })

    await clickPath('验收文档.md')
    const md = snapshot()
    await clickPath('数据.json')
    const json = snapshot()
    await clickPath('验收文档.md')
    const mdAgain = snapshot()
    await clickPath('数据.json')
    const jsonAgain = snapshot()
    return { md, json, mdAgain, jsonAgain }
  })()`)
  check('切到 markdown 文档是所见即所得', tabSwitch.md.mdClasses > 0, tabSwitch.md)
  check('切到 JSON 文档仍是源码模式', tabSwitch.json.mdClasses === 0, tabSwitch.json)
  check('来回切换后 markdown 仍是所见即所得', tabSwitch.mdAgain.mdClasses > 0, tabSwitch.mdAgain)
  check('来回切换后 JSON 仍是源码模式', tabSwitch.jsonAgain.mdClasses === 0, tabSwitch.jsonAgain)
  check('来回切换后 JSON 正文没变', tabSwitch.jsonAgain.text === tabSwitch.json.text, {
    first: tabSwitch.json.text,
    second: tabSwitch.jsonAgain.text
  })

  // ─── 上传 ────────────────────────────────────────────────────────────────
  //
  // 上传入口在知识库页标题右边（2026-11-11 补回：11-10 的界面改版把「新建」
  // 改成新建知识库弹窗时，上传那颗按钮跟着旧菜单一起没了，整条上传链路
  // 却还在——用户没法上传，但代码还等着被调用）。
  const uploadEntry = await evaluate(`(() => {
    const btn = document.querySelector('#upload-files-btn')
    return { exists: !!btn, aria: btn?.getAttribute('aria-label') ?? '' }
  })()`)
  check('知识库页有「上传文件」入口', uploadEntry.exists === true, uploadEntry)
  check(
    '上传入口标着「上传文件」',
    uploadEntry.aria.includes('上传') || uploadEntry.aria.includes('Upload'),
    uploadEntry
  )

  // 上传：造一个 File 塞进那个隐藏的 input，触发 change。
  const uploadResult = await evaluate(`(async () => {
    const input = document.querySelector('#file-upload-input')
    const file = new File(['{\\n  "上传的": 1\\n}\\n'], '上传的.json', { type: 'application/json' })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 2500))
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const list = await (await fetch('/api/documents/all', { headers })).json()
    const found = list.documents.find((d) => d.path === '上传的.json')
    return {
      found: !!found,
      title: document.title,
      tabEntries: Array.from(document.querySelectorAll('.tab-entry')).map((t) => t.textContent.trim())
    }
  })()`)
  check('上传的文件入库了', uploadResult.found === true, uploadResult)
  check('上传后自动打开', uploadResult.tabEntries.includes('上传的'), uploadResult.tabEntries)

  // HTML 走同一个上传入口：不能被 canUpload 拦掉，存进去要原样，打开是源码模式。
  const htmlUpload = await evaluate(`(async () => {
    const input = document.querySelector('#file-upload-input')
    const html = '<!DOCTYPE html>\\n<html>\\n<body><h1>上传的页面</h1></body>\\n</html>\\n'
    const file = new File([html], '上传的页面.html', { type: 'text/html' })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 2500))
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const stored = await (await fetch('/api/documents/by-path?path=' + encodeURIComponent('上传的页面.html'), { headers })).json()
    const lines = Array.from(document.querySelectorAll('.cm-line')).map((l) => l.textContent)
    return {
      storedOk: stored.document?.content === html,
      opensAsSource: lines.some((l) => l.includes('<h1>上传的页面</h1>')),
      noMarkdownLayer: document.querySelectorAll('[class*="cm-md-"]').length === 0
    }
  })()`)
  check('HTML 文件能通过上传入口入库且原样存储', htmlUpload.storedOk === true, htmlUpload)
  check('上传的 HTML 以源码模式打开', htmlUpload.opensAsSource === true, htmlUpload)
  check('上传的 HTML 没套 markdown 装饰层', htmlUpload.noMarkdownLayer === true, htmlUpload)

  // 「预览 / 源码」切换：只在 HTML 文档上出现，预览是 sandbox iframe 里的渲染结果。
  //
  // 2026-11-09 修过一个「第一份 HTML 能预览，之后全是空白」的 bug：同一个 iframe
  // 第二次赋 srcdoc 不再触发导航。只断言 srcdoc 里有没有那串字是测不出来的——
  // 字符串确实写进去了，屏幕上却什么都没有。所以这里让预览页自己 postMessage
  // 回声：只有预览真的渲染过、脚本真的跑起来，才收得到那条消息。
  await evaluate(`(() => {
    window.__pvMsgs = []
    window.addEventListener('message', (e) => {
      if (typeof e.data === 'string' &&
        (e.data.indexOf('PVRENDER-') === 0 || e.data.indexOf('PVGUARD') === 0)) {
        window.__pvMsgs.push(e.data)
      }
    })
    return true
  })()`)

  const pvDocs = await evaluate(`(async () => {
    const headers = {
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access'),
      'content-type': 'application/json'
    }
    const make = async (path, tag) => {
      const content = '<!DOCTYPE html><html><body><h1>' + tag +
        '</h1><script>parent.postMessage("PVRENDER-' + tag + '","*")</script></body></html>'
      await fetch('/api/documents', { method: 'POST', headers, body: JSON.stringify({ path, content }) })
    }
    await make('预览一号.html', 'P1')
    await make('预览二号.html', 'P2')
    await new Promise((r) => setTimeout(r, 1500))
    return { rows: Array.from(document.querySelectorAll('#file-list button')).map((b) => b.dataset.path) }
  })()`)
  check(
    '两份测试 HTML 进了文件列表',
    pvDocs.rows.includes('预览一号.html') && pvDocs.rows.includes('预览二号.html'),
    pvDocs.rows
  )

  const previewFlow = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const frameEl = () => document.querySelector('#html-preview-frame')
    const toggleEl = () => document.querySelector('#html-view-toggle')
    const openPath = async (path) => {
      const btn = Array.from(document.querySelectorAll('#file-list button')).find((b) => b.dataset.path === path)
      btn.click()
      await wait(1600)
    }
    const clickView = async (kind) => {
      toggleEl().querySelector('button[data-html-view="' + kind + '"]').click()
      await wait(1400)
    }
    // 每次都重新取元素：渲染会换掉 iframe 元素，抓着旧引用看到的是一份已不在 DOM 里的副本。
    const snapshot = () => {
      const frame = frameEl()
      return {
        toggleVisible: !toggleEl().hidden,
        sourceActive: !!toggleEl().querySelector('button[data-html-view="source"].active'),
        previewActive: !!toggleEl().querySelector('button[data-html-view="preview"].active'),
        frameExists: !!frame,
        frameVisible: !!frame && !frame.hidden,
        srcdoc: frame ? String(frame.srcdoc) : '',
        sandbox: frame ? String(frame.getAttribute('sandbox')) : '',
        msgs: (window.__pvMsgs || []).slice()
      }
    }

    await openPath('预览一号.html')
    const initial = snapshot()

    await clickView('preview')
    const p1 = snapshot()

    // 回源码改一行，再进预览：改动要出现在预览里
    await clickView('source')
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    view.dispatch({ changes: { from: view.state.doc.length, insert: '<p>预览里加的一行</p>' } })
    await wait(2500)
    await clickView('preview')
    const p1Edited = snapshot()

    // 换第二份 HTML：这一条就是当年会白屏的那一步
    await openPath('预览二号.html')
    await clickView('preview')
    const p2 = snapshot()

    // 切到非 HTML：切换条收起，预览 iframe 也拆掉
    await openPath('上传的.json')
    const onJson = snapshot()

    // 切回第一份 HTML：它自己记着预览模式，要恢复到预览
    await openPath('预览一号.html')
    const backP1 = snapshot()

    return { initial, p1, p1Edited, p2, onJson, backP1 }
  })()`)
  check(
    'HTML 文档上出现切换条、默认源码、iframe 先藏着',
    previewFlow.initial.toggleVisible === true &&
      previewFlow.initial.sourceActive === true &&
      previewFlow.initial.frameVisible === false,
    { toggleVisible: previewFlow.initial.toggleVisible, sourceActive: previewFlow.initial.sourceActive, frameVisible: previewFlow.initial.frameVisible }
  )
  check(
    '点「预览」后预览页真的渲染出来（脚本跑起来回了声）',
    previewFlow.p1.frameVisible === true &&
      previewFlow.p1.srcdoc.includes('<h1>P1</h1>') &&
      previewFlow.p1.msgs.includes('PVRENDER-P1'),
    previewFlow.p1
  )
  check(
    '预览 iframe 是沙箱且不挂同源权限',
    previewFlow.p1.sandbox.includes('allow-scripts') &&
      !previewFlow.p1.sandbox.includes('allow-same-origin'),
    previewFlow.p1.sandbox
  )
  check(
    '源码里的改动在预览中可见',
    previewFlow.p1Edited.frameVisible === true &&
      previewFlow.p1Edited.previewActive === true &&
      previewFlow.p1Edited.srcdoc.includes('预览里加的一行'),
    { srcdocTail: previewFlow.p1Edited.srcdoc.slice(-120), msgs: previewFlow.p1Edited.msgs }
  )
  check(
    '第二份 HTML 的预览也有内容（不再白屏）',
    previewFlow.p2.frameVisible === true &&
      previewFlow.p2.srcdoc.includes('<h1>P2</h1>') &&
      previewFlow.p2.msgs.includes('PVRENDER-P2'),
    previewFlow.p2
  )
  check(
    '非 HTML 文档收起切换条并拆掉预览 iframe',
    previewFlow.onJson.toggleVisible === false && previewFlow.onJson.frameExists === false,
    previewFlow.onJson
  )
  check(
    '切回 HTML 文档恢复它自己的预览模式',
    previewFlow.backP1.toggleVisible === true &&
      previewFlow.backP1.frameVisible === true &&
      previewFlow.backP1.srcdoc.includes('<h1>P1</h1>'),
    previewFlow.backP1
  )

  // 链接守卫回归：2026-11-10 修过「点页内 tab 跳登录」。让预览页自己点
  // 锚点链接和相对链接，文档没被导航走才会回 PVGUARD-STAYED；一旦守卫
  // 失效，iframe 加载应用，脚本上下文销毁，这条消息永远发不出来。
  const guardDoc = await evaluate(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const headers = {
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access'),
      'content-type': 'application/json'
    }
    const content =
      '<!DOCTYPE html><html><head></head><body>' +
      '<h1>G1</h1><div style="height:1200px"></div><section id="sec">SEC</section>' +
      '<a id="hashlink" href="#sec">hash</a>' +
      '<a id="rellink" href="some/relative.html">rel</a>' +
      '<script>' +
      'parent.postMessage("PVRENDER-G1","*");' +
      '(async function () {' +
      'try {' +
      '  await new Promise((r) => setTimeout(r, 150));' +
      '  document.getElementById("hashlink").click();' +
      '  await new Promise((r) => setTimeout(r, 150));' +
      '  var scrolledToAnchor = window.scrollY > 0;' +
      '  document.getElementById("rellink").click();' +
      '  await new Promise((r) => setTimeout(r, 150));' +
      '  parent.postMessage(scrolledToAnchor ? "PVGUARD-STAYED" : "PVGUARD-NOSCROLL", "*");' +
      '} catch (err) { parent.postMessage("PVGUARD-ERROR:" + err.message, "*"); }' +
      '})();' +
      '</script></body></html>'
    await fetch('/api/documents', { method: 'POST', headers, body: JSON.stringify({ path: '预览守卫.html', content }) })
    await wait(1200)
    Array.from(document.querySelectorAll('#file-list button')).find((b) => b.dataset.path === '预览守卫.html').click()
    await wait(1600)
    document.querySelector('#html-view-toggle button[data-html-view="preview"]').click()
    await wait(2200)
    const frame = document.querySelector('#html-preview-frame')
    return {
      msgs: (window.__pvMsgs || []).slice(),
      hasGuard: !!frame && String(frame.srcdoc).indexOf('data-cola-preview-guard') !== -1
    }
  })()`)
  check(
    '预览内点页内链接不跳登录（锚点就地滚动、相对链接拦截）',
    guardDoc.hasGuard === true && guardDoc.msgs.includes('PVGUARD-STAYED'),
    guardDoc
  )

  // 撞名上传：不能覆盖，要改名。
  const duplicateUpload = await evaluate(`(async () => {
    const input = document.querySelector('#file-upload-input')
    const file = new File(['{"v":2}\\n'], '上传的.json', { type: 'application/json' })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    input.files = transfer.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 2500))
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const list = await (await fetch('/api/documents/all', { headers })).json()
    const paths = list.documents.map((d) => d.path).filter((p) => p.includes('上传的'))
    const original = await (await fetch('/api/documents/by-path?path=' + encodeURIComponent('上传的.json'), { headers })).json()
    return { paths, originalContent: original.document?.content }
  })()`)
  check('撞名上传改成了新名字', duplicateUpload.paths.some((p) => p.includes('(2)')), duplicateUpload.paths)
  check('撞名时原来那份没被覆盖', duplicateUpload.originalContent?.includes('"上传的": 1'), {
    content: duplicateUpload.originalContent
  })

  const passed = results.filter((r) => r.passed).length
  console.log(`\n${passed}/${results.length} 通过`)
  if (passed !== results.length) process.exitCode = 1
} catch (error) {
  console.error('验收脚本出错：', error.message)
  console.error(browserLog.slice(-800))
  process.exitCode = 1
} finally {
  try { child.kill() } catch {}
  try { rmSync(profile, { recursive: true, force: true }) } catch {}
}
