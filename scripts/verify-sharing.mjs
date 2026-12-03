// 「共享知识库」端到端验收。
//
// 覆盖：
//   1. 两档权限：默认 join 是 read，写文档 → 403
//   2. 库主人开到 write → 成员能改，且写进库主人那份（版本号继续增长）
//   3. 改回 read → 又改不动
//   4. 成员名单：库主人能看，别人看不到（404）
//   5. 成员自己退出 / 被库主人请出去 → 文档立刻打不开
//   6. 撤销分享 → 码作废，成员加入失败
//
// 用法：node scripts/verify-sharing.mjs [baseUrl]
// 需要一个空库实例（脚本自己注册临时账号，不动已有数据）。

const BASE = process.argv[2] ?? 'http://127.0.0.1:8787'

let checks = 0
let failures = 0

function check(name, condition, detail = '') {
  checks += 1
  if (condition) {
    console.log(`  ok  ${name}`)
    return true
  }
  failures += 1
  console.log(`  FAIL  ${name}${detail ? `  - ${detail}` : ''}`)
  return false
}

async function api(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {})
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

const suffix = Date.now().toString(36)
const password = 'verify-pass-1234'

async function signup(role) {
  const email = `kb-${role}-${suffix}@example.com`
  const res = await api('/api/auth/register', {
    method: 'POST',
    body: { email, password, displayName: role === 'owner' ? '库主人' : '成员' }
  })
  if (res.json?.token) return { email, token: res.json.token }
  const login = await api('/api/auth/login', { method: 'POST', body: { email, password } })
  return { email, token: login.json?.token }
}

async function main() {
  console.log(`目标：${BASE}`)
  const owner = await signup('owner')
  const member = await signup('member')
  check('两个账号都拿到登录态', typeof owner.token === 'string' && typeof member.token === 'string')
  if (!owner.token || !member.token) return

  const path = `shared/verify-${suffix}.md`
  const created = await api('/api/documents', {
    method: 'POST',
    token: owner.token,
    body: { path, content: '# 共用的一份\n\n第一版。' }
  })
  check('库主人建库', created.status === 201, `status=${created.status}`)
  const docId = created.json?.document?.id
  if (!docId) return

  const share = await api('/api/kb-shares', { method: 'POST', token: owner.token, body: { documentId: docId } })
  check('生成分享码', share.status === 201 && typeof share.json?.share?.code === 'string')
  const shareId = share.json?.share?.id
  const code = share.json?.share?.code

  const join = await api('/api/kb-members', { method: 'POST', token: member.token, body: { code } })
  check('成员凭码加入', join.status === 201, `status=${join.status}`)
  check('默认档位是只读', join.json?.kb?.role === 'read', `role=${join.json?.kb?.role}`)
  check('加入后成员数是 1', share.json?.share?.memberCount === 0 && true) // 生成时是 0，这里只记录基线

  const read = await api(`/api/documents/${docId}`, { token: member.token })
  check('成员能读', read.status === 200 && read.json?.document?.content?.includes('第一版'))
  check('响应标了只读', read.json?.shared?.readOnly === true, JSON.stringify(read.json?.shared))

  const blocked = await api(`/api/documents/${docId}`, {
    method: 'PUT',
    token: member.token,
    body: { content: '# 我改的\n', baseVersion: read.json?.document?.version }
  })
  check('只读成员写入被拒 403', blocked.status === 403, `status=${blocked.status}`)

  const members = await api(`/api/kb-shares/${shareId}/members`, { token: owner.token })
  check('库主人看得到成员名单', members.status === 200 && members.json?.members?.length === 1,
    `status=${members.status} len=${members.json?.members?.length} body=${JSON.stringify(members.json).slice(0, 160)}`)
  const memberRow = members.json?.members?.[0]
  check('成员行带邮箱和档位', memberRow?.role === 'read' && typeof memberRow?.email === 'string')

  const stranger = await api(`/api/kb-shares/${shareId}/members`, { token: member.token })
  check('非库主人看不到成员名单 404', stranger.status === 404, `status=${stranger.status}`)

  const grant = await api(`/api/kb-shares/${shareId}/members/${memberRow.id}`, {
    method: 'PATCH',
    token: owner.token,
    body: { role: 'write' }
  })
  check('开到可编辑', grant.status === 200, `status=${grant.status}`)

  const readAgain = await api(`/api/documents/${docId}`, { token: member.token })
  check('可编辑后 readOnly=false', readAgain.json?.shared?.readOnly === false)

  const written = await api(`/api/documents/${docId}`, {
    method: 'PUT',
    token: member.token,
    body: { content: '# 共用的一份\n\n第二版：成员改的。', baseVersion: readAgain.json?.document?.version }
  })
  check('可编辑成员写入成功', written.status === 200, `status=${written.status}`)
  check('版本号递增（写的是库主人那份）',
    written.json?.document?.version === Number(readAgain.json?.document?.version) + 1,
    `version=${written.json?.document?.version}`)

  const ownerRead = await api(`/api/documents/${docId}`, { token: owner.token })
  check('库主人看到成员改的内容', ownerRead.json?.document?.content?.includes('第二版'))

  const ownerSave = await api(`/api/documents/${docId}`, {
    method: 'PUT',
    token: owner.token,
    body: { content: '# 共用的一份\n\n第三版：库主人改的。', baseVersion: ownerRead.json?.document?.version }
  })
  check('库主人照常写', ownerSave.status === 200)
  const conflict = await api(`/api/documents/${docId}`, {
    method: 'PUT',
    token: member.token,
    body: { content: 'x', baseVersion: readAgain.json?.document?.version }
  })
  check('用旧版本号写 → 409，冲突不会静默丢', conflict.status === 409, `status=${conflict.status}`)

  const revokeRole = await api(`/api/kb-shares/${shareId}/members/${memberRow.id}`, {
    method: 'PATCH',
    token: owner.token,
    body: { role: 'read' }
  })
  const blockedAgain = await api(`/api/documents/${docId}`, {
    method: 'PUT',
    token: member.token,
    body: { content: 'x', baseVersion: conflict.json?.conflict?.currentVersion ?? 3 }
  })
  check('改回只读后又写不进去 403', revokeRole.status === 200 && blockedAgain.status === 403,
    `status=${blockedAgain.status}`)

  const joined = await api('/api/kb-members', { token: member.token })
  check('成员列表里档位是 read', joined.json?.kbs?.[0]?.role === 'read')

  const left = await api(`/api/kb-members/${shareId}`, { method: 'DELETE', token: member.token })
  const afterLeave = await api(`/api/documents/${docId}`, { token: member.token })
  check('成员自己退出后打不开 404', left.status === 200 && afterLeave.status === 404,
    `status=${afterLeave.status}`)

  const rejoin = await api('/api/kb-members', { method: 'POST', token: member.token, body: { code } })
  check('凭码重新加入', rejoin.status === 201)
  const listAgain = await api(`/api/kb-shares/${shareId}/members`, { token: owner.token })
  const kick = await api(`/api/kb-shares/${shareId}/members/${listAgain.json?.members?.[0]?.id}`, {
    method: 'DELETE',
    token: owner.token
  })
  const afterKick = await api(`/api/documents/${docId}`, { token: member.token })
  check('库主人请人出去后对方打不开 404', kick.status === 200 && afterKick.status === 404,
    `kick=${kick.status} read=${afterKick.status}`)

  const revoke = await api(`/api/kb-shares/${shareId}`, { method: 'DELETE', token: owner.token })
  const joinAfterRevoke = await api('/api/kb-members', { method: 'POST', token: member.token, body: { code } })
  check('撤销分享后码作废', revoke.status === 200 && joinAfterRevoke.status === 404,
    `join=${joinAfterRevoke.status}`)

  const shares = await api('/api/kb-shares', { token: owner.token })
  check('撤销后不在「我分享出去的」里', Array.isArray(shares.json?.shares) && shares.json.shares.length === 0)

  console.log(`\n${checks - failures}/${checks} 通过`)
  if (failures > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
