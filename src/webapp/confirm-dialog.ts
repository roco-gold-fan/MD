/**
 * 产品内的确认框。
 *
 * 以前这几处直接调 window.confirm：浏览器会弹出自己的小窗，标题位置写着域名，
 * 跟界面风格完全不搭，看着像从产品里跳出去了。这里换成和「退出登录」同一套卡片，
 * 问题、正文、按钮都由界面自己画。
 *
 * 用一个 Promise 回值，调用处照旧写 `if (!(await askConfirm(...))) return`。
 */
let pending: ((ok: boolean) => void) | null = null
let ready = false

interface ConfirmOptions {
  title: string
  body?: string
  okText?: string
  cancelText?: string
}

function elements(): {
  mask: HTMLElement
  title: HTMLElement
  body: HTMLElement
  ok: HTMLButtonElement
  cancel: HTMLButtonElement
} | null {
  const mask = document.getElementById('app-confirm')
  const title = document.getElementById('app-confirm-title')
  const body = document.getElementById('app-confirm-body')
  const ok = document.getElementById('app-confirm-ok') as HTMLButtonElement | null
  const cancel = document.getElementById('app-confirm-cancel') as HTMLButtonElement | null
  if (!mask || !title || !body || !ok || !cancel) return null
  return { mask, title, body, ok, cancel }
}

function settle(ok: boolean): void {
  const parts = elements()
  if (parts) parts.mask.hidden = true
  const resolve = pending
  pending = null
  resolve?.(ok)
}

function init(): void {
  const parts = elements()
  if (!parts || ready) return
  ready = true
  parts.ok.addEventListener('click', () => settle(true))
  parts.cancel.addEventListener('click', () => settle(false))
  // 点遮罩空白处＝取消；已经有答案时不要再触发一次。
  parts.mask.addEventListener('click', (event) => {
    if (event.target === parts.mask) settle(false)
  })
  document.addEventListener('keydown', (event) => {
    if (parts.mask.hidden) return
    if (event.key === 'Escape') {
      event.preventDefault()
      settle(false)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      settle(true)
    }
  })
}

export function askConfirm(options: ConfirmOptions): Promise<boolean> {
  const parts = elements()
  if (!parts) return Promise.resolve(false)
  init()
  // 上一次还没答完就来了新问题：旧的那次按取消收掉，避免两个 Promise 挂着。
  if (pending) settle(false)
  parts.title.textContent = options.title
  parts.body.textContent = options.body ?? ''
  parts.body.hidden = !options.body
  parts.ok.textContent = options.okText ?? '确定'
  parts.cancel.textContent = options.cancelText ?? '取消'
  parts.mask.hidden = false
  parts.ok.focus()
  return new Promise<boolean>((resolve) => {
    pending = resolve
  })
}
