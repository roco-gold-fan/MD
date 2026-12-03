// 上传：把用户电脑上的文件读进来，交给服务端存起来。
//
// 这一层只管「怎么把文件读成文本」：读文件、判断格式、限制大小、处理编码。
// 存的动作（发请求、撞名改名、刷新面板）由外壳做。
//
// 一条纪律：**原样读，不改内容**。用户上传的文件是什么，存进去的就是什么。
// 换行符不归一化、缩进不重排、编码不转码——转了就不是用户那份文件了。

import { extensionOf, isSupportedPath } from '../shared/types'
import { isChinese } from '../renderer/ui-language'

/** 单个文件的大小上限。 */
const MAX_FILE_BYTES = 4 * 1024 * 1024

export interface UploadedFile {
  /** 原始文件名（不含目录）。 */
  name: string
  /** 文件内容，原样读出来的文本。 */
  content: string
}

/**
 * 读一个文件。
 *
 * 用 `file.text()`：它按 UTF-8 解码。HTML、JSON、YAML 这些本来就是 UTF-8 的
 * 没问题；万一不是（比如 GBK 的老文件），解出来会有乱码——但**我们不会去猜编码**：
 * 猜错了比乱码更糟（存进去的是一份内容被改过的文件，用户自己都不知道）。
 * 乱码用户看得见，能自己改；猜错编码存下来的东西，用户可能一直以为是对的。
 */
export async function readUpload(file: File): Promise<UploadedFile> {
  if (file.size > MAX_FILE_BYTES) {
    throw new Error(
      isChinese()
        ? `「${file.name}」太大了（${formatSize(file.size)}），上限 4 MB`
        : `"${file.name}" is too large (${formatSize(file.size)}), the limit is 4 MB`
    )
  }
  const content = await file.text()
  return { name: file.name, content }
}

/**
 * 这个文件能不能上传。
 *
 * 判的是扩展名：格式不对就别传了，传出去了服务端也会拒，
 * 用户只会看到一句没头没尾的失败。
 */
export function canUpload(name: string): boolean {
  return isSupportedPath(name)
}

/** 上传时给用户的一句话说明：这个文件会怎么处理。 */
export function describeUpload(name: string): string {
  const ext = extensionOf(name)
  if (!ext) return isChinese() ? '无扩展名，按纯文本处理' : 'No extension, treated as plain text'
  if (ext === '.md' || ext === '.markdown' || ext === '.mdown' || ext === '.mkd') {
    return isChinese() ? '按 Markdown 打开（所见即所得）' : 'Opens as Markdown (WYSIWYG)'
  }
  return isChinese() ? `按 ${ext} 源码打开` : `Opens as ${ext} source`
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
