﻿// AI 改写验收：接口配置、右键菜单入口、预览后替换。
//
// 前提：服务端已经起好（npm run server:start，端口 8787）。
// 用法：node scripts/verify-ai.mjs
//
// 它验的是「用户看得到的行为」：
//   · 没配接口时右键菜单里那一项是灰的
//   · 配完接口后那一项能用
//   · 改写结果先给用户看，确认了才替换选区
//
// 上游模型服务用本地假服务器冒充（脚本自己起一个 OpenAI 兼容的小服务），
// 不依赖真的 API Key，也不需要联网。

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const BASE = process.env.WEBAPP_URL ?? 'http://127.0.0.1:8787/'
const PORT = 22987 + Math.floor(Math.random() * 200)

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
  throw new Error('找不到可用的浏览器（Edge 或 Chrome）。')
}

const results = []
const check = (name, ok, detail) => {
  results.push({ name, passed: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + JSON.stringify(detail)}`)
}

// ─── 假的上游模型服务 ───────────────────────────────────────────────────────
//
// 它要表现得像一个 OpenAI 兼容的接口：收 POST /v1/chat/completions，
// 回 { choices: [{ message: { content: '改写后的文字' } }] }。
//
// 改写结果里带回原文，好让测试断言「原文确实传上去了」。
const upstreamCalls = []
const upstream = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {
      parsed = {}
    }
    const userMessage = (parsed.messages ?? []).find((m) => m.role === 'user')?.content ?? ''
    upstreamCalls.push({ body: parsed, auth: req.headers.authorization })
    res.writeHead(200, { 'content-type': 'application/json' })
    // 故意把思考过程一起带回来：上游这样返回时，改写结果里不该有它，
    // 面板上显示的、用户能复制走的，都必须是干净正文。
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: `<think>We need answer in Chinese</think>改写结果<<${userMessage}>>`
        }
      }]
    }))
  })
})

// ─── 浏览器 ─────────────────────────────────────────────────────────────────

const profile = mkdtempSync(join(tmpdir(), 'colamd-ai-verify-'))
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

let ws
let id = 0
const pending = new Map()

try {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`
  console.log(`假的上游模型服务：${upstreamBase}`)

  const page = await findPage()
  const { WebSocket } = await import('ws')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })

  ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString())
    if (!message.id) return
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    clearTimeout(waiter.timer)
    message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result)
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
      expression,
      returnByValue: true,
      awaitPromise: true
    })
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
    return result.result.value
  }

  await send('Runtime.enable')
  await send('Page.enable')
  await send('Page.navigate', { url: BASE })
  await pause(2500)

  // 注册账号。
  const email = `verify-ai-${Date.now()}@example.com`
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

  // ─── 0. 先建一篇文档 ───────────────────────────────────────────────────
  //
  // 改写要作用在真实选区上，而空编辑器的编辑器是只读的（没文档可存）。
  await evaluate(`(async () => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    await (await fetch('/api/documents', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'AI验收.md', content: '这是要被改写的一段文字。\\n' })
    })).json()
    const list = await (await fetch('/api/documents/all', { headers })).json()
    const doc = list.documents.find((d) => d.path === 'AI验收.md')
    location.href = '/?d=' + doc.id
    return true
  })()`)
  await pause(3000)

  // ─── 1. 明仔在正文右下角 ───────────────────────────────────────────────
  //
  // 判据：它是产品自带 AI 的化身，位置与尺寸都要对，
  // 而且图片得真的加载出来（内联字符串路径不会被 Vite 打进产物，
  // 这个坑踩过一次，所以这里要真的查 naturalWidth）。
  const petBox = await evaluate(`(() => {
    const pet = document.querySelector('#pet')
    if (!pet) return { exists: false }
    const rect = pet.getBoundingClientRect()
    const host = document.querySelector('#editor-body').getBoundingClientRect()
    const img = pet.querySelector('img')
    return {
      exists: true,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      gapRight: Math.round(host.right - rect.right),
      gapBottom: Math.round(host.bottom - rect.bottom),
      naturalWidth: img ? img.naturalWidth : 0,
      position: getComputedStyle(pet).position,
      imageRendering: getComputedStyle(pet).imageRendering
    }
  })()`)
  check('明仔在页面里', petBox.exists === true, petBox)
  check('明仔的图真的加载了', petBox.naturalWidth > 0, petBox)
  check('明仔约 56x72', petBox.rect?.width === 56 && petBox.rect?.height === 72, petBox.rect)
  check('明仔钉在正文右下角', petBox.gapRight <= 24 && petBox.gapBottom <= 20, petBox)
  check('明仔是绝对定位，不占文档流', petBox.position === 'absolute', petBox.position)
  check('像素画保持锐利', petBox.imageRendering === 'pixelated', petBox.imageRendering)

  // 左上角那个方形标记也是明仔（同一张像素画）。
  // 它是背景图，没法查 naturalWidth，改查 background-image 里那个 URL
  // 取回来是不是真的图（图片不存在时那个请求会 404）。
  const brandMark = await evaluate(`(async () => {
    const mark = document.querySelector('.ws-mark')
    if (!mark) return { exists: false }
    const style = getComputedStyle(mark)
    const url = (style.backgroundImage.match(/url\\(["']?([^"')]+)["']?\\)/) || [])[1] ?? ''
    let loaded = false
    if (url) {
      try {
        const res = await fetch(url)
        loaded = res.ok
      } catch {
        loaded = false
      }
    }
    return {
      exists: true,
      url,
      loaded,
      width: Math.round(mark.getBoundingClientRect().width),
      height: Math.round(mark.getBoundingClientRect().height),
      text: mark.textContent.trim()
    }
  })()`)
  check('左上角有方形标记', brandMark.exists === true, brandMark)
  check('左上角标记的图真的加载了', brandMark.loaded === true, brandMark)
  check('左上角标记约 28x28',
    brandMark.width === 28 && brandMark.height === 28, brandMark)

  // 右键菜单里不该再有 AI 入口：明仔是唯一入口。
  await evaluate(`(async () => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    view.dispatch({ selection: { anchor: 0, head: 10 } })
    const root = document.querySelector('#editor')
    const rect = view.dom.getBoundingClientRect()
    root.dispatchEvent(new MouseEvent('contextmenu', {
      clientX: rect.left + 20,
      clientY: rect.top + 20,
      bubbles: true,
      cancelable: true
    }))
    await new Promise((r) => setTimeout(r, 400))
    return true
  })()`)
  await pause(600)

  const menuItems = await evaluate(`(() => {
    const menu = document.querySelector('.anchor-menu')
    return Array.from(menu.querySelectorAll('button')).map((b) => b.textContent.trim())
  })()`)
  check('右键菜单里没有「AI 改写」（明仔是唯一入口）',
    !menuItems.includes('AI 改写'), menuItems)
  check('右键菜单里没有「Agent 接口设置」',
    !menuItems.includes('Agent 接口设置'), menuItems)

  // ─── 2. 点明仔打开面板 ───────────────────────────────────────────────
  //
  // 用**真实鼠标事件**而不是 el.click()：拖拽逻辑要靠 pointerdown/move/up
  // 区分点击与拖动，合成 click 绕过了那条路径，测不出真实问题
  // （第一版就是这么漏的：合成 click 能开，真实点击开不了）。
  const clickResult = await evaluate(`(async () => {
    const pet = document.querySelector('#pet')
    const rect = pet.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const opts = { clientX: x, clientY: y, button: 0, buttons: 1, bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse' }
    pet.dispatchEvent(new PointerEvent('pointerdown', opts))
    pet.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }))
    pet.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 500))
    return {
      panel: !!document.querySelector('.pet-panel'),
      stored: localStorage.getItem('colamd-web-pet-position')
    }
  })()`)
  check('真实点击明仔能打开面板', clickResult.panel === true, clickResult)
  check('普通点击不写坏位置记忆', clickResult.stored === null, clickResult.stored)

  const panelState = await evaluate(`(() => {
    const panel = document.querySelector('.pet-panel')
    if (!panel) return { exists: false }
    const pet = document.querySelector('#pet').getBoundingClientRect()
    const rect = panel.getBoundingClientRect()
    return {
      exists: true,
      title: panel.querySelector('.pet-panel-title')?.textContent ?? '',
      presets: Array.from(panel.querySelectorAll('.pet-preset')).map((b) => b.textContent),
      source: panel.querySelector('#pet-source')?.textContent ?? '',
      sourceEmpty: panel.querySelector('#pet-source')?.className.includes('is-empty') ?? null,
      // 面板不能压住明仔：明仔是「谁在说话」的凭据。
      overlapsPet: !(rect.bottom <= pet.top || rect.top >= pet.bottom || rect.right <= pet.left || rect.left >= pet.right)
    }
  })()`)
  check('面板标题是明仔', panelState.title === '明仔', panelState)
  check('面板里有五个预设',
    panelState.presets?.length === 5, panelState.presets)
  check('预设里没有「小红书」',
    !panelState.presets?.some((t) => t.includes('小红书')), panelState.presets)
  check('面板里能看到选中的原文',
    panelState.source === '这是要被改写的一段文', panelState.source)
  check('面板不遮住明仔', panelState.overlapsPet === false, panelState)

  // ─── 3. 设置角标打开接口配置 ───────────────────────────────────────────
  await evaluate(`(async () => {
    document.querySelector('.pet-panel-settings').click()
    await new Promise((r) => setTimeout(r, 500))
    return true
  })()`)
  await pause(700)

  const configDialog = await evaluate(`(async () => {
    // 页面里有好几张静态的 .dialog-mask（退出确认、产品确认框、新建知识库），
    // querySelector('.dialog-card') 抓到的是其中一张，不是配置弹窗。
    // 按里面的字段找才准。
    // 配置是异步拉回来再填的，所以要等字段出现，不能只看弹窗在不在。
    for (let i = 0; i < 60; i++) {
      const card = document.querySelector('#pet-base-url')?.closest('.dialog-card')
      if (card) {
        return {
          exists: true,
          title: card.querySelector('h2')?.textContent ?? '',
          fields: Array.from(card.querySelectorAll('input')).map((i) => i.id)
        }
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    return { exists: false, fields: [] }
  })()`)
  check('设置角标打开配置弹窗', configDialog.exists === true, configDialog)
  check('配置弹窗有接口地址、API Key、模型名三个字段',
    ['pet-base-url', 'pet-api-key', 'pet-model'].every((f) => configDialog.fields.includes(f)),
    configDialog.fields)

  // ─── 4. 配好接口后保存 ─────────────────────────────────────────────────
  await evaluate(`(async () => {
    document.querySelector('#pet-base-url').value = ${JSON.stringify(upstreamBase)}
    document.querySelector('#pet-api-key').value = 'sk-test-key'
    document.querySelector('#pet-model').value = 'test-model'
    document.querySelector('#pet-config-ok').click()
    await new Promise((r) => setTimeout(r, 800))
    return true
  })()`)
  await pause(1200)

  const afterSave = await evaluate(`(async () => {
    const headers = { authorization: 'Bearer ' + localStorage.getItem('colamd-web-access') }
    const res = await (await fetch('/api/agent/config', { headers })).json()
    return {
      dialogGone: !document.querySelector('#pet-base-url'),
      config: res.config
    }
  })()`)
  check('保存后配置弹窗关掉', afterSave.dialogGone === true, afterSave)
  check('配置已存到服务端', afterSave.config?.configured === true, afterSave.config)
  check('配置来自用户自己', afterSave.config?.source === 'user', afterSave.config)
  check('接口地址存对了', afterSave.config?.baseUrl === upstreamBase, afterSave.config)
  check('响应里不含密钥', !JSON.stringify(afterSave.config).includes('sk-test-key'), afterSave.config)

  // ─── 5. 改写：先预览，确认后才替换 ─────────────────────────────────────
  //
  // 走明仔面板这条完整路径：点开面板 → 点预设 → 结果出现 → 点「替换选区」。
  const rewriteFlow = await evaluate(`(async () => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    view.dispatch({ selection: { anchor: 0, head: 10 } })
    const pet = document.querySelector('#pet')
    const rect = pet.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const opts = { clientX: x, clientY: y, button: 0, buttons: 1, bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse' }
    pet.dispatchEvent(new PointerEvent('pointerdown', opts))
    pet.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }))
    pet.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true, cancelable: true }))
    await new Promise((r) => setTimeout(r, 500))
    const panel = document.querySelector('.pet-panel')
    if (!panel) return { noPanel: true }
    // 点第一个预设（润色），它自己带上要求去调接口。
    const preset = panel.querySelector('.pet-preset')
    preset.click()
    await new Promise((r) => setTimeout(r, 1500))
    return {
      presetName: preset.textContent,
      result: panel.querySelector('#pet-result')?.textContent ?? '',
      resultHidden: panel.querySelector('#pet-result')?.hidden ?? null,
      hasReplace: !panel.querySelector('#pet-replace')?.hidden,
      hasCopy: !panel.querySelector('#pet-copy')?.hidden
    }
  })()`)
  check('点明仔能打开面板并改写', rewriteFlow.resultHidden === false, rewriteFlow)
  check('结果里能看到改写后的文字', rewriteFlow.result?.includes('改写结果'), rewriteFlow.result)
  // 上游故意把思考过程一起带回来了：面板上显示的必须是干净正文，
  // 否则用户一点「复制结果」就把模型的内部推理也复制走了。
  check('结果里没有思考过程', !/<think>/i.test(rewriteFlow.result ?? ''), rewriteFlow.result)
  check('结果出来后才出现「替换选区」', rewriteFlow.hasReplace === true, rewriteFlow)
  check('结果出来后才出现「复制结果」', rewriteFlow.hasCopy === true, rewriteFlow)

  // 上游确实收到了请求，带了密钥和原文。
  check('上游接口被调用了', upstreamCalls.length > 0, upstreamCalls.length)
  check('上游收到了 Authorization 头',
    upstreamCalls[0]?.auth === 'Bearer sk-test-key', upstreamCalls[0]?.auth)
  check('上游收到了模型名',
    upstreamCalls[0]?.body?.model === 'test-model', upstreamCalls[0]?.body?.model)
  check('上游收到了原文',
    String(upstreamCalls[0]?.body?.messages?.[1]?.content ?? '').includes('这是要被改写的'),
    upstreamCalls[0]?.body?.messages)

  // 预览阶段编辑器还没被动。
  const beforeApply = await evaluate(`(() => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    return view.state.doc.toString()
  })()`)
  check('预览阶段没有动编辑器', beforeApply.includes('这是要被改写的一段文字'), beforeApply)

  // 点「替换选区」，这次才动编辑器。
  await evaluate(`(async () => {
    document.querySelector('#pet-replace').click()
    await new Promise((r) => setTimeout(r, 600))
    return true
  })()`)
  await pause(900)

  const afterApply = await evaluate(`(() => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    return {
      text: view.state.doc.toString(),
      panelGone: !document.querySelector('.pet-panel')
    }
  })()`)
  check('确认后选区被替换', afterApply.text.startsWith('改写结果<<'), afterApply.text)
  // 替换进文档的也不能带思考过程：那是模型的内部推理，不是用户要的内容。
  check('替换进文档的内容里没有思考过程', !/<think>/i.test(afterApply.text), afterApply.text)
  check('替换后面板关掉', afterApply.panelGone === true, afterApply)

  // ─── 4. 密钥留空表示不改 ───────────────────────────────────────────────
  //
  // 密钥只进不出，前端拿不到它。改模型名不该被要求重新输一遍密钥。
  const keepKey = await evaluate(`(async () => {
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access')
    }
    const res = await (await fetch('/api/agent/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ baseUrl: ${JSON.stringify(upstreamBase)}, apiKey: '', model: 'changed-model' })
    })).json()
    return res.config
  })()`)
  check('密钥留空也能保存（沿用原来的）', keepKey?.model === 'changed-model', keepKey)
  check('保存后仍标记为有密钥', keepKey?.hasKey === true, keepKey)

  // 换掉密钥再保存一次，确认能改。
  const changeKey = await evaluate(`(async () => {
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access')
    }
    await (await fetch('/api/agent/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ baseUrl: ${JSON.stringify(upstreamBase)}, apiKey: 'sk-new-key', model: 'changed-model' })
    })).json()
    const res = await (await fetch('/api/agent/config', { headers })).json()
    return res.config
  })()`)
  check('换了密钥也保存成功', changeKey?.model === 'changed-model', changeKey)

  // ─── 5. 未配置时调改写接口要说人话 ─────────────────────────────────────
  const noConfig = await evaluate(`(async () => {
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access')
    }
    const res = await fetch('/api/agent/config', { method: 'DELETE', headers })
    const body = await res.json()
    const rewrite = await fetch('/api/agent/rewrite', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '一段话', instruction: '润色' })
    })
    const rewriteBody = await rewrite.json()
    return { afterDelete: body.config, rewriteStatus: rewrite.status, rewriteBody }
  })()`)
  check('删掉配置后回到「没有」', noConfig.afterDelete?.configured === false, noConfig.afterDelete)
  check('没配置时改写接口回 400', noConfig.rewriteStatus === 400, noConfig.rewriteStatus)
  check('没配置时给一句能看懂的话',
    String(noConfig.rewriteBody?.error ?? '').includes('配置'), noConfig.rewriteBody)

  // ─── 6. 内网地址 ───────────────────────────────────────────────────────
  //
  // 默认是挡着的（用户填的地址由服务端去请求，指向内网等于让服务端替用户
  // 去读它自己的邻居）。但本机部署的模型（Ollama、LM Studio）和公司内网的
  // 模型网关都是正当上游，管理员确认环境后可以用 AGENT_ALLOW_PRIVATE 放开。
  //
  // 这个脚本跑的时候服务端开着放开（不然没法连本机的假上游），
  // 所以这里验的是「放开之后内网地址能用」；
  // 「默认挡着」由 verify-agent-service.mjs 单独验。
  const privateAllowed = await evaluate(`(async () => {
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access')
    }
    const res = await fetch('/api/agent/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'sk-x', model: 'm' })
    })
    return { status: res.status, body: await res.json() }
  })()`)
  check('放开后可以指向本机（Ollama 这类本机模型）',
    privateAllowed.status === 200, privateAllowed.status)

  // 不合法的协议仍然要拒：放开内网不等于放开 file:。
  const badProtocol = await evaluate(`(async () => {
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('colamd-web-access')
    }
    const res = await fetch('/api/agent/config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ baseUrl: 'file:///etc/passwd', apiKey: 'sk-x', model: 'm' })
    })
    return { status: res.status, body: await res.json() }
  })()`)
  check('非 http/https 的地址要被拒', badProtocol.status === 400, badProtocol.status)
  check('拒的理由说清楚了',
    String(badProtocol.body?.error ?? '').includes('http'), badProtocol.body)

  const failures = results.filter((r) => !r.passed)
  console.log(`\n${results.length - failures.length}/${results.length} 通过`)
  if (failures.length > 0) process.exitCode = 1
} catch (error) {
  console.error('验收脚本出错：', error)
  process.exitCode = 1
} finally {
  try { ws?.close() } catch {}
  child.kill()
  upstream.close()
  // 浏览器刚被杀，临时目录里的文件可能还被占着。
  // 删不掉就算了——它在系统临时目录里，下次会被清掉。
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
}
