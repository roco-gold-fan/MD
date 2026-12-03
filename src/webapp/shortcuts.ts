// 应用级快捷键注册表。
//
// 命令 → 默认组合键是单一事实来源；用户在设置页录的覆盖键存 localStorage，
// 匹配时「覆盖 ?? 默认」。组合键一律用 KeyboardEvent.code 存主键，
// 避免 Shift 按下时 event.key 变成符号（如 Shift+8 是 '*'）导致匹配落空。

export type ShortcutId =
  | 'save'
  | 'new'
  | 'closeTab'
  | 'find'
  | 'bold'
  | 'italic'
  | 'inlineCode'
  | 'strikethrough'
  | 'link'
  | 'bulletList'
  | 'orderedList'
  | 'togglePanel'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'

export interface KeyCombo {
  /** KeyboardEvent.code，如 KeyB / Digit8 / Backslash / Equal / Minus。 */
  code: string
  /** Ctrl 或 ⌘。 */
  mod: boolean
  shift: boolean
  alt: boolean
}

interface CommandDef {
  id: ShortcutId
  zh: string
  en: string
  def: KeyCombo
}

const STORAGE_KEY = 'colamd:shortcut-overrides'

/** 纯修饰键：单独按它们不算主键，录制时要跳过。 */
const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight',
  'MetaLeft', 'MetaRight',
  'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight',
  'CapsLock', 'NumLock'
])

export const SHORTCUT_COMMANDS: CommandDef[] = [
  { id: 'save',          zh: '保存',                 en: 'Save',                   def: { code: 'KeyS',      mod: true,  shift: false, alt: false } },
  { id: 'new',           zh: '新建文档',              en: 'New document',           def: { code: 'KeyN',      mod: true,  shift: false, alt: false } },
  { id: 'closeTab',      zh: '关闭标签',              en: 'Close tab',              def: { code: 'KeyW',      mod: true,  shift: false, alt: false } },
  { id: 'find',          zh: '查找',                  en: 'Find',                   def: { code: 'KeyF',      mod: true,  shift: false, alt: false } },
  { id: 'bold',          zh: '加粗',                  en: 'Bold',                   def: { code: 'KeyB',      mod: true,  shift: false, alt: false } },
  { id: 'italic',        zh: '斜体',                  en: 'Italic',                 def: { code: 'KeyI',      mod: true,  shift: false, alt: false } },
  { id: 'inlineCode',    zh: '行内代码',              en: 'Inline code',            def: { code: 'KeyE',      mod: true,  shift: false, alt: false } },
  { id: 'strikethrough', zh: '删除线',                en: 'Strikethrough',          def: { code: 'KeyX',      mod: true,  shift: true,  alt: false } },
  { id: 'link',          zh: '链接（网址取自剪贴板）', en: 'Link (URL from clipboard)', def: { code: 'KeyK',  mod: true,  shift: false, alt: false } },
  { id: 'bulletList',    zh: '无序列表',              en: 'Bullet list',            def: { code: 'Digit8',     mod: true,  shift: true,  alt: false } },
  { id: 'orderedList',   zh: '有序列表',              en: 'Ordered list',           def: { code: 'Digit7',     mod: true,  shift: true,  alt: false } },
  { id: 'togglePanel',   zh: '显示 / 隐藏文件列表',   en: 'Show / hide file list', def: { code: 'Backslash',  mod: true,  shift: false, alt: false } },
  { id: 'zoomIn',        zh: '字号放大',              en: 'Font size larger',       def: { code: 'Equal',     mod: true,  shift: false, alt: false } },
  { id: 'zoomOut',       zh: '字号缩小',              en: 'Font size smaller',      def: { code: 'Minus',     mod: true,  shift: false, alt: false } },
  { id: 'zoomReset',     zh: '恢复默认字号',          en: 'Reset font size',        def: { code: 'Digit0',    mod: true,  shift: false, alt: false } }
]

type OverrideMap = Partial<Record<ShortcutId, KeyCombo>>

// ─── 持久化 ──────────────────────────────────────────────────────────────────

function loadOverrides(): OverrideMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: OverrideMap = {}
    for (const cmd of SHORTCUT_COMMANDS) {
      const entry = (parsed as Record<string, unknown>)[cmd.id]
      if (entry && typeof entry === 'object' && typeof (entry as KeyCombo).code === 'string') {
        out[cmd.id] = entry as KeyCombo
      }
    }
    return out
  } catch {
    return {}
  }
}

function persist(map: OverrideMap): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 存不下就算了：退回默认键位。
  }
}

// ─── 读取绑定 ────────────────────────────────────────────────────────────────

export function getBinding(id: ShortcutId): KeyCombo {
  const def = SHORTCUT_COMMANDS.find((cmd) => cmd.id === id)
  if (!def) throw new Error(`未知快捷键命令：${id}`)
  return loadOverrides()[id] ?? def.def
}

export function isOverridden(id: ShortcutId): boolean {
  return loadOverrides()[id] !== undefined
}

export function hasOverride(): boolean {
  return Object.keys(loadOverrides()).length > 0
}

export function comboEquals(a: KeyCombo, b: KeyCombo): boolean {
  return a.code === b.code && a.mod === b.mod && a.shift === b.shift && a.alt === b.alt
}

// ─── 事件解析与匹配 ──────────────────────────────────────────────────────────

/** 录制期间不触发命令，避免边录边把别的命令点出来。 */
let recording: ShortcutId | null = null

export function setRecording(id: ShortcutId | null): void {
  recording = id
}

export function isRecording(): boolean {
  return recording !== null
}

/** 从键盘事件取组合键；纯修饰键返回 null（还在等主键）。 */
export function comboFromEvent(event: KeyboardEvent): KeyCombo | null {
  if (MODIFIER_CODES.has(event.code)) return null
  return {
    code: event.code,
    mod: event.metaKey || event.ctrlKey,
    shift: event.shiftKey,
    alt: event.altKey
  }
}

/** 按当前绑定匹配命令；录制中、非组合键都返回 null。 */
export function matchCommand(event: KeyboardEvent): ShortcutId | null {
  if (recording) return null
  const combo = comboFromEvent(event)
  if (!combo) return null
  for (const cmd of SHORTCUT_COMMANDS) {
    if (comboEquals(getBinding(cmd.id), combo)) return cmd.id
  }
  return null
}

// ─── 写入绑定 ───────────────────────────────────────────────────────────────

export type BindResult = { ok: true } | { ok: false; conflictWith: ShortcutId | null }

/**
 * 绑定覆盖键。若与别的命令现有绑定重复，返回冲突且不写入。
 * 绑回默认键位时直接删掉覆盖项。
 */
export function bindShortcut(id: ShortcutId, combo: KeyCombo): BindResult {
  for (const cmd of SHORTCUT_COMMANDS) {
    if (cmd.id !== id && comboEquals(getBinding(cmd.id), combo)) {
      return { ok: false, conflictWith: cmd.id }
    }
  }
  const overrides = loadOverrides()
  const def = SHORTCUT_COMMANDS.find((cmd) => cmd.id === id)?.def
  if (def && comboEquals(combo, def)) delete overrides[id]
  else overrides[id] = combo
  persist(overrides)
  return { ok: true }
}

export function resetShortcut(id: ShortcutId): void {
  const overrides = loadOverrides()
  delete overrides[id]
  persist(overrides)
}

export function resetAllShortcuts(): void {
  persist({})
}

// ─── 展示文案 ───────────────────────────────────────────────────────────────

function codeLabel(code: string): string {
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter) return letter[1]
  const digit = /^Digit([0-9])$/.exec(code)
  if (digit) return digit[1]
  switch (code) {
    case 'Equal': return '+'
    case 'Minus': return '−'
    case 'Backslash': return '\\'
    case 'Slash': return '/'
    case 'Comma': return ','
    case 'Period': return '.'
    case 'Semicolon': return ';'
    case 'Quote': return "'"
    case 'BracketLeft': return '['
    case 'BracketRight': return ']'
    case 'Backquote': return '`'
    case 'Space': return 'Space'
    default: return code
  }
}

/**
 * 组合键的展示顺序：mod 占位 → Alt → Shift → 主键。
 * 第一项 'mod' 由 UI 按 UA 替换成 ⌘ 或 Ctrl。
 */
export function comboLabels(combo: KeyCombo): string[] {
  const labels: string[] = []
  if (combo.mod) labels.push('mod')
  if (combo.alt) labels.push('Alt')
  if (combo.shift) labels.push('Shift')
  labels.push(codeLabel(combo.code))
  return labels
}
