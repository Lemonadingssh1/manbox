/* 轻量多语言：静态文案走 data-i18n，动态文案走 t() */

const DICT = {
  zh: {
    'nav.library': '书架',
    'nav.sync': '云同步',
    'nav.settings': '设置',
    'nav.import': '导入 ZIP',
    'nav.count': '书架',
    'theme.dark': '深色模式',
    'theme.light': '浅色模式',
    'page.library': '书架',
    'page.sync': '云同步',
    'page.settings': '设置',
    'library.hero': '继续阅读',
    'library.all': '全部藏书',
    'library.import': '导入',
    'library.note': '把 ZIP 带进来，剩下的交给它',
    'library.search': '搜索书名、作者或标签',
    'sync.title': '云同步',
    'sync.sub': '桌面、平板、手机填入同一个同步码，书库与进度自动对齐',
    'sync.pair': '配对这台设备',
    'sync.pairHint': '同步码就是书库钥匙。它只在你自己运行的同步服务里生效，漫匣不经过任何第三方。',
    'sync.code': '同步码',
    'sync.codePlaceholder': '例如 MOKU-4127',
    'sync.gen': '随机生成',
    'sync.server': '同步服务地址',
    'sync.serverPlaceholder': 'http://192.168.1.10:8123',
    'sync.detect': '自动填写',
    'sync.serverHint': '留空 = 当前地址。同一 Wi-Fi 下直接填电脑的 IP；点「自动填写」会在电脑上找正在运行的同步服务。',
    'sync.pages': '同步漫画文件',
    'sync.pagesHint': '把整本图片一起带到新设备，登录即可读，占用服务器空间。',
    'sync.auto': '自动同步',
    'sync.autoHint': '打开应用、读完一话时在后台悄悄对齐。',
    'sync.status': '同步状态',
    'sync.statusHint': '服务端零依赖，node server.js 即可启动。',
    'sync.now': '立即同步',
    'settings.title': '设置',
    'settings.sub': '只作用于这台设备，随同步码一起带走的部分会单独标注',
    'settings.appearance': '外观',
    'settings.appearanceHint': '浅色、深色，或跟着系统走。',
    'settings.theme': '主题',
    'settings.themeHint': '书架、阅读器、面板一起变。',
    'settings.themeLight': '浅色',
    'settings.themeDark': '深色',
    'settings.themeSystem': '跟随系统',
    'settings.lang': '语言',
    'settings.langHint': '界面语言，改完立即生效。',
    'settings.reading': '阅读',
    'settings.readingHint': '翻页方向与画面适配，打开新书时默认生效。',
    'settings.mode': '默认翻页方式',
    'settings.modeHint': '左滑 / 右滑对应西文与日漫习惯。',
    'settings.fit': '默认适配',
    'settings.fitHint': '整页显示不裁切；适应宽度更适合条漫。',
    'settings.motion': '界面动效',
    'settings.motionHint': '翻页过渡与列表浮现。',
    'settings.translate': '译文',
    'settings.translateHint': '整页识别原文，再把中文气泡浮在原图上。识别在本机完成。',
    'settings.ocr': '原文语言',
    'settings.engine': '翻译引擎',
    'settings.core': '本地核心',
    'settings.coreHint': '桌面版内置的译制流水线：检测、识别、抹字、翻译、嵌字一次完成。不用另装任何软件。',
    'settings.data': '本机数据',
    'settings.dataHint': '漫画保存在 IndexedDB，不会上传，除非你自己开了同步。',
    'settings.export': '导出备份',
    'settings.clear': '清空本机数据',
    'settings.about': '关于漫匣',
  },
  en: {
    'nav.library': 'Library',
    'nav.sync': 'Sync',
    'nav.settings': 'Settings',
    'nav.import': 'Import ZIP',
    'nav.count': 'Library',
    'theme.dark': 'Dark mode',
    'theme.light': 'Light mode',
    'page.library': 'Library',
    'page.sync': 'Sync',
    'page.settings': 'Settings',
    'library.hero': 'Continue reading',
    'library.all': 'All books',
    'library.import': 'Import',
    'library.note': 'Bring a ZIP, it does the rest',
    'library.search': 'Search title, author, tag',
    'sync.title': 'Sync',
    'sync.sub': 'Same sync code on desktop, tablet and phone keeps library and progress aligned',
    'sync.pair': 'Pair this device',
    'sync.pairHint': 'The sync code is the key to your library. It only works on the sync server you run yourself.',
    'sync.code': 'Sync code',
    'sync.codePlaceholder': 'e.g. MOKU-4127',
    'sync.gen': 'Generate',
    'sync.server': 'Sync server URL',
    'sync.serverPlaceholder': 'http://192.168.1.10:8123',
    'sync.detect': 'Auto-detect',
    'sync.serverHint': 'Empty = current origin. On the same Wi-Fi, use the computer IP; Auto-detect finds the server on this computer.',
    'sync.pages': 'Sync comic files',
    'sync.pagesHint': 'Carry page images to the new device; takes server space.',
    'sync.auto': 'Auto sync',
    'sync.autoHint': 'Quietly align in the background when you open the app or finish a chapter.',
    'sync.status': 'Status',
    'sync.statusHint': 'Zero-dependency server: node server.js',
    'sync.now': 'Sync now',
    'settings.title': 'Settings',
    'settings.sub': 'Local to this device; anything carried by the sync code is labelled',
    'settings.appearance': 'Appearance',
    'settings.appearanceHint': 'Light, dark, or follow the system.',
    'settings.theme': 'Theme',
    'settings.themeHint': 'Library, reader and panels change together.',
    'settings.themeLight': 'Light',
    'settings.themeDark': 'Dark',
    'settings.themeSystem': 'System',
    'settings.lang': 'Language',
    'settings.langHint': 'Interface language, applied immediately.',
    'settings.reading': 'Reading',
    'settings.readingHint': 'Page direction and fit, used when a book opens.',
    'settings.mode': 'Default page flow',
    'settings.modeHint': 'Left-to-right for western books, right-to-left for manga.',
    'settings.fit': 'Default fit',
    'settings.fitHint': 'Whole page, or fit width for webtoons.',
    'settings.motion': 'Motion',
    'settings.motionHint': 'Page transitions and list animations.',
    'settings.translate': 'Translation',
    'settings.translateHint': 'OCR the page locally, then float translated bubbles over it.',
    'settings.ocr': 'Source language',
    'settings.engine': 'Translation engine',
    'settings.core': 'Local core',
    'settings.coreHint': 'The built-in desktop pipeline: detect, OCR, erase, translate and letter in one go.',
    'settings.data': 'Local data',
    'settings.dataHint': 'Comics live in IndexedDB and are never uploaded unless you enable sync.',
    'settings.export': 'Export index',
    'settings.clear': 'Clear local data',
    'settings.about': 'About Manbox',
  },
};

let current = 'zh';

export function currentLang() {
  return current;
}

export function setLang(lang) {
  current = DICT[lang] ? lang : 'zh';
  document.documentElement.lang = current === 'en' ? 'en' : 'zh-CN';
  applyI18n();
}

export function t(key, fallback = '') {
  const table = DICT[current] || DICT.zh;
  return table[key] || DICT.zh[key] || fallback || key;
}

/** 把带 data-i18n / data-i18n-title / data-i18n-ph 的节点就地翻译 */
export function applyI18n(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((node) => {
    const key = node.dataset.i18n;
    const text = t(key);
    if (text) node.textContent = text;
  });
  root.querySelectorAll('[data-i18n-title]').forEach((node) => {
    const text = t(node.dataset.i18nTitle);
    if (text) node.title = text;
  });
  root.querySelectorAll('[data-i18n-ph]').forEach((node) => {
    const text = t(node.dataset.i18nPh);
    if (text) node.setAttribute('placeholder', text);
  });
}
