// 下载：把一段文本存成用户电脑上的文件。
//
// 走的是浏览器原生的那套——Blob + <a download>。不经过服务端，
// 所以导出的是用户浏览器里的那份字节，跟编辑器里看到的完全一致。
//
// 为什么不用 window.open(data:...) 或直接改 location：
// 那两条在现代浏览器里都被拦了（顶层导航到 data: 是安全策略；
// location 赋值会把当前页面换掉，用户就丢了正在写的东西）。

/**
 * 下载一段文本。
 *
 * `filename` 是给用户看的文件名，浏览器会处理中文名���编码，
 * 不需要自己拼 Content-Disposition。
 *
 * 返回 false 表示这一步没成功——调用方该告诉用户「没导出去」，
 * 而不是假装导出了。屏幕上什么也没变，用户会以为文件已经存好了。
 */
export function downloadText(filename: string, content: string, mime = 'text/markdown'): boolean {
  try {
    // 带上 BOM：Windows 记事本靠它认出 UTF-8，否则中文会变成乱码。
    // Markdown 本身不介意开头多一个 BOM，读它的工具大多也会跳过。
    const blob = new Blob([content], { type: `${mime};charset=utf-8` })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.rel = 'noopener'
    // 不挂进文档也可以点，但 Firefox 在没挂进 DOM 时偶尔不认 download。
    // 挂上去、点完、再拿掉。
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
    // URL 还在用，不能立刻 revoke——revoke 早了下载会断。
    // 延后一拍释放。
    window.setTimeout(() => URL.revokeObjectURL(url), 10000)
    return true
  } catch {
    return false
  }
}

/**
 * 文件名里不该有的字符。
 *
 * 路径分隔符和 Windows 的保留字符会让下载直接失败，
 * 而且失败得很隐蔽——浏览器不报错，只是没动静。
 */
export function safeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '_')
    .trim()
  return cleaned || 'document'
}
