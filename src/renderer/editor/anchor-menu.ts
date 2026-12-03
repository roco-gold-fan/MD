// 编辑器右键菜单：段落锚点与文档链接的动作。
//
// 为什么自绘而不用系统菜单：系统菜单（Electron Menu / 浏览器菜单）没法承载
// 「从文档里现有的锚点里挑一个」这种动态列表——菜单项是菜单弹出前就定好的。
// 这里要列的是文档当前有哪些锚点、哪些文档可以链接，所以只能自绘。
//
// 三个动作的方向（2026-11-05 理顺过一次）：
//   · 「生成链接（设为锚点）」作用于**光标所在**的段落：把这一段变成被指向的目标。
//   · 「放置链接」作用于**光标所在**的段落：把这一段变成引用，目标是**别处**的锚点。
//   · 「链接到文档」作用于**光标所在**的段落：把这一段变成引用，目标是**另一篇文档**。
// 所以「放置链接」列的是文档里除当前段落以外的锚点——当前段落自己的那个
// 既是「生成链接」的结果，又是自己引用自己，没有意义。
//
// 为什么放在编辑器内核里：桌面端与网页版共用这一份内核，菜单写在这里两端都通吃，
// 不用写两遍（写两遍就会有一端忘了改）。
//
// 菜单是浮层，压在正文上面，不改变布局；点外面或按 Esc 关掉。

import type { EditorView } from '@codemirror/view'
import { isChinese } from '../ui-language'
import { listLinkableDocuments } from '../platform'
import {
  activeAnchorLink,
  createAnchorAt,
  placeAnchorLink,
  referenceableAnchorsAtCaret,
  removeAnchorLink,
  retargetAnchorLink
} from './anchor-ops'
import {
  activeDocumentLink,
  placeDocumentLink,
  removeDocumentLink
} from './document-link-ops'

interface AnchorMenuItem {
  label: string
  /** 禁用项画成灰色但仍可点（点了会有一句解释）。 */
  disabled?: boolean
  run(): void
}

interface AnchorMenuGroup {
  /** 组标题：一组里第一个菜单项的名字。 */
  title?: string
  items: AnchorMenuItem[]
}

let menuEl: HTMLElement | null = null
let menuCleanup: (() => void) | null = null

function labels(): {
  create: string
  place: string
  noAnchors: string
  selectFirst: string
  created: string
  placed: string
  linkActions: string
  unlink: string
  unlinked: string
  retarget: string
  retargeted: string
  noOtherAnchor: string
  linkDocument: string
  noDocuments: string
  documentLinked: string
  documentUnlinked: string
} {
  return isChinese()
    ? {
        create: '生成链接（设为锚点）',
        place: '放置链接',
        noAnchors: '文档里还没有别的锚点',
        selectFirst: '先在另一段上「生成链接」，再来这里引用它',
        created: '已生成锚点',
        placed: '已放置链接',
        linkActions: '这个链接',
        unlink: '取消链接',
        unlinked: '已取消链接',
        retarget: '更改指向',
        retargeted: '已更改指向',
        noOtherAnchor: '没有别的锚点可以指',
        linkDocument: '链接到文档',
        noDocuments: '没有可以链接的文档',
        documentLinked: '已链接到文档',
        documentUnlinked: '已取消链接',
      }
    : {
        create: 'Create Link (set as anchor)',
        place: 'Place Link',
        noAnchors: 'No other anchors in this document',
        selectFirst: 'Create a link on another paragraph first, then reference it here',
        created: 'Anchor created',
        placed: 'Link placed',
        linkActions: 'This link',
        unlink: 'Remove Link',
        unlinked: 'Link removed',
        retarget: 'Change Target',
        retargeted: 'Target changed',
        noOtherAnchor: 'No other anchor to point at',
        linkDocument: 'Link to Document',
        noDocuments: 'No documents to link to',
        documentLinked: 'Linked to document',
        documentUnlinked: 'Link removed',
      }
}

/** 菜单的宿主。桌面端挂在编辑器里，网页端也挂在编辑器里（内核共用）。 */
function ensureMenu(root: HTMLElement): HTMLElement {
  if (menuEl && menuEl.isConnected) return menuEl
  const el = document.createElement('div')
  el.className = 'anchor-menu'
  el.hidden = true
  el.setAttribute('role', 'menu')
  root.appendChild(el)
  menuEl = el
  return el
}

function hideMenu(): void {
  if (menuEl) {
    menuEl.hidden = true
    menuEl.innerHTML = ''
  }
  menuCleanup?.()
  menuCleanup = null
}

/**
 * 弹出锚点菜单。
 *
 * `x` / `y` 是菜单位置（视口坐标）。菜单显示前要量自己的尺寸才知道往哪边放，
 * 所以先画出来再定位。
 *
 * `href` 是右键点到的那段链接的地址（`#锚点名`）。给了它，
 * 即使光标还没落进链接文字里也知道该改哪个链接。
 */
export function showAnchorMenu(
  root: HTMLElement,
  view: EditorView,
  x: number,
  y: number,
  href?: string
): void {
  hideMenu()
  const el = ensureMenu(root)
  const text = labels()
  const groups: AnchorMenuGroup[] = []

  groups.push({
    items: [
      {
        label: text.create,
        run: () => {
          const result = createAnchorAt(view)
          flash(root, result.ok ? `${text.created}：${result.message}` : result.message)
        },
      },
    ],
  })

  const anchors = referenceableAnchorsAtCaret(view.state.doc.toString(), view.state.selection.main.head)
  if (anchors.length === 0) {
    groups.push({
      items: [
        {
          label: text.noAnchors,
          disabled: true,
          run: () => flash(root, text.selectFirst),
        },
      ],
    })
  } else {
    const items: AnchorMenuItem[] = anchors.map((anchor) => ({
      label: anchor.preview ? `${anchor.preview}  ·  #${anchor.id}` : `#${anchor.id}`,
      run: () => {
        const result = placeAnchorLink(view, anchor.id)
        flash(root, result.ok ? `${text.placed}：${result.message}` : result.message)
      },
    }))
    groups.push({ title: text.place, items })
  }

  // 光标在链接里（或右键点的是链接）：给「取消链接」与「更改指向」。
  //
  // 放好链接之后还得能改：放错了只能去源码模式手改 markdown 的话，
  // 这个功能就是半成品。
  const link = activeAnchorLink(view, href)
  if (link) {
    groups.push({
      title: text.linkActions,
      items: [
        {
          label: text.retarget,
          run: () => {
            // 「更改指向」要列锚点，列的是**别处**的：当前链接已经指向的那一个
            // 列出来没意义（选了等于没改）。
            const others = referenceableAnchorsAtCaret(
              view.state.doc.toString(),
              view.state.selection.main.head
            ).filter((anchor) => anchor.id !== link.id)
            if (others.length === 0) {
              flash(root, text.noOtherAnchor)
              return
            }
            // 菜单已经被 hideMenu 清掉了，这里用同一个浮层重新画一份。
            showRetargetMenu(root, view, others, x, y, href)
          },
        },
        {
          label: text.unlink,
          run: () => {
            const result = removeAnchorLink(view, href)
            flash(root, result.ok ? `${text.unlinked}：${result.message}` : result.message)
          },
        },
      ],
    })
  }

  // 光标在文档链接里：给「取消链接」。
  const docLink = activeDocumentLink(view, href)
  if (docLink) {
    groups.push({
      title: text.linkActions,
      items: [
        {
          label: text.unlink,
          run: () => {
            const result = removeDocumentLink(view, href)
            flash(root, result.ok ? `${text.documentUnlinked}：${result.message}` : result.message)
          },
        },
      ],
    })
  }

  paintMenu(el, groups, x, y)

  // 「链接到文档」这一组要拉文档列表，是异步的。
  //
  // 菜单不等它：先弹出来（段落锚点那几组是本地的，立刻就有），
  // 文档列表回来再补上。桌面端没有这一层能力（本地磁盘上的文件没有稳定 id），
  // 列表是空的，就补一句说明。
  void listLinkableDocuments().then((docs) => {
    // 菜单可能已经被关掉了，或者已经被别的菜单顶掉了：这两种情况下不要往
    // 一个不在屏幕上的浮层里塞内容。
    if (menuEl !== el || el.hidden) return
    const items: AnchorMenuItem[] = docs.map((doc) => ({
      label: doc.title ? `${doc.title}  ·  ${doc.path}` : doc.path,
      run: () => {
        // 光标底下没有词时，用这篇文档的标题当链接文字（空标题退回路径）。
        const result = placeDocumentLink(view, doc.id, doc.title || doc.path)
        flash(root, result.ok ? `${text.documentLinked}：${result.message}` : result.message)
      },
    }))
    if (items.length === 0) {
      items.push({
        label: text.noDocuments,
        disabled: true,
        run: () => flash(root, text.noDocuments),
      })
    }
    appendGroup(el, { title: text.linkDocument, items })
  })
}

/**
 * 「更改指向」的二级菜单：列出可以改指的锚点。
 *
 * 用同一个浮层重画，不另开一个：两个菜单同时挂在屏幕上会互相挡。
 */
function showRetargetMenu(
  root: HTMLElement,
  view: EditorView,
  anchors: { id: string; preview: string }[],
  x: number,
  y: number,
  href?: string
): void {
  const el = ensureMenu(root)
  const text = labels()
  const groups: AnchorMenuGroup[] = [
    {
      title: text.retarget,
      items: anchors.map((anchor) => ({
        label: anchor.preview ? `${anchor.preview}  ·  #${anchor.id}` : `#${anchor.id}`,
        run: () => {
          const result = retargetAnchorLink(view, anchor.id, href)
          flash(root, result.ok ? `${text.retargeted}：${result.message}` : result.message)
        },
      })),
    },
  ]
  paintMenu(el, groups, x, y)
}

/** 画菜单并定位。两级菜单共用这一份。 */
function paintMenu(el: HTMLElement, groups: AnchorMenuGroup[], x: number, y: number): void {
  el.innerHTML = ''
  for (const group of groups) appendGroup(el, group)

  el.hidden = false
  // 先显示再定位：菜单此时才有尺寸，定位才准。
  const rect = el.getBoundingClientRect()
  const left = Math.min(x, window.innerWidth - rect.width - 8)
  const top = Math.min(y, window.innerHeight - rect.height - 8)
  el.style.left = `${Math.max(8, left)}px`
  el.style.top = `${Math.max(8, top)}px`

  // 点外面关掉。按事件对象的身份判断，跟共享菜单一个路子。
  const opener = { event: null as Event | null }
  const onDown = (event: MouseEvent): void => {
    if (el.contains(event.target as Node)) return
    if (opener.event === event) {
      opener.event = null
      return
    }
    hideMenu()
  }
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') hideMenu()
  }
  // 用 mousedown 而不是 click：右键菜单要在右键松开时就消失，
  // 等 click 会显得黏手。
  window.addEventListener('mousedown', onDown, true)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('blur', hideMenu)
  menuCleanup = () => {
    window.removeEventListener('mousedown', onDown, true)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('blur', hideMenu)
  }
}

/**
 * 往已经画好的菜单里追加一组。
 *
 * 「链接到文档」那一组是异步回来的：菜单先弹出来，文档列表到了再补上。
 * 所以菜单要能被追加，而不只是被整个重画。
 */
function appendGroup(el: HTMLElement, group: AnchorMenuGroup): void {
  if (group.title) {
    const heading = document.createElement('div')
    heading.className = 'anchor-menu-title'
    heading.textContent = group.title
    el.appendChild(heading)
  }
  for (const item of group.items) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = item.label
    if (item.disabled) button.className = 'disabled'
    button.addEventListener('click', () => {
      hideMenu()
      item.run()
    })
    el.appendChild(button)
  }
}

/** 菜单执行后的一句反馈。浮在菜单原来的位置，一秒后自己消失。 */
function flash(root: HTMLElement, message: string): void {
  const el = document.createElement('div')
  el.className = 'anchor-menu-flash'
  el.textContent = message
  root.appendChild(el)
  const rect = el.getBoundingClientRect()
  el.style.left = `${Math.max(8, Math.min(window.innerWidth - rect.width - 8, rect.left))}px`
  el.style.top = `${Math.max(8, rect.top)}px`
  setTimeout(() => el.remove(), 1600)
}
