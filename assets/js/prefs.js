/* 偏好设置读写 */
import { getKV, setKV } from './db.js';

const KEY = 'settings';

export const PREFS_DEFAULT = {
  theme: 'light',
  themeMode: 'system',
  lang: 'zh',
  mode: 'ltr',
  fit: 'contain',
  motion: true,
  accent: 'blue',
  font: 'builtin',
  readerFullscreen: false,
  readerClock: true,
  readerClockSeconds: true,
  // 无缝阅读：多卷漫画读到最后一页继续翻，自动进入下一话
  seamless: false,
  // 上色缓存版本：1.3.1 起先判断原页是否彩色，旧缓存一次性清掉
  colorCacheVersion: 0,
  // 书架排列与隐私
  sortBy: 'created',
  sortDir: 'desc',
  // 标签 / 作者筛选：Filter=包含（✓），Require=必须（+），Exclude=排除（-）
  tagFilter: [],
  tagRequire: [],
  tagExclude: [],
  authorFilter: [],
  authorRequire: [],
  authorExclude: [],
  // 模糊筛选：标题、系列名里出现筛选词也算命中
  filterFuzzy: true,
  privacyCover: false,
  privacyTitle: false,
  privacyTags: false,
  // 隐私空间：闲置遮罩与离开自动上锁
  privacyIdle: true,
  privacyIdleSec: 30,
  privacyIdleMode: 'blur',
  // 老板模式：全局伪装，设置入口在隐私空间
  bossEnabled: false,
  bossStyle: 'sheet',
  bossTapEnabled: true,
  bossTapCount: 4,
  bossHotkeyEnabled: true,
  bossHotkey: 'Control+Alt+KeyM',
  bossVolume: false,
  serialAsTitle: false,
  // 书名翻译：按界面语言翻译外文书名，结果缓存在本机
  translateTitles: false,
  // 启动时检查更新
  updateCheck: true,
  // 程序在前台时保持屏幕常亮（默认开启）
  keepAwake: true,
  ocrLang: 'jpn+eng',
  mtProvider: 'auto',
  trCover: true,
  // 轻量 OCR 的文字气泡默认显示，可随时在阅读器里关掉
  trText: true,
  // AI 上色：模型运行时下载并缓存在本机，权重不随安装包分发
  colorizeOn: false,
  colorLongSide: 384,
  // 开着上色时后台把本卷剩余页排队算完（切到别的应用也继续）
  colorAuto: true,
  aiBase: '',
  aiKey: '',
  aiModel: '',
  // 局域网同步：上次连上的电脑地址、上次用的网段
  lanHost: '',
  lanSubnet: '',
  lanPages: true,
  lanTr: true,
  lastSyncAt: 0,
  // 本地译制核心（桌面版内置，无需另装软件）
  coreTranslator: 'ai',
  coreLocalModel: 'koharu/index-translate-2b',
  coreTarget: 'zh-Hans',
  coreClearOnly: false,
};

let cache = null;

export async function loadPrefs() {
  cache = { ...PREFS_DEFAULT, ...(await getKV(KEY, {})) };
  return cache;
}

export function prefs() {
  return cache || PREFS_DEFAULT;
}

export async function savePrefs(patch) {
  cache = { ...prefs(), ...patch };
  await setKV(KEY, cache);
  return cache;
}
