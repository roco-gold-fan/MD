// 剪贴板：一条链路，三个台阶。
//
// 为什么不能只写 navigator.clipboard.writeText：它会被环境拒掉——权限没授、
// 文档没焦点、内嵌浏览器（比如豆包的内嵌页、飞书里的浏览器）把 clipboard 关掉。
// 原来只试了这一个 API，写失败就弹一句「复制失败，链接是 [标题](/d/…)」，
// 用户手里什么都没有，还得自己从提示里一个字一个字抄（实测就是这样栽的）。
//
// 所以这里按可靠性从高到低试：
//   1. navigator.clipboard.writeText  正常环境一步到位；
//   2. 选中一个临时 textarea 再 execCommand('copy')  被拒时通常还能过；
//   3. 两条都失败，把文本摆到用户面前让他自己按 Ctrl+C  selectManualCopy。
// 前两步都成功时界面上什么也不变，所以调用方要自己说一句「已复制」。

import { isChinese } from '../renderer/ui-language'

/** 把文本放进剪贴板。成功为 true；两条路都失败为 false（此时该弹手动复制）。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 落到下面的兜底，不把异常抛给调用方：复制失败不该打断用户手上的事。
  }
  return copyByCommand(text)
}

/**
 * 老办法：选中一段隐藏的文本再让浏览器执行 copy。
 *
 * 这一步依赖 `document.execCommand('copy')` 在用户手势里同步执行，
 * 所以调用点必须是 click 处理器本身，不能被 setTimeout / await 推迟太多。
 */
function copyByCommand(text: string): boolean {
  let area: HTMLTextAreaElement | null = null
  try {
    area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    // 放在视口里但不可见：display:none 的节点选中不了，opacity:0 可以。
    area.style.position = 'fixed'
    area.style.top = '0'
    area.style.left = '0'
    area.style.width = '1px'
    area.style.height = '1px'
    area.style.padding = '0'
    area.style.border = 'none'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.focus()
    area.select()
    area.setSelectionRange(0, text.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area?.remove()
  }
}

/**
 * 手动复制：把文本放进一个已选中的输入框。
 *
 * 自动复制被环境拦下时用这个：用户至少能按一次 Ctrl/⌘+C 拿到东西，
 * 而不是对着一句「复制失败」发愁。
 */
export function selectManualCopy(text: string, hint?: string): void {
  const zh = isChinese()
  const mask = document.createElement('div')
  mask.className = 'dialog-mask'
  mask.innerHTML = `
    <div class="dialog-card">
      <h2>${zh ? '手动复制' : 'Copy by hand'}</h2>
      <p class="dialog-sub">${
        hint ?? (zh ? '浏览器没让网页直接写剪贴板。文本已选中，按 Ctrl+C 复制。' : 'The browser blocked clipboard access. The text is selected: press Ctrl+C.')
      }</p>
      <label>
        <span>${zh ? '链接' : 'Link'}</span>
        <input id="manual-copy-text" type="text" readonly style="font-family: monospace;">
      </label>
      <div class="dialog-actions">
        <button id="manual-copy-close" type="button">${zh ? '好了' : 'Done'}</button>
      </div>
    </div>
  `
  const input = mask.querySelector<HTMLInputElement>('#manual-copy-text')!
  input.value = text
  mask.querySelector<HTMLButtonElement>('#manual-copy-close')!.addEventListener('click', () => mask.remove())
  document.body.append(mask)

  // 选中要放到下一帧：元素刚插进 DOM 时还没有布局，select 有可能落空。
  requestAnimationFrame(() => {
    input.focus()
    input.select()
    input.setSelectionRange(0, input.value.length)
  })
}
