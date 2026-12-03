// 右键菜单。文件面板与回收站共用同一个 #context-menu 容器。
//
// 为什么单独一个模块，而不是两个面板各写一份：
//
// 菜单容器只有一个，「点菜单外面关掉菜单」这件事也只能有一份实现。
// 两个面板各挂一个 document 监听器的话，一个面板刚打开的菜单会被
// 另一个面板的监听器顺手关掉——菜单开出来又立刻消失，看起来像坏了。
//
// 「打开它的那次 click 顺手把菜单关了」这个问题在这里统一解决：
// 打开菜单时把那次事件记下来，document 上收到同一个事件对象时直接跳过。
// 靠事件对象的身份判断，比靠时间戳或标志位都准——同一次 click 只会
// 冒泡一次，不会误伤下一次点击。

export interface MenuItem {
  label: string
  run(): void
}

export class ContextMenu {
  private readonly el: HTMLElement
  /** 打开菜单的那次事件。document 上收到它时不要把菜单关了。 */
  private opener: Event | null = null

  constructor(el: HTMLElement) {
    this.el = el
    document.addEventListener('click', (event) => {
      if (this.el.hidden) return
      if (this.el.contains(event.target as Node)) return
      if (this.opener === event) {
        this.opener = null
        return
      }
      this.hide()
    })
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      this.hide()
    })
  }

  /**
   * 弹出菜单并定位到指定坐标。
   *
   * 菜单是浮层（position: fixed），压在面板内容上面，不会把底下的
   * 搜索框或列表挤走。
   *
   * `opener` 是打开菜单的那次事件（点击或右键）。传它，菜单就不会被
   * 「打开它的那一次点击」顺手关掉。
   */
  show(items: MenuItem[], x: number, y: number, opener?: Event): void {
    this.opener = opener ?? null
    this.el.innerHTML = ''
    for (const item of items) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = item.label
      btn.addEventListener('click', () => {
        this.hide()
        item.run()
      })
      this.el.appendChild(btn)
    }
    this.el.hidden = false
    // 先显示再定位：菜单此时才有尺寸，定位才准。
    const rect = this.el.getBoundingClientRect()
    const left = Math.min(x, window.innerWidth - rect.width - 8)
    const top = Math.min(y, window.innerHeight - rect.height - 8)
    this.el.style.left = `${Math.max(8, left)}px`
    this.el.style.top = `${Math.max(8, top)}px`
  }

  hide(): void {
    this.el.hidden = true
    this.el.innerHTML = ''
    this.opener = null
  }
}

let instance: ContextMenu | null = null

/** 全局唯一的菜单。首次调用时创建。 */
export function getContextMenu(): ContextMenu {
  if (!instance) {
    instance = new ContextMenu(document.getElementById('context-menu') as HTMLElement)
  }
  return instance
}
