#!/usr/bin/env node
// 段落锚点的真机验收：右键菜单 → 生成链接 / 放置链接 → 点链接跳回去。
//
// 为什么单独一个脚本：锚点要验的是「鼠标点下去之后文档变成什么样」，
// 这类断言在别的脚本里塞不下；而它一旦坏了，坏得**很安静**——
// 菜单照弹，文件照存，只是链接指不到地方。
//
// 用法: npm run verify:anchors（先 npm run build）
// 窗口放在屏幕外，不占用屏幕、不抢焦点。
import { spawn } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { assertBuildFresh } from './build-freshness.mjs'
import { APP_ROOT as APP, electronBinary, stopVerifyApp, verifyWorkdir } from './verify-workdir.mjs'
assertBuildFresh()
const { dir: WORK, udd } = verifyWorkdir('anchors')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `  ← ${detail}`}`)
}

const FIXTURE = [
  '这是第一段，要被引用的目标。',
  '',
  '这是第二段，引用它。',
  '',
].join('\n')

async function main() {
  const source = join(WORK, 'anchor-test.md')
  writeFileSync(source, FIXTURE, 'utf8')

  const port = 9970 + Math.floor(Math.random() * 25)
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

/**
 * 真按一次撤销键。
 *
 * 不用 `view.dispatch({ userEvent: 'undo' })`：那只是给事务挂了个注解，
 * 并没有执行 undo 命令，撤销栈根本没动。用真键盘事件走的是用户那条路。
 */
async function pressUndo(renderer) {
  await renderer.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2
  })
  await renderer.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2
  })
  await sleep(400)
}

/** 等夹具真的进了编辑器。认错了文档时它照样满屏是行，后面会红一片看不懂的断言。 */
async function waitFixture(renderer) {
  for (let i = 0; i < 80; i++) {
    const ok = await evaluate(renderer,
      `(() => { const el = document.querySelector('#editor .cm-content'); return el ? el.textContent.includes('要被引用的目标') : false })()`)
    if (ok === true) return true
    await sleep(250)
  }
  return false
}

async function runChecks(renderer) {
  check('夹具已加载', await waitFixture(renderer))

  // 拿到编辑器 view，后面所有操作都在它上面做
  await evaluate(renderer, `(() => {
    window.__view = document.querySelector('#editor .cm-content').cmTile.root.view
    return true
  })()`)

  // 光标放在第一段（要被设为锚点的那段）
  await evaluate(renderer, `(() => {
    const view = window.__view
    view.dispatch({ selection: { anchor: view.state.doc.line(1).from } })
    view.focus()
    return true
  })()`)
  await sleep(400)

  // 右键 → 菜单应该弹出来
  await evaluate(renderer, `(() => {
    const view = window.__view
    const coords = view.coordsAtPos(view.state.selection.main.from)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    return true
  })()`)
  await sleep(500)

  const menu = await evaluate(renderer, `(() => {
    const el = document.querySelector('.anchor-menu')
    if (!el) return { exists: false }
    const rect = el.getBoundingClientRect()
    return {
      exists: true, hidden: el.hidden,
      buttons: [...el.querySelectorAll('button')].map(b => b.textContent),
      inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
    }
  })()`)
  check('右键菜单弹出来了', menu.exists && !menu.hidden, JSON.stringify(menu))
  check('菜单里有「生成链接」', Array.isArray(menu.buttons) && menu.buttons.some(b => b.includes('生成链接')), JSON.stringify(menu.buttons))
  check('菜单没出屏', menu.inViewport === true, JSON.stringify(menu))

  // 点「生成链接」→ 段末应该多出 {#标记}
  await evaluate(renderer, `(() => {
    const btn = [...document.querySelectorAll('.anchor-menu button')].find(b => b.textContent.includes('生成链接'))
    if (!btn) throw new Error('没有「生成链接」这一项')
    btn.click()
    return true
  })()`)
  await sleep(600)

  const afterCreate = await evaluate(renderer, `(() => {
    const view = window.__view
    return {
      text: view.state.doc.toString(),
      marker: document.querySelectorAll('#editor .cm-md-anchor').length,
      markerText: document.querySelector('#editor .cm-md-anchor')?.textContent ?? ''
    }
  })()`)
  check('段末生成了锚点标记', /\{#[^}]+\}/.test(afterCreate.text), JSON.stringify(afterCreate.text).slice(0, 200))
  check('锚点标记被画出来了', afterCreate.marker >= 1, `marker=${afterCreate.marker}`)
  check('标记是画出来的不是藏起来的', afterCreate.markerText.includes('{#'), afterCreate.markerText)

  const anchorId = (afterCreate.text.match(/\{#([^}]+)\}/) || [])[1]
  check('锚点名取自正文', !!anchorId && anchorId.length > 0, String(anchorId))

  // 选中第二段 → 右键 → 菜单里应该列出刚建的锚点
  await evaluate(renderer, `(() => {
    const view = window.__view
    const line = view.state.doc.line(3)
    view.dispatch({ selection: { anchor: line.from, head: line.to } })
    view.focus()
    return true
  })()`)
  await sleep(300)
  await evaluate(renderer, `(() => {
    const view = window.__view
    const coords = view.coordsAtPos(view.state.selection.main.from)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    return true
  })()`)
  await sleep(500)

  const menu2 = await evaluate(renderer, `(() => {
    const el = document.querySelector('.anchor-menu')
    return {
      hidden: el?.hidden,
      buttons: [...(el?.querySelectorAll('button') ?? [])].map(b => b.textContent)
    }
  })()`)
  check('菜单列出了刚建的锚点', Array.isArray(menu2.buttons) && menu2.buttons.some(b => b.includes('#')), JSON.stringify(menu2.buttons))

  // 点那个锚点 → 第二段应该变成链接
  await evaluate(renderer, `(() => {
    const btn = [...document.querySelectorAll('.anchor-menu button')].find(b => b.textContent.includes('#'))
    if (!btn) throw new Error('菜单里没有锚点项')
    btn.click()
    return true
  })()`)
  await sleep(600)

  const afterPlace = await evaluate(renderer, `(() => {
    const view = window.__view
    return {
      text: view.state.doc.toString(),
      links: [...document.querySelectorAll('#editor .cm-md-link')].map(a => a.getAttribute('data-href'))
    }
  })()`)
  check('第二段变成了链接', /\]\(#/.test(afterPlace.text), JSON.stringify(afterPlace.text).slice(0, 220))
  check('链接文字没变', afterPlace.text.includes('这是第二段，引用它。'), JSON.stringify(afterPlace.text).slice(0, 220))
  check('链接指向那个锚点', afterPlace.links.some(h => h === `#${anchorId}`), JSON.stringify(afterPlace.links))

  // 点链接 → 光标应该跳回第一段
  const jumped = await evaluate(renderer, `(() => {
    const view = window.__view
    const link = document.querySelector('#editor .cm-md-link')
    if (!link) return { ok: false, reason: 'no link element' }
    const before = view.state.selection.main.from
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    const after = view.state.selection.main.from
    return { ok: true, before, after, lineText: view.state.doc.lineAt(after).text }
  })()`)
  check('点链接跳回了目标段', jumped.ok && jumped.after === 0, JSON.stringify(jumped))

  // ─── 改已放好的链接：取消 / 更改指向 ───────────────────────────────────
  //
  // 放错了还得能改：不然用户只能去源码模式手改 markdown。
  // 先在第一段之外再放一个锚点，好让「更改指向」有两个可选。
  await evaluate(renderer, `(() => {
    const view = window.__view
    const text = view.state.doc.toString()
    // 在末尾加一段，带自己的锚点
    view.dispatch({
      changes: { from: view.state.doc.length, insert: '\\n第三段，另一个目标。{#另一个}' }
    })
    return true
  })()`)
  await sleep(500)
  const secondAnchorId = await evaluate(renderer,
    `((window.__view.state.doc.toString().match(/\\{#([^}]+)\\}/g) || []).pop() || '').replace(/[{#}]/g, '')`)
  check('又加了一个锚点', !!secondAnchorId && secondAnchorId !== anchorId, String(secondAnchorId))

  // 光标落在链接里 → 右键菜单该有「取消链接」与「更改指向」
  await evaluate(renderer, `(() => {
    const view = window.__view
    const text = view.state.doc.toString()
    // 光标放在链接文字中间（左方括号之后）
    const at = text.indexOf('[')
    view.dispatch({ selection: { anchor: at + 1, head: at + 1 } })
    view.focus()
    return true
  })()`)
  await sleep(300)
  await evaluate(renderer, `(() => {
    const view = window.__view
    const coords = view.coordsAtPos(view.state.selection.main.from)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    return true
  })()`)
  await sleep(500)

  const menu3 = await evaluate(renderer, `(() => {
    const el = document.querySelector('.anchor-menu')
    return {
      hidden: el?.hidden,
      buttons: [...(el?.querySelectorAll('button') ?? [])].map(b => b.textContent),
      titles: [...(el?.querySelectorAll('.anchor-menu-title') ?? [])].map(b => b.textContent)
    }
  })()`)
  check('链接上右键能弹菜单', menu3.hidden === false, JSON.stringify(menu3))
  check('菜单里有「取消链接」', menu3.buttons.some(b => b.includes('取消链接')), JSON.stringify(menu3.buttons))
  check('菜单里有「更改指向」', menu3.buttons.some(b => b.includes('更改指向')), JSON.stringify(menu3.buttons))

  // 右键直接点渲染出来的链接（光标没落进去）：菜单里也该有这两项。
  // 这是真实用户路径——用户是看着正文右键的，不会先把光标塞进链接里。
  const menuOnRendered = await evaluate(renderer, `(() => {
    const view = window.__view
    // 先把光标挪到别处
    view.dispatch({ selection: { anchor: 0, head: 0 } })
    view.focus()
    const link = document.querySelector('#editor .cm-md-link')
    if (!link) return { exists: false }
    const rect = link.getBoundingClientRect()
    link.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 2
    }))
    return new Promise(resolve => setTimeout(() => {
      const el = document.querySelector('.anchor-menu')
      resolve({
        exists: true,
        hidden: el?.hidden,
        buttons: [...(el?.querySelectorAll('button') ?? [])].map(b => b.textContent)
      })
    }, 400))
  })()`)
  check('点在渲染出来的链接上也能弹菜单', menuOnRendered.hidden === false, JSON.stringify(menuOnRendered))
  check('那菜单里也有「取消链接」', menuOnRendered.buttons.some(b => b.includes('取消链接')), JSON.stringify(menuOnRendered.buttons))

  // 点「更改指向」→ 二级菜单列出可切换的锚点
  await evaluate(renderer, `(() => {
    const btn = [...document.querySelectorAll('.anchor-menu button')].find(b => b.textContent.includes('更改指向'))
    if (!btn) throw new Error('没有「更改指向」这一项')
    btn.click()
    return true
  })()`)
  await sleep(500)
  const retargetMenu = await evaluate(renderer, `(() => {
    const el = document.querySelector('.anchor-menu')
    return {
      hidden: el?.hidden,
      buttons: [...(el?.querySelectorAll('button') ?? [])].map(b => b.textContent)
    }
  })()`)
  check('二级菜单列出了可改指的锚点', retargetMenu.hidden === false && retargetMenu.buttons.some(b => b.includes('#')), JSON.stringify(retargetMenu))
  check('二级菜单不含当前指向的那个', !retargetMenu.buttons.some(b => b.includes('#' + anchorId) && !b.includes(secondAnchorId)), JSON.stringify(retargetMenu))

  // 选另一个锚点 → 链接的指向应该改了，文字不变
  await evaluate(renderer, `(() => {
    const btn = [...document.querySelectorAll('.anchor-menu button')].find(b => b.textContent.includes('#${secondAnchorId}'))
    if (!btn) throw new Error('二级菜单里没有那个锚点')
    btn.click()
    return true
  })()`)
  await sleep(600)
  const afterRetarget = await evaluate(renderer, `(() => {
    const view = window.__view
    return {
      text: view.state.doc.toString(),
      links: [...document.querySelectorAll('#editor .cm-md-link')].map(a => a.getAttribute('data-href'))
    }
  })()`)
  check('链接改指向了另一个锚点', afterRetarget.links.some(h => h === `#${secondAnchorId}`), JSON.stringify(afterRetarget.links))
  check('改指向后链接文字没变', afterRetarget.text.includes('这是第二段，引用它。'), JSON.stringify(afterRetarget.text).slice(0, 260))

  // 光标落在链接里 → 「取消链接」把链接拆成纯文字
  await evaluate(renderer, `(() => {
    const view = window.__view
    const text = view.state.doc.toString()
    const at = text.indexOf('[')
    view.dispatch({ selection: { anchor: at + 1, head: at + 1 } })
    view.focus()
    return true
  })()`)
  await sleep(300)
  await evaluate(renderer, `(() => {
    const view = window.__view
    const coords = view.coordsAtPos(view.state.selection.main.from)
    const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
    el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
    }))
    return true
  })()`)
  await sleep(500)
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
  check('取消链接后不再是链接', !/\]\(#/.test(afterUnlink.text), JSON.stringify(afterUnlink.text).slice(0, 260))
  check('取消链接后文字还在', afterUnlink.text.includes('这是第二段，引用它。'), JSON.stringify(afterUnlink.text).slice(0, 260))

  // 撤销：链接与标记都该能被撤掉
  const beforeUndo = await evaluate(renderer, `window.__view.state.doc.toString()`)
  await pressUndo(renderer)
  const afterUndo = await evaluate(renderer, `window.__view.state.doc.toString()`)
  check('撤销能撤掉链接', beforeUndo !== afterUndo, `长度 ${beforeUndo.length} -> ${afterUndo.length}`)

  // 撤销到底回到原样：这次验证不能把用户的文档改坏
  for (let i = 0; i < 6; i++) {
    const current = await evaluate(renderer, `window.__view.state.doc.toString()`)
    if (current === FIXTURE) break
    await pressUndo(renderer)
  }
  const restored = await evaluate(renderer, `window.__view.state.doc.toString()`)
  check('撤销到底回到原样', restored === FIXTURE, JSON.stringify(restored).slice(0, 160))
}

main()
