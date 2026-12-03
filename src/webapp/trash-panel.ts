// 回收站面板：列出已删除的文档，支持单条 / 批量恢复与彻底删除。
import { askConfirm } from './confirm-dialog'
//
// 为什么单独一个模块，而不是塞进 file-panel.ts：
//
// 回收站和文件面板虽然都是「一个列表」，但状态完全独立——
// 文件面板记的是选中的路径；回收站记的是回收站里的条目。
// 塞在一起会让两个不相干的关注点挤在一个类里，各自的刷新逻辑互相干扰。
//
// 它跟文件面板共用两样东西：
//   1. 右键菜单容器（#context-menu）—— 同一套菜单样式与定位逻辑
//   2. 面板头部的 tab 切换 —— 由外壳（main.ts）负责

import { isChinese } from '../renderer/ui-language'
import type { TrashEntry } from '../shared/types'
import { getContextMenu } from './context-menu'

export interface TrashPanelDeps {
  /** 拉回收站列表。 */
  list(): Promise<TrashEntry[]>
  /** 恢复一份文档。原路径已被占用时抛错。 */
  restore(docId: string): Promise<void>
  /** 彻底删除。不可逆。 */
  purge(docId: string): Promise<void>
  /** 批量恢复。撞车的不恢复，回在 conflicts 里。 */
  restoreMany(docIds: string[]): Promise<{
    restored: string[]
    conflicts: { id: string; path: string; reason: string }[]
  }>
  /** 批量彻底删除。只删回收站条目。 */
  purgeMany(docIds: string[]): Promise<{ purged: string[]; missing: string[] }>
  /** 清空回收站：彻底删除当前用户全部回收站条目。 */
  purgeAllTrash(): Promise<{ ok: boolean; count: number }>
  /** 出错时给用户看。 */
  error(message: string): void
}

/** 回收站里的一项。 */
interface TrashRow {
  entry: TrashEntry
  /** 显示用的名字：路径的最后一段。 */
  name: string
  /** 所在目录：路径的父目录，空串表示根。 */
  dir: string
}

/** 「几天前删的」这种人话。 */
function describeAge(deletedAt: string): string {
  const then = new Date(deletedAt).getTime()
  if (Number.isNaN(then)) return ''
  const minutes = Math.floor((Date.now() - then) / 60000)
  if (minutes < 1) return isChinese() ? '刚刚' : 'just now'
  if (minutes < 60) return isChinese() ? `${minutes} 分钟前` : `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return isChinese() ? `${hours} 小时前` : `${hours} h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return isChinese() ? `${days} 天前` : `${days} d ago`
  const months = Math.floor(days / 30)
  if (months < 12) return isChinese() ? `${months} 个月前` : `${months} mo ago`
  const years = Math.floor(months / 12)
  return isChinese() ? `${years} 年前` : `${years} y ago`
}

function baseName(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? path : path.slice(slash + 1)
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? '' : path.slice(0, slash)
}

export class TrashPanel {
  private readonly listEl: HTMLElement
  private readonly toolbarEl: HTMLElement
  private entries: TrashRow[] = []
  /** 当前勾选的条目 id。 */
  private selected = new Set<string>()
  private loading = false

  constructor(private readonly deps: TrashPanelDeps) {
    this.listEl = document.getElementById('trash-list') as HTMLElement
    this.toolbarEl = document.getElementById('trash-toolbar') as HTMLElement

    // 右键：恢复 / 彻底删除。
    this.listEl.addEventListener('contextmenu', (event) => this.onContextMenu(event))
    // 左键：勾选框、单条恢复 / 彻底删除，各认各的按钮。
    this.listEl.addEventListener('click', (event) => this.onClick(event))
    this.bindToolbar()
  }

  /** 拉一遍回收站并重画。 */
  async refresh(): Promise<void> {
    if (this.loading) return
    this.loading = true
    try {
      const entries = await this.deps.list()
      this.entries = entries.map((entry) => ({
        entry,
        name: baseName(entry.path),
        dir: parentOf(entry.path)
      }))
      // 列表变了，旧勾选里可能已经不在，清掉重选。
      const alive = new Set(this.entries.map((row) => row.entry.id))
      this.selected = new Set([...this.selected].filter((id) => alive.has(id)))
      this.paint()
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
    } finally {
      this.loading = false
    }
  }

  /** 把工具栏与列表画出来。 */
  private paint(): void {
    this.paintToolbar()
    this.listEl.innerHTML = ''
    if (this.entries.length === 0) {
      const li = document.createElement('li')
      li.className = 'file-empty'
      li.textContent = isChinese() ? '回收站是空的' : 'Trash is empty'
      this.listEl.appendChild(li)
      return
    }
    for (const row of this.entries) {
      this.listEl.appendChild(this.renderRow(row))
    }
  }

  /**
   * 重画列表，不重新拉数据。
   *
   * 界面语言切了要叫它：空列表提示与「几天前删的」都是现算的。
   */
  repaint(): void {
    this.paint()
  }

  /** 工具栏：全选、批量恢复、批量删除、全部恢复、全部删除。 */
  private paintToolbar(): void {
    if (!this.toolbarEl) return
    this.toolbarEl.innerHTML = ''
    const zh = isChinese()
    const count = this.entries.length
    const selectedCount = this.selected.size

    const row = document.createElement('div')
    row.className = 'trash-toolbar-row'

    const check = document.createElement('label')
    check.className = 'trash-select-all'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = count > 0 && selectedCount === count
    box.indeterminate = selectedCount > 0 && selectedCount < count
    box.addEventListener('change', () => this.toggleSelectAll(box.checked))
    const checkLabel = document.createElement('span')
    checkLabel.textContent = zh ? '全选' : 'Select all'
    check.append(box, checkLabel)

    const info = document.createElement('span')
    info.className = 'trash-toolbar-info'
    info.textContent = zh
      ? selectedCount > 0
        ? `已选 ${selectedCount} / ${count}`
        : `共 ${count} 项`
      : selectedCount > 0
        ? `${selectedCount} of ${count} selected`
        : `${count} items`

    const actions = document.createElement('div')
    actions.className = 'trash-toolbar-actions'

    const restoreSel = this.toolButton(zh ? '恢复所选' : 'Restore', selectedCount === 0, 'trash-toolbar-restore')
    restoreSel.addEventListener('click', () => void this.restoreManySelected())
    const purgeSel = this.toolButton(zh ? '删除所选' : 'Delete', selectedCount === 0, 'trash-toolbar-purge')
    purgeSel.addEventListener('click', () => void this.purgeManySelected())

    const restoreAll = this.toolButton(zh ? '全部恢复' : 'Restore all', count === 0, 'trash-toolbar-restore-all')
    restoreAll.addEventListener('click', () => void this.restoreAll())
    const purgeAll = this.toolButton(zh ? '全部删除' : 'Delete all', count === 0, 'trash-toolbar-purge-all')
    purgeAll.addEventListener('click', () => void this.purgeAll())

    actions.append(restoreSel, purgeSel, restoreAll, purgeAll)
    row.append(check, info, actions)
    this.toolbarEl.appendChild(row)
  }

  private toolButton(text: string, disabled: boolean, className: string): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `trash-toolbar-btn ${className}`
    btn.textContent = text
    btn.disabled = disabled
    return btn
  }

  private bindToolbar(): void {
    // 工具栏事件委托：勾选框与批量按钮都在 paintToolbar 里重建，挂一次即可。
    if (!this.toolbarEl) return
    this.toolbarEl.addEventListener('change', (event) => {
      const target = event.target as HTMLElement
      const box = target.closest('input[type="checkbox"]') as HTMLInputElement | null
      if (box) this.toggleSelectAll(box.checked)
    })
  }

  private toggleSelectAll(checked: boolean): void {
    this.selected = new Set(checked ? this.entries.map((row) => row.entry.id) : [])
    this.paintToolbar()
    this.syncRowCheckboxes()
  }

  private syncRowCheckboxes(): void {
    for (const row of this.listEl.querySelectorAll<HTMLElement>('[data-trash-id]')) {
      const id = row.dataset.trashId!
      const box = row.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (box) box.checked = this.selected.has(id)
    }
  }

  private renderRow(row: TrashRow): HTMLElement {
    const li = document.createElement('li')
    li.className = 'trash-card'
    li.dataset.trashId = row.entry.id

    // 勾选框：跟文件面板多选一个做法，点框才改选择，不触发卡片上的单条动作。
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.className = 'trash-row-check'
    check.dataset.checkId = row.entry.id
    check.checked = this.selected.has(row.entry.id)

    // 卡片上半：图标 + 名字。跟文件列表里的文件图标一致，一眼认出是文档。
    const head = document.createElement('div')
    head.className = 'trash-card-head'
    const icon = document.createElement('span')
    icon.className = 'file-entry-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML =
      '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>'
    const label = document.createElement('span')
    label.className = 'trash-card-name'
    label.textContent = row.name
    label.title = row.entry.path
    head.append(check, icon, label)

    // 第二行：所在目录（根目录不显示，写了反而是噪声）+ 删除时间。
    const meta = document.createElement('div')
    meta.className = 'trash-card-meta'
    if (row.dir) {
      const dir = document.createElement('span')
      dir.className = 'trash-entry-dir'
      dir.textContent = row.dir
      meta.append(dir)
    }
    const age = document.createElement('span')
    age.className = 'trash-entry-age'
    age.textContent = describeAge(row.entry.deletedAt)
    meta.append(age)

    // 底部两颗动作：恢复 / 彻底删除。做成一整块卡片之后，整卡点击=恢复
    // 太容易误触，改成写明动作的两颗按钮。
    const actions = document.createElement('div')
    actions.className = 'trash-card-actions'

    const restore = document.createElement('button')
    restore.type = 'button'
    restore.className = 'trash-card-restore'
    restore.dataset.trashId = row.entry.id
    restore.textContent = isChinese() ? '恢复' : 'Restore'

    const purge = document.createElement('button')
    purge.type = 'button'
    purge.className = 'trash-card-purge'
    purge.dataset.purgeId = row.entry.id
    purge.dataset.path = row.entry.path
    purge.textContent = isChinese() ? '删除' : 'Delete'

    actions.append(restore, purge)
    li.append(head, meta, actions)
    return li
  }

  /** 左键：勾选框、恢复 / 彻底删除，各认各的按钮。 */
  private onClick(event: MouseEvent): void {
    const target = event.target as HTMLElement

    const check = target.closest('input[data-check-id]') as HTMLInputElement | null
    if (check) {
      const id = check.dataset.checkId!
      if (check.checked) this.selected.add(id)
      else this.selected.delete(id)
      this.paintToolbar()
      return
    }

    const purgeBtn = target.closest('button[data-purge-id]') as HTMLButtonElement | null
    if (purgeBtn) {
      const id = purgeBtn.dataset.purgeId!
      const entry = this.entries.find((row) => row.entry.id === id)
      void this.purgeOne(id, entry?.name ?? '')
      return
    }
    const btn = target.closest('button[data-trash-id]') as HTMLButtonElement | null
    if (!btn) return
    void this.restoreOne(btn.dataset.trashId!)
  }

  /** 右键：菜单。整张卡片都是这项目，所以认卡片上的 id。 */
  private onContextMenu(event: MouseEvent): void {
    event.preventDefault()
    const holder = (event.target as HTMLElement).closest('[data-trash-id]') as HTMLElement | null
    if (!holder) {
      this.hideMenu()
      return
    }
    const id = holder.dataset.trashId!
    const entry = this.entries.find((row) => row.entry.id === id)
    const name = entry?.name ?? ''
    this.showMenu(event, [
      {
        label: isChinese() ? `恢复「${name}」` : `Restore "${name}"`,
        run: () => void this.restoreOne(id)
      },
      {
        label: isChinese() ? '删除' : 'Delete',
        run: () => void this.purgeOne(id, name)
      }
    ])
  }

  /** 恢复一份文档。 */
  private async restoreOne(id: string): Promise<void> {
    this.hideMenu()
    try {
      await this.deps.restore(id)
      await this.refresh()
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
      await this.refresh()
    }
  }

  /**
   * 彻底删除。
   *
   * 不可逆，所以要明确告诉用户删的是什么、删掉就没了。
   */
  private async purgeOne(id: string, name: string): Promise<void> {
    this.hideMenu()
    const ok = await askConfirm(
      isChinese()
        ? { title: '删除？', body: `「${name}」在回收站里删掉就找不回来了。`, okText: '删除' }
        : { title: 'Delete?', body: `Once deleted from the trash, "${name}" cannot be recovered.`, okText: 'Delete' },
    )
    if (!ok) return
    try {
      await this.deps.purge(id)
      await this.refresh()
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
      await this.refresh()
    }
  }

  /** 勾选条目批量恢复。撞车的条目保留在回收站，把原因报给用户。 */
  private async restoreManySelected(): Promise<void> {
    const ids = [...this.selected]
    if (ids.length === 0) return
    this.hideMenu()
    try {
      const result = await this.deps.restoreMany(ids)
      this.selected = new Set(result.conflicts.map((c) => c.id))
      const zh = isChinese()
      if (result.conflicts.length > 0) {
        const names = result.conflicts.map((c) => baseName(c.path)).join('、')
        this.deps.error(
          zh
            ? `「${names}」原路径已被占用，未能恢复。`
            : `"${names}" could not be restored: their paths are already taken.`
        )
      }
      if (result.restored.length > 0) {
        void this.refresh()
      } else {
        this.paintToolbar()
        this.syncRowCheckboxes()
      }
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
      await this.refresh()
    }
  }

  /** 勾选条目批量彻底删除。 */
  private async purgeManySelected(): Promise<void> {
    const ids = [...this.selected]
    if (ids.length === 0) return
    this.hideMenu()
    const zh = isChinese()
    const ok = await askConfirm(
      zh
        ? { title: '批量删除？', body: `选中的 ${ids.length} 项在回收站里删掉就找不回来了。`, okText: '删除' }
        : { title: 'Delete?', body: `The selected ${ids.length} items cannot be recovered once deleted.`, okText: 'Delete' }
    )
    if (!ok) return
    try {
      await this.deps.purgeMany(ids)
      this.selected.clear()
      await this.refresh()
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
      await this.refresh()
    }
  }

  /** 全部恢复：把回收站里所有条目都恢复。 */
  private async restoreAll(): Promise<void> {
    if (this.entries.length === 0) return
    this.hideMenu()
    const ids = this.entries.map((row) => row.entry.id)
    try {
      const result = await this.deps.restoreMany(ids)
      this.selected = new Set(result.conflicts.map((c) => c.id))
      const zh = isChinese()
      if (result.conflicts.length > 0) {
        const names = result.conflicts.map((c) => baseName(c.path)).join('、')
        this.deps.error(
          zh
            ? `「${names}」原路径已被占用，未能恢复。`
            : `"${names}" could not be restored: their paths are already taken.`
        )
      }
      await this.refresh()
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
      await this.refresh()
    }
  }

  /** 全部删除：清空整个回收站。 */
  private async purgeAll(): Promise<void> {
    if (this.entries.length === 0) return
    this.hideMenu()
    const zh = isChinese()
    const ok = await askConfirm(
      zh
        ? { title: '清空回收站？', body: `回收站里的 ${this.entries.length} 项将被彻底删除，找不回来了。`, okText: '全部删除' }
        : { title: 'Empty trash?', body: `All ${this.entries.length} items in the trash will be permanently deleted.`, okText: 'Delete all' }
    )
    if (!ok) return
    try {
      await this.deps.purgeAllTrash()
      this.selected.clear()
      await this.refresh()
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error))
      await this.refresh()
    }
  }

  private showMenu(event: MouseEvent, items: { label: string; run: () => void }[]): void {
    getContextMenu().show(items, event.clientX, event.clientY, event)
  }

  private hideMenu(): void {
    getContextMenu().hide()
  }
}
