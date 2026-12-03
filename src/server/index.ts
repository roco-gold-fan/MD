// 服务端入口。
//
// 启动顺序：
// 1. 读配置
// 2. 连数据库（建表）
// 3. 建 hub（WS 网关）→ 建 app → 建 http server → hub 挂到 server 上
// 4. 打印一行「服务已启动」，让部署脚本知道可以放流量了
//
// 开发时用 PGlite（进程内 Postgres，数据落在 .colamd-data/），
// 部署到云服务器时设 DATABASE_URL 指到托管 PostgreSQL，代码一行不改。

import { createServer } from 'node:http'
import { loadConfig } from './config'
import { createDb } from './db'
import { DocumentService } from './documents'
import { UserService } from './users'
import { RealtimeHub } from './ws'
import { createAgentService } from './agent'
import { AgentTokenService } from './agent-tokens'
import { createApp } from './app'

async function main(): Promise<void> {
  const config = loadConfig()
  const db = await createDb({
    databaseUrl: config.databaseUrl,
    dataDir: config.dataDir
  })

  const users = new UserService(db)
  const documents = new DocumentService(db)
  const agent = createAgentService(db, config)
  const agentTokens = new AgentTokenService(db)

  // hub 先建：app 的路由闭包要捕获它。
  const hub = new RealtimeHub({ secret: config.jwtSecret, documents })
  const app = createApp({ config, db, users, documents, agent, agentTokens, hub })
  const server = createServer(app)
  hub.attach(server)

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, resolve)
  })

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : config.port
  console.log(`明应开物 服务端已启动：http://${config.host}:${port}`)
  console.log(`  数据库：${db.kind === 'pglite' ? `PGlite（${config.dataDir}）` : 'PostgreSQL'}`)
  console.log(`  静态页：${config.webRoot}`)

  let closing = false
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return
    closing = true
    console.log(`\n收到 ${signal}，正在关闭…`)
    await hub.close()
    server.close()
    await db.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch((error) => {
  console.error('服务端启动失败：', error)
  process.exit(1)
})
