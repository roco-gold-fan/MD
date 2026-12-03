// 设置页里的「Agent 钥匙」面板。
//
// 以前发钥匙只能用 PowerShell 脚本，这一步不该让用户碰命令行：
// 钥匙是服务端的东西，网页里点两下就该出来。这个模块把三个接口
// （列表 / 新建 / 吊销）包成一块可点的界面，顺手把「豆包连接器要填什么」
// 拼成一段能直接复制的文本——用户不需要知道 URL 和 Header 是怎么拼的。
//
// 明文只在新建成功那一次出现在屏幕上，之后列表里只有前缀。面板自己不做任何缓存，
// 关掉就没了：这一步跟服务端「只存哈希」是同一个取舍。

import type { ApiClient } from './api'
import type { AgentTokenView } from '../shared/types'
import { isChinese } from '../renderer/ui-language'
import { copyText, selectManualCopy } from './clipboard'

interface AgentKeysOptions {
  api: ApiClient
  notify: (message: string) => void
}

export interface AgentKeysPanel {
  /** 重新拉一次列表（切到设置页时用）。 */
  refresh: () => Promise<void>
  /** 只换文案，不重新请求（切语言时用）。 */
  repaint: () => void
}

/** 权限的中英文标签。 */
function scopeLabels(lang: 'zh' | 'en'): Record<string, string> {
  return lang === 'zh'
    ? { 'docs:read': '读', 'docs:write': '写', 'docs:delete': '删' }
    : { 'docs:read': 'read', 'docs:write': 'write', 'docs:delete': 'delete' }
}

function formatTime(value: string | null, lang: 'zh' | 'en'): string {
  if (!value) return lang === 'zh' ? '从未' : 'never'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

export function createAgentKeysPanel(options: AgentKeysOptions): AgentKeysPanel {
  const { api, notify } = options
  const found = document.getElementById('agent-keys-block')
  if (!found) {
    return { refresh: async () => {}, repaint: () => {} }
  }
  // 收成 const：下面的 paint / submit 都在闭包里用它，TS 不会跨闭包保留收窄。
  const host: HTMLElement = found

  let tokens: AgentTokenView[] = []
  /** 刚签发的那把明文；只在这次会话里留着，用于展示与复制。 */
  let freshToken: { token: string; view: AgentTokenView } | null = null
  let formOpen = false
  let busy = false

  const connectorText = (token: string): string => {
    const zh = isChinese()
    const lines = zh
      ? ['服务器名称：明应开物', '传输类型：HTTP', `服务器 URL：${location.origin}/mcp`, `自定义 Header：Authorization: Bearer ${token}`]
      : ['Name: MingYingKaiWu', 'Transport: HTTP', `Server URL: ${location.origin}/mcp`, `Custom header: Authorization: Bearer ${token}`]
    return lines.join('\n')
  }

  async function load(): Promise<void> {
    try {
      tokens = await api.listAgentTokens()
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error))
    }
    paint()
  }

  function renderRow(item: AgentTokenView): string {
    const zh = isChinese()
    const labels = scopeLabels(zh ? 'zh' : 'en')
    const scopes = item.scopes.map((scope) => labels[scope] ?? scope).join(' / ')
    const status = item.revokedAt
      ? (zh ? '已吊销' : 'revoked')
      : item.expiresAt
        ? (zh ? `有效期至 ${formatTime(item.expiresAt, 'zh')}` : `until ${formatTime(item.expiresAt, 'en')}`)
        : (zh ? '有效' : 'active')
    const used = formatTime(item.lastUsedAt, zh ? 'zh' : 'en')
    const paths = item.allowPaths.length > 0 ? item.allowPaths.join('、') : (zh ? '全部目录' : 'all folders')
    return `
      <li class="agent-key-row${item.revokedAt ? ' is-revoked' : ''}" data-id="${item.id}">
        <div class="agent-key-main">
          <span class="agent-key-name">${escapeHtml(item.name)}</span>
          <span class="agent-key-meta"><code>${item.prefix}…</code> · ${scopes} · ${escapeHtml(paths)}</span>
          <span class="agent-key-meta agent-key-state">${status} · ${zh ? '最后使用' : 'last used'} ${used}</span>
        </div>
        ${
          item.revokedAt
            ? ''
            : `<button class="agent-key-revoke" type="button" data-revoke="${item.id}">${zh ? '吊销' : 'Revoke'}</button>`
        }
      </li>
    `
  }

  function paint(): void {
    const zh = isChinese()
    // 已吊销的钥匙不在界面上出现：列表只展示有效钥匙；吊销记录仍留在库里做审计。
    const live = tokens.filter((item) => !item.revokedAt)
    const rows = live.map(renderRow).join('')

    host.innerHTML = `
      <h2>${zh ? 'Agent 钥匙' : 'Agent keys'}</h2>
      <p class="main-sub">${
        zh
          ? '给外部程序读写知识库用的钥匙：豆包连接器、Claude Desktop、Cursor，或者你自己的脚本。一台设备一把，可以单独吊销。'
          : 'Keys that let outside programs read and write this knowledge base: the Doubao connector, Claude Desktop, Cursor, or your own scripts. One key per device, revocable on its own.'
      }</p>
      <ul class="agent-key-list">${rows}</ul>
      ${live.length === 0
        ? `<p class="agent-key-empty">${zh ? '还没有任何钥匙。添加一台设备就会拿到一把。' : 'No keys yet. Add a device to get one.'}</p>`
        : ''}
      ${
        freshToken
          ? `<div class="agent-key-reveal">
               <div class="agent-key-reveal-head">${zh ? '这把钥匙只显示这一次' : 'This key is shown only once'}</div>
               <div class="agent-key-reveal-sub">${
                 zh
                   ? '复制走之后服务端就取不回来了。丢了只能吊销重发。'
                   : 'Once copied, the server cannot show it again. If lost, revoke it and issue another.'
               }</div>
               <code class="agent-key-token">${freshToken.token}</code>
               <div class="agent-key-reveal-actions">
                 <button type="button" data-copy="token">${zh ? '复制钥匙' : 'Copy key'}</button>
                 <button type="button" data-copy="connector">${zh ? '复制连接器配置' : 'Copy connector settings'}</button>
                 <button type="button" class="agent-key-plain" data-copy="close">${zh ? '我知道了' : 'Done'}</button>
               </div>
             </div>`
          : ''
      }
      ${
        formOpen
          ? `<div class="agent-key-form">
               <label><span>${zh ? '设备名称' : 'Device name'}</span>
                 <input id="agent-key-name" type="text" maxlength="40" placeholder="${zh ? '例如 笔记本-豆包' : 'e.g. Laptop-Doubao'}">
               </label>
               <label class="agent-key-check"><input id="agent-key-write" type="checkbox" checked>
                 <span>${zh ? '允许修改（不勾就只有只读）' : 'Allow edits (unchecked means read-only)'}</span></label>
               <label class="agent-key-check"><input id="agent-key-delete" type="checkbox">
                 <span>${zh ? '允许删除（只会进回收站）' : 'Allow deletion (goes to Trash only)'}</span></label>
               <label><span>${zh ? '限定目录（可留空，多个用逗号隔开）' : 'Limit to folders (optional, comma separated)'}</span>
                 <input id="agent-key-paths" type="text" placeholder="${zh ? '例如 会议,项目A' : 'e.g. meetings,project-a'}">
               </label>
               <div class="agent-key-form-actions">
                 <button type="button" data-form="cancel">${zh ? '取消' : 'Cancel'}</button>
                 <button type="button" class="agent-key-primary" data-form="create"${busy ? ' disabled' : ''}>${zh ? '创建钥匙' : 'Create key'}</button>
               </div>
             </div>`
          : `<button class="main-row agent-key-add" type="button" data-form="open">
               <span class="main-row-text">${zh ? '添加设备' : 'Add a device'}</span>
               <span class="agent-key-plus" aria-hidden="true">+</span>
             </button>`
      }
    `

    host.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach((button) => {
      button.addEventListener('click', () => void revoke(button.dataset.revoke ?? ''))
    })
    host.querySelector<HTMLButtonElement>('[data-form="open"]')?.addEventListener('click', () => {
      formOpen = true
      paint()
      host.querySelector<HTMLInputElement>('#agent-key-name')?.focus()
    })
    host.querySelector<HTMLButtonElement>('[data-form="cancel"]')?.addEventListener('click', () => {
      formOpen = false
      paint()
    })
    host.querySelector<HTMLButtonElement>('[data-form="create"]')?.addEventListener('click', () => void submit())
    host.querySelector<HTMLInputElement>('#agent-key-name')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        void submit()
      }
    })

    const copyButton = (kind: 'token' | 'connector' | 'close'): void => {
      if (!freshToken) return
      if (kind === 'close') {
        freshToken = null
        paint()
        return
      }
      const text = kind === 'token' ? freshToken.token : connectorText(freshToken.token)
      void copyText(text).then((ok) => {
        if (ok) {
          notify(isChinese() ? '已复制' : 'Copied')
          return
        }
        selectManualCopy(text, isChinese() ? '浏览器没让网页写剪贴板。文本已选中，按 Ctrl+C 复制。' : 'The browser blocked clipboard access. The text is selected: press Ctrl+C.')
      })
    }
    host.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((button) => {
      button.addEventListener('click', () => copyButton((button.dataset.copy as 'token' | 'connector' | 'close') ?? 'token'))
    })
  }

  async function submit(): Promise<void> {
    if (busy) return
    const zh = isChinese()
    const nameInput = host.querySelector<HTMLInputElement>('#agent-key-name')
    const writeBox = host.querySelector<HTMLInputElement>('#agent-key-write')
    const deleteBox = host.querySelector<HTMLInputElement>('#agent-key-delete')
    const pathsInput = host.querySelector<HTMLInputElement>('#agent-key-paths')
    if (!nameInput) return

    const name = nameInput.value.trim()
    if (name.length === 0) {
      nameInput.focus()
      return
    }

    // 勾了什么就是什么：不替用户补权限。只勾删除的钥匙也只能删、不能写，
    // 这看起来别扭，但界面上写清「勾了什么给什么」比悄悄加权限诚实。
    const scopes = ['docs:read']
    if (writeBox?.checked) scopes.push('docs:write')
    if (deleteBox?.checked) scopes.push('docs:delete')

    const allowPaths = (pathsInput?.value ?? '')
      .split(/[,，]/)
      .map((path) => path.trim())
      .filter((path) => path.length > 0)

    busy = true
    const button = host.querySelector<HTMLButtonElement>('[data-form="create"]')
    if (button) button.disabled = true
    try {
      const created = await api.createAgentToken({ name, scopes, allowPaths })
      freshToken = created
      formOpen = false
      await load()
      notify(zh ? `已创建「${name}」的钥匙` : `Key created for ${name}`)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error))
    } finally {
      busy = false
      paint()
    }
  }

  async function revoke(id: string): Promise<void> {
    const zh = isChinese()
    const target = tokens.find((item) => item.id === id)
    if (!target) return
    const ok = window.confirm(
      zh
        ? `吊销「${target.name}」的钥匙？\n\n它下次请求会被拒绝，已经在用的客户端会报 401。文档不受影响。`
        : `Revoke the key for "${target.name}"?\n\nIts next request will be rejected. Documents are not affected.`
    )
    if (!ok) return
    try {
      await api.revokeAgentToken(id)
      await load()
      notify(zh ? '已吊销' : 'Revoked')
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error))
    }
  }

  paint()
  void load()

  return {
    refresh: load,
    repaint: paint
  }
}

/** 设备名是用户输入，得转义再进 innerHTML。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
