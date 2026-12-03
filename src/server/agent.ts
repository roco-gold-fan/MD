// Agent 接口服务：存用户的接口配置、调用外部模型改写一段文字。
//
// 形状与取舍见 docs/feature-requests.md 的「Agent 接口调用与 AI 改写」：
//
//   · **接口形态是 OpenAI 兼容**（POST {base}/chat/completions）。这是事实标准，
//     主流第三方服务与本地推理框架都兼容，配三个字段就能用。做通用 HTTP 映射
//     意味着为每家服务写一遍请求响应转换，工作量随服务数量线性增长，暂不做。
//   · **配置存服务端**。多台电脑共用同一个服务端实例，配置存本地就要每台重填。
//     api_key 明文存：服务端要拿它转发给第三方，存哈希就发不出去。
//   · **服务端不加工内容**。模型返回什么就存什么，服务端不解析、不改写
//     Markdown（与 docs/web-server-migration-plan.md 2.3 的硬约束一致）。
//
// 安全边界：
//   1. 第三方地址由用户自己填，服务端会真的去请求它——这是「用户配置外部服务」
//      形态的固有性质（SSRF），因此只允许 http/https，且不允许内网地址。
//   2. 调用超时 60 秒，不无限等。
//   3. 上游返回的错误不原样透给前端（可能带密钥），只透一句人话。

import type { Db } from './db'
import type { ServerConfig } from './config'
// 剔思考过程的实现在 shared 里，网页版复制前用的是同一份。
import { extractMessageText } from '../shared/thinking'

/** 一份生效的 Agent 配置。 */
export interface AgentConfig {
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt: string
}

/** 给前端看的配置形状：**不含 api_key**。 */
export interface AgentConfigView {
  baseUrl: string
  model: string
  systemPrompt: string
  /** 有没有配过。用户没配过但环境变量有兜底时，这里仍是 false。 */
  configured: boolean
  /** 当前用的是用户自己的配置，还是服务端的全局兜底。 */
  source: 'user' | 'fallback' | 'none'
  /**
   * 服务端存着密钥没有。
   *
   * 密钥只进不出，所以前端拿不到它，只能知道「存了」。
   * 有了这个，编辑表单才能说「留空表示不改」。
   */
  hasKey: boolean
}

/** 保存配置的请求体。 */
export interface SaveAgentConfigRequest {
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt?: string
}

/** 改写请求的响应。 */
export interface RewriteResponse {
  ok: boolean
  /** 模型返回的改写结果。 */
  text: string
}

/** 调用外部模型失败时抛的错。带一句能直接给人看的中文。 */
export class AgentError extends Error {
  constructor(
    readonly reason:
      | 'not-configured'
      | 'bad-request'
      | 'upstream-error'
      | 'timeout'
      | 'blocked-host',
    message: string
  ) {
    super(message)
    this.name = 'AgentError'
  }
}

/** 允许的上游协议。别的协议（file:、gopher:）一律不认。 */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/**
 * 上游调用超时。60 秒：长文本生成会慢，但也不能无限等——
 * 浏览器那边的请求早断开了，服务端还挂着只是白占连接。
 */
const UPSTREAM_TIMEOUT_MS = 60_000

/**
 * 内网地址段。这些不能被当成上游去请求：
 * 127.0.0.0/8、10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、169.254.0.0/16、
 * ::1、fc00::/7、fe80::/10。
 *
 * 为什么在这里挡：用户填的地址最终由服务端去请求。挡掉内网段，
 * 就堵掉了「拿这个接口去读云服务器自己的元数据服务」这条路。
 *
 * 这是尽力而为，不是完整防护：DNS 记录可以指向内网，域名也可能解析到内网地址。
 * 要彻底解决得解析 DNS 后校验 IP 再连，但那样就没法连域名了——这是取舍，
 * 记在这里，别以为它是完整的 SSRF 防线。
 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '0.0.0.0') return true

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 127 || a === 10 || a === 0) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
  }
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true
  return false
}

/**
 * 校验并规整上游地址。
 *
 * 允许用户填 `https://api.example.com` 或 `https://api.example.com/v1`。
 * 末尾多余的斜杠去掉，避免拼出 `//chat/completions`。
 *
 * `allowPrivate` 决定能不能指向本机或内网。默认不行：用户填的地址
 * 最终由服务端去请求，指向内网就等于让服务端替用户去读它自己的邻居。
 * 管理员确认环境安全后可以放开（见 config.ts 的 agentAllowPrivate）。
 */
function normalizeBaseUrl(raw: string, allowPrivate: boolean): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new AgentError('bad-request', '接口地址不能为空')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new AgentError('bad-request', '接口地址不是合法的 URL')
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new AgentError('bad-request', '接口地址只支持 http 或 https')
  }
  if (!allowPrivate && isPrivateHost(url.hostname)) {
    throw new AgentError('blocked-host', '接口地址不能指向本机或内网')
  }
  return trimmed.replace(/\/+$/, '')
}

/**
 * 地址是不是指向 MiniMax。
 *
 * 只用来决定要不要带它家独有的 `thinking` 参数。别的兼容服务不认这个字段，
 * 有的（比如 OpenAI 官方）会直接以「未知参数」回 400，所以不能无条件下发。
 *
 * 导出是因为这份域名表是「一串域名 = 一串行为」的映射，
 * 少写一个就等于那个域名的用户拿不到关思考的开关——而漏出来的思考过程
 * 会跟着改写结果被复制走。验收脚本要能直接验这张表。
 */
export function isMiniMaxHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'minimax.cn' || host.endsWith('.minimax.cn') ||
      host === 'minimaxi.com' || host.endsWith('.minimaxi.com') ||
      host === 'minimax.io' || host.endsWith('.minimax.io') ||
      host === 'minimax.chat' || host.endsWith('.minimax.chat')
  } catch {
    return false
  }
}

export interface AgentService {
  /** 取当前生效的配置。没配过且没有全局兜底时返回 null。 */
  resolve(userId: string): Promise<AgentConfig | null>
  /** 取给前端看的配置（不含密钥）。 */
  view(userId: string): Promise<AgentConfigView>
  /** 保存用户的配置。 */
  save(userId: string, req: SaveAgentConfigRequest): Promise<AgentConfigView>
  /** 删除用户的配置，回到「用全局兜底」的状态。 */
  clear(userId: string): Promise<void>
  /** 调外部模型改写一段文字。 */
  rewrite(userId: string, text: string, instruction: string): Promise<string>
}

export function createAgentService(db: Db, config: ServerConfig): AgentService {
  async function readUserConfig(userId: string): Promise<AgentConfig | null> {
    const result = await db.query<{
      base_url: string
      api_key: string
      model: string
      system_prompt: string
    }>(
      `SELECT base_url, api_key, model, system_prompt FROM agent_configs WHERE user_id = $1`,
      [userId]
    )
    const row = result.rows[0]
    if (!row) return null
    return {
      baseUrl: row.base_url,
      apiKey: row.api_key,
      model: row.model,
      systemPrompt: row.system_prompt
    }
  }

  return {
    async resolve(userId) {
      const own = await readUserConfig(userId)
      if (own) return own
      return config.agentFallback ?? null
    },

    async view(userId) {
      const own = await readUserConfig(userId)
      if (own) {
        return {
          baseUrl: own.baseUrl,
          model: own.model,
          systemPrompt: own.systemPrompt,
          configured: true,
          source: 'user' as const,
          hasKey: Boolean(own.apiKey)
        }
      }
      const fallback = config.agentFallback
      if (fallback) {
        return {
          baseUrl: fallback.baseUrl,
          model: fallback.model,
          systemPrompt: fallback.systemPrompt,
          configured: true,
          source: 'fallback' as const,
          hasKey: true
        }
      }
      return {
        baseUrl: '',
        model: '',
        systemPrompt: '',
        configured: false,
        source: 'none' as const,
        hasKey: false
      }
    },

    async save(userId, req) {
      const baseUrl = normalizeBaseUrl(req.baseUrl, config.agentAllowPrivate)
      const model = req.model.trim()
      if (!model) throw new AgentError('bad-request', '模型名不能为空')
      const systemPrompt = (req.systemPrompt ?? '').trim()

      // 密钥留空表示「不改已有的」。
      //
      // 为什么这样：密钥只进不出，前端拿不到它，只能知道「存了」。
      // 如果每次保存都必须重输，用户改个模型名也要重新翻一次密钥出来——
      // 这是纯摩擦。没有存过密钥时留空才是错误。
      const existing = await readUserConfig(userId)
      const apiKey = req.apiKey.trim()
      if (!apiKey && !existing) {
        throw new AgentError('bad-request', 'API Key 不能为空')
      }
      const key = apiKey || existing!.apiKey

      await db.query(
        `INSERT INTO agent_configs (user_id, base_url, api_key, model, system_prompt, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (user_id) DO UPDATE SET
           base_url = EXCLUDED.base_url,
           api_key = EXCLUDED.api_key,
           model = EXCLUDED.model,
           system_prompt = EXCLUDED.system_prompt,
           updated_at = now()`,
        [userId, baseUrl, key, model, systemPrompt]
      )

      return {
        baseUrl,
        model,
        systemPrompt,
        configured: true,
        source: 'user' as const,
        hasKey: true
      }
    },

    async clear(userId) {
      await db.query(`DELETE FROM agent_configs WHERE user_id = $1`, [userId])
    },

    async rewrite(userId, text, instruction) {
      const active = await this.resolve(userId)
      if (!active) {
        throw new AgentError('not-configured', '还没有配置 Agent 接口')
      }
      const trimmed = text.trim()
      if (!trimmed) {
        throw new AgentError('bad-request', '没有选中要改写的文字')
      }

      const baseUrl = normalizeBaseUrl(active.baseUrl, config.agentAllowPrivate)
      const systemPrompt = active.systemPrompt.trim() ||
        '你是 Markdown 编辑助手。用户会给你一段选中的文字和一条改写要求，' +
        '请只返回改写后的文字本身，不要解释、不要输出思考过程或英文草稿，' +
        '不要加引号，不要用代码块包裹。'

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
      let response: Response
      try {
        response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${active.apiKey}`
          },
          body: JSON.stringify({
            model: active.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: `${instruction.trim()}\n\n${trimmed}` }
            ],
            temperature: 0.3,
            // MiniMax 的 M3 默认就开思考（官方文档：省略 thinking 时默认开启），
            // 而它的思考文本会直接混进 content——拿它自己的响应实测，正文形如
            // `<think>We need answer in Chinese…</think>\n\n我明天打算去旅行…`。
            // 改写只要结果，所以对 MiniMax 显式关掉 thinking。
            // 例外是 M3.1-Flash：它始终思考，传 disabled 会直接 400，得放过。
            ...(isMiniMaxHost(baseUrl) && !/m3\.1/i.test(active.model)
              ? { thinking: { type: 'disabled' } }
              : {})
          }),
          signal: controller.signal
        })
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new AgentError('timeout', 'Agent 接口响应超时')
        }
        throw new AgentError('upstream-error', '连不上 Agent 接口')
      } finally {
        clearTimeout(timer)
      }

      if (!response.ok) {
        // 上游的错误正文可能带密钥或内部细节，不透给前端。
        throw new AgentError('upstream-error', `Agent 接口返回错误（${response.status}）`)
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        throw new AgentError('upstream-error', 'Agent 接口返回的不是 JSON')
      }

      const text_ = extractMessageText(payload)
      if (text_ === null) {
        throw new AgentError('upstream-error', 'Agent 接口没有返回内容')
      }
      return text_
    }
  }
}
