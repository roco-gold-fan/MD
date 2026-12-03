// 共享知识库的接口验收：两台账号、一条分享码、只读、撤销、退出。
//
// 用法：node scripts/verify-kb-sharing.mjs [baseUrl]
// 默认打 http://127.0.0.1:8787。它只发 HTTP 请求，不碰界面；
// 需要服务端已经起好（这条和 verify-server 一样，不自己拉进程）。
const BASE = process.argv[2] ?? process.env.E2E_BASE ?? 'http://127.0.0.1:8787'

let passed = 0
function ok(name, cond, extra = '') {
  if (!cond) {
    console.error('× ' + name + (extra ? ' :: ' + extra : ''))
    process.exitCode = 1
    throw new Error('failed: ' + name)
  }
  passed++
  console.log('√ ' + name)
}

async function call(method, path, token, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: res.status, body: json }
}

const stamp = Date.now().toString(36)

const alice = await call('POST', '/api/auth/register', null, {
  email: `alice-${stamp}@example.test`,
  password: 'password123',
  displayName: '小艾'
})
ok('注册 A', alice.status === 201 && alice.body.token, JSON.stringify(alice.body))
const bob = await call('POST', '/api/auth/register', null, {
  email: `bob-${stamp}@example.test`,
  password: 'password123',
  displayName: '小博'
})
ok('注册 B', bob.status === 201 && bob.body.token, JSON.stringify(bob.body))

const A = alice.body.token
const B = bob.body.token

const created = await call('POST', '/api/documents', A, { path: '共享试验.md', content: '# 共享试验\n\n这段是 A 写的。\n' })
ok('A 建库', created.status === 201 && created.body.document?.id, JSON.stringify(created.body))
const docId = created.body.document.id

const share = await call('POST', '/api/kb-shares', A, { documentId: docId })
ok('A 生成分享码', share.status === 201 && /^myk_/.test(share.body.share?.code || ''), JSON.stringify(share.body))
const shareId = share.body.share.id
const code = share.body.share.code

const reused = await call('POST', '/api/kb-shares', A, { documentId: docId })
ok('再分享一次复用同一串码', reused.body.share?.code === code)

const own = await call('POST', '/api/kb-members', A, { code })
ok('A 加自己的码被拦（400）', own.status === 400, JSON.stringify(own.body))

const bad = await call('POST', '/api/kb-members', B, { code: 'myk_notarealcode' })
ok('B 用假码被拦（404）', bad.status === 404, JSON.stringify(bad.body))

const joined = await call('POST', '/api/kb-members', B, { code })
ok('B 凭码加入', joined.status === 201 && joined.body.kb?.ownerName === '小艾', JSON.stringify(joined.body))

const again = await call('POST', '/api/kb-members', B, { code })
ok('B 重复加入幂等（201/同一条）', again.status === 201 && again.body.kb.shareId === joined.body.kb.shareId)

const list = await call('GET', '/api/kb-members', B)
ok('B 的共享列表里有一条', list.body.kbs?.length === 1 && list.body.kbs[0].title === '共享试验', JSON.stringify(list.body))

const read = await call('GET', `/api/documents/${docId}`, B)
ok(
  'B 能读到内容且带只读标记',
  read.status === 200 &&
    read.body.document?.content.includes('这段是 A 写的') &&
    read.body.shared?.readOnly === true &&
    read.body.shared?.ownerName === '小艾',
  JSON.stringify(read.body)
)

const write = await call('PUT', `/api/documents/${docId}`, B, {
  content: '# 被改坏了\n',
  baseVersion: read.body.document.version
})
ok('B 写共享库被 403', write.status === 403, JSON.stringify(write.body))

const revs = await call('GET', `/api/documents/${docId}/revisions`, B)
ok('B 能读历史版本', revs.status === 200)

const aReads = await call('GET', `/api/documents/${docId}`, A)
ok('A 自己读不带 shared', aReads.status === 200 && !aReads.body.shared)

const revoke = await call('DELETE', `/api/kb-shares/${shareId}`, A)
ok('A 撤销分享', revoke.status === 200)

const afterRevoke = await call('GET', `/api/documents/${docId}`, B)
ok('撤销后 B 读不到（404）', afterRevoke.status === 404, JSON.stringify(afterRevoke.body))

const afterRevokeList = await call('GET', '/api/kb-members', B)
ok('撤销后 B 的共享列表清空', afterRevokeList.body.kbs?.length === 0)

const rejoin = await call('POST', '/api/kb-members', B, { code })
ok('撤销后码失效（404）', rejoin.status === 404, JSON.stringify(rejoin.body))

// 退出（leave）路径：重新分享一次，B 加入再自己退出。
const share2 = await call('POST', '/api/kb-shares', A, { documentId: docId })
ok('重新分享拿到新码', share2.status === 201 && share2.body.share.code !== code)
const code2 = share2.body.share.code
const join2 = await call('POST', '/api/kb-members', B, { code: code2 })
ok('B 再次加入', join2.status === 201)
const leave = await call('DELETE', `/api/kb-members/${share2.body.share.id}`, B)
ok('B 自己退出', leave.status === 200)
const afterLeave = await call('GET', `/api/documents/${docId}`, B)
ok('退出后读不到（404）', afterLeave.status === 404)

console.log(`\n全部通过：${passed} 项`)
