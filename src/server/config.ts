// 服务端配置。全部来自环境变量，不读配置文件。
//
// 部署到云服务器时的必填项：JWT_SECRET（必需）、DATABASE_URL（有则连托管
// PostgreSQL，没有则用 PGlite 落本地目录）、PUBLIC_ORIGIN（CORS 白名单）。

import { resolve } from 'node:path'

export interface ServerConfig {
  port: number
  host: string
  /** 有 DATABASE_URL 用真 PostgreSQL，否则用 PGlite。 */
  databaseUrl?: string
  /** PGlite 的数据目录。 */
  dataDir: string
  /** JWT 签名密钥。开发时自动生成一个临时的，生产必须显式配置。 */
  jwtSecret: string
  /** access token 有效期（秒）。 */
  accessTtl: number
  /** refresh token 有效期（秒）。 */
  refreshTtl: number
  /** 允许跨域的来源。' *' 表示不限制。 */
  corsOrigin: string
  /** 静态网页产物目录。 */
  webRoot: string
  /** 是否是生产模式。 */
  production: boolean
  /**
   * 全局兜底的 Agent 接口配置。
   *
   * 用户没在网页上配过时用它：管理员配一次，所有人零配置就能用。
   * 用户自己配了就用用户自己的（见 agent.ts 的 resolve）。
   */
  agentFallback?: {
    baseUrl: string
    apiKey: string
    model: string
    systemPrompt: string
  }
  /**
   * 允许把 Agent 接口指向本机或内网。
   *
   * 默认不允许。用户填的地址最终由服务端去请求，指向内网就等于让服务端
   * 替用户去读它自己的邻居（面板管理口、数据库、云厂商的元数据服务）。
   *
   * 但本机部署的模型（Ollama、LM Studio、vLLM）和公司内网的模型网关
   * 都是正当上游，挡掉就没法用。管理员确认自己的环境后设
   * `AGENT_ALLOW_PRIVATE=1` 放开。
   */
  agentAllowPrivate: boolean
}

function env(name: string): string | undefined {
  const value = process.env[name]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function intEnv(name: string, fallback: number): number {
  const raw = env(name)
  if (raw === undefined) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * 环境变量里的 Agent 配置。
 *
 * 三个必须一起给：只给一半会让人以为配好了，实际调用时才发现缺东西。
 */
function agentFallback(): ServerConfig['agentFallback'] {
  const baseUrl = env('AGENT_BASE_URL')
  const apiKey = env('AGENT_API_KEY')
  const model = env('AGENT_MODEL')
  if (!baseUrl || !apiKey || !model) return undefined
  return {
    baseUrl,
    apiKey,
    model,
    systemPrompt: env('AGENT_SYSTEM_PROMPT') ?? ''
  }
}

export function loadConfig(): ServerConfig {
  const production = env('NODE_ENV') === 'production'
  const jwtSecret = env('JWT_SECRET')
  if (!jwtSecret && production) {
    throw new Error('JWT_SECRET 未设置。生产环境不允许用临时密钥签发令牌。')
  }
  return {
    port: intEnv('PORT', 8787),
    host: env('HOST') ?? '0.0.0.0',
    databaseUrl: env('DATABASE_URL'),
    dataDir: resolve(env('DATA_DIR') ?? '.colamd-data'),
    // 开发时的临时密钥：进程重启后旧令牌失效，开发无感，部署时必须显式配置。
    jwtSecret: jwtSecret ?? `dev-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`,
    accessTtl: intEnv('ACCESS_TTL_SECONDS', 15 * 60),
    refreshTtl: intEnv('REFRESH_TTL_SECONDS', 30 * 24 * 60 * 60),
    corsOrigin: env('CORS_ORIGIN') ?? '*',
    // 默认指向在线版应用（src/webapp/ → dist-webapp/）。
    // 别写成 dist-web：那是官网的「主题体验」页（src/web/），
    // 打开只有一块编辑器，没有登录表单，不是这个服务端要托管的东西。
    webRoot: resolve(env('WEB_ROOT') ?? 'dist-webapp'),
    production,
    agentFallback: agentFallback(),
    agentAllowPrivate: env('AGENT_ALLOW_PRIVATE') === '1'
  }
}
