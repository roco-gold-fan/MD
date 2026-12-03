#!/usr/bin/env node
// 文档链接的真机验收：右键菜单 → 链接到文档 → 点链接跳转 → 取消链接。
//
// 为什么单独一个脚本：文档链接要验的是「点了之后跳到哪一篇」，
// 这类断言在别的脚本里塞不下；而它一旦坏了，坏得**很安静**——
// 菜单照弹，文件照存，只是链接指不到地方。
//
// 用法: npm run verify:doc-links（先 npm run build）
// 窗口放在屏幕外，不占用屏幕、不抢焦点。
import { spawn } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { assertBuildFresh } from './build-freshness.mjs'
import { APP_ROOT as APP, electronBinary, stopVerifyApp, verifyWorkdir } from './verify-workdir.mjs'
assertBuildFresh()
const { dir: WORK, udd } = verifyWorkdir('doc-links')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `  ← ${detail}`}`)
}

// 一篇真实的 uuid：文档链接的地址是 `/d/<uuid>`，
// 服务端用 gen_random_uuid() 生成 id，所以链接里放的就是这个形状。
const DOC_ID = '3f8a1c22-5d4e-4b7a-9c1d-2e6f8a0b4c3d'
const HOST_ID = '7b2e9f14-6c3a-4d8b-8e5f-1a2b3c4d5e6f'

const FIXTURE = [
  '这是宿主文档，要被引用的那一段。',
  '',
  '这是另一段。',
  '',
].join('\n')

async function main() {
  const source = join(WORK, 'host.md')
  writeFileSync(source, FIXTURE, 'utf8')

  const port = 9990 + Math.floor(Math.random() * 25)
  const child = spawn(electronBinary(), ['scripts/offscreen-window.cjs', source, `--user-data-dir=${udd}`,
    `--remote-debugging-port=${port}`
  ], { cwd: APP, stdio: 'ignore', detached: true })

  let renderer = null
  try {
    const page = await waitTarget(port, (t) => t.type === 'page' && /index\.html/.test(t.url))
    renderer = await connect(page.webSocketDebuggerUrl)
    await runChecks(renderer)
  } catch (error) {
    check('脚本跑完', false, String(error).slice(0, 300))
  } finally {
    // 调试 socket 与子进程都要收掉，不然事件循环不空，脚本跑完了也不退出
    // （2026-10-26 在 Windows 上撞到：断言全过，进程却一直挂着）。
    renderer?.close()
    stopVerifyApp(udd)
    if (child.exitCode === null) child.kill()
    await sleep(300)
    rmSync(WORK, { recursive: true, force: true })
  }

  const failed = checks.filter(c => !c.ok)
  console.log(failed.length ? `\n✗ ${failed.length}/${checks.length} 条没通过` : `\n✓ ${checks.length} 条全通过`)
  if (failed.length) process.exitCode = 1
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let id = 0
    const pending = new Map()
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const msgId = ++id
          pending.set(msgId, { res, rej })
          ws.send(JSON.stringify({ id: msgId, method, params }))
        })
      },
      close: () => ws.close()
    }))
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)
      }
    })
    ws.addEventListener('error', () => reject(new Error(`连接不上 ${url}`)))
    ws.addEventListener('close', () => {
      for (const [, pending_] of pending) pending_.rej(new Error('调试目标已关闭（窗口被杀了？）'))
      pending.clear()
    })
  })
}

async function waitTarget(port, predicate, ms = 30000) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const hit = list.find(predicate)
      if (hit) return hit
    } catch { /* 还没起来 */ }
    await sleep(250)
  }
  throw new Error('等不到调试目标')
}

function evaluate(renderer, expression) {
  return renderer.send('Runtime.evaluate', {
    expression, includeCommandLineAPI: true, returnByValue: true, awaitPromise: true
  }).then(result => {
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 400))
    return result.result?.value
  })
}

async function waitFixture(renderer) {
  for (let i = 0; i < 80; i++) {
    const ok = await evaluate(renderer,
      `(() => { const el = document.querySelector('#editor .cm-content'); return el ? el.textContent.includes('要被引用的那一段') : false })()`)
    if (ok === true) return true
    await sleep(250)
  }
  return false
}

async function runChecks(renderer) {
  check('夹具已加载', await waitFixture(renderer))

  await evaluate(renderer, `(() => {
    window.__view = document.querySelector('#editor .cm-content').cmTile.root.view
    return true
  })()`)

  // 桌面端没有「可链接的文档」这一层能力：本地磁盘上的文件只有路径，
  // 改个名链接就失效了，所以没有稳定 id。
  // 菜单要明说这件事，不能假装有——所以这一条验的是「菜单里没有假选项」。
  await evaluate(renderer, `(() => {
    const view = window.__view
    const line = view.state.doc.line(1)
    view.dispatch({ selection: { anchor: line.from, head: line.to } })
    view.focus()
    const coords = view.coordsAtPos(view.state.selection.main.from)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    return true
  })()`)
  await sleep(700)

  const menu = await evaluate(renderer, `(() => {
    const el = document.querySelector('.anchor-menu')
    return {
      exists: !!el,
      hidden: el?.hidden,
      titles: [...(el?.querySelectorAll('.anchor-menu-title') ?? [])].map(b => b.textContent),
      buttons: [...(el?.querySelectorAll('button') ?? [])].map(b => b.textContent)
    }
  })()`)
  check('右键菜单弹出来了', menu.exists && menu.hidden === false, JSON.stringify(menu))
  check('桌面端菜单里有「链接到文档」这一组', menu.titles.some(t => t.includes('链接到文档')), JSON.stringify(menu.titles))
  check(
    '桌面端明说「没有可以链接的文档」',
    menu.buttons.some(b => b.includes('没有可以链接的文档')),
    JSON.stringify(menu.buttons)
  )

  // 段落锚点那几组还在：共用一个菜单不能把之前的功能弄坏。
  check('段落锚点的功能没被弄坏', menu.buttons.some(b => b.includes('生成链接')), JSON.stringify(menu.buttons))

  // ─── 链接格式本身 ──────────────────────────────────────────────────────
  //
  // 桌面端没有服务端，但链接的形状是同一套：`/d/<uuid>`。
  // 这里直接写进文档，验渲染层认它、导出层认它。
  await evaluate(renderer, `(() => {
    const view = window.__view
    view.dispatch({
      changes: { from: view.state.doc.length, insert: '\\n看这份[报告](/d/${DOC_ID})。\\n' }
    })
    return true
  })()`)
  await sleep(600)

  const linked = await evaluate(renderer, `(() => {
    const view = window.__view
    return {
      text: view.state.doc.toString(),
      links: [...document.querySelectorAll('#editor .cm-md-link')].map(a => a.getAttribute('data-href'))
    }
  })()`)
  check('文档链接被渲染成链接', linked.links.includes('/d/' + DOC_ID), JSON.stringify(linked.links))
  check('链接文字没变', linked.text.includes(`看这份[报告](/d/${DOC_ID})。`), JSON.stringify(linked.text).slice(0, 260))

  // 点链接：桌面端没有按 id 打开文档的能力，所以它会落到 openExternal。
  // 这一条只验「点了不崩、链接被识别」，不验跳转（那是网页版的事）。
  const clicked = await evaluate(renderer, `(() => {
    const link = document.querySelector('#editor .cm-md-link')
    if (!link) return { exists: false }
    const before = document.title
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    return { exists: true, before, after: document.title }
  })()`)
  check('点文档链接不会出错', clicked.exists === true, JSON.stringify(clicked))

  // 导出：链接要原样留下来，不能被吃掉也不能变成字面量。
  const exported = await evaluate(renderer, `(() => {
    const out = window.__colamdExportDocumentHTML ? window.__colamdExportDocumentHTML() : ''
    const root = document.createElement('div'); root.innerHTML = out
    return {
      hrefs: [...root.querySelectorAll('a[href]')].map(a => a.getAttribute('href')),
      text: root.textContent
    }
  })()`)
  check('导出的 HTML 里链接还在', exported.hrefs.includes('/d/' + DOC_ID), JSON.stringify(exported.hrefs))
  check('导出的正文里链接文字没丢', exported.text.includes('看这份'), JSON.stringify(exported.text).slice(0, 200))

  // 链接上右键：菜单里要有「取消链接」。
  await evaluate(renderer, `(() => {
    const view = window.__view
    const text = view.state.doc.toString()
    // 光标要落在**链接文字里**（方括号之间），不是链接前面：
    // 「取消链接」认的是光标所在的那个链接。
    const bracket = text.indexOf('[报告]')
    view.dispatch({ selection: { anchor: bracket + 1, head: bracket + 1 } })
    view.focus()
    const coords = view.coordsAtPos(bracket + 1)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    return true
  })()`)
  await sleep(700)

  const linkMenu = await evaluate(renderer, `(() => {
    const el = document.querySelector('.anchor-menu')
    return {
      hidden: el?.hidden,
      buttons: [...(el?.querySelectorAll('button') ?? [])].map(b => b.textContent)
    }
  })()`)
  check('文档链接上右键能弹菜单', linkMenu.hidden === false, JSON.stringify(linkMenu))
  check('菜单里有「取消链接」', linkMenu.buttons.some(b => b.includes('取消链接')), JSON.stringify(linkMenu.buttons))

  // 取消链接：拆掉壳，文字留下。
  await evaluate(renderer, `(() => {
    const btn = [...document.querySelectorAll('.anchor-menu button')].find(b => b.textContent.includes('取消链接'))
    if (!btn) throw new Error('没有「取消链接」这一项')
    btn.click()
    return true
  })()`)
  await sleep(600)

  const afterUnlink = await evaluate(renderer, `(() => {
    const view = window.__view
    return {
      text: view.state.doc.toString(),
      links: [...document.querySelectorAll('#editor .cm-md-link')].map(a => a.getAttribute('data-href'))
    }
  })()`)
  check('取消链接后不再是链接', !afterUnlink.links.includes('/d/' + DOC_ID), JSON.stringify(afterUnlink.links))
  check('取消链接后文字还在', afterUnlink.text.includes('看这份报告。'), JSON.stringify(afterUnlink.text).slice(0, 260))
}

main()
