# 第三方 Agent 接入（API Key + MCP）

给你自己以外的程序（豆包自定义连接器、Claude Desktop、Cursor、脚本）读写这个知识库的接入说明。

一句话概括：**先发一把钥匙，再把钥匙填进客户端**。钥匙不是网页登录密码，可以一台设备一把、随时单独吊销。

---

## 一、发一把钥匙

钥匙只能由网页登录态签发（防止别人替你发）。先拿网页登录态：

```bash
curl -s -X POST http://127.0.0.1:8787/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"你的邮箱","password":"你的密码"}'
```

返回里的 `token` 就是网页登录态。用它发钥匙：

```bash
curl -s -X POST http://127.0.0.1:8787/api/agent-tokens \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer <网页登录态>' \
  -d '{"name":"笔记本-豆包","scopes":["docs:read","docs:write"]}'
```

返回：

```json
{
  "token": "colamd_2f8c...（64 位十六进制）",
  "view": { "id": "...", "name": "笔记本-豆包", "prefix": "colamd_2f8c9a1", "scopes": ["docs:read","docs:write"], "allowPaths": [] }
}
```

**明文只出现这一次**，服务端只存 sha256。丢了就吊销重发。

字段说明：

| 字段 | 含义 |
| --- | --- |
| `name` | 设备名，吊销时用来认人 |
| `scopes` | `docs:read` / `docs:write` / `docs:delete`，默认前两个；删除默认不给 |
| `allowPaths` | 路径白名单，如 `["会议","项目A"]`；留空 = 全库 |
| `expiresInDays` | 几天后自动失效，不填 = 永久 |

查看全部钥匙（只回前缀，不回明文）：

```bash
curl -s http://127.0.0.1:8787/api/agent-tokens -H 'authorization: Bearer <网页登录态>'
```

吊销：

```bash
curl -s -X DELETE http://127.0.0.1:8787/api/agent-tokens/<view.id> -H 'authorization: Bearer <网页登录态>'
```

---

## 二、接成 MCP 连接器（推荐）

客户端里新建「自定义连接器」：

| 项 | 填什么 |
| --- | --- |
| 服务器名称 | 明应开物 |
| 传输类型 | HTTP（Streamable HTTP） |
| 服务器 URL | `http://127.0.0.1:8787/mcp` |
| 自定义 Header | `Authorization: Bearer colamd_...` |

端点是 `/mcp`，只接受 `POST`（JSON-RPC 2.0），不提供 SSE 流。`initialize` 回 `protocolVersion: 2025-06-18`。

提供五个工具：

| 工具 | 作用 | 需要的权限 |
| --- | --- | --- |
| `list_documents` | 列出全部文档（id / 路径 / 标题） | `docs:read` |
| `search_documents` | 关键词搜标题、路径、正文，最多 20 条 | `docs:read` |
| `read_document` | 读整篇正文与 `version` | `docs:read` |
| `create_document` | 新建，同名已存在报错、不覆盖 | `docs:write` |
| `update_document` | 整篇改写，带版本检查 | `docs:write` |

`update_document` 传 `baseVersion`（上次读到的 `version`）。版本对不上时返回 `isError: true` 并附带当前版本与内容——**不会覆盖别人刚改的东西**。

---

## 三、或者直接调 REST

前缀统一 `/api/v1`，鉴权 `Authorization: Bearer colamd_...`（也接受网页登录态，方便网页里调试）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/documents` | 列文档摘要 |
| GET | `/api/v1/documents/by-path?path=会议/周会.md` | 按路径读 |
| GET | `/api/v1/documents/:id` | 按 id 读 |
| GET | `/api/v1/documents/:id/revisions` | 版本历史 |
| GET | `/api/v1/search?q=关键词` | 搜标题 / 路径 / 正文 |
| POST | `/api/v1/documents` | `{ "path": "...", "content": "..." }` → 201 |
| PUT | `/api/v1/documents/:id` | `{ "content": "...", "baseVersion": 3 }` |
| DELETE | `/api/v1/documents/:id` | 需 `docs:delete`；软删，进回收站 |

错误约定：

| 码 | 含义 |
| --- | --- |
| 400 | 参数不对（路径不合法、缺字段） |
| 401 | 钥匙无效 / 已吊销 / 已过期 |
| 403 | 有钥匙但没这个权限，或路径不在白名单 |
| 404 | 文档不存在（跨用户也是 404，不泄露存在性） |
| 409 | 同名文档已存在，或版本冲突（回 `conflict.currentVersion` + `conflict.content`） |

一次完整的写回：

```bash
# 读
curl -s 'http://127.0.0.1:8787/api/v1/documents/by-path?path=%E4%BC%9A%E8%AE%AE%2F%E5%91%A8%E4%BC%9A.md' \
  -H 'authorization: Bearer colamd_...'

# 改（baseVersion 用上一次读到的 version）
curl -s -X PUT http://127.0.0.1:8787/api/v1/documents/<id> \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer colamd_...' \
  -d '{"content":"# 周会\n\n新的正文","baseVersion":4}'
```

---

## 四、写进来之后网页会自己刷新

Agent 的写入会走实时广播（`authorType: "agent"`），网页开着的时候目录树与正文会跟着变，不需要手动刷新。

版本历史里的 `author_type` 目前仍记 `user`（写入由服务端以文档所有者身份完成）；改这一项要动 `DocumentService` 的签名，单独排期。

---

## 五、跨电脑怎么办

服务默认只监听本机，`127.0.0.1` 只有这台电脑上的客户端能连。

- **同一局域网**：把 `HOST` 改成 `0.0.0.0`，客户端填 `http://<这台机器的内网 IP>:8787/mcp`，防火墙放行 8787。
- **公网临时**：`cloudflared tunnel --url http://127.0.0.1:8787` 拿到一个 `https://xxx.trycloudflare.com` 地址，填 `.../mcp`。地址每次重启都变。
- **公网固定**：域名 + nginx 反代 + certbot 证书，填 `https://你的域名/mcp`。

注意：走公网一定要 HTTPS——钥匙是明文 Bearer，HTTP 会被中间人直接读走。

---

## 六、安全清单

1. 一台设备一把钥匙，别共用；不用了就 `DELETE` 吊销，立刻失效。
2. 只给需要的权限：只读场景就只发 `docs:read`。
3. 给某个目录用的钥匙，用 `allowPaths` 锁住前缀。
4. 定期 `GET /api/agent-tokens` 看一眼 `lastUsedAt`，不认识的设备吊销掉。
5. 钥匙别写进前端代码、别提交进 git。

---

## 七、自测

```bash
# 空库实例上跑（脚本会注册临时账号，不动既有数据）
npm run verify:agent-api -- http://127.0.0.1:8799
```

覆盖：签发 / 401 / 403 / 白名单 / 同名 409 / 版本冲突 409 / MCP 五个工具 / 吊销后失效，共 36 项。
