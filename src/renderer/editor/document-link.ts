// 文档链接：把「另一篇文档」变成一个可以放进正文里的地址。
//
// 形式是根相对路径：`/d/<文档 id>`。
//
// 为什么不用相对路径（`另一篇.md`）：相对路径跟着文件改名一起失效，而且只能靠
// 「当前文档在哪个目录」来解析——文档一多就只能靠猜。文档 id 是服务端给的
// UUID，改名不换、跨目录不换、跨机器也不换，所以它才是「这一篇」的稳定身份。
//
// 为什么是根相对而不是完整网址：`https://example.com/d/<id>` 绑死了部署地址，
// 换个域名链接就全废了。`/d/<id>` 留在站点自己的根上，前端认得它，别的工具
// 也认得它（同站点的相对链接）。
//
// 为什么不用 `doc:<id>` 这类自定义 scheme：它不是真的地址。浏览器不知道
// `doc:` 是什么协议，导出的 HTML 里也是一个点不开的链接；而 `/d/<id>` 是站点
// 上真实存在的一个位置（服务端有兜底路由，任何非 /api 的 GET 都返回入口页），
// 所以这条链接既能分享给别人，也能原样留在导出的 HTML 里。

/** 文档链接的前缀。`/d/` 后面跟文档 id。 */
export const DOC_LINK_PREFIX = '/d/'

/**
 * 文档 id 是不是一个 uuid。
 *
 * 服务端用 `gen_random_uuid()` 生成 id（见 src/server/db.ts），
 * 所以合法的 id 只会是 8-4-4-4-12 的十六进制串。
 *
 * 为什么要校验：这个字符串会从正文里取出来，直接拼进请求路径。
 * 不校验的话，正文里一句 `[点我](/d/../../etc/passwd)` 就能让服务端去读
 * 别的路径——这是路径穿越。挡在这里比在每个调用点各挡一次可靠。
 */
export function isValidDocumentId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
}

/**
 * 这个地址是不是一条文档链接。
 *
 * 只认根相对的 `/d/<id>`：相对路径与绝对网址都不是文档链接，
 * 那是本地文件链接与外部链接，各走各的路。
 */
export function isDocumentLink(href: string): boolean {
  if (!href.startsWith(DOC_LINK_PREFIX)) return false
  return isValidDocumentId(href.slice(DOC_LINK_PREFIX.length))
}

/**
 * 从地址里取出文档 id。
 *
 * 不是文档链接时返回 null——找不到就说找不到，不猜。
 */
export function documentIdOf(href: string): string | null {
  if (!isDocumentLink(href)) return null
  return href.slice(DOC_LINK_PREFIX.length)
}

/**
 * 给文档 id 造一条链接地址。
 */
/**
 * 从地址里取出分享码。
 *
 * 认两种写法：完整网址 `https://host/s/myk_xxx`（「复制链接」给出的就是它），
 * 和站内相对写法 `/s/myk_xxx`。别的地址一律不算——分享码有自己的形态，
 * 不能把任意 `/s/` 段落当成它。
 */
export function shareCodeOf(href: string): string | null {
  const hit = /(?:^|\/)s\/(myk_[A-Za-z0-9_-]{4,})\/?$/.exec(href)
  return hit ? hit[1] : null
}

export function documentLink(id: string): string {
  return `${DOC_LINK_PREFIX}${id}`
}

/**
 * 造一条可以直接粘进正文的文档链接：`[文字](/d/<id>)`。
 *
 * 为什么给整段 markdown，而不是只给地址：编辑器只把 `[文字](地址)` 画成链接
 * （见 live-preview.ts 的 collectLinks），裸地址粘进去是一段普通文字，
 * 点了什么也不会发生。所以「复制链接」复制的是这一整段——粘到别的文档里，
 * 它就是能点的，点了就跳到那篇文档。
 *
 * 不带锚点：文档链接指的是「那一篇」，不是「那一篇里的某一段」。
 * 要指到段落，用段落锚点（`#id`），那是另一套东西。
 */
export function documentLinkMarkdown(text: string, id: string): string {
  return `[${escapeLinkText(text)}](${documentLink(id)})`
}

/**
 * 链接文字里的方括号要转义，否则会把 markdown 的结构拆了：
 * 标题叫「甲[乙]」时，`[甲[乙]](/d/x)` 不是合法的链接。
 */
function escapeLinkText(text: string): string {
  return text.replace(/([\[\]])/g, '\\$1')
}

