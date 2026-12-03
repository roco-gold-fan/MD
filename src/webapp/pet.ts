// 明仔：产品自带的那个 AI，化身成一台像素复古小电脑。
//
// 它住在正文右下角，点一下弹出改写面板。这是 AI 的**唯一入口**——
// 不在右键菜单里再放一份，不在顶栏加按钮（design.md：顶栏右上角只放三个按钮）。
//
// 它叫什么：明仔。产品左上角那个方形标记也是它（同一张像素画），
// 用户一眼能认出「点右下角那个，跟左上角这个是同一个」。
//
// 它是什么，不是什么：
//
//   是：用户主动点它，它去调 Agent 接口，把改写结果给用户看，确认后替换选区。
//   不是：监视 Agent 活动的指示器。feature-requests 里「Heuristic agent
//   activity indicator」被否掉，理由是用文件监听猜「Agent 是否在编辑」，猜不准。
//   明仔不猜：它只在被点的时候干活，也不显示任何状态。
//
// 它不动。原设计（独立的 PyQt5 桌宠）有轻微浮动动画，在编辑器里不做：
// 正文区有滚动，浮动元素干扰阅读，也让界面显得不干净。唯一的反馈是
// 点它时轻微缩一下。

import { isChinese } from '../renderer/ui-language'
import { getSelectionText, replaceSelectionText } from '../renderer/editor/editor'
import { copyText } from './clipboard'
// 剔思考过程：与服务端同一份实现（shared/thinking.ts）。
// 服务端已经剔过一次，这里再剔一次是防它漏——复制走的必须是干净正文。
import { stripThinking } from '../shared/thinking'
import type { ApiClient } from './api'

// 图片要用 import 引进来，不能在 innerHTML 里写死路径：
// 那样 Vite 不会把它打进产物，页面上去请求的是一个不存在的地址。
import petImageUrl from './assets/pet.png'

/**
 * 预设的改写要求。
 *
 * 这五个是中文写作场景里真正常用的（从独立 PyQt5 桌宠那边继承来的）。
 * 每个值就是发给模型的要求正文，前端不再拼前缀。
 */
const PRESETS: { zh: string; en: string }[] = [
  { zh: '润色', en: 'Polish' },
  { zh: '缩写', en: 'Shorten' },
  { zh: '扩写', en: 'Expand' },
  { zh: '正式', en: 'Formal' },
  { zh: '口语', en: 'Casual' }
]

/** 位置记忆的键。每台电脑各记各的。 */
const POSITION_KEY = 'colamd-web-pet-position'
/** 大小记忆的键：明仔本体的宽度（px），高度按原图 56:72 等比。 */
const SIZE_KEY = 'colamd-web-pet-size'

/** 可选尺寸：宽 40 / 56 / 76 px，对应高度按 56:72 等比。 */
const SIZES = [40, 56, 76] as const
const DEFAULT_SIZE = 56
/** 原图宽高比：56:72。 */
const SIZE_RATIO = 72 / 56

function clampSize(value: number): number {
  const nearest = SIZES.reduce((best, s) => (Math.abs(s - value) < Math.abs(best - value) ? s : best), DEFAULT_SIZE)
  return nearest
}

function readSize(): number {
  try {
    const raw = localStorage.getItem(SIZE_KEY)
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return clampSize(parsed)
  } catch {
    // 存不了就用默认。
  }
  return DEFAULT_SIZE
}

export interface PetOptions {
  /** 宿主：编辑器区域。明仔钉在它右下角。 */
  host: HTMLElement
  api: ApiClient
  /** 一句提示（连接状态、错误）。 */
  notify: (message: string) => void
}

export interface Pet {
  /** 明仔元素（供测试用）。 */
  readonly el: HTMLElement
  /** 面板是否开着。 */
  isOpen(): boolean
  /** 关掉面板。 */
  close(): void
}

/**
 * 建明仔。
 *
 * 配置状态（配好没有）由调用方给：这个模块不自己拉配置，它只管界面与交互。
 * 拉配置是外壳的事（那边有 api 与登录态）。
 */
export function createPet(options: PetOptions): Pet {
  const { host, api, notify } = options
  const zh = () => isChinese()

  // ─── 明仔本体 ────────────────────────────────────────────────────────

  const el = document.createElement('button')
  el.id = 'pet'
  el.type = 'button'
  el.className = 'pet'
  el.setAttribute('aria-label', zh() ? '明仔：AI 改写助手' : 'Mingzai: AI rewrite assistant')
  el.title = zh() ? '明仔：AI 改写助手' : 'Mingzai: AI rewrite assistant'
  // 大小：默认 56×72，用户在面板里换过就记住；高度按原图比例等比。
  let currentSize = readSize()
  const applySize = (): void => {
    el.style.width = `${currentSize}px`
    el.style.height = `${Math.round(currentSize * SIZE_RATIO)}px`
    const img = el.querySelector('img')
    if (img) {
      img.width = currentSize
      img.height = Math.round(currentSize * SIZE_RATIO)
    }
  }
  applySize()

  // 位置：默认右下角，用户拖过就记住他的位置。
  const saved = readPosition()
  if (saved) {
    el.style.left = `${saved.x}px`
    el.style.top = `${saved.y}px`
    el.style.right = 'auto'
    el.style.bottom = 'auto'
  }

  el.addEventListener('click', (event) => {
    // 拖过之后浏览器还会补一个 click。用「这次按下到松开之间有没有真的
    // 挪动过」来分辨，而不是「是否发生过 pointerup」——
    // 后者会把每一次普通点击都当成拖动，点击就永远打不开面板。
    if (movedDuringPress) {
      movedDuringPress = false
      return
    }
    event.stopPropagation()
    toggle()
  })

  // 拖动：按住左键挪位置，松开记住。
  //
  // 挪动超过几像素才算「拖过了」。手指/鼠标按下时总会有一点点抖动，
  // 不设阈值的话每次点击都会被判成拖动。
  const DRAG_THRESHOLD = 4
  let movedDuringPress = false
  let dragging = false
  let pressX = 0
  let pressY = 0
  let offsetX = 0
  let offsetY = 0
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    dragging = true
    movedDuringPress = false
    pressX = event.clientX
    pressY = event.clientY
    const rect = el.getBoundingClientRect()
    offsetX = event.clientX - rect.left
    offsetY = event.clientY - rect.top
    el.setPointerCapture(event.pointerId)
  })
  el.addEventListener('pointermove', (event) => {
    if (!dragging) return
    if (!movedDuringPress) {
      const dx = Math.abs(event.clientX - pressX)
      const dy = Math.abs(event.clientY - pressY)
      if (dx < DRAG_THRESHOLD && dy < DRAG_THRESHOLD) return
      movedDuringPress = true
      el.classList.add('pet-dragging')
    }
    const bounds = host.getBoundingClientRect()
    const x = Math.max(0, Math.min(event.clientX - bounds.left - offsetX, bounds.width - el.offsetWidth))
    const y = Math.max(0, Math.min(event.clientY - bounds.top - offsetY, bounds.height - el.offsetHeight))
    el.style.left = `${x}px`
    el.style.top = `${y}px`
    el.style.right = 'auto'
    el.style.bottom = 'auto'
  })
  const endDrag = (event: PointerEvent): void => {
    if (!dragging) return
    dragging = false
    el.classList.remove('pet-dragging')
    try {
      el.releasePointerCapture(event.pointerId)
    } catch {
      // 指针已经释放了（指针被系统拿走）：不用管。
    }
    // 只有真挪动过才记位置。没挪动就点一下的话，内联样式里根本没有
    // left/top，记下去的是 0，刷新后明仔就跑到左上角去了。
    if (movedDuringPress) savePosition()
  }
  el.addEventListener('pointerup', endDrag)
  el.addEventListener('pointercancel', endDrag)

  host.append(el)

  // ─── 面板 ──────────────────────────────────────────────────────────────

  let panel: HTMLElement | null = null

  function toggle(): void {
    if (panel) {
      close()
      return
    }
    panel = openPanel()
  }

  function close(): void {
    panel?.remove()
    panel = null
  }

  /**
   * 改写面板。
   *
   * 一个面板装下全部：原文、要求、结果、动作。
   * 上一版是三个弹窗（改写、预览、配置），那三个记忆负担太重。
   */
  function openPanel(): HTMLElement {
    const isZh = zh()
    const mask = document.createElement('div')
    mask.className = 'pet-panel-mask'
    mask.innerHTML = `
      <div class="pet-panel" id="pet-panel">
        <div class="pet-panel-head">
          <img class="pet-panel-avatar" src="${petImageUrl}" alt="" width="28" height="36" draggable="false">
          <span class="pet-panel-title">${isZh ? '明仔' : 'Mingzai'}</span>
          <button class="pet-panel-settings" type="button" aria-label="${isZh ? '接口设置' : 'Endpoint settings'}" title="${isZh ? '接口设置' : 'Endpoint settings'}">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="8" cy="8" r="2.2"/>
              <path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6"/>
            </svg>
          </button>
          <button class="pet-panel-close" type="button" aria-label="${isZh ? '关闭' : 'Close'}" title="${isZh ? '关闭' : 'Close'}">×</button>
        </div>
        <div class="pet-panel-body">
          <div class="pet-size-row">
            <span class="pet-size-label">${isZh ? '大小' : 'Size'}</span>
            <div class="pet-size-opts" role="radiogroup" aria-label="${isZh ? '明仔大小' : 'Pet size'}">
              ${SIZES.map((size) => `
                <button type="button" role="radio" aria-checked="${size === currentSize}" data-size="${size}">${size === 40 ? (isZh ? '小' : 'S') : size === 56 ? (isZh ? '中' : 'M') : (isZh ? '大' : 'L')}</button>
              `).join('')}
            </div>
          </div>
          <div class="pet-presets" id="pet-presets"></div>
          <div class="pet-custom-row">
            <input id="pet-instruction" type="text" placeholder="${isZh ? '也可以自己写要求' : 'Or write your own'}" autocomplete="off">
            <button id="pet-rewrite" type="button">${isZh ? '改写' : 'Rewrite'}</button>
          </div>
          <div class="pet-source" id="pet-source"></div>
          <div id="pet-error" role="alert" hidden></div>
          <div class="pet-result" id="pet-result" hidden></div>
        </div>
        <div class="pet-panel-foot">
          <button id="pet-copy" type="button" hidden>${isZh ? '复制结果' : 'Copy'}</button>
          <button id="pet-replace" type="button" hidden>${isZh ? '替换选区' : 'Replace'}</button>
        </div>
      </div>
    `
    document.body.append(mask)

    const sourceEl = mask.querySelector<HTMLElement>('#pet-source')!
    const errorEl = mask.querySelector<HTMLElement>('#pet-error')!
    const resultEl = mask.querySelector<HTMLElement>('#pet-result')!
    const instructionInput = mask.querySelector<HTMLInputElement>('#pet-instruction')!
    const rewriteBtn = mask.querySelector<HTMLButtonElement>('#pet-rewrite')!
    const copyBtn = mask.querySelector<HTMLButtonElement>('#pet-copy')!
    const replaceBtn = mask.querySelector<HTMLButtonElement>('#pet-replace')!

    // 原文：打开时读一次当前选区。
    const selected = getSelectionText()
    sourceEl.textContent = selected || (isZh ? '先在正文里选中一段文字' : 'Select some text first')
    sourceEl.classList.toggle('is-empty', !selected)

    // 大小档位：点一下就改明仔尺寸，记下选择，重开页面还在。
    const sizeButtons = Array.from(mask.querySelectorAll<HTMLButtonElement>('.pet-size-opts [data-size]'))
    const syncSizeChecks = (): void => {
      for (const btn of sizeButtons) {
        const size = Number(btn.dataset.size)
        btn.classList.toggle('active', size === currentSize)
        btn.setAttribute('aria-checked', String(size === currentSize))
      }
    }
    syncSizeChecks()
    for (const btn of sizeButtons) {
      btn.addEventListener('click', () => {
        const size = Number(btn.dataset.size)
        if (!Number.isFinite(size)) return
        currentSize = clampSize(size)
        applySize()
        try { localStorage.setItem(SIZE_KEY, String(currentSize)) } catch { /* 记不住不影响使用 */ }
        syncSizeChecks()
      })
    }

    // 预设按钮。
    const presetsEl = mask.querySelector<HTMLElement>('#pet-presets')!
    for (const preset of PRESETS) {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'pet-preset'
      chip.textContent = isZh ? preset.zh : preset.en
      chip.addEventListener('click', () => {
        instructionInput.value = isZh ? preset.zh : preset.en
        void runRewrite()
      })
      presetsEl.append(chip)
    }

    const closePanel = (): void => {
      mask.remove()
      if (panel === mask) panel = null
    }

    mask.querySelector<HTMLButtonElement>('.pet-panel-close')!.addEventListener('click', closePanel)
    mask.addEventListener('click', (event) => {
      if (event.target === mask) closePanel()
    })

    // 设置角标：配置也收在这个面板里，不再单开一个弹窗。
    mask.querySelector<HTMLButtonElement>('.pet-panel-settings')!.addEventListener('click', () => {
      closePanel()
      openSettings()
    })

    rewriteBtn.addEventListener('click', () => void runRewrite())

    /** 改写：调接口，把结果放进结果区。 */
    async function runRewrite(): Promise<void> {
      const text = getSelectionText()
      if (!text) {
        errorEl.textContent = isZh ? '先在正文里选中一段文字' : 'Select some text first'
        errorEl.hidden = false
        return
      }
      const instruction = instructionInput.value.trim()
      if (!instruction) {
        errorEl.textContent = isZh ? '先选一个预设，或写一句要求' : 'Pick a preset or write an instruction'
        errorEl.hidden = false
        return
      }
      errorEl.hidden = true
      resultEl.hidden = true
      copyBtn.hidden = true
      replaceBtn.hidden = true
      rewriteBtn.disabled = true
      rewriteBtn.textContent = isZh ? '改写中…' : 'Rewriting…'
      try {
        const rewritten = stripThinking(await api.rewriteText(text, instruction))
        if (!rewritten) {
          errorEl.textContent = isZh ? '模型没返回改写结果' : 'The model returned nothing'
          errorEl.hidden = false
          return
        }
        resultEl.textContent = rewritten
        resultEl.hidden = false
        copyBtn.hidden = false
        replaceBtn.hidden = false
        // 替换的依据是「打开面板时选中的那段」，不是此刻的选区——
        // 改写要花几秒，用户可能已经点了别处。
        replaceBtn.onclick = (): void => {
          if (!replaceSelectionText(rewritten)) {
            errorEl.textContent = isZh ? '选区已经没了，请重新选中再改写' : 'The selection is gone; select the text again'
            errorEl.hidden = false
            return
          }
          closePanel()
          notify(isZh ? '已替换' : 'Replaced')
        }
      } catch (error) {
        errorEl.textContent = error instanceof Error ? error.message : String(error)
        errorEl.hidden = false
      } finally {
        rewriteBtn.disabled = false
        rewriteBtn.textContent = isZh ? '改写' : 'Rewrite'
      }
    }

    copyBtn.addEventListener('click', () => {
      // 复制的是显示出来的那段文字（已经剔过思考过程）。
      void copyText(resultEl.textContent ?? '').then((ok) => {
        notify(ok ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制失败' : 'Copy failed'))
      })
    })

    setTimeout(() => instructionInput.focus(), 10)
    positionPanel(mask)
    return mask
  }

  /**
   * 把面板摆到明仔的正上方。
   *
   * 跟着明仔走，而不是固定在右下角：明仔可以被拖走，
   * 面板留在原地就成了「不知道谁在说话」。
   *
   * 面板的定位基准是 `.pet-panel-mask`（position: fixed，铺满视口），
   * 所以这里用视口坐标算。
   */
  function positionPanel(mask: HTMLElement): void {
    const panel = mask.querySelector<HTMLElement>('#pet-panel')
    if (!panel) return
    const petRect = el.getBoundingClientRect()
    const width = panel.offsetWidth
    const height = panel.offsetHeight
    // 面板与明仔右对齐：明仔被拖到中间，面板就跟到中间。
    const left = Math.max(
      8,
      Math.min(petRect.right - width, window.innerWidth - width - 8)
    )
    const top = Math.max(8, petRect.top - height - 12)
    panel.style.right = 'auto'
    panel.style.bottom = 'auto'
    panel.style.left = `${left}px`
    panel.style.top = `${top}px`
  }

  /**
   * 接口设置。
   *
   * 收在面板的「设置」角标里，不另开一个弹窗——上一版三个弹窗太多。
   */
  function openSettings(): void {
    const isZh = zh()
    const mask = document.createElement('div')
    mask.className = 'dialog-mask'
    mask.innerHTML = `
      <div class="dialog-card">
        <h2>${isZh ? 'Agent 接口' : 'Agent endpoint'}</h2>
        <p class="dialog-sub">${isZh ? 'OpenAI 兼容的接口，填三个字段就能用' : 'Any OpenAI-compatible endpoint; three fields is enough'}</p>
        <label>
          <span>${isZh ? '接口地址' : 'Base URL'}</span>
          <input id="pet-base-url" type="text" placeholder="https://api.example.com/v1" autocomplete="off" spellcheck="false">
        </label>
        <label>
          <span>${isZh ? 'API Key' : 'API key'}</span>
          <input id="pet-api-key" type="password" placeholder="${isZh ? '留空表示不改' : 'leave blank to keep'}" autocomplete="off" spellcheck="false">
        </label>
        <label>
          <span>${isZh ? '模型名' : 'Model'}</span>
          <input id="pet-model" type="text" placeholder="${isZh ? '例如 gpt-4o-mini' : 'e.g. gpt-4o-mini'}" autocomplete="off" spellcheck="false">
        </label>
        <label>
          <span>${isZh ? '系统提示词（可留空）' : 'System prompt (optional)'}</span>
          <input id="pet-system-prompt" type="text" autocomplete="off" spellcheck="false">
        </label>
        <div id="pet-config-error" role="alert" hidden></div>
        <div class="dialog-actions">
          <button id="pet-config-cancel" type="button">${isZh ? '取消' : 'Cancel'}</button>
          <button id="pet-config-ok" type="button">${isZh ? '保存' : 'Save'}</button>
        </div>
      </div>
    `
    document.body.append(mask)
    const baseUrlInput = mask.querySelector<HTMLInputElement>('#pet-base-url')!
    const apiKeyInput = mask.querySelector<HTMLInputElement>('#pet-api-key')!
    const modelInput = mask.querySelector<HTMLInputElement>('#pet-model')!
    const systemPromptInput = mask.querySelector<HTMLInputElement>('#pet-system-prompt')!
    const errorEl = mask.querySelector<HTMLElement>('#pet-config-error')!
    const okBtn = mask.querySelector<HTMLButtonElement>('#pet-config-ok')!

    const close = (): void => mask.remove()
    mask.querySelector<HTMLButtonElement>('#pet-config-cancel')!.addEventListener('click', close)
    mask.addEventListener('click', (event) => {
      if (event.target === mask) close()
    })

    // 先把现有的拉出来填进表单。密钥只进不出，所以拿不到——
    // 拿不到时那个字段是空的，留空表示不改。
    //
    // 只有在用户**还没动过**这些字段时才填。配置是异步拉回来的，
    // 用户可能已经点开弹窗开始打字了，这时回来一填就把人家写的内容冲掉。
    void api.getAgentConfig().then((config) => {
      if (!baseUrlInput.value) baseUrlInput.value = config.baseUrl
      if (!modelInput.value) modelInput.value = config.model
      if (!systemPromptInput.value) systemPromptInput.value = config.systemPrompt
      apiKeyInput.placeholder = config.hasKey
        ? (isZh ? '留空表示不改' : 'leave blank to keep')
        : 'sk-…'
    }).catch(() => undefined)

    okBtn.addEventListener('click', async () => {
      errorEl.hidden = true
      const baseUrl = baseUrlInput.value.trim()
      const apiKey = apiKeyInput.value.trim()
      const model = modelInput.value.trim()
      if (!baseUrl || !model) {
        errorEl.textContent = isZh ? '接口地址和模型名都要填' : 'Base URL and model are required'
        errorEl.hidden = false
        return
      }
      okBtn.disabled = true
      try {
        await api.saveAgentConfig({
          baseUrl,
          apiKey,
          model,
          systemPrompt: systemPromptInput.value.trim()
        })
        close()
        notify(isZh ? '已保存' : 'Saved')
      } catch (error) {
        errorEl.textContent = error instanceof Error ? error.message : String(error)
        errorEl.hidden = false
        okBtn.disabled = false
      }
    })

    setTimeout(() => baseUrlInput.focus(), 10)
  }

  // ─── 位置记忆 ──────────────────────────────────────────────────────────

  function readPosition(): { x: number; y: number } | null {
    try {
      const raw = localStorage.getItem(POSITION_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown }
      if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null
      return { x: parsed.x, y: parsed.y }
    } catch {
      return null
    }
  }

  function savePosition(): void {
    try {
      // 用实际位置算，不读内联样式：内联样式里可能根本没写过 left/top
      // （没拖过时就是空串），读它会得到 0，刷新后明仔就跑到左上角了。
      const hostRect = host.getBoundingClientRect()
      const rect = el.getBoundingClientRect()
      localStorage.setItem(POSITION_KEY, JSON.stringify({
        x: Math.round(rect.left - hostRect.left),
        y: Math.round(rect.top - hostRect.top)
      }))
    } catch {
      // 存不了就算了：位置记不住不影响使用。
    }
  }

  return {
    el,
    isOpen: () => panel !== null,
    close
  }
}
