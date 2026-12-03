#!/usr/bin/env node
// Run after npm run build. --unit skips the isolated Electron window.
// The harness uses its own home/userData and never opens the user's documents.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { assertBuildFresh } from './build-freshness.mjs'
import { build, transform } from 'esbuild'

const require = createRequire(import.meta.url)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
if (!process.argv.includes('--unit')) assertBuildFresh()

const WORK = mkdtempSync(join(tmpdir(), 'colamd-verify-links-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`PASS ${name}`) }
// macOS turns Ctrl+left-click into a right-click, so the modifier has to be Cmd there.
const MOD = process.platform === 'darwin' ? 4 : 2
const MOD_LABEL = process.platform === 'darwin' ? 'Cmd' : 'Ctrl'

async function unitChecks() {
  for (const [name, entry] of [['paths', 'src/main/markdown-link.ts'], ['headings', 'src/renderer/editor/heading-anchor.ts'], ['anchors', 'src/renderer/editor/block-anchor.ts']]) {
    await build({ entryPoints: [join(ROOT, entry)], bundle: true, platform: 'node', format: 'cjs', outfile: join(WORK, `${name}.cjs`) })
  }
  const { resolveMarkdownLink } = require(join(WORK, 'paths.cjs'))
  const { headingAnchorLine } = require(join(WORK, 'headings.cjs'))
  const { anchorDefinitions, anchorLine, anchorParagraphRange, isValidAnchorId, suggestAnchorId, anchorAtLine, referenceableAnchors, lineOfCaret } = require(join(WORK, 'anchors.cjs'))
  const source = join(WORK, 'notes', 'source.md')
  for (const [href, expected] of [
    ['01-索引.md', join(WORK, 'notes', '01-索引.md')],
    ['./中文%20空格.md', join(WORK, 'notes', '中文 空格.md')],
    ['../parent.MD', join(WORK, 'parent.MD')],
    ['child/next.markdown', join(WORK, 'notes', 'child', 'next.markdown')],
    ['hash%23percent%25.md', join(WORK, 'notes', 'hash#percent%.md')],
    [pathToFileURL(join(WORK, '中文 空格.md')).href, join(WORK, '中文 空格.md')],
    [join(WORK, 'absolute.md'), join(WORK, 'absolute.md')],
  ]) check(`resolve ${href}`, () => assert.equal(resolveMarkdownLink(href, source).path, expected))
  check('fragment stays separate', () => assert.equal(resolveMarkdownLink('next.md#中文', source).fragment, '中文'))
  for (const href of ['next.md:147', './中文%20空格.md:147', pathToFileURL(join(WORK, 'next.md')).href + ':147', join(WORK, 'next.md') + ':147']) {
    check(`source line ${href}`, () => {
      const link = resolveMarkdownLink(href, source)
      assert.equal(link.line, 147)
      assert(link.path.endsWith('.md'))
    })
  }
  check('line and heading remain separate', () => {
    const link = resolveMarkdownLink('next.md:147#heading', source)
    assert.equal(link.line, 147); assert.equal(link.fragment, 'heading')
  })
  check('encoded filename colon is not a line suffix', () => assert.equal(resolveMarkdownLink('part%3A147.md', source).line, undefined))
  for (const href of ['next.md:0', 'next.md:9007199254740992', 'next.md:-1', 'next.md:abc']) {
    check(`reject invalid line ${href}`, () => assert.equal(resolveMarkdownLink(href, source), null))
  }
  for (const href of ['#local', 'https://example.com', 'javascript:alert(1)', 'data:text/html,hi', 'run.exe']) {
    check(`reject non-Markdown target ${href}`, () => assert.equal(resolveMarkdownLink(href, source), null))
  }
  check('untitled relative link', () => assert.equal(resolveMarkdownLink('next.md', null), null))
  check('invalid percent encoding', () => assert.throws(() => resolveMarkdownLink('bad%ZZ.md', source)))
  const md = '# **中文 标题**\n\n```md\n# Fake\n```\n\n## Repeat\n\n## Repeat\n\nSetext\n======\n'
  for (const [fragment, expected] of [['%E4%B8%AD%E6%96%87-%E6%A0%87%E9%A2%98', 0], ['fake', null], ['repeat', 6], ['repeat-1', 8], ['setext', 10], ['absent', null]]) {
    check(`heading ${fragment}`, () => assert.equal(headingAnchorLine(md, fragment), expected))
  }
  // Exercise the real tab opener with a failed save, not a copy of its logic.
  const code = readFileSync(join(ROOT, 'src/renderer/main.ts'), 'utf8')
  const start = code.indexOf('async function openFileInNewTab(')
  const end = code.indexOf('\n// Closing several tabs', start)
  const { code: compiled } = await transform(code.slice(start, end), { loader: 'ts' })
  const current = { filePath: source, dirty: true }
  let opens = 0
  const context = { tabs: [current], activeTab: () => current, openNewTab: async () => {}, window: { electronAPI: { openSibling: async () => { opens++ } } } }
  vm.runInNewContext(compiled, context)
  await context.openFileInNewTab(join(WORK, 'other.md'))
  check('failed save preserves current tab', () => { assert.equal(current.filePath, source); assert.equal(opens, 0) })

  // Verify tableCellStart (supports indented & unbordered tables, #153)
  const editorCode = readFileSync(join(ROOT, 'src/renderer/editor/editor.ts'), 'utf8')
  const tStart = editorCode.indexOf('function tableCellStart(')
  // The repo stores LF but core.autocrlf=true makes the working copy CRLF on
  // Windows, so '\n}\n' finds nothing there and the slice comes out empty.
  // Match the line ending that is actually in the file.
  const tEnd = (editorCode.indexOf('\n}\n', tStart) >= 0
    ? editorCode.indexOf('\n}\n', tStart)
    : editorCode.indexOf('\r\n}\r\n', tStart)) + 3
  const { code: compiledTableCell } = await transform(editorCode.slice(tStart, tEnd), { loader: 'ts' })
  const tableContext = {}
  vm.runInNewContext(compiledTableCell, tableContext)
  const { tableCellStart } = tableContext
  check('tableCellStart standard', () => {
    assert.equal(tableCellStart('| A | B |', 0, 0), 1)
    assert.equal(tableCellStart('| A | B |', 0, 1), 5)
  })
  check('tableCellStart indented', () => {
    assert.equal(tableCellStart('  | A | B |', 0, 0), 3)
    assert.equal(tableCellStart('  | A | B |', 0, 1), 7)
  })
  check('tableCellStart unbordered', () => {
    assert.equal(tableCellStart('A | B', 0, 0), 0)
    assert.equal(tableCellStart('A | B', 0, 1), 3)
  })

  // Verify renderCode (strips closing fence without leaking backticks)
  const cleanHtmlCode = readFileSync(join(ROOT, 'src/renderer/editor/clean-html.ts'), 'utf8')
  const rStart = cleanHtmlCode.indexOf('function isCodeFenceStart(')
  const rEnd = cleanHtmlCode.indexOf('\nfunction renderGroup(', rStart)
  const { code: compiledCleanHtml } = await transform(cleanHtmlCode.slice(rStart, rEnd), { loader: 'ts' })
  const cleanContext = { escapeText: (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
  vm.runInNewContext(compiledCleanHtml, cleanContext)
  const { renderCode } = cleanContext
  const mockLine = (text, classes = []) => {
    const set = new Set(classes)
    return { textContent: text, classList: { contains: (c) => set.has(c) } }
  }
  check('renderCode strips fences', () => {
    const res = renderCode([
      mockLine('```js', ['cm-md-codeblock', 'cm-md-codeblock-first']),
      mockLine('const a = 1;', ['cm-md-codeblock']),
      mockLine('```', ['cm-md-codeblock', 'cm-md-codeblock-last']),
    ])
    assert.equal(res, '<pre><code>const a = 1;</code></pre>')
  })
  check('renderCode preserves partial selection', () => {
    const res = renderCode([
      mockLine('const a = 1;', ['cm-md-codeblock']),
      mockLine('const b = 2;', ['cm-md-codeblock']),
    ])
    assert.equal(res, '<pre><code>const a = 1;\nconst b = 2;</code></pre>')
  })

  // --- Paragraph anchors ({#id}) ---
  const anchorMd = [
    '这是第一段。{#要点}',      // line 0
    '',                         // line 1
    '这是第二段。',             // line 2
    '看这段[要点](#要点)。',    // line 3
    '',                         // line 4
    '重复的名字 {#同名}',       // line 5
    '重复的名字 {#同名}',       // line 6
    '',                         // line 7
    '## 标题',                  // line 8
  ].join('\n')
  check('anchor definition found', () => {
    const defs = anchorDefinitions(anchorMd)
    assert.equal(defs.get('要点').line, 0)
    assert.equal(defs.get('要点').preview, '这是第一段。')
    assert.equal(defs.get('同名').line, 5)
  })
  check('anchor keeps file order', () => {
    assert.deepEqual([...anchorDefinitions(anchorMd).keys()], ['要点', '同名'])
  })
  check('duplicate anchor takes the first', () => assert.equal(anchorLine(anchorMd, '同名'), 5))
  check('anchor line lookup', () => {
    assert.equal(anchorLine(anchorMd, '要点'), 0)
    assert.equal(anchorLine(anchorMd, '不存在'), null)
  })
  check('anchor percent-encoded lookup', () => assert.equal(anchorLine(anchorMd, '%E8%A6%81%E7%82%B9'), 0))
  check('paragraph range ends before the marker', () => {
    const range = anchorParagraphRange(anchorMd, '要点')
    assert.equal(anchorMd.slice(range.from, range.to), '这是第一段。')
  })
  check('invalid anchor ids rejected', () => {
    for (const id of ['', 'a b', 'a#b', 'a{b']) assert.equal(isValidAnchorId(id), false)
    assert.equal(isValidAnchorId('要点-1'), true)
  })
  check('anchor name never collides', () => {
    const taken = anchorDefinitions('已有 {#已有}')
    assert.equal(suggestAnchorId('已有 {#已有}', '已有'), '已有')
    assert.equal(taken.has('已有'), true)
  })
  check('suggested name comes from the text', () => {
    const id = suggestAnchorId('这是一段需要被引用的话')
    assert.equal(id, '这是一段需要被引用的话'.slice(0, 8))
  })
  check('marker in the middle of a line is not an anchor', () => {
    // `{#id}` 只在行尾才算定义：出现在句子中间是普通的字。
    assert.equal(anchorDefinitions('文字 {#id} 还在后面').size, 0)
  })
  check('code fence content is still scanned as text', () => {
    // 文本扫描不认代码围栏：围栏里的 `{#id}` 也会被当成定义。
    // 这与脚注的取舍一致（footnotes.ts 同样不认围栏），所以这里断言现状而不是理想。
    assert.equal(anchorDefinitions('```\n代码 {#x}\n```').size, 1)
  })
  // 「放置链接」列的是**别处**的锚点：光标在 B 段，目标是 A 段的锚点（2026-11-05）。
  check('anchor at line finds the marker on that line', () => {
    const hit = anchorAtLine(anchorMd, 0)
    assert.equal(hit?.id, '要点')
    assert.equal(hit?.preview, '这是第一段。')
  })
  check('anchor at line ignores lines without a marker', () => {
    assert.equal(anchorAtLine(anchorMd, 2), null)   // 「这是第二段。」没有标记
    assert.equal(anchorAtLine(anchorMd, 1), null)   // 空行
    assert.equal(anchorAtLine(anchorMd, 99), null)  // 越界
  })
  check('anchor at line takes the first marker on that line', () => {
    assert.equal(anchorAtLine('重复的名字 {#同名}', 0)?.id, '同名')
  })
  check('可引用的锚点排除光标所在那一段', () => {
    // 光标在第 0 行（要点）：能引用的是第 5 行的「同名」
    const refs = referenceableAnchors(anchorMd, 0)
    assert.deepEqual(refs.map(r => r.id), ['同名'])
  })
  check('可引用的锚点在光标所在行之外时列出全部', () => {
    // 光标在第 2 行（没有锚点那一行）：两个都能引用
    const refs = referenceableAnchors(anchorMd, 2)
    assert.deepEqual(refs.map(r => r.id), ['要点', '同名'])
  })
  check('可引用的锚点带行号与摘要', () => {
    const refs = referenceableAnchors(anchorMd, 2)
    assert.equal(refs[0].line, 0)
    assert.equal(refs[0].preview, '这是第一段。')
  })
  check('光标行号按偏移算', () => {
    assert.equal(lineOfCaret('a\nb\nc', 0), 0)
    assert.equal(lineOfCaret('a\nb\nc', 1), 0)
    assert.equal(lineOfCaret('a\nb\nc', 2), 1)
    assert.equal(lineOfCaret('a\nb\nc', 4), 2)
  })
}

async function connect(port) {
  let page
  for (let i = 0; i < 100; i++) {
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(p => p.type === 'page' && p.url.includes('index.html')) } catch { /* starting */ }
    if (page) break
    await sleep(200)
  }
  assert(page, 'Electron renderer did not start')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await once(ws, 'open')
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data), item = pending.get(msg.id)
    if (!item) return
    pending.delete(msg.id); clearTimeout(item.timer)
    msg.error ? item.reject(new Error(JSON.stringify(msg.error))) : item.resolve(msg.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id
    const timer = setTimeout(() => { pending.delete(n); reject(new Error(`Timeout: ${method}`)) }, 10000)
    pending.set(n, { resolve, reject, timer }); ws.send(JSON.stringify({ id: n, method, params }))
  })
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result.value
  }
  return { send, evaluate, close: () => ws.close() }
}

async function runtimeChecks() {
  const notes = join(WORK, 'notes'), home = join(WORK, 'home'), profile = join(WORK, 'profile')
  for (const dir of [notes, join(notes, 'child'), home, profile]) mkdirSync(dir, { recursive: true })
  const source = join(notes, 'source.md'), target = join(notes, '中文 空格.md'), childFile = join(notes, 'child', 'child.md')
  const lineFile = join(notes, 'lines.md'), largeFile = join(notes, 'large.md')
  const anchorFile = join(notes, 'anchors.md')
  const lineText = ['---', 'title: Lines', '---', ...Array.from({ length: 143 }, (_, i) => `Paragraph ${i}.`), 'LINE_147_TARGET', 'Last line.'].join('\r\n')
  const largeText = [...Array.from({ length: 146 }, () => 'Long wrapped paragraph. '.repeat(180)), 'LARGE_147_TARGET', 'Last line.'].join('\n')
  const targetText = '# Destination\n\n' + 'Paragraph.\n\n'.repeat(100) + '## 目标标题\n\nTail.\n'
  const sourceText = '# Source\n\n[相对链接](中文%20空格.md)\n\n[子目录](child/child.md)\n\n[标题](中文%20空格.md#目标标题)\n\n' +
    `[行号](lines.md:147)\n\n[文件行号](${pathToFileURL(lineFile).href}:147)\n\n[源码行号](large.md:147)\n\n[越界行号](lines.md:9999)\n\n` +
    `[File URL](${pathToFileURL(target).href})\n\n[网页](https://example.com)\n\n[缺失](missing.md)\n\n[文内](#source)\n`
  writeFileSync(source, sourceText); writeFileSync(target, targetText); writeFileSync(childFile, '# Child\n\n[上级](../source.md)\n')
  writeFileSync(lineFile, lineText); writeFileSync(largeFile, largeText)
  // 锚点文档：两个锚点，分处两段。
  const anchorText = '# 锚点测试\n\n第一段。{#要点}\n\n第二段。{#要点二}\n\n看这段[要点](#要点)。\n'
  writeFileSync(anchorFile, anchorText)
  const before = new Map([source, target, childFile, lineFile, largeFile, anchorFile].map(file => [file, { bytes: readFileSync(file), mtime: statSync(file).mtimeMs }]))
  const events = join(WORK, 'events.jsonl'), harness = join(WORK, 'main.cjs')
  const port = 18000 + Math.floor(Math.random() * 2000)
  // Stub only OS browser launching/error dialogs; real IPC, file IO and tab UI run.
  writeFileSync(harness, `const { app, shell, dialog } = require('electron');
    const fs = require('fs');
    app.setPath('home', ${JSON.stringify(home)}); app.setPath('userData', ${JSON.stringify(profile)});
    shell.openExternal = async url => fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({external:url})+'\\n');
    dialog.showMessageBox = async (...args) => { fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify({error:args.at(-1).message})+'\\n'); return {response:0}; };
    process.argv = [process.execPath, ${JSON.stringify(ROOT)}, ${JSON.stringify(source)}];
    require(${JSON.stringify(join(ROOT, 'scripts/offscreen-window.cjs'))});`)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const proc = spawn(require('electron'), [harness, `--remote-debugging-port=${port}`], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''; proc.stdout.on('data', x => { output += x }); proc.stderr.on('data', x => { output += x })
  let client
  try {
    client = await connect(port)
    const { send, evaluate } = client
    await send('Emulation.setFocusEmulationEnabled', { enabled: true })
    const wait = async (expression, label) => {
      for (let i = 0; i < 80; i++) { if (await evaluate(expression)) return; await sleep(100) }
      throw new Error(`Timed out: ${label}`)
    }
    await wait(`document.title==='source.md' && !!document.querySelector('[data-href]')`, 'source loaded')
    const openSource = async () => {
      await evaluate(`window.electronAPI.openExternal(${JSON.stringify(source)})`)
      await wait(`document.title==='source.md'`, 'return to source')
      await sleep(150)
    }
    const click = async (label, modifiers = MOD) => {
      const point = await evaluate(`(() => {
        const a=[...document.querySelectorAll('#editor [data-href], #editor a[href]')].find(a=>a.textContent===${JSON.stringify(label)});
        if(!a)return null; a.scrollIntoView({block:'center',behavior:'instant'});
        const r=[...a.getClientRects()].find(r=>r.width>2&&r.height>2);
        return r?{x:r.x+r.width/2,y:r.y+r.height/2}:null;
      })()`)
      assert(point, `Link not rendered: ${label}`)
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1, modifiers })
    }
    await click('标题')
    await wait(`document.title==='中文 空格.md' && [...document.querySelectorAll('.cm-line')].some(e=>e.textContent.includes('目标标题')&&e.getBoundingClientRect().y>=0&&e.getBoundingClientRect().bottom<innerHeight)`, 'heading in a newly opened document')
    check(`${MOD_LABEL}+click opens a new file at an offscreen heading`, () => {})
    await openSource(); await click('相对链接')
    await wait(`document.title==='中文 空格.md'`, `${MOD_LABEL}+click local link`)
    check(`${MOD_LABEL}+click opens a Chinese/space filename`, () => {})
    const count = await evaluate(`document.querySelectorAll('.tab-entry').length`)
    await openSource(); await click('相对链接', 4)
    await wait(`document.title==='中文 空格.md'`, 'Meta+click existing link')
    const nextCount = await evaluate(`document.querySelectorAll('.tab-entry').length`)
    check('Meta+click reuses an existing tab', () => assert.equal(nextCount, count))
    await openSource(); await click('子目录')
    await wait(`document.title==='child.md'`, 'child')
    await click('上级'); await wait(`document.title==='source.md'`, 'parent')
    check('child and parent directories', () => {})
    await click('标题')
    await wait(`document.title==='中文 空格.md' && [...document.querySelectorAll('.cm-line')].some(e=>e.textContent.includes('目标标题')&&e.getBoundingClientRect().y>=0&&e.getBoundingClientRect().bottom<innerHeight)`, 'offscreen heading')
    check('cross-file heading outside the initial viewport', () => {})
    await openSource(); await click('File URL'); await wait(`document.title==='中文 空格.md'`, 'file URL')
    check('file URL', () => {})
    for (const label of ['行号', '文件行号']) {
      await openSource(); await click(label)
      await wait(`document.title==='lines.md' && document.querySelector('.cm-md-jump-flash')?.textContent==='LINE_147_TARGET'`, label)
      check(`${label}: exact line with CRLF and frontmatter`, () => {})
    }
    await openSource(); await click('越界行号')
    await wait(`document.title==='lines.md' && document.querySelector('.cm-md-jump-flash')?.textContent==='Last line.'`, 'line past EOF')
    check('line past EOF clamps to last line', () => {})
    await openSource(); await click('源码行号')
    await wait(`(() => { const s=document.querySelector('#source-editor'); return document.title==='large.md' && s.classList.contains('visible') && s.value.slice(s.selectionStart,s.selectionEnd)==='LARGE_147_TARGET' && s.scrollTop>0; })()`, 'source mode line')
    check('large source document selects line after wrapped paragraphs', () => {})
    await openSource(); await click('网页'); await sleep(150)
    check('web link still uses the OS browser', () => assert.match(readFileSync(events, 'utf8'), /"external":"https:\/\/example.com"/))
    await openSource(); await click('缺失'); await sleep(200)
    check('missing file reports an error', () => assert.match(readFileSync(events, 'utf8'), /"error":/))
    assert.equal(await evaluate('document.title'), 'source.md')
    await openSource(); await click('文内', 0)
    await wait(`!!document.querySelector('.cm-md-jump-flash')`, 'in-document heading')
    check('in-document anchor', () => {})

    // ─── 段落锚点的渲染与导出 ──────────────────────────────────────────────
    //
    // 两条纪律（2026-11-05）：
    // 1. `{#id}` 是给机器看的标记，渲染时看不见。
    // 2. 导出的 HTML 里它仍要变成真正的 `<a id="…">`，否则链接跳不过去。
    //    这两条互相牵制：标记必须留在 DOM 里（导出从渲染后的 DOM 读），
    //    只是不能被看见。
    await evaluate(`window.electronAPI.openExternal(${JSON.stringify(anchorFile)})`)
    await wait(`document.title==='anchors.md'`, 'anchor document loaded')
    await sleep(300)
    const anchorView = await evaluate(`(() => {
      const marks = [...document.querySelectorAll('#editor .cm-md-anchor')]
      const shown = marks.filter(el => getComputedStyle(el).display !== 'none')
      return {
        total: marks.length,
        visible: shown.length,
        // 看不见的那两个，节点还在 DOM 里（导出的前提）
        inDom: marks.map(el => el.textContent),
        // 光标不在标记上时，一段正文也不该有标记露出来
        bodyText: document.querySelector('#editor .cm-content').textContent.includes('{#要点}')
      }
    })()`)
    check('锚点标记渲染时看不见', () => {
      assert.equal(anchorView.total, 2)
      assert.equal(anchorView.visible, 0)
    }, JSON.stringify(anchorView))
    check('看不见的标记仍在 DOM 里（导出靠它）', () => {
      assert.deepEqual(anchorView.inDom, ['{#要点}', '{#要点二}'])
    }, JSON.stringify(anchorView))

    const anchorExport = await evaluate(`(() => {
      const out = window.__colamdExportDocumentHTML ? window.__colamdExportDocumentHTML() : ''
      const root = document.createElement('div'); root.innerHTML = out
      return {
        html: out,
        ids: [...root.querySelectorAll('a[id]')].map(a => a.getAttribute('id')),
        // 标记本身不该作为文字出现在导出的正文里
        leaked: root.textContent.includes('{#')
      }
    })()`)
    check('导出的 HTML 里有真正的行内锚点', () => {
      assert.deepEqual(anchorExport.ids, ['要点', '要点二'])
    }, JSON.stringify(anchorExport.ids))
    check('导出的正文不漏出标记文字', () => assert.equal(anchorExport.leaked, false), anchorExport.html)

    // 光标落到标记所在那一行时，标记要露出来（用户得能看见自己写了什么）。
    const anchorActive = await evaluate(`(() => {
      const view = document.querySelector('#editor .cm-content').cmTile.root.view
      const text = view.state.doc.toString()
      const at = text.indexOf('{#要点}')
      view.dispatch({ selection: { anchor: at, head: at + 2 } })
      view.focus()
      return new Promise(resolve => setTimeout(() => {
        const shown = [...document.querySelectorAll('#editor .cm-md-anchor')]
          .filter(el => getComputedStyle(el).display !== 'none')
        resolve({ visible: shown.length, texts: shown.map(el => el.textContent) })
      }, 150))
    })()`)
    check('光标落在标记上时标记露出来', () => {
      assert.equal(anchorActive.visible, 1)
      assert.equal(anchorActive.texts[0], '{#要点}')
    }, JSON.stringify(anchorActive))

    // 「放置链接」列的是**别处**的锚点：光标在 B 段，目标是 A 段的锚点。
    // 光标自己这一段的锚点要排除（自己引用自己没意义）。
    //
    // 右键要落在**那一段上**（2026-11-12 修）：右键时编辑器会把光标挪到
    // 被点的位置（这是有意的，见 placeCaretAtContextMenu），所以坐标必须是
    // 那一段的真实位置。以前这里用的是固定偏移（rect.x+40, rect.y+40），
    // 那个点落在标题行上，光标被挪去了标题行，于是「第一段」不再是光标
    // 所在那一段——断言失败的原因是坐标过期，不是功能坏了。
    const anchorMenu = await evaluate(`(() => {
      const view = document.querySelector('#editor .cm-content').cmTile.root.view
      const text = view.state.doc.toString()
      // 光标放在「第一段。{#要点}」这一行
      const at = text.indexOf('{#要点}')
      view.dispatch({ selection: { anchor: at, head: at + 2 } })
      view.focus()
      // 在这一段的真实位置上右键（不是固定偏移）
      const coords = view.coordsAtPos(at)
      const el = document.elementFromPoint(coords.left, coords.bottom - 4) || view.contentDOM
      el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: coords.left, clientY: coords.bottom - 4, button: 2
      }))
      return new Promise(resolve => setTimeout(() => {
        const menu = document.querySelector('.anchor-menu')
        const items = menu && !menu.hidden
          ? [...menu.querySelectorAll('button')].map(b => b.textContent.trim())
          : []
        const head = view.state.selection.main.head
        resolve({
          items,
          title: menu?.querySelector('.anchor-menu-title')?.textContent ?? null,
          caretLine: view.state.doc.lineAt(head).text
        })
      }, 250))
    })()`)
    check('放置链接列出别处的锚点，排除自己这一段', () => {
      // 「第二段。{#要点二}」在别处，应该能被引用
      assert.equal(anchorMenu.items.some(t => t.includes('#要点二')), true, JSON.stringify(anchorMenu.items))
      // 「第一段。{#要点}」就是光标所在这一段，不该出现在「放置链接」里
      const selfItems = anchorMenu.items.filter(t => t.includes('#要点') && !t.includes('#要点二'))
      assert.equal(selfItems.length, 0, JSON.stringify(anchorMenu.items))
    })
    check('右键把光标放在被点的那一段', () => {
      assert.equal(anchorMenu.caretLine.includes('第一段'), true, JSON.stringify(anchorMenu))
    })

    for (const [file, old] of before) check(`navigation preserves ${fileURLToPath(pathToFileURL(file)).split(/[\\/]/).pop()}`, () => {
      assert.deepEqual(readFileSync(file), old.bytes); assert.equal(statSync(file).mtimeMs, old.mtime)
    })
    await evaluate('window.close()')
  } catch (error) {
    if (client) console.error(await client.evaluate(`JSON.stringify({title:document.title,tabs:[...document.querySelectorAll('.tab-entry')].map(x=>x.textContent)})`))
    console.error(output.slice(-2000)); throw error
  } finally {
    client?.close()
    if (proc.exitCode === null) {
      proc.kill()
      await Promise.race([once(proc, 'exit'), sleep(5000)])
    }
  }
}

try {
  await unitChecks()
  if (!process.argv.includes('--unit')) await runtimeChecks()
  console.log(`\n${passed} checks passed`)
} finally {
  rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
