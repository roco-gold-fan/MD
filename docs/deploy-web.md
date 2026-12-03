# 明应开物 在线版部署指南

把明应开物网页版部署到云服务器，访问链接即可使用。

## 1. 前置条件

- **Node.js** ≥ 20（构建和运行服务端）
- **PostgreSQL** ≥ 14（可选；不配则用 PGlite 进程内数据库，数据存在本地目录）
- 一个域名 + HTTPS 证书（生产环境必需；`navigator.clipboard`、`WebSocket` 等在 HTTPS 下才正常）

## 2. 构建

```bash
# 安装依赖
npm install

# 构建网页版静态产物 → dist-webapp/
npm run build:webapp

# 构建服务端 → dist-server/
npm run build:server
```

构建产物：

| 产物 | 目录 | 说明 |
| --- | --- | --- |
| 网页版 | `dist-webapp/` | 静态 HTML/JS/CSS，由服务端直接托管 |
| 服务端 | `dist-server/` | Node.js 可执行代码 |

## 3. 环境变量

服务端全部从环境变量读取配置，**不读配置文件**。

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `JWT_SECRET` | 生产必填 | 开发时随机生成 | JWT 签名密钥。**生产必须显式设置**，否则进程重启后所有用户被登出。用 `openssl rand -hex 32` 生成。 |
| `DATABASE_URL` | 否 | 无 | 有则连真 PostgreSQL（如 `postgresql://user:pass@localhost:5432/colamd`）；没有则用 PGlite 落 `DATA_DIR`。 |
| `DATA_DIR` | 否 | `.colamd-data` | PGlite 数据目录（绝对路径或相对工作目录）。 |
| `PORT` | 否 | `8787` | 监听端口。 |
| `HOST` | 否 | `0.0.0.0` | 监听地址。云服务器上保持 `0.0.0.0`，由反向代理转发。 |
| `CORS_ORIGIN` | 否 | `*` | 允许跨域的来源。生产应设为你的域名，如 `https://md.example.com`。 |
| `ACCESS_TTL_SECONDS` | 否 | `900`（15 分钟） | access token 有效期。 |
| `REFRESH_TTL_SECONDS` | 否 | `2592000`（30 天） | refresh token 有效期。 |
| `WEB_ROOT` | 否 | `dist-webapp` | 静态网页产物目录。 |
| `NODE_ENV` | 否 | 开发 | 设为 `production` 时 `JWT_SECRET` 未配置会拒绝启动。 |
| `AGENT_BASE_URL` | 否 | 无 | 「AI 改写」用的上游接口地址（OpenAI 兼容，如 `https://api.example.com/v1`）。配了下面两项才生效。 |
| `AGENT_API_KEY` | 否 | 无 | 上游的 API Key。 |
| `AGENT_MODEL` | 否 | 无 | 模型名，如 `gpt-4o-mini`。 |
| `AGENT_SYSTEM_PROMPT` | 否 | 服务端默认 | 系统提示词。留空用内置那句（只返回改写结果本身）。 |
| `AGENT_ALLOW_PRIVATE` | 否 | 关 | 设为 `1` 才允许把 Agent 接口指向本机或内网。见 3.1。 |

### 3.1 Agent 接口的两层配置

用户可以在网页里自己配 Agent 接口（右键菜单 →「Agent 接口设置」），存在服务端的 `agent_configs` 表里。**用户自己的配置优先于环境变量**。

环境变量那四项是全局兜底：管理员配一次，所有没自己配过的用户零配置就能用。适合「给全公司配一个统一的模型服务」。

**`AGENT_ALLOW_PRIVATE` 的含义.** 用户填的接口地址最终由服务端去请求。默认不允许指向本机或内网段（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`localhost`、`::1`）——指向内网就等于让服务端替用户去读它自己的邻居（面板管理口、数据库、云厂商的元数据服务）。

但本机部署的模型（Ollama、LM Studio、vLLM）和公司内网的模型网关都是正当上游，挡掉就没法用。管理员确认自己的环境安全后设 `AGENT_ALLOW_PRIVATE=1` 放开。

注意这不是完整的 SSRF 防护：DNS 记录可以指向内网，域名也可能解析到内网地址。要彻底解决得解析 DNS 后校验 IP 再连，那样就没法连域名了。

## 4. 启动

### 4.1 开发模式（PGlite，零配置）

```bash
npm run server:dev
```

自动用 PGlite 建库，数据存在 `.colamd-data/`，网页版从 `dist-webapp/` 提供（需先 `npm run build:webapp`）。`WEB_ROOT` 默认就是 `dist-webapp`，本地开发不用设。

### 4.2 生产模式（PostgreSQL）

```bash
# 1. 建库
createdb colamd

# 2. 设置环境变量并启动
export NODE_ENV=production
export JWT_SECRET=$(openssl rand -hex 32)
export DATABASE_URL=postgresql://user:pass@localhost:5432/colamd
export WEB_ROOT=dist-webapp
export CORS_ORIGIN=https://md.example.com

node dist-server/index.js
```

首次启动会自动建表（`users` / `documents` / `document_revisions` / `refresh_tokens`）。

## 5. 反向代理（Nginx）

服务端监听 `8787`，前面放 Nginx 做 HTTPS 终结和 WebSocket 透传：

```nginx
server {
    listen 443 ssl http2;
    server_name md.example.com;

    ssl_certificate     /etc/letsencrypt/live/md.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/md.example.com/privkey.pem;

    # WebSocket 需要这两条
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;

    location / {
        proxy_pass http://127.0.0.1:8787;
    }
}
```

## 6. 进程守护（systemd）

`/etc/systemd/system/colamd.service`：

```ini
[Unit]
Description=明应开物 Web Server
After=network.target postgresql.service

[Service]
Type=simple
User=colamd
WorkingDirectory=/opt/colamd
Environment=NODE_ENV=production
Environment=JWT_SECRET=你的密钥
Environment=DATABASE_URL=postgresql://user:pass@localhost:5432/colamd
Environment=WEB_ROOT=dist-webapp
Environment=CORS_ORIGIN=https://md.example.com
ExecStart=/usr/bin/node dist-server/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now colamd
sudo systemctl status colamd
```

## 7. 更新

```bash
cd /opt/colamd
git pull
npm install
npm run build:webapp
npm run build:server
sudo systemctl restart colamd
```

数据库 schema 变更（如果有）由 `db.ts` 的 `SCHEMA` 常量在启动时自动执行 `CREATE TABLE IF NOT EXISTS`，**不做破坏性迁移**。新增字段需手动 `ALTER TABLE`。

## 8. 验收

启动后跑一遍服务端验收脚本（会清测试数据，**别在生产库上跑**）：

```bash
npm run verify:server
# 期望：43/43 通过
```

浏览器打开 `https://md.example.com`：

1. 注册账号 → 自动进入，WS 显示「已连接」
2. 打字 → 1 秒后自动保存（Network 面板可见 PUT）
3. 开第二个标签页改同一文档 → 第一个标签页弹冲突窗

## 9. 数据备份

- **用 PostgreSQL 时**：`pg_dump colamd > backup.sql`
- **用 PGlite 时**：直接打包 `DATA_DIR` 目录（PGlite 把数据存在该目录的文件里）
