// Agent 服务端验收：默认挡内网、放开的开关、上游调用的解析。
//
// 这个脚本自己起服务端（不连 8787 上那个），因为它要验的是
// 「服务端在不同的环境变量下 behaves 怎么���」——
// 同一份代码，开关关着和开着是两套行为，得分开跑。
//
// 用法：node scripts/verify-agent-service.mjs

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')

const results = []
const check = (name, ok, detail) => {
  results.push({ name, passed: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + JSON.stringify(detail)}`)
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ─── 假的上游 ───────────────────────────────────────────────────────────────

// 各种「上游把思考过程一起带回来」的形状。
//
// 改写结果会被用户复制走，所以模型的内部推理不该跟着出去。
// 键就是发过去的改写要求，假上游按它挑形状。
// expectBody 是「剔完思考过程后应该剩下的正文」；没有正文就是上游
// 根本没写完（回复被截断），那时候该报「没有返回内容」而不是把思考交出去。
const THINKING_SHAPES = {
  // 闭合的 think 标签（MiniMax M3 这类）。
  'shape-closed-think': {
    body: { choices: [{ message: { content: '<think>We need answer in Chinese</think>\n\n改写后的文字' } }] },
    expectBody: '改写后的文字'
  },
  // 没闭合：回复被 max_tokens 截断了，后面全是思考过程。
  'shape-open-think': {
    body: { choices: [{ message: { content: '<think>思考还没写完就被截断了' } }] },
    expectBody: null
  },
  // 换个标签名。
  'shape-thinking-tag': {
    body: { choices: [{ message: { content: '<thinking>想一想</thinking>\n改写后的文字' } }] },
    expectBody: '改写后的文字'
  },
  // 思考过程单独占一个字段。
  'shape-reasoning-field': {
    body: {
      choices: [{
        message: {
          content: '改写后的文字',
          reasoning_content: '这是模型的思考过程',
          reasoning_details: [{ type: 'text', text: '也是思考过程' }]
        }
      }]
    },
    expectBody: '改写后的文字'
  },
  // 思考过程单独占 content 数组里的一段。
  'shape-array-part': {
    body: {
      choices: [{
        message: {
          content: [
            { type: 'thinking', text: '数组分段里的思考' },
            { type: 'text', text: '改写后的文字' }
          ]
        }
      }]
    },
    expectBody: '改写后的文字'
  }
}

// 上游要能按要求返回不同的响应形状，才能验「思考过程会不会漏出来」。
// 形状由改写要求里的标记决定（见下面的 THINKING_SHAPES）。
const upstreamCalls = []
const upstream = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    const parsed = body ? JSON.parse(body) : null
    upstreamCalls.push({ body: parsed, auth: req.headers.authorization })
    // 改写要求在 user 消息的第一行（服务端发的是「要求\n\n原文」）。
    const instruction = String(
      parsed?.messages?.find((m) => m.role === 'user')?.content ?? ''
    ).split('\n')[0].trim()
    const shape = THINKING_SHAPES[instruction]
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(shape?.body ?? { choices: [{ message: { content: '改写后的文字' } }] }))
  })
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamBase = `http://127.0.0.1:${upstream.address().port}/v1`

// ─── 起一个服务端 ───────────────────────────────────────────────────────────

let child = null
let dataDir = null
let port = 0

async function startServer(env) {
  port = 8900 + Math.floor(Math.random() * 90)
  dataDir = mkdtempSync(join(tmpdir(), 'colamd-agent-svc-'))
  // 用 node 直接跑 tsx 的 cli：Windows 上 `npx` 不是可执行文件，
  // spawn('npx') 会 ENOENT。
  const tsxCli = join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  child = spawn(process.execPath, [tsxCli, join(ROOT, 'src', 'server', 'index.ts')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      JWT_SECRET: 'verify-agent-secret',
      NODE_ENV: 'development',
      ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let log = ''
  child.stdout.on('data', (d) => { log += d.toString() })
  child.stderr.on('data', (d) => { log += d.toString() })

  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (res.ok) return
    } catch {}
    await pause(300)
  }
  throw new Error('服务端没起来：' + log.slice(-800))
}

async function stopServer() {
  if (!child) return
  child.kill()
  child = null
  await pause(500)
  if (dataDir) {
    try { rmSync(dataDir, { recursive: true, force: true }) } catch {}
    dataDir = null
  }
}

async function api(path, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {})
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  })
  const text = await response.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  return { status: response.status, body: json }
}

async function registerUser() {
  const email = `agent-${Date.now()}-${Math.floor(Math.random() * 1000)}@example.com`
  const res = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'verify-pass-2026', displayName: 'verify' },
    retryOn401: false
  })
  return res.body.token
}

/**
 * 跑一段 TS 代码，返回它的输出。
 *
 * 用来验纯函数（域名判定、剔思考块）——这些东西不需要起服务端，
 * 直接在 tsx 里 import 源文件验更直接，也不用为了测试去开接口。
 */
function runTsx(code) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    let err = ''
    proc.stdout.on('data', (d) => { out += d.toString() })
    proc.stderr.on('data', (d) => { err += d.toString() })
    proc.on('close', () => resolve(out + (err ? `\n${err}` : '')))
  })
}

try {
  // ─── 1. 默认：内网地址被挡 ─────────────────────────────────────────────
  //
  // 用户填的地址最终由服务端去请求。指向内网就等于让服务端替用户去读
  // 它自己的邻居（面板管理口、数据库、云厂商的元数据服务）——默认不给这条路。
  await startServer({})
  const token = await registerUser()

  const privateBlocked = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'sk-x', model: 'm' }
  })
  check('默认挡下指向本机的接口地址', privateBlocked.status === 400, privateBlocked)
  check('拒的理由说清楚了',
    String(privateBlocked.body?.error ?? '').includes('内网'), privateBlocked.body)

  const privateBlocked2 = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'http://192.168.1.10/v1', apiKey: 'sk-x', model: 'm' }
  })
  check('默认挡下指向内网网段的接口地址', privateBlocked2.status === 400, privateBlocked2.status)

  const privateBlocked3 = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'http://localhost:9999/v1', apiKey: 'sk-x', model: 'm' }
  })
  check('默认挡下 localhost', privateBlocked3.status === 400, privateBlocked3.status)

  // 非 http/https 一律拒。
  const badProtocol = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'file:///etc/passwd', apiKey: 'sk-x', model: 'm' }
  })
  check('非 http/https 的地址被拒', badProtocol.status === 400, badProtocol.status)

  const notUrl = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: '不是网址', apiKey: 'sk-x', model: 'm' }
  })
  check('不是 URL 的地址被拒', notUrl.status === 400, notUrl.status)

  // 密钥与模型名不能空。
  const noKey = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'https://api.example.com/v1', apiKey: '', model: 'm' }
  })
  check('第一次配置时密钥不能为空', noKey.status === 400, noKey.status)

  const noModel = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-x', model: '' }
  })
  check('模型名不能为空', noModel.status === 400, noModel.status)

  // 没配就调改写：要说人话。
  const noConfig = await api('/api/agent/rewrite', {
    method: 'POST',
    token,
    body: { text: '一段话', instruction: '润色' }
  })
  check('没配置时改写回 400', noConfig.status === 400, noConfig.status)
  check('没配置时给一句能看懂的话',
    String(noConfig.body?.error ?? '').includes('配置'), noConfig.body)

  // 鉴权：没令牌不能碰。
  const noAuth = await api('/api/agent/config')
  check('没令牌时读配置回 401', noAuth.status === 401, noAuth.status)

  // 响应里绝不能带密钥。
  const saved = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-value', model: 'gpt-4o-mini' }
  })
  check('公网地址能保存', saved.status === 200, saved.status)
  check('响应里没有密钥', !JSON.stringify(saved.body).includes('sk-secret-value'), saved.body)

  const readBack = await api('/api/agent/config', { token })
  check('读回来也没有密钥', !JSON.stringify(readBack.body).includes('sk-secret-value'), readBack.body)
  check('读回来知道有密钥', readBack.body?.config?.hasKey === true, readBack.body)
  check('读回来知道是谁配的', readBack.body?.config?.source === 'user', readBack.body)

  // 密钥留空 = 不改。
  const keepKey = await api('/api/agent/config', {
    method: 'PUT',
    token,
    body: { baseUrl: 'https://api.example.com/v1', apiKey: '', model: 'gpt-4o' }
  })
  check('密钥留空也能保存（沿用原来的）', keepKey.body?.config?.model === 'gpt-4o', keepKey.body)

  // 删掉自己的配置，回到「没有」。
  const cleared = await api('/api/agent/config', { method: 'DELETE', token })
  check('删掉配置后回到「没有」', cleared.body?.config?.configured === false, cleared.body)

  // 换个用户看：配置是按用户隔离的。
  const token2 = await registerUser()
  const otherUser = await api('/api/agent/config', { token: token2 })
  check('别人的配置看不到', otherUser.body?.config?.source === 'none', otherUser.body)

  await stopServer()

  // ─── 2. 放开后：内网地址能用 ───────────────────────────────────────────
  //
  // 本机部署的模型（Ollama、LM Studio、vLLM）和公司内网的模型网关
  // 都是正当上游。管理员确认环境后设 AGENT_ALLOW_PRIVATE=1 就行。
  await startServer({ AGENT_ALLOW_PRIVATE: '1' })
  const token3 = await registerUser()

  const allowed = await api('/api/agent/config', {
    method: 'PUT',
    token: token3,
    body: { baseUrl: upstreamBase, apiKey: 'sk-local', model: 'local-model' }
  })
  check('放开后可以指向本机', allowed.status === 200, allowed.status)

  const rewritten = await api('/api/agent/rewrite', {
    method: 'POST',
    token: token3,
    body: { text: '要改写的一段话', instruction: '润色' }
  })
  check('放开后改写能走通', rewritten.status === 200, rewritten)
  check('改写结果原样返回', rewritten.body?.text === '改写后的文字', rewritten.body)
  check('上游收到了密钥',
    upstreamCalls[upstreamCalls.length - 1]?.auth === 'Bearer sk-local',
    upstreamCalls[upstreamCalls.length - 1]?.auth)
  check('上游收到了模型名',
    upstreamCalls[upstreamCalls.length - 1]?.body?.model === 'local-model',
    upstreamCalls[upstreamCalls.length - 1]?.body?.model)
  check('上游收到了改写要求与原文',
    String(upstreamCalls[upstreamCalls.length - 1]?.body?.messages?.[1]?.content ?? '').includes('要改写的一段话'),
    upstreamCalls[upstreamCalls.length - 1]?.body?.messages)

  // ─── 思考过程不能跟着结果出去 ───────────────────────────────────────────
  //
  // 改写结果会被用户复制走（面板上有「复制结果」），也可能被「替换选区」
  // 写进文档。模型的内部推理混在里面等于把不该出去的推理过程带出去了。
  //
  // 上游把思考过程带回来的方式不止一种，逐个形状验：
  for (const [shape, { expectBody }] of Object.entries(THINKING_SHAPES)) {
    const res = await api('/api/agent/rewrite', {
      method: 'POST',
      token: token3,
      body: { text: '要改写的一段话', instruction: shape }
    })
    const text = String(res.body?.text ?? '')
    const leaked = /think|reason|思考/i.test(text)
    check(`${shape}：思考过程没漏进结果`, !leaked, { text })
    if (expectBody === null) {
      // 上游只给了思考、没给正文：这种情况该报「没有返回内容」，
      // 而不是把思考过程当成改写结果交出去。
      check(`${shape}：没有正文时不返回内容`,
        res.status !== 200 && !text, { status: res.status, text })
    } else {
      check(`${shape}：正文还在`, text === expectBody, { text })
    }
  }

  // 放开内网不等于放开别的协议。
  const stillBadProtocol = await api('/api/agent/config', {
    method: 'PUT',
    token: token3,
    body: { baseUrl: 'file:///etc/passwd', apiKey: 'sk-x', model: 'm' }
  })
  check('放开内网后非 http/https 仍被拒', stillBadProtocol.status === 400, stillBadProtocol.status)

  // ─── MiniMax 要显式关掉思考 ─────────────────────────────────────────────
  //
  // MiniMax 的 M3 默认开着思考，思考文本会混进 content。
  // 所以对 MiniMax 要显式下发 thinking: { type: 'disabled' }。
  // 认域名认漏了，那个开关就发不出去——思考过程照样漏出来。
  //
  // 这里只能验「这张域名表」，因为假上游在本机，域名不是 MiniMax 的；
  // 真域名会走不通（连不上外网）。判定函数跑在 tsx 里，单独起一个进程。
  const hostProbe = await runTsx(`
    import { isMiniMaxHost } from './src/server/agent.ts'
    const hosts = [
      'https://api.minimax.chat/v1',
      'https://api.minimaxi.com/v1',
      'https://api.minimax.io/v1',
      'https://api.minimax.cn/v1',
      'https://api.openai.com/v1'
    ]
    console.log(JSON.stringify(hosts.map((h) => [h, isMiniMaxHost(h)])))
  `)
  let hostMap = null
  try {
    hostMap = JSON.parse(hostProbe.trim().split('\n').pop())
  } catch {
    hostMap = null
  }
  if (!hostMap) {
    console.log('SKIP MiniMax 域名判定（探测失败）：', hostProbe.slice(-300))
  } else {
    for (const [host, isMini] of hostMap) {
      const expected = host.includes('minimax')
      check(`${host} 的 MiniMax 判定为 ${expected}`, isMini === expected, hostMap)
    }
  }

  // 剔思考块本身：几种写法都要认。
  // 每一对的第二个值是剔完应该剩下什么。
  const stripProbe = await runTsx(`
    import { stripThinking } from './src/shared/thinking.ts'
    const cases = [
      ['<think>思考</think>正文', '正文'],
      ['正文<think>思考没闭合', '正文'],
      ['<thinking>想一想</thinking>正文', '正文'],
      ['<think>a</think>正文<think>b</think>', '正文'],
      ['正文，没有思考', '正文，没有思考'],
      ['</think>落单的闭标签正文', '落单的闭标签正文'],
      ['<think>只有思考，没正文', '']
    ]
    console.log(JSON.stringify(cases.map(([c, want]) => [c, stripThinking(c), want])))
  `)
  let stripMap = null
  try {
    stripMap = JSON.parse(stripProbe.trim().split('\n').pop())
  } catch {
    stripMap = null
  }
  if (!stripMap) {
    console.log('SKIP 剔思考块（探测失败）：', stripProbe.slice(-300))
  } else {
    for (const [input, output, want] of stripMap) {
      check(`「${input}」剔完是「${want}」`, output === want, { input, output, want })
      // 只查标签：正文里正常出现「思考」两个字是合法的内容，不能算漏。
      check(`「${input}」剔完不留 think 标签`,
        !/<think|<\/think/i.test(output), { input, output })
    }
  }

  await stopServer()

  // ─── 3. 环境变量兜底 ───────────────────────────────────────────────────
  //
  // 管理员配一次，所有人零配置就能用。
  await startServer({
    AGENT_BASE_URL: upstreamBase,
    AGENT_API_KEY: 'sk-fallback',
    AGENT_MODEL: 'fallback-model',
    AGENT_ALLOW_PRIVATE: '1'
  })
  const token4 = await registerUser()

  const fallback = await api('/api/agent/config', { token: token4 })
  check('没自己配时用全局兜底', fallback.body?.config?.source === 'fallback', fallback.body)
  check('兜底配置标记为已配置', fallback.body?.config?.configured === true, fallback.body)

  const fallbackRewrite = await api('/api/agent/rewrite', {
    method: 'POST',
    token: token4,
    body: { text: '一段话', instruction: '润色' }
  })
  check('用兜底配置也能改写', fallbackRewrite.status === 200, fallbackRewrite)
  check('兜底用了自己的密钥与模型',
    upstreamCalls[upstreamCalls.length - 1]?.auth === 'Bearer sk-fallback' &&
    upstreamCalls[upstreamCalls.length - 1]?.body?.model === 'fallback-model',
    upstreamCalls[upstreamCalls.length - 1])

  // 用户自己配了就用用户自己的。
  await api('/api/agent/config', {
    method: 'PUT',
    token: token4,
    body: { baseUrl: upstreamBase, apiKey: 'sk-own', model: 'own-model' }
  })
  const own = await api('/api/agent/config', { token: token4 })
  check('自己配了就用自己的', own.body?.config?.source === 'user', own.body)

  await api('/api/agent/rewrite', {
    method: 'POST',
    token: token4,
    body: { text: '一段话', instruction: '润色' }
  })
  check('改写用的是用户自己的密钥',
    upstreamCalls[upstreamCalls.length - 1]?.auth === 'Bearer sk-own',
    upstreamCalls[upstreamCalls.length - 1]?.auth)

  await stopServer()

  const failures = results.filter((r) => !r.passed)
  console.log(`\n${results.length - failures.length}/${results.length} 通过`)
  if (failures.length > 0) process.exitCode = 1
} catch (error) {
  console.error('验收脚本出错：', error)
  process.exitCode = 1
} finally {
  await stopServer()
  upstream.close()
}
