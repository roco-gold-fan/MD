// 服务端端到端验收脚本。
//
// 覆盖 Phase 1 的四条判据（docs/web-server-migration-plan.md 里的验收表）：
//   1. 跨用户隔离：A 的令牌读 B 的文档 → 404（不是 403）
//   2. 版本冲突：baseVersion 过期 → 409 + 最新内容
//   3. 回声标记：自己提交的内容通过 WS 回来时带 echo: true
//   4. 连接恢复：断线重连后用 sync 补齐漏掉的消息
//
// 另外验字节保真：save(open(x)) === x。
//
// 用法：node scripts/verify-server.mjs [baseUrl]

import { WebSocket } from 'ws'

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787'
const WS_BASE = BASE.replace(/^http/, 'ws')

let failures = 0
let checks = 0

function check(name, condition, detail = '') {
  checks += 1
  if (condition) {
    console.log(`  ✓ ${name}`)
    return
  }
  failures += 1
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
}

async function api(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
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

/**
 * 每条连接的收件箱。
 *
 * ws 的 'message' 事件在 open 之后才触发，如果等 open 之后才注册监听，
 * 首帧（服务端推的 connected）可能已经躺在缓冲区外了。这里一建连就挂监听，
 * 收到的消息先进队列，waitFor 再从队列里挑。
 */
function connect(token) {
  const socket = new WebSocket(`${WS_BASE}/api/ws`, ['colamd', `bearer.${token}`])
  const inbox = []
  const waiters = []

  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString())
    const index = waiters.findIndex((w) => w.predicate(message))
    if (index !== -1) {
      const [waiter] = waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(message)
      return
    }
    inbox.push(message)
  })

  const waitFor = (predicate, timeoutMs = 5000) => {
    const buffered = inbox.findIndex(predicate)
    if (buffered !== -1) {
      const [message] = inbox.splice(buffered, 1)
      return Promise.resolve(message)
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve }
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index !== -1) waiters.splice(index, 1)
        reject(new Error('等待消息超时'))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }

  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve({ socket, waitFor }))
    socket.once('error', reject)
  })
}

const unique = Date.now().toString(36)
const emailA = `a-${unique}@example.com`
const emailB = `b-${unique}@example.com`
const password = 'correct-horse-battery'

console.log(`\n服务端验收：${BASE}\n`)

// ─── 注册与登录 ────────────────────────────────────────────────────────────

console.log('账号')
const registerA = await api('/api/auth/register', {
  method: 'POST',
  body: { email: emailA, password, displayName: '甲' }
})
check('注册返回 201', registerA.status === 201, `实际 ${registerA.status}`)
check('注册返回令牌', typeof registerA.body?.token === 'string')
check('注册返回 refresh token', typeof registerA.body?.refreshToken === 'string')

const duplicate = await api('/api/auth/register', {
  method: 'POST',
  body: { email: emailA, password }
})
check('重复邮箱被拒（409）', duplicate.status === 409, `实际 ${duplicate.status}`)

const shortPassword = await api('/api/auth/register', {
  method: 'POST',
  body: { email: `c-${unique}@example.com`, password: 'short' }
})
check('短密码被拒（400）', shortPassword.status === 400, `实际 ${shortPassword.status}`)

const loginA = await api('/api/auth/login', {
  method: 'POST',
  body: { email: emailA, password }
})
check('登录成功', loginA.status === 200, `实际 ${loginA.status}`)
const tokenA = loginA.body?.token

const badLogin = await api('/api/auth/login', {
  method: 'POST',
  body: { email: emailA, password: 'wrong-password' }
})
check('错误密码被拒（401）', badLogin.status === 401, `实际 ${badLogin.status}`)

const registerB = await api('/api/auth/register', {
  method: 'POST',
  body: { email: emailB, password, displayName: '乙' }
})
const tokenB = registerB.body?.token

// 用 /api/documents/all 而不是已下线的 GET /api/documents：
// 鉴权要验的是「令牌不对就被拒」，路由本身在不在是另一件事。
const noToken = await api('/api/documents/all')
check('无令牌访问被拒（401）', noToken.status === 401, `实际 ${noToken.status}`)

const badToken = await api('/api/documents/all', { token: 'not-a-real-token' })
check('坏令牌被拒（401）', badToken.status === 401, `实际 ${badToken.status}`)

// ─── refresh 轮换 ─────────────────────────────────────────────────────────

console.log('\n令牌')
const refresh = await api('/api/auth/refresh', {
  method: 'POST',
  body: { refreshToken: loginA.body?.refreshToken }
})
check('refresh 换到新令牌', refresh.status === 200 && typeof refresh.body?.token === 'string')

const reuseOld = await api('/api/auth/refresh', {
  method: 'POST',
  body: { refreshToken: loginA.body?.refreshToken }
})
check('旧 refresh 不可复用（轮换生效）', reuseOld.status === 401, `实际 ${reuseOld.status}`)

// ─── 文档 CRUD ────────────────────────────────────────────────────────────

console.log('\n文档')
const created = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'notes/2026/readme.md', content: '# 你好\n\n第一行\n' }
})
check('新建文档返回 201', created.status === 201, `实际 ${created.status}`)
const docId = created.body?.document?.id
check('新文档 version 为 1', created.body?.document?.version === 1)
check('新文档保留原文', created.body?.document?.content === '# 你好\n\n第一行\n')

const dupPath = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'notes/2026/readme.md' }
})
check('同路径重复新建被拒（409）', dupPath.status === 409, `实际 ${dupPath.status}`)

const badExt = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'notes/2026/readme.txt' }
})
check('不支持的后缀被拒（400）', badExt.status === 400, `实际 ${badExt.status}`)

const traversal = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: '../escape.md' }
})
check('路径穿越被拒（400）', traversal.status === 400, `实际 ${traversal.status}`)

const read = await api(`/api/documents/${docId}`, { token: tokenA })
check('读文档成功', read.status === 200)
check('读文档内容一致', read.body?.document?.content === '# 你好\n\n第一行\n')

const listed = await api('/api/documents/all', { token: tokenA })
check('文档列表含该文件', listed.body?.documents?.some((d) => d.path === 'notes/2026/readme.md'))

// 2026-11-09：界面不再有文件夹，服务端不再有「按目录列条目」这条路由。
// 面板是一个扁平的文档列表，列表与搜索都用 /api/documents/all。
const dirRoute = await api('/api/documents?path=notes/2026', { token: tokenA })
check('按目录列条目的路由已下线', dirRoute.status === 404, `实际 ${dirRoute.status}`)

// ─── 文档链接 ──────────────────────────────────────────────────────────────
//
// 文档链接是 `/d/<文档 id>`。它的价值全在「id 是稳定的」：文档改名、
// 换目录之后链接照样跳得过去。这一段验的就是这一点。

console.log('\n文档链接')
const linkTarget = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'notes/2026/target.md', content: '# 目标\n' }
})
check('链接目标文档建好了', linkTarget.status === 201, `实际 ${linkTarget.status}`)
const linkTargetId = linkTarget.body?.document?.id
check('文档 id 是 uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(linkTargetId ?? ''), String(linkTargetId))

// 按 id 读它：这就是点链接时前端做的事。
const byId = await api(`/api/documents/${linkTargetId}`, { token: tokenA })
check('按 id 能读到那篇文档', byId.status === 200 && byId.body?.document?.path === 'notes/2026/target.md')

// 改它的名字：id 不变，链接照样有效。
const renamedTarget = await api(`/api/documents/${linkTargetId}/rename`, {
  method: 'POST',
  token: tokenA,
  body: { path: 'notes/2026/target-renamed.md' }
})
check('改名成功', renamedTarget.status === 200, `实际 ${renamedTarget.status}`)
check('改名后 id 不变', renamedTarget.body?.document?.id === linkTargetId)
const byIdAfterRename = await api(`/api/documents/${linkTargetId}`, { token: tokenA })
check('改名后按同一个 id 仍能读到', byIdAfterRename.status === 200)
check('改名后路径是新的', byIdAfterRename.body?.document?.path === 'notes/2026/target-renamed.md')

// 链接里写的是 id，不是路径：改名之后那条链接仍然指向同一篇文档。
const linkBody = `看这份[报告](/d/${linkTargetId})。\n`
const withLink = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'notes/2026/holder.md', content: linkBody }
})
check('带链接的文档建好了', withLink.status === 201, `实际 ${withLink.status}`)
const linkHolderId = withLink.body?.document?.id
const holderRead = await api(`/api/documents/${linkHolderId}`, { token: tokenA })
check('链接正文原样保存', holderRead.body?.document?.content === linkBody)
check('链接里存的是 id', holderRead.body?.document?.content.includes(`/d/${linkTargetId}`))

// 深链接要能从服务端拿到入口页：任何非 /api 的 GET 都返回入口页
// （见 src/server/app.ts 的兜底路由），所以这条地址能直接分享给别人。
//
// 但 /d/<id> 是**重定向**到 /?d=<id>，不是直接返回入口页：
// 网页版的产物用相对路径引用资源（base: './'），在 /d/<id> 那个路径下
// 相对路径会解析到 /d/assets/...，资源加载不出来，页面是一片空白。
const deepLink = await fetch(`${BASE}/d/${linkTargetId}`, { redirect: 'manual' })
check('深链接重定向到根路径（相对路径的资源才加载得出来）', deepLink.status === 302, `实际 ${deepLink.status}`)
check('重定向带上了文档 id', deepLink.headers.get('location') === `/?d=${linkTargetId}`, deepLink.headers.get('location'))

// 不是 uuid 的路径不进这个分支（落到兜底路由，返回入口页而不是重定向）。
const notUuid = await fetch(`${BASE}/d/not-a-uuid`, { redirect: 'manual' })
check('不是 uuid 的路径不重定向', notUuid.status === 200, `实际 ${notUuid.status}`)

// ─── 多格式 ────────────────────────────────────────────────────────────────

console.log('\n多格式')
const JSON_TEXT = '{\n  "name": "明应开物",\n  "version": 2\n}\n'
const HTML_TEXT = '<!DOCTYPE html>\n<html>\n<body><h1>标题</h1></body>\n</html>\n'

const jsonDoc = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'data/config.json', content: JSON_TEXT }
})
check('JSON 文件能新建（201）', jsonDoc.status === 201, `实际 ${jsonDoc.status}`)
check('JSON 正文原样保存', jsonDoc.body?.document?.content === JSON_TEXT, JSON.stringify(jsonDoc.body?.document?.content))

const htmlDoc = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'pages/index.html', content: HTML_TEXT }
})
check('HTML 文件能新建（201）', htmlDoc.status === 201, `实际 ${htmlDoc.status}`)
check('HTML 正文原样保存', htmlDoc.body?.document?.content === HTML_TEXT, JSON.stringify(htmlDoc.body?.document?.content))

const jsonRead = await api(`/api/documents/${jsonDoc.body?.document?.id}`, { token: tokenA })
check('JSON 能读回来', jsonRead.status === 200 && jsonRead.body?.document?.content === JSON_TEXT)

const jsonList = await api('/api/documents/all', { token: tokenA })
check('JSON 出现在全部文档里', jsonList.body?.documents?.some((d) => d.path === 'data/config.json'))
check('HTML 出现在全部文档里', jsonList.body?.documents?.some((d) => d.path === 'pages/index.html'))

// 保存 JSON：内容与版本号照旧走乐观锁。
const jsonSave = await api(`/api/documents/${jsonDoc.body?.document?.id}`, {
  method: 'PUT',
  token: tokenA,
  body: { content: '{\n  "name": "改过了"\n}\n', baseVersion: 1 }
})
check('JSON 能保存', jsonSave.status === 200, `实际 ${jsonSave.status}`)
check('JSON 保存后内容正确', jsonSave.body?.document?.content === '{\n  "name": "改过了"\n}\n')

// 改名：markdown 改成 json 也要放行。
const renamed = await api(`/api/documents/${htmlDoc.body?.document?.id}/rename`, {
  method: 'POST',
  token: tokenA,
  body: { path: 'pages/main.html' }
})
check('HTML 能改名', renamed.status === 200, `实际 ${renamed.status}`)
check('改名后路径正确', renamed.body?.document?.path === 'pages/main.html')

// 不支持的格式仍然要拒。
const badJsonLike = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'data/file.exe' }
})
check('不支持的后缀仍然被拒（400）', badJsonLike.status === 400, `实际 ${badJsonLike.status}`)

// ─── 上传 ──────────────────────────────────────────────────────────────────

console.log('\n上传')
const uploadJson = await api('/api/documents/upload', {
  method: 'POST',
  token: tokenA,
  body: { path: 'uploads/上传的.json', content: JSON_TEXT }
})
check('上传返回 201', uploadJson.status === 201, `实际 ${uploadJson.status}`)
check('上传后路径原样返回', uploadJson.body?.path === 'uploads/上传的.json', uploadJson.body?.path)
check('上传内容原样保存', uploadJson.body?.document?.content === JSON_TEXT)

// 撞名不覆盖：改成「名字 (2)」。
const uploadAgain = await api('/api/documents/upload', {
  method: 'POST',
  token: tokenA,
  body: { path: 'uploads/上传的.json', content: '{"v":2}\n' }
})
check('撞名上传返回 201', uploadAgain.status === 201, `实际 ${uploadAgain.status}`)
check('撞名后自动改名', uploadAgain.body?.path === 'uploads/上传的 (2).json', uploadAgain.body?.path)
check('撞名的两份内容都不同', uploadAgain.body?.document?.content === '{"v":2}\n', uploadAgain.body?.document?.content)

const firstUploadRead = await api('/api/documents/by-path?path=' + encodeURIComponent('uploads/上传的.json'), { token: tokenA })
check('原来那份没被覆盖', firstUploadRead.body?.document?.content === JSON_TEXT, firstUploadRead.body?.document?.content)

// 不支持的格式拒掉。
const uploadBad = await api('/api/documents/upload', {
  method: 'POST',
  token: tokenA,
  body: { path: 'uploads/x.exe', content: 'x' }
})
check('上传不支持的格式被拒（400）', uploadBad.status === 400, `实际 ${uploadBad.status}`)

// 跨用户隔离：数据按 owner_id 分开，两个用户用同一个路径名是两份独立的文件。
// 重点不是「B 能不能用这个路径」，而是「B 传了同名文件之后，A 的那份没被动过」。
const crossUpload = await api('/api/documents/upload', {
  method: 'POST',
  token: tokenB,
  body: { path: 'uploads/上传的.json', content: '{"by":"B"}\n' }
})
check('跨用户上传同名文件成功', crossUpload.status === 201, `实际 ${crossUpload.status}`)

const afterCrossUpload = await api(
  '/api/documents/by-path?path=' + encodeURIComponent('uploads/上传的.json'),
  { token: tokenA }
)
check('跨用户上传不影响他人文件', afterCrossUpload.body?.document?.content === JSON_TEXT, afterCrossUpload.body?.document?.content)

// ─── 跨用户隔离 ───────────────────────────────────────────────────────────

console.log('\n隔离')
const crossRead = await api(`/api/documents/${docId}`, { token: tokenB })
check('跨用户读文档返回 404（不是 403）', crossRead.status === 404, `实际 ${crossRead.status}`)

const crossSave = await api(`/api/documents/${docId}`, {
  method: 'PUT',
  token: tokenB,
  body: { content: '被篡改', baseVersion: 1 }
})
check('跨用户保存被拒（404）', crossSave.status === 404, `实际 ${crossSave.status}`)

const crossList = await api('/api/documents/all', { token: tokenB })
check(
  '跨用户文档列表不含他人文件',
  !crossList.body?.documents?.some((d) => d.path === 'notes/2026/readme.md'),
  JSON.stringify(crossList.body?.documents)
)

// ─── 字节保真 ─────────────────────────────────────────────────────────────

console.log('\n字节保真')
const tricky = '# 标题\r\n\r\n- `*斜体*` 与 $公式$\r\n\r\n| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n'
const trickyDoc = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'tricky.md', content: tricky }
})
check('特殊字符文档创建成功', trickyDoc.status === 201, `实际 ${trickyDoc.status}`)
const trickyId = trickyDoc.body?.document?.id
const trickyRead = await api(`/api/documents/${trickyId}`, { token: tokenA })
check('CRLF 原样保留', trickyRead.body?.document?.content === tricky)
check('行尾符识别为 CRLF', trickyRead.body?.document?.lineEnding === '\r\n')

const saved = await api(`/api/documents/${trickyId}`, {
  method: 'PUT',
  token: tokenA,
  body: { content: tricky, baseVersion: trickyDoc.body.document.version }
})
check('原样保存成功', saved.status === 200, `实际 ${saved.status}`)
check('save(open(x)) === x', saved.body?.document?.content === tricky)
check('保存后 version 递增', saved.body?.document?.version === 2, `实际 ${saved.body?.document?.version}`)

// ─── 版本冲突 ─────────────────────────────────────────────────────────────

console.log('\n并发')
const conflict = await api(`/api/documents/${trickyId}`, {
  method: 'PUT',
  token: tokenA,
  body: { content: '第二次修改', baseVersion: 1 }
})
check('过期版本返回 409', conflict.status === 409, `实际 ${conflict.status}`)
check('409 带上最新内容', conflict.body?.conflict?.content === tricky)
check('409 带上当前版本号', conflict.body?.conflict?.currentVersion === 2)

// ─── WebSocket 回声 ───────────────────────────────────────────────────────

console.log('\n实时推送')
const connA = await connect(tokenA)
const socketA = connA.socket
const connected = await connA.waitFor((m) => m.type === 'connected')
check('WS 连接建立并收到 connected', typeof connected.connectionId === 'string')
const connectionId = connected.connectionId

socketA.send(JSON.stringify({ type: 'subscribe', docId: trickyId }))
await new Promise((r) => setTimeout(r, 200))

const echoPromise = connA.waitFor((m) => m.type === 'doc:changed' && m.echo === true)
await api(`/api/documents/${trickyId}`, {
  method: 'PUT',
  token: tokenA,
  headers: { 'x-client-id': connectionId, 'x-request-id': 'req-1' },
  body: { content: '第三次修改', baseVersion: 2 }
})
const echo = await echoPromise
check('自己提交收到 echo: true', echo.echo === true)
check('echo 带上请求 id', echo.echoId === 'req-1')
check('echo 内容正确', echo.content === '第三次修改')

// 第二条连接（模拟另一台设备）：应当收到 echo: false
const connA2 = await connect(tokenA)
await connA2.waitFor((m) => m.type === 'connected')
connA2.socket.send(JSON.stringify({ type: 'subscribe', docId: trickyId }))
await new Promise((r) => setTimeout(r, 200))

const externalPromise = connA2.waitFor((m) => m.type === 'doc:changed' && m.content === '第四次修改')
await api(`/api/documents/${trickyId}`, {
  method: 'PUT',
  token: tokenA,
  headers: { 'x-client-id': connectionId },
  body: { content: '第四次修改', baseVersion: 3 }
})
const external = await externalPromise
check('另一连接收到 echo: false', external.echo === false, `实际 ${external.echo}`)

// ─── 断线重连后补齐 ───────────────────────────────────────────────────────

console.log('\n连接恢复')
connA2.socket.close()
await new Promise((r) => setTimeout(r, 200))

// 断线期间发生的改动
await api(`/api/documents/${trickyId}`, {
  method: 'PUT',
  token: tokenA,
  headers: { 'x-client-id': connectionId },
  body: { content: '断线期间的改动', baseVersion: 4 }
})

const connA3 = await connect(tokenA)
await connA3.waitFor((m) => m.type === 'connected')
const syncPromise = connA3.waitFor((m) => m.type === 'doc:changed' && m.content === '断线期间的改动')
connA3.socket.send(JSON.stringify({ type: 'sync', docId: trickyId, version: 4 }))
const synced = await syncPromise
check('sync 补齐漏掉的消息', synced.content === '断线期间的改动')
check('补齐消息标为 echo: false', synced.echo === false)

// ─── 回收站 ───────────────────────────────────────────────────────────────

console.log('\n回收站')

const trashDoc = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'trash/one.md', content: '待删的内容' }
})
const trashId = trashDoc.body?.document?.id

const emptyTrash = await api('/api/documents/trash', { token: tokenA })
check('回收站一开始是空的', emptyTrash.status === 200 && emptyTrash.body?.documents?.length === 0)

const softDelete = await api(`/api/documents/${trashId}`, { method: 'DELETE', token: tokenA })
check('删除返回成功', softDelete.status === 200)

const afterDelete = await api('/api/documents/trash', { token: tokenA })
const trashEntry = afterDelete.body?.documents?.find((d) => d.id === trashId)
check('回收站里有刚删的文档', Boolean(trashEntry))
check('回收站条目保留原路径', trashEntry?.path === 'trash/one.md')
check('回收站条目带删除时间', typeof trashEntry?.deletedAt === 'string')
check('回收站条目不给正文', trashEntry?.content === undefined)

const afterDeleteList = await api('/api/documents/all', { token: tokenA })
check(
  '删掉的文档不再出现在列表里',
  !afterDeleteList.body?.documents?.some((d) => d.path === 'trash/one.md')
)

const readDeleted = await api(`/api/documents/${trashId}`, { token: tokenA })
check('删掉的文档读不到（404）', readDeleted.status === 404, `实际 ${readDeleted.status}`)

const crossTrash = await api('/api/documents/trash', { token: tokenB })
check(
  '回收站跨用户隔离',
  !crossTrash.body?.documents?.some((d) => d.id === trashId)
)

const crossRestore = await api(`/api/documents/${trashId}/restore`, {
  method: 'POST',
  token: tokenB
})
check('跨用户恢复被拒（404）', crossRestore.status === 404, `实际 ${crossRestore.status}`)

// 路径冲突：原路径上已经有活文档了，这时恢复要报 409 而不是悄悄换路径。
const conflictDoc = await api('/api/documents', {
  method: 'POST',
  token: tokenA,
  body: { path: 'trash/one.md', content: '占位' }
})
check('同名文档可重建（软删除不占路径）', conflictDoc.status === 201)

const conflictRestore = await api(`/api/documents/${trashId}/restore`, {
  method: 'POST',
  token: tokenA
})
check('路径冲突时恢复返回 409', conflictRestore.status === 409, `实际 ${conflictRestore.status}`)

const stillTrashed = await api('/api/documents/trash', { token: tokenA })
check(
  '恢复失败后仍在回收站里',
  stillTrashed.body?.documents?.some((d) => d.id === trashId)
)

// 活着的文档不能被「彻底删除」——它没进回收站。
const purgeLive = await api(`/api/documents/${conflictDoc.body?.document?.id}/permanent`, {
  method: 'DELETE',
  token: tokenA
})
check('彻底删除活文档被拒（404）', purgeLive.status === 404, `实际 ${purgeLive.status}`)

// 清掉占位，让原路径空出来。
await api(`/api/documents/${conflictDoc.body?.document?.id}`, { method: 'DELETE', token: tokenA })

const restore = await api(`/api/documents/${trashId}/restore`, { method: 'POST', token: tokenA })
check('恢复返回 200', restore.status === 200, `实际 ${restore.status}`)
check('恢复后回到原路径', restore.body?.document?.path === 'trash/one.md')
check('恢复后正文没丢', restore.body?.document?.content === '待删的内容')

const afterRestore = await api('/api/documents/trash', { token: tokenA })
check(
  '恢复后不在回收站里了',
  !afterRestore.body?.documents?.some((d) => d.id === trashId)
)

const restoredList = await api('/api/documents/all', { token: tokenA })
check(
  '恢复后回到列表里',
  restoredList.body?.documents?.some((d) => d.path === 'trash/one.md')
)

// 彻底删除：这一步之后就没了。
await api(`/api/documents/${trashId}`, { method: 'DELETE', token: tokenA })
const purge = await api(`/api/documents/${trashId}/permanent`, { method: 'DELETE', token: tokenA })
check('彻底删除返回成功', purge.status === 200, `实际 ${purge.status}`)

const afterPurge = await api('/api/documents/trash', { token: tokenA })
check(
  '彻底删除后不在回收站里了',
  !afterPurge.body?.documents?.some((d) => d.id === trashId)
)

const readPurged = await api(`/api/documents/${trashId}`, { token: tokenA })
check('彻底删除后读不到（404）', readPurged.status === 404, `实际 ${readPurged.status}`)

const restorePurged = await api(`/api/documents/${trashId}/restore`, { method: 'POST', token: tokenA })
check('彻底删除后恢复不了（404）', restorePurged.status === 404, `实际 ${restorePurged.status}`)

const purgeAgain = await api(`/api/documents/${trashId}/permanent`, { method: 'DELETE', token: tokenA })
check('重复彻底删除返回 404', purgeAgain.status === 404, `实际 ${purgeAgain.status}`)

// ─── 吊销 ─────────────────────────────────────────────────────────────────

console.log('\n吊销')
const refreshed = await api('/api/auth/refresh', {
  method: 'POST',
  body: { refreshToken: refresh.body?.refreshToken }
})
check('轮换后的 refresh 可用', refreshed.status === 200)
const logout = await api('/api/auth/logout', {
  method: 'POST',
  body: { refreshToken: refreshed.body?.refreshToken }
})
check('登出返回成功', logout.status === 200)
const afterLogout = await api('/api/auth/refresh', {
  method: 'POST',
  body: { refreshToken: refreshed.body?.refreshToken }
})
check('登出后 refresh 失效（401）', afterLogout.status === 401, `实际 ${afterLogout.status}`)

socketA.close()
connA3.socket.close()

console.log(`\n${checks - failures}/${checks} 通过`)
if (failures > 0) {
  console.log(`${failures} 项失败`)
  process.exit(1)
}
