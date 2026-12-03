// 剔掉模型返回的思考过程。
//
// 这是**单一真相源**：服务端在把结果交给前端之前剔一遍，
// 网页版在复制之前再剔一遍。两边用同一个实现，免得哪天一边改了
// 另一边没改，思考过程就从另一条路漏出去了。
//
// 为什么要在意这件事：改写结果会被用户复制走，也可能被「替换选区」
// 写进文档。模型的内部推理混在里面，等于把不该出去的推理过程带出去了。
//
// 认几种写法，因为上游各家不一样：
//
//   · `<think>…</think>` 闭合的（MiniMax M3、部分 Qwen/GLM 开源模型）
//   · `<think>…` 没闭合的（回复被 max_tokens 截断时就是这样）
//   · `<thinking>…</thinking>` 换个标签名的
//
// 另外有一种是「单独占一段」的：OpenAI 兼容的多模态格式里 content
// 可以是一串分段，思考过程自己占一段，靠 `type` 认（'thinking' / 'reasoning'）。
// 那种不是拼进正文的问题，是整段要丢掉——见 `isThinkingPart`。

/**
 * 去掉正文里的思考块。
 *
 * 剔完如果是空的，就当上游没返回内容——那种情况多半是回复被截断了，
 * 剩下的全是思考过程，不该当成改写结果。
 */
export function stripThinking(text: string): string {
  return text
    // 闭合的：<think>…</think>、<thinking>…</thinking>
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?\s*>/gi, '')
    // 没闭合的：从开标签一直删到结尾——后面全是思考过程
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/gi, '')
    // 落了单的闭标签
    .replace(/<\/think(?:ing)?\s*>/gi, '')
    .trim()
}

/**
 * 这一段 content 是不是思考过程。
 *
 * 靠 `type` 认：'thinking' / 'reasoning' 开头的都算。
 */
export function isThinkingPart(part: unknown): boolean {
  if (!part || typeof part !== 'object') return false
  const type = (part as { type?: unknown }).type
  return typeof type === 'string' && /^(think|reason)/i.test(type)
}

/**
 * 从 OpenAI 兼容的响应里取出正文，剔掉思考过程。
 *
 * 路径是 choices[0].message.content。有些兼容服务会回 content 数组
 * （多模态那种格式），也一并认了——思考过程单独占的那几段要丢掉。
 *
 * 返回 null 表示「上游没给出正文」：剔完是空的，或者压根没有 content。
 */
export function extractMessageText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const choices = (payload as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) return null
  const first = choices[0]
  if (!first || typeof first !== 'object') return null
  const message = (first as { message?: unknown }).message
  if (!message || typeof message !== 'object') return null
  const content = (message as { content?: unknown }).content
  const raw = (() => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part
          if (part && typeof part === 'object') {
            // 思考过程单独占一段时，整段丢掉。
            if (isThinkingPart(part)) return ''
            const text = (part as { text?: unknown }).text
            return typeof text === 'string' ? text : ''
          }
          return ''
        })
        .join('')
    }
    return null
  })()
  if (raw === null) return null
  const cleaned = stripThinking(raw)
  return cleaned ? cleaned : null
}
