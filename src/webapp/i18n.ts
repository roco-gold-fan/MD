// 网页版外壳的界面文案。
//
// 桌面版的文案住在主进程里（main/index.ts 的 labels 表），语言从菜单切；
// 网页版没有菜单栏，语言从顶栏那颗按钮切，于是静态文案（写在 index.html 里的
// 那些）得在这里按 data-i18n 标记替换。
//
// 动态文案不走这里：面板里的空列表提示、右键菜单项、toast 都是现算的，
// 问 isChinese() 就有答案，切完语言重画一次面板即可。

export type WebLang = 'zh' | 'en'

const STORAGE_KEY = 'colamd-web-lang'

/**
 * 静态文案。键就是页面上的 data-i18n 值。
 *
 * 产品名「明应开物」不翻：它是一个名字，不是词。
 */
const COPY: Record<WebLang, Record<string, string>> = {
  zh: {
    'auth.name': '昵称',
    'auth.email': '邮箱',
    'auth.password': '密码',
    'toolbar.filePanel': '显示 / 隐藏文件列表',
    'toolbar.find': '查找 (⌘F)',
    'toolbar.new': '新建',
    'toolbar.wordCount': '文档统计',
    'toolbar.zoomIn': '放大字号 (⌘+)',
    'toolbar.zoomOut': '缩小字号 (⌘-)',
    'toolbar.theme': '切换主题',
    'toolbar.language': '界面语言',
    'toolbar.logout': '退出登录',
    'rail.new': '新建',

    'rail.textSize': '字号',
    'rail.find': '查找',
    'rail.theme': '主题',
    'rail.language': '语言',
    'rail.logout': '退出',
    'panel.files': '知识库',
    'panel.addKb': '共享知识库',
    'panel.sharedTag': '共享',
    'panel.outline': '大纲',
    'panel.trash': '回收站',
    'panel.settings': '设置',
    'panel.search': '搜索知识库',
    'main.filesHint': '点一个块就打开它来写；右上角的小箭头是这一篇自己的大纲。',
    'main.trashHint': '点「恢复」放回「知识库」里；这里点「删除」就真删了，找不回来。',
    'main.settingsHint': '点一套主题就立刻换上；颜色只有这 12 套内置的。',
    'main.more': '其它',
    'main.back': '返回文件',
    'main.add': '添加',
    'main.restore': '恢复',
    'main.purge': '删除',
    'main.logoutTitle': '退出登录？',
    'main.logoutBody': '退出后要重新输入账号和密码才能继续编辑。',
    'main.logoutCancel': '取消',
    'main.logoutOk': '退出',
    'main.newTitle': '新建知识库',
    'main.newBody': '给它起个名字，之后随时可以改。',
    'main.newPlaceholder': '知识库名称',
    'main.newCancel': '取消',
    'main.newOk': '创建',
    'main.backKb': '知识库',
    'main.uploadLabel': '上传文件',
    'main.dropHint': '松开即可上传到知识库',
    'main.joinCodeLabel': '分享链接或分享码',
    'main.joinOk': '加入',
    'main.joinCodePlaceholder': '粘贴整条分享链接，或直接填分享码',
    'main.peopleAria': '查看成员和权限',
    'main.revokeShare': '撤销分享',
    'main.leaveThis': '退出这个库',
    'main.shareTitle': '分享知识库',
    'main.shareRoleLabel': '凭链接加入的人',
    'main.shareRoleGroup': '凭链接加入的权限',
    'main.shareRoleRead': '只读',
    'main.shareRoleWrite': '可编辑',
    'main.shareCopy': '复制',
    'main.shareClose': '关闭',
    'main.dialogClose': '关闭',
    'main.kbOr': '或',
    'main.joinBody': '别人发来的分享链接，粘在这里就能加入。',
    'main.shareMenu': '分享',
    'main.leaveKb': '移除',
    'main.openKb': '打开',
    'rail.account': '账号',
    'profile.edit': '修改昵称',
    'profile.save': '保存',
    'profile.cancel': '取消',
    'profile.placeholder': '输入昵称',
    'profile.saved': '昵称已更新',
    'profile.empty': '昵称不能为空',
    'toolbar.outlineCollapse': '收起大纲',
    'toolbar.outlineToggle': '显示 / 隐藏大纲',
    'conflict.title': '这份文档在别处被改过',
    'conflict.body': '两边的内容不一样。选一个留下来，另一个会存成副本，不会丢。',
    'conflict.keepMine': '保留我这边的',
    'conflict.takeTheirs': '用服务器上的',
    'conflict.close': '关闭',
    'shortcuts.title': '快捷键',
    'shortcuts.new': '新建文档',
    'shortcuts.save': '保存',
    'shortcuts.closeTab': '关闭标签',
    'shortcuts.find': '查找',
    'shortcuts.bold': '加粗',
    'shortcuts.italic': '斜体',
    'shortcuts.inlineCode': '行内代码',
    'shortcuts.strikethrough': '删除线',
    'shortcuts.link': '链接（网址取自剪贴板）',
    'shortcuts.bulletList': '无序列表',
    'shortcuts.orderedList': '有序列表',
    'shortcuts.togglePanel': '显示 / 隐藏文件列表',
    'shortcuts.fontSize': '字号放大 / 缩小 / 恢复默认'
  },
  en: {
    'auth.name': 'Name',
    'auth.email': 'Email',
    'auth.password': 'Password',
    'toolbar.filePanel': 'Show / Hide File List',
    'toolbar.find': 'Find (⌘F)',
    'toolbar.new': 'New',
    'toolbar.wordCount': 'Document stats',
    'toolbar.zoomIn': 'Larger text (⌘+)',
    'toolbar.zoomOut': 'Smaller text (⌘-)',
    'toolbar.theme': 'Switch theme',
    'toolbar.language': 'Language',
    'toolbar.logout': 'Sign out',
    'rail.new': 'New',

    'rail.textSize': 'Text size',
    'rail.find': 'Find',
    'rail.theme': 'Theme',
    'rail.language': 'Language',
    'rail.logout': 'Sign out',
    'panel.files': 'Knowledge',
    'panel.addKb': 'Shared libraries',
    'panel.sharedTag': 'Shared',
    'panel.outline': 'Outline',
    'panel.trash': 'Trash',
    'panel.settings': 'Settings',
    'panel.search': 'Search knowledge bases',
    'main.filesHint': 'Click a card to open and edit it; the arrow at the top right is its own outline.',
    'main.trashHint': 'Click Restore to put it back in Knowledge bases; Delete permanently cannot be undone.',
    'main.settingsHint': 'Pick a theme and it applies right away. Only the 12 built-in themes are offered.',
    'main.more': 'Other',
    'main.back': 'Back to files',
    'main.add': 'Add',
    'main.restore': 'Restore',
    'main.purge': 'Delete',
    'main.logoutTitle': 'Sign out?',
    'main.logoutBody': 'You will need to sign in again before editing.',
    'main.logoutCancel': 'Cancel',
    'main.logoutOk': 'Sign out',
    'main.newTitle': 'New knowledge base',
    'main.newBody': 'Give it a name; you can rename it later.',
    'main.newPlaceholder': 'Knowledge base name',
    'main.newCancel': 'Cancel',
    'main.newOk': 'Create',
    'main.backKb': 'Knowledge',
    'main.uploadLabel': 'Upload files',
    'main.dropHint': 'Drop to upload to the library',
    'main.joinCodeLabel': 'Share link or code',
    'main.joinOk': 'Join',
    'main.joinCodePlaceholder': 'Paste the whole share link, or just the code',
    'main.peopleAria': 'Members and permissions',
    'main.revokeShare': 'Revoke',
    'main.leaveThis': 'Leave this library',
    'main.shareTitle': 'Share knowledge base',
    'main.shareRoleLabel': 'People joining with this link',
    'main.shareRoleGroup': 'Permission for this link',
    'main.shareRoleRead': 'Read only',
    'main.shareRoleWrite': 'Can edit',
    'main.shareCopy': 'Copy',
    'main.shareClose': 'Close',
    'main.dialogClose': 'Close',
    'main.kbOr': 'or',
    'main.joinBody': 'Paste a share link someone sent you to join their library.',
    'main.shareMenu': 'Share',
    'main.leaveKb': 'Remove',
    'main.openKb': 'Open',
    'rail.account': 'Account',
    'profile.edit': 'Edit nickname',
    'profile.save': 'Save',
    'profile.cancel': 'Cancel',
    'profile.placeholder': 'Enter nickname',
    'profile.saved': 'Nickname updated',
    'profile.empty': 'Nickname cannot be empty',
    'toolbar.outlineCollapse': 'Collapse outline',
    'toolbar.outlineToggle': 'Show / Hide outline',
    'conflict.title': 'This document was changed elsewhere',
    'conflict.body': 'The two versions differ. Keep one; the other is saved as a copy, so nothing is lost.',
    'conflict.keepMine': 'Keep mine',
    'conflict.takeTheirs': 'Use the server version',
    'conflict.close': 'Close',
    'shortcuts.title': 'Shortcuts',
    'shortcuts.new': 'New document',
    'shortcuts.save': 'Save',
    'shortcuts.closeTab': 'Close tab',
    'shortcuts.find': 'Find',
    'shortcuts.bold': 'Bold',
    'shortcuts.italic': 'Italic',
    'shortcuts.inlineCode': 'Inline code',
    'shortcuts.strikethrough': 'Strikethrough',
    'shortcuts.link': 'Link (URL from clipboard)',
    'shortcuts.bulletList': 'Bullet list',
    'shortcuts.orderedList': 'Ordered list',
    'shortcuts.togglePanel': 'Show / hide file list',
    'shortcuts.fontSize': 'Font size larger / smaller / reset'
  }
}

/**
 * 当前该用哪种语言。
 *
 * 用户选过的按用户说的来（记在本地，下次打开还在），
 * 没选过的按浏览器语言定：中文系统的用户看到中文界面，
 * 英文系统的用户看到英文界面，不问一句就猜错方向。
 */
export function detectLang(): WebLang {
  const saved = localStorage.getItem(STORAGE_KEY)
  if (saved === 'zh' || saved === 'en') return saved
  return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** 记住用户的选择。 */
export function saveLang(lang: WebLang): void {
  localStorage.setItem(STORAGE_KEY, lang)
}

/**
 * 把静态文案换成当前语言。
 *
 * 三种标记各管各的：data-i18n 换文字，data-i18n-placeholder 换输入框的占位符，
 * data-i18n-aria-label 换读屏软件念的那句话。
 */
export function applyStaticCopy(lang: WebLang): void {
  const dict = COPY[lang]
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n]'))) {
    const text = dict[el.dataset.i18n!]
    if (text) el.textContent = text
  }
  for (const el of Array.from(document.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]'))) {
    const text = dict[el.dataset.i18nPlaceholder!]
    if (text) el.placeholder = text
  }
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n-aria-label]'))) {
    const text = dict[el.dataset.i18nAriaLabel!]
    if (text) el.setAttribute('aria-label', text)
  }
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
}
