// 「分享链接」的公开阅读页。
//
// 目标是像飞书文档链接那样：任何人拿到 `https://<域名>/s/myk_xxxx`，
// 粘到聊天窗口、邮件、别的文档里，点开就能读，不需要登录、也不需要
// 先「加入知识库」。所以这一页由服务端直接吐 HTML，不依赖网页版的
// 登录流程——没网也能看见字，脚本挂了也能看见字。
//
// 三条约束：
// 1. 只读。这里不提供任何写入接口，撤销分享后此页立刻 404。
// 2. 不执行文档里的 HTML。markdown-it 关掉 html，避免别人的文档在
//    访问者的浏览器里跑脚本（分享页是面向互联网的，这跟站内不是一回事）。
// 3. 不索引。带上 noindex，分享链接不该出现在搜索引擎里。
//
// 已登录的人不该被拦在这张静态页上：页面里有一小段内联脚本，
// 已经登录的人也不再自动跳回网页版：链接在哪儿打开就在哪儿读，
// 要进应用由页面上那颗按钮自己点。

import MarkdownIt from 'markdown-it'

export interface PublicShareView {
  code: string
  title: string
  path: string
  ownerName: string
  updatedAt: string
  content: string
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false
})

/**
 * 取文档标题。
 *
 * 本产品「标题 = 文件名」，但作者写正文时几乎都会再写一行 `# xxx`，
 * 两行都当大标题就成了两个并排的 H1。这里按正文的第一个一级标题走：
 * 有就把它提到页顶、并从正文里摘掉；没有才退回文件名。
 */
function splitDocTitle(content: string, fallback: string): { heading: string; body: string } {
  const lines = content.split(/\r?\n/)
  let index = 0
  while (index < lines.length && lines[index].trim() === '') index++
  const match = lines[index]?.match(/^#\s+(.+?)\s*#*\s*$/)
  if (!match) return { heading: fallback, body: content }
  const heading = match[1].replace(/[*_`]/g, '').trim()
  if (!heading) return { heading: fallback, body: content }
  return { heading, body: lines.slice(index + 1).join('\n') }
}

/** 这篇是不是 HTML 文档：这种文档本身就是一整张网页，不能当 markdown 渲染。 */
function isHtmlDoc(path: string): boolean {
  return /\.(html?)$/i.test(path)
}

/**
 * HTML 文档的容器。
 *
 * 不能用 innerHTML 直接铺开：分享页和站点同源，文档里的脚本一旦跑起来，
 * 就能读到访问者在这个站上的登录令牌——公开链接意味着文档可能是陌生人写的。
 * 所以放进 iframe 的 srcdoc，并且 sandbox 里**不给** allow-same-origin：
 * 脚本照常执行、页面照常渲染，但它拿不到父页面的 cookie 和 localStorage，
 * 也不能把父页面跳走。
 *
 * 高度靠文档自己上报（见 heightProbe），这里只给一个保底值。
 */
function renderHtmlFrame(content: string, title: string): string {
  return `<iframe class="html-doc" title="${esc(title)}" sandbox="allow-scripts allow-popups allow-forms" srcdoc="${esc(content)}"></iframe>`
}

/** 让 iframe 里的文档把自身高度报出来，父页面据此撑开，避免出现双滚动条。 */
const HEIGHT_PROBE = `<script>
(function () {
  function report() {
    try {
      parent.postMessage({ __colamdShareHeight: document.documentElement.scrollHeight }, '*');
    } catch (e) {}
  }
  window.addEventListener('load', report);
  setTimeout(report, 300);
  setTimeout(report, 900);
  try { new ResizeObserver(report).observe(document.documentElement); } catch (e) {}
})();
<\/script>`

/** 把探针塞到文档末尾（有 </body> 就塞在前面，没有就直接追加）。 */
function withHeightProbe(content: string): string {
  const lower = content.toLowerCase()
  const at = lower.lastIndexOf('</body>')
  if (at >= 0) return content.slice(0, at) + HEIGHT_PROBE + content.slice(at)
  return content + HEIGHT_PROBE
}

/** HTML 转义：标题、作者名、路径都来自数据库，不能直接拼。 */
function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 时间按访问者本地时区显示，所以只在页面上放一个 ISO 串，交给 JS 格式化。 */
function isoTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

const PAGE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: #f6f2ea;
    color: #2c2723;
    font-family: "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", Georgia, serif;
    -webkit-font-smoothing: antialiased;
  }
  .topbar {
    display: flex; align-items: center; justify-content: space-between;
    gap: 16px; padding: 14px 20px;
    background: rgba(255,255,255,.72);
    border-bottom: 1px solid rgba(120,90,60,.14);
    backdrop-filter: blur(6px);
    position: sticky; top: 0; z-index: 2;
  }
  .brand { display: flex; align-items: center; gap: 8px; font-size: 13px; letter-spacing: .12em; color: #8a7660; }
  .brand i {
    width: 7px; height: 7px; border-radius: 2px;
    background: #a8412c; display: inline-block; transform: rotate(45deg);
  }
  .open-btn {
    flex: none; padding: 7px 14px; border-radius: 6px; cursor: pointer;
    border: 1px solid rgba(168,65,44,.45);
    background: transparent; color: #a8412c;
    font: inherit; font-size: 13px;
    text-decoration: none;
  }
  .open-btn:hover { background: rgba(168,65,44,.08); }
  .wrap { max-width: 760px; margin: 0 auto; padding: 48px 24px 72px; }
  h1.title {
    margin: 0 0 14px;
    font-size: 30px; line-height: 1.35; font-weight: 600;
    letter-spacing: .01em;
  }
  .meta { color: #8a7660; font-size: 13px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .meta .dot { width: 3px; height: 3px; border-radius: 50%; background: #c3b3a1; }
  .rule { height: 1px; background: rgba(120,90,60,.16); margin: 26px 0 30px; }
  .html-doc {
    display: block; width: 100%; min-height: 520px;
    border: 0; border-radius: 8px; background: #fff;
  }
  /* HTML 文档自带排版，外层就不要再加正文的字体与行高了。 */
  .doc:has(> .html-doc) { font-size: inherit; line-height: normal; }
  .doc { font-size: 16.5px; line-height: 1.95; word-wrap: break-word; }
  .doc h1, .doc h2, .doc h3, .doc h4 { line-height: 1.4; margin: 1.6em 0 .7em; }
  .doc h1 { font-size: 24px; } .doc h2 { font-size: 20px; } .doc h3 { font-size: 17.5px; }
  .doc p { margin: 0 0 1.1em; }
  .doc ul, .doc ol { padding-left: 1.5em; margin: 0 0 1.1em; }
  .doc li { margin: .3em 0; }
  .doc blockquote {
    margin: 1.2em 0; padding: .2em 0 .2em 1em;
    border-left: 3px solid rgba(168,65,44,.35);
    color: #6b5c4d;
  }
  .doc pre {
    background: #efe8dc; border-radius: 8px; padding: 14px 16px;
    overflow-x: auto; font-size: 13.5px; line-height: 1.7;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .doc pre code { font-family: inherit; }
  .doc code {
    background: #efe8dc; padding: .12em .4em; border-radius: 4px;
    font-size: .92em; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .doc img { max-width: 100%; height: auto; border-radius: 6px; }
  .doc table { border-collapse: collapse; width: 100%; margin: 1.2em 0; font-size: 14.5px; }
  .doc th, .doc td { border: 1px solid rgba(120,90,60,.22); padding: 8px 12px; text-align: left; }
  .doc th { background: #efe8dc; font-weight: 600; }
  .doc a { color: #a8412c; text-decoration: none; border-bottom: 1px solid rgba(168,65,44,.3); }
  .doc a:hover { border-bottom-color: #a8412c; }
  .doc hr { border: none; border-top: 1px solid rgba(120,90,60,.18); margin: 2em 0; }
  .footer {
    max-width: 760px; margin: 0 auto; padding: 0 24px 64px;
    color: #9a8770; font-size: 12.5px; line-height: 1.8;
  }
  .footer .open-btn { display: inline-block; margin-top: 14px; }
  @media (max-width: 640px) {
    .wrap { padding: 32px 18px 56px; }
    h1.title { font-size: 24px; }
    .doc { font-size: 16px; }
  }
`

/**
 * 一页可读的分享文档。
 *
 * `code` 会被写进内联脚本，用 JSON.stringify 序列化后嵌进去，
 * 只允许是 `myk_` + base64url（路由正则已经先卡过一遍）。
 */
export function renderSharePage(view: PublicShareView): string {
  const fallbackTitle = (view.title || view.path || '未命名文档').replace(/\.(md|markdown|txt|html?)$/i, '')
  const { heading, body } = splitDocTitle(view.content || '', fallbackTitle)
  // .html 文档原样交给 iframe；其余仍按 markdown 渲染。
  // HTML 文档自带标题，外层就不要再顶一个同名大标题。
  const isHtml = isHtmlDoc(view.path || '')
  const html = isHtml
    ? renderHtmlFrame(withHeightProbe(body), heading)
    : md.render(body)
  const title = esc(heading)
  const owner = esc(view.ownerName || '')
  const path = esc(view.path || '')
  const updated = isoTime(view.updatedAt)
  const code = JSON.stringify(view.code)

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${title} · 明应开物</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<header class="topbar">
  <span class="brand"><i></i>明应开物 · 分享文档</span>
  <a class="open-btn" id="open-in-app" href="/?s=${encodeURIComponent(view.code)}">在明应开物里打开</a>
</header>
<main class="wrap">
  ${isHtml ? '' : `<h1 class="title">${title}</h1>`}
  <div class="meta">
    ${owner ? `<span>${owner} 分享</span><span class="dot"></span>` : ''}
    <span id="updated-at" data-iso="${esc(updated)}"></span>
    ${path ? `<span class="dot"></span><span>${path}</span>` : ''}
  </div>
  <div class="rule"></div>
  <article class="doc">${html || '<p style="color:#9a8770">这份文档还是空的。</p>'}</article>
</main>
<footer class="footer">
  这条链接只读。内容更新后刷新即可看到最新版本；分享者撤销后，链接会立即失效。
  <br>
  <a class="open-btn" href="/?s=${encodeURIComponent(view.code)}">登录后保存到我的知识库</a>
</footer>
<script>
window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object' || !data.__colamdShareHeight) return;
  const frame = document.querySelector('.html-doc');
  if (!frame) return;
  const height = Number(data.__colamdShareHeight) || 0;
  if (height > 0) frame.style.height = Math.max(320, Math.min(20000, height)) + 'px';
});

(async () => {
  try {
    const iso = document.getElementById('updated-at');
    if (iso && iso.dataset.iso) {
      const d = new Date(iso.dataset.iso);
      iso.textContent = '更新于 ' + d.toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
      });
    }
  } catch (error) {
    // 本地存储被禁（隐私模式）时留在这一页，读内容不受影响。
  }
})();
</script>
</body>
</html>`
}

/** 链接失效或撤销后的页面：说清楚怎么回事，别只给一个 404 空白。 */
export function renderShareMissing(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>链接已失效 · 明应开物</title>
<style>
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #f6f2ea; color: #2c2723;
    font-family: "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", Georgia, serif;
    padding: 24px;
  }
  .card { max-width: 460px; text-align: center; }
  h1 { font-size: 22px; margin: 0 0 12px; font-weight: 600; }
  p { color: #8a7660; font-size: 14.5px; line-height: 1.9; margin: 0 0 24px; }
  a {
    display: inline-block; padding: 8px 16px; border-radius: 6px;
    border: 1px solid rgba(168,65,44,.45); color: #a8412c;
    text-decoration: none; font-size: 13px;
  }
  a:hover { background: rgba(168,65,44,.08); }
</style>
</head>
<body>
<div class="card">
  <h1>这条分享链接已经失效</h1>
  <p>可能分享者撤销了它，也可能原文档已经删除。要最新地址，跟分享的人再要一条。</p>
  <a href="/">打开明应开物</a>
</div>
</body>
</html>`
}
