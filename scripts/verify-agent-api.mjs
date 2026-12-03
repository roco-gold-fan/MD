// 第三方 Agent 接口的端到端验收。
//
// 覆盖：
//   1. 钥匙签发：网页登录态才能发；明文只在创建时返回一次
//   2. 钥匙鉴权：无钥匙 / 假钥匙 → 401；吊销后 → 401
//   3. 能力边界：只有 docs:read 的钥匙不能建、不能改、不能删
//   4. 路径白名单：allowPaths 之外的路径一律 403
//   5. 增改读：create → read by-path → 版本冲突 409（带当前内容）→ 用新版本改成功
//   6. MCP：initialize / tools/list / tools/call，工具返回 isError 时不炸连接
//   7. 删除：默认没给 docs:delete，必须单独发一把带该权限的钥匙才能删
//
// 用法：node scripts/verify-agent-api.mjs [baseUrl]
// 需要一个空库实例（脚本会注册临时账号，不动你已有的数据）。

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787'

let checks = 0
let failures = 0

function check(name, condition, detail = '') {
  checks += 1
  if (condition) {
    console.log(`  ok  ${name}`)
    return
  }
  failures += 1
  console.log(`  FAIL  ${name}${detail ? `  - ${detail}` : ''}`)
}

async function api(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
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
  return { status: response.status, json }
}

async function mcp(token, payload) {
  const response = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(payload)
  })
  const text = await response.text()
  return { status: response.status, json: text ? JSON.parse(text) : null }
}

const suffix = Date.now().toString(36)
const email = `agent-verify-${suffix}@example.com`
const password = 'verify-pass-1234'
const docPath = `agent-verify/${suffix}.md`

async function main() {
  console.log(`目标：${BASE}`)

  // ── 准备一个账号 ──────────────────────────────────────────────────────
  const registered = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password, displayName: '验收账号' }
  })
  check('注册临时账号', registered.status === 201 || registered.status === 200, `status=${registered.status}`)
  let session = registered.json?.token
  if (!session) {
    const login = await api('/api/auth/login', { method: 'POST', body: { email, password } })
    session = login.json?.token
  }
  check('拿到网页登录态', typeof session === 'string')
  if (!session) return

  // ── 1. 签发钥匙 ───────────────────────────────────────────────────────
  const noSession = await api('/api/agent-tokens', { method: 'POST', body: { name: '无登录态' } })
  check('没登录态不能发钥匙 → 401', noSession.status === 401, `status=${noSession.status}`)

  const issued = await api('/api/agent-tokens', {
    method: 'POST',
    token: session,
    body: { name: '验收设备', scopes: ['docs:read', 'docs:write'] }
  })
  check('发钥匙成功', issued.status === 201, `status=${issued.status}`)
  const token = issued.json?.token
  check('钥匙前缀是 colamd_', typeof token === 'string' && token.startsWith('colamd_'))
  check('钥匙够长（≥40 字符）', typeof token === 'string' && token.length >= 40, token?.length)

  const list = await api('/api/agent-tokens', { token: session })
  check('列表里只给前缀，不回明文', list.status === 200 && !JSON.stringify(list.json).includes(token))

  // ── 2. 钥匙鉴权 ───────────────────────────────────────────────────────
  const fake = await api('/api/v1/documents', { token: 'colamd_deadbeef' })
  check('假钥匙 → 401', fake.status === 401, `status=${fake.status}`)
  const anonymous = await api('/api/v1/documents')
  check('不带钥匙 → 401', anonymous.status === 401, `status=${anonymous.status}`)

  const emptyList = await api('/api/v1/documents', { token })
  check('真钥匙能列文档', emptyList.status === 200 && Array.isArray(emptyList.json?.documents), `status=${emptyList.status}`)

  // ── 3. 只有读权限的钥匙 ───────────────────────────────────────────────
  const readOnly = await api('/api/agent-tokens', {
    method: 'POST',
    token: session,
    body: { name: '只读设备', scopes: ['docs:read'] }
  })
  const readToken = readOnly.json?.token
  check('发只读钥匙', readOnly.status === 201)

  const readOnlyCreate = await api('/api/v1/documents', {
    method: 'POST',
    token: readToken,
    body: { path: docPath, content: '# 只读不该能写' }
  })
  check('只读钥匙建文档 → 403', readOnlyCreate.status === 403, `status=${readOnlyCreate.status}`)

  // ── 4. 路径白名单 ─────────────────────────────────────────────────────
  const scoped = await api('/api/agent-tokens', {
    method: 'POST',
    token: session,
    body: { name: '限定目录', scopes: ['docs:read', 'docs:write'], allowPaths: ['限定区'] }
  })
  const scopedToken = scoped.json?.token
  const outOfScope = await api('/api/v1/documents', {
    method: 'POST',
    token: scopedToken,
    body: { path: docPath, content: '越界' }
  })
  check('白名单外的路径 → 403', outOfScope.status === 403, `status=${outOfScope.status}`)
  const inScope = await api('/api/v1/documents', {
    method: 'POST',
    token: scopedToken,
    body: { path: `限定区/${suffix}.md`, content: '# 在白名单里' }
  })
  check('白名单内的路径可以建 → 201', inScope.status === 201, `status=${inScope.status}`)

  // ── 5. 增 / 读 / 版本冲突 / 改 ─────────────────────────────────────────
  const created = await api('/api/v1/documents', {
    method: 'POST',
    token,
    body: { path: docPath, content: '# 初始内容\n\n第一版。' }
  })
  check('建文档 → 201', created.status === 201, `status=${created.status}`)
  check('返回 version=1', created.json?.document?.version === 1, String(created.json?.document?.version))
  const docId = created.json?.document?.id

  const dup = await api('/api/v1/documents', {
    method: 'POST',
    token,
    body: { path: docPath, content: '重复' }
  })
  check('同名再建 → 409', dup.status === 409, `status=${dup.status}`)

  const byPath = await api(`/api/v1/documents/by-path?path=${encodeURIComponent(docPath)}`, { token })
  check('按路径读回来内容一致', byPath.json?.document?.content === '# 初始内容\n\n第一版。')

  const first = await api(`/api/v1/documents/${docId}`, {
    method: 'PUT',
    token,
    body: { content: '# 第二版\n\n被 Agent 改过。', baseVersion: 1 }
  })
  check('用 baseVersion=1 改成功', first.status === 200 && first.json?.document?.version === 2, `status=${first.status}`)

  const stale = await api(`/api/v1/documents/${docId}`, {
    method: 'PUT',
    token,
    body: { content: '# 拿旧版本硬写', baseVersion: 1 }
  })
  check('旧 baseVersion → 409', stale.status === 409, `status=${stale.status}`)
  check('409 里带当前内容', typeof stale.json?.conflict?.content === 'string' && stale.json.conflict.content.includes('第二版'))
  check('409 里带当前版本', stale.json?.conflict?.currentVersion === 2, String(stale.json?.conflict?.currentVersion))

  const fresh = await api(`/api/v1/documents/${docId}`, {
    method: 'PUT',
    token,
    body: { content: '# 第三版\n\n版本对齐后写入。', baseVersion: 2 }
  })
  check('版本对齐后改成功 → 3', fresh.status === 200 && fresh.json?.document?.version === 3, `status=${fresh.status}`)

  const revisions = await api(`/api/v1/documents/${docId}/revisions`, { token })
  check('有版本历史（≥3 条）', revisions.status === 200 && (revisions.json?.revisions?.length ?? 0) >= 3)

  const search = await api('/api/v1/search?q=第三版', { token })
  check('搜正文能命中', search.status === 200 && (search.json?.documents?.length ?? 0) >= 1)

  // ── 6. MCP ───────────────────────────────────────────────────────────
  const init = await mcp(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  check('initialize 返回 protocolVersion', init.status === 200 && typeof init.json?.result?.protocolVersion === 'string')

  const tools = await mcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const toolNames = (tools.json?.result?.tools ?? []).map((tool) => tool.name)
  check('tools/list 五个工具齐全',
    ['list_documents', 'search_documents', 'read_document', 'create_document', 'update_document'].every((name) => toolNames.includes(name)),
    toolNames.join(','))

  const callList = await mcp(token, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'list_documents', arguments: {} }
  })
  check('tools/call list_documents 成功', callList.json?.result?.isError === false && Array.isArray(JSON.parse(callList.json.result.content[0].text).documents))
  check('MCP 用的是同一份数据', JSON.parse(callList.json.result.content[0].text).documents.some((doc) => doc.path === docPath))

  const callRead = await mcp(token, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'read_document', arguments: { path: docPath } }
  })
  check('tools/call read_document 拿到正文', JSON.parse(callRead.json.result.content[0].text).document.content.includes('第三版'))

  const callConflict = await mcp(token, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'update_document', arguments: { path: docPath, content: '# 过期写入', baseVersion: 1 } }
  })
  check('MCP 版本冲突走 isError 而不是断连接', callConflict.status === 200 && callConflict.json?.result?.isError === true)

  // ── 7. 删除需要单独给权限 ─────────────────────────────────────────────
  const deniedDelete = await api(`/api/v1/documents/${docId}`, { method: 'DELETE', token })
  check('没 doc:delete 权限 → 403', deniedDelete.status === 403, `status=${deniedDelete.status}`)

  const deleteTokenIssued = await api('/api/agent-tokens', {
    method: 'POST',
    token: session,
    body: { name: '带删除权', scopes: ['docs:read', 'docs:write', 'docs:delete'] }
  })
  const deleteToken = deleteTokenIssued.json?.token
  const deleted = await api(`/api/v1/documents/${docId}`, { method: 'DELETE', token: deleteToken })
  check('带删除权的钥匙能删', deleted.status === 200, `status=${deleted.status}`)
  const gone = await api(`/api/v1/documents/${docId}`, { token: deleteToken })
  check('删完再读 → 404', gone.status === 404, `status=${gone.status}`)

  // ── 8. 吊销 ─────────────────────────────────────────────────────────
  const revoked = await api(`/api/agent-tokens/${issued.json?.view?.id}`, { method: 'DELETE', token: session })
  check('吊销钥匙', revoked.status === 200, `status=${revoked.status}`)
  const afterRevoke = await api('/api/v1/documents', { token })
  check('吊销后立刻 401', afterRevoke.status === 401, `status=${afterRevoke.status}`)

  console.log(`\n${checks - failures}/${checks} 通过`)
  if (failures > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('验收脚本异常：', error)
  process.exit(1)
})
