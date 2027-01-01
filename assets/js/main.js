/* 应用入口：导航、主题、设置、PWA、原生窗口桥 */
import { $, $$, toast, setSelector, confirmDialog, enhanceSelects, busyStart, busyProgress, busyEnd, fmtBytes } from './ui.js';
import { loadPrefs, prefs, savePrefs, PREFS_DEFAULT } from './prefs.js';
import { initLibrary, refresh, isDetailOpen, closeDetail, applyReadingProgress, refreshTitles, setLibrarySpace, refreshSettingsData, invalidateLibraryCache } from './library.js';
import { initReader, isReaderOpen, closeReader } from './reader.js';
import { clearAll, clearColorPages } from './db.js';
import { detectCore, coreAvailable } from './core.js';
import { modelStatus, ensureModel, modelSizeLabel } from './colorize.js';
import { setLang, ensureLang, t, tf } from './i18n.js';
import {
  bindPrivacyPass, ensurePrivacyPassword, initPrivacySession, initPrivacyIdle,
  refreshPrivacyIdle, setSpace as setPrivacySpace, getSpace,
  changePrivacyPassword, verifyPrivacyPassword,
} from './privacy.js';
import { initBoss, refreshBoss, hotkeyFromEvent, hotkeyLabel } from './boss.js';
import { loadSecretState, bindSecretTap, secretUnlocked } from './secret.js';
import { bindSearchHistory } from './searchhistory.js';
import { initKeepAwake, setKeepAwake } from './keepawake.js';

const PAGE_NAMES = () => ({ library: t('page.library'), sync: t('page.sync'), backup: t('page.backup'), settings: t('page.settings'), comic: 'Comic', pixiv: 'Pixiv', booru: 'Booru', kumo: 'Kumo' });
const APP_VERSION = '1.7.4';
let currentView = 'library';
let libraryScroll = 0;
let settingsOrder = null;
let settingsResizeTimer = 0;

/* 非首屏模块按需加载：同步、备份、更新、教程和三个隐藏入口都不该拖慢启动 */
const idle = (fn) => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => fn(), { timeout: 1500 });
  else setTimeout(fn, 600);
};

const SECRET_CSS = ['./assets/css/comic.css', './assets/css/pixiv.css', './assets/css/booru.css', './assets/css/kumo.css'];
function loadSecretCss() {
  return Promise.all(SECRET_CSS.map((href) => new Promise((resolve) => {
    if (document.querySelector(`link[rel="stylesheet"][href="${href}"]`)) { resolve(); return; }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener('error', () => resolve(), { once: true });
    document.head.appendChild(link);
  })));
}

/* 三个隐藏入口各管各的：任何一个初始化慢或失败，都不能拖着另外两个空白。
   解锁后才加载一次，样式先到位再渲染，切过去不会闪一下没样式的界面 */
let secretViews = null;
let secretViewsReady = false;
function ensureSecretViews() {
  if (!secretViews) {
    secretViews = loadSecretCss()
      .then(() => Promise.allSettled([
        import('./comicapi.js').then((m) => m.initComicView()),
        import('./pixiv.js').then((m) => m.initPixivView()),
        import('./booru.js').then((m) => m.initBooruView()),
        import('./secretsync.js').then((m) => m.initSecretSync()),
        import('./kumo.js').then((m) => m.initKumoView()),
      ]))
      .then((rs) => {
        rs.forEach((r, i) => {
          if (r.status === 'rejected') console.warn('[secret-view] 初始化失败 ' + i + '：', r.reason);
        });
        secretViewsReady = true;
      });
  }
  return secretViews;
}

/* 隐私模式：模糊封面 / 标题 / 隐藏标签 */
function applyPrivacy() {
  document.body.classList.toggle('privacy-cover', !!prefs().privacyCover);
  document.body.classList.toggle('privacy-title', !!prefs().privacyTitle);
  document.body.classList.toggle('privacy-tags', !!prefs().privacyTags);
}

function systemTheme() {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function resolveTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemTheme();
}

function applyPersonal() {
  const p = prefs();
  const accent = p.accent || 'blue';
  const font = p.font || 'builtin';
  document.documentElement.dataset.accent = accent;
  document.documentElement.dataset.font = font;
  const row = document.getElementById('accent-row');
  if (row) row.querySelectorAll('[data-accent]').forEach((b) => b.classList.toggle('is-on', b.dataset.accent === accent));
  const sel = document.getElementById('font-select');
  if (sel && sel.value !== font) sel.value = font;
}

function bindPersonal() {
  const row = document.getElementById('accent-row');
  if (row && !row.dataset.bound) {
    row.dataset.bound = '1';
    row.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-accent]');
      if (!b) return;
      await savePrefs({ accent: b.dataset.accent });
      applyPersonal();
    });
  }
  const sel = document.getElementById('font-select');
  if (sel && !sel.dataset.bound) {
    sel.dataset.bound = '1';
    sel.addEventListener('change', async () => {
      await savePrefs({ font: sel.value });
      applyPersonal();
    });
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.body.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#1b1b1b' : '#f3f3f3');
}

/* 主题切换用 View Transition 整体叠化，避免几十个元素同时做颜色过渡 */
let themeTransitionId = 0;
function commitTheme(next) {
  if (next === document.documentElement.dataset.theme) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!document.startViewTransition || reduce) {
    applyTheme(next);
    return;
  }
  const root = document.documentElement;
  const id = ++themeTransitionId;
  root.classList.add('is-theme-switching');
  try {
    const vt = document.startViewTransition(() => applyTheme(next));
    Promise.resolve(vt.finished).catch(() => {}).finally(() => {
      if (id === themeTransitionId) root.classList.remove('is-theme-switching');
    });
  } catch (e) {
    root.classList.remove('is-theme-switching');
    applyTheme(next);
  }
}

function applyMotion(on) {
  document.body.dataset.motion = on ? 'on' : 'off';
}

/* 设置卡片按实际高度分两栏，右栏不会在底部空出一大块 */
function layoutSettingsCards() {
  const wrap = $('#settings-cards');
  if (!wrap) return;
  if (!settingsOrder) settingsOrder = [...wrap.querySelectorAll(':scope > .card')];
  const cards = settingsOrder.filter((card) => wrap.contains(card) || !card.isConnected);
  // 隐私空间里只剩四张卡，两栏会一边高一边空；直接用一栏排到底
  if (document.body.classList.contains('privacy-space')) {
    settingsOrder.forEach((card) => wrap.appendChild(card));
    wrap.querySelectorAll(':scope > .cards-col').forEach((col) => col.remove());
    wrap.classList.remove('is-split');
    wrap.style.columns = '1';
    return;
  }
  wrap.style.columns = '';
  if (window.innerWidth <= 820) {
    if (!wrap.classList.contains('is-split')) return;
    cards.forEach((card) => wrap.appendChild(card));
    wrap.querySelectorAll(':scope > .cards-col').forEach((col) => col.remove());
    wrap.classList.remove('is-split');
    return;
  }
  // 先量高度再拆栏目：卡片离开 DOM 后 offsetHeight 会变成 0
  const visible = cards.filter((card) => !card.hidden);
  const hidden = cards.filter((card) => card.hidden);
  const heights = visible.map((card) => card.offsetHeight);
  const total = heights.reduce((sum, h) => sum + h, 0);
  wrap.querySelectorAll(':scope > .cards-col').forEach((col) => col.remove());
  const cols = [document.createElement('div'), document.createElement('div')];
  cols.forEach((col) => {
    col.className = 'cards-col';
    wrap.appendChild(col);
  });
  const gap = 16;
  let bestMask = -1;
  let bestDiff = Infinity;
  const n = visible.length;
  if (n && n <= 16) {
    const full = (1 << n) - 1;
    for (let mask = 1; mask < full; mask++) {
      // 第一张留在左栏，第二张留在右栏，顶上两栏的起始卡片保持自然
      if (!(mask & 1)) continue;
      if (n > 1 && (mask & 2)) continue;
      let sum = 0;
      let count = 0;
      for (let i = 0; i < n; i++) {
        if (mask & (1 << i)) { sum += heights[i]; count++; }
      }
      const leftH = sum + gap * Math.max(0, count - 1);
      const rightH = total - sum + gap * Math.max(0, n - count - 1);
      const diff = Math.abs(leftH - rightH);
      if (diff < bestDiff) { bestDiff = diff; bestMask = mask; }
    }
  }
  if (bestMask < 0) {
    visible.forEach((card) => {
      const target = cols[0].offsetHeight <= cols[1].offsetHeight ? cols[0] : cols[1];
      target.appendChild(card);
    });
  } else {
    const left = [];
    const right = [];
    visible.forEach((card, i) => { ((bestMask >> i) & 1 ? left : right).push(card); });
    const rank = (card) => settingsOrder.indexOf(card);
    left.sort((a, b) => rank(a) - rank(b));
    right.sort((a, b) => rank(a) - rank(b));
    left.forEach((card) => cols[0].appendChild(card));
    right.forEach((card) => cols[1].appendChild(card));
  }
  hidden.forEach((card) => {
    const target = cols[0].offsetHeight <= cols[1].offsetHeight ? cols[0] : cols[1];
    target.appendChild(card);
  });
  wrap.classList.add('is-split');
}

function nav(view) {
  const content = $('.content');
  const isSecret = view === 'comic' || view === 'pixiv' || view === 'booru' || view === 'kumo';
  if (isSecret && (!secretUnlocked() || !document.body.classList.contains('privacy-space'))) view = 'library';
  // 离开书架时记住位置，回来还停在原处
  if (currentView === 'library' && view !== 'library' && content) libraryScroll = content.scrollTop;
  currentView = view;
  $$('.view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${view}`));
  $$('[data-nav]').forEach((b) => b.classList.toggle('is-active', b.dataset.nav === view));
  $('#tb-page').textContent = PAGE_NAMES()[view] || '';
  if (content) {
    // 内容区默认 scroll-behavior: smooth，直接改 scrollTop 会从顶部慢慢滑过去；
    // 切页时先关掉平滑，落位后再交还给 CSS
    const behavior = content.style.scrollBehavior;
    content.style.scrollBehavior = 'auto';
    content.scrollTop = view === 'library' ? libraryScroll : 0;
    content.style.scrollBehavior = behavior;
  }
  if (view === 'settings') {
    layoutSettingsCards();
    refreshSettingsData();
  }
  window.dispatchEvent(new CustomEvent('manbox:view', { detail: { view } }));
  if (isSecret && view !== 'library' && !secretViewsReady) {
    // 入口模块第一次加载要等一会儿：加载完补发一次切页事件，页面自己接着渲染
    ensureSecretViews().then(() => {
      if (currentView === view) window.dispatchEvent(new CustomEvent('manbox:view', { detail: { view } }));
    });
  }
}

function bindNav() {
  $$('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => nav(btn.dataset.nav));
  });
  window.addEventListener('manbox:nav', (e) => nav(e.detail.view));
  window.addEventListener('resize', () => {
    clearTimeout(settingsResizeTimer);
    settingsResizeTimer = setTimeout(() => {
      if (currentView === 'settings') layoutSettingsCards();
    }, 140);
  });
  window.addEventListener('manbox:lang', () => {
    if (currentView === 'settings') requestAnimationFrame(layoutSettingsCards);
  });
}

function bindTheme() {
  $('#theme-toggle').addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    commitTheme(next);
    await savePrefs({ theme: next, themeMode: next });
    const sel = $('#pref-theme');
    if (sel) setSelector(sel, next);
  });
}

function applyPrivacySpaceUI() {
  const card = $('#private-settings');
  if (card) card.hidden = getSpace() !== 'private';
  if (currentView === 'settings') requestAnimationFrame(layoutSettingsCards);
}

async function enterPrivacySpace() {
  if (getSpace() === 'private') return;
  const ok = await ensurePrivacyPassword(t('private.enterPrompt'));
  if (!ok) return;
  if (isReaderOpen()) closeReader();
  if (isDetailOpen()) closeDetail();
  setPrivacySpace('private');
  setLibrarySpace('private');
  await refresh({ useCache: true });
  nav('library');
  applyPrivacySpaceUI();
  refreshPrivacyIdle();
}

async function exitPrivacySpace(auto = false) {
  if (getSpace() !== 'private') return;
  if (isReaderOpen()) closeReader();
  if (isDetailOpen()) closeDetail();
  setPrivacySpace('main');
  setLibrarySpace('main');
  await refresh({ useCache: true });
  nav('library');
  applyPrivacySpaceUI();
  refreshPrivacyIdle();
  if (auto) toast(t('private.locked'), 4200);
}

let hotkeyPending = '';
let hotkeyRecording = false;

function setHotkeyDialog(open) {
  const dlg = $('#hotkey-dlg');
  const scrim = $('#hotkey-scrim');
  if (!dlg || !scrim) return;
  if (open) {
    hotkeyPending = '';
    hotkeyRecording = false;
    document.body.classList.remove('is-hotkey-recording');
    const preview = $('#hotkey-preview');
    if (preview) {
      preview.textContent = hotkeyLabel(prefs().bossHotkey || 'Control+Alt+KeyM');
      preview.classList.remove('is-recording');
    }
    const ok = $('#hotkey-ok');
    if (ok) ok.disabled = true;
    const hint = $('#hotkey-hint');
    if (hint) hint.textContent = '';
    scrim.hidden = false;
    dlg.hidden = false;
    document.body.classList.add('is-dialog');
    requestAnimationFrame(() => {
      scrim.classList.add('is-open');
      dlg.classList.add('is-open');
      // 点开「更改快捷键」就直接进入录制，不用再点一次「开始录制」
      startHotkeyRecord();
    });
  } else {
    hotkeyRecording = false;
    document.body.classList.remove('is-hotkey-recording');
    scrim.classList.remove('is-open');
    dlg.classList.remove('is-open');
    dlg.hidden = true;
    scrim.hidden = true;
    document.body.classList.remove('is-dialog');
  }
}

function startHotkeyRecord() {
  hotkeyPending = '';
  hotkeyRecording = true;
  document.body.classList.add('is-hotkey-recording');
  const preview = $('#hotkey-preview');
  if (preview) {
    preview.textContent = t('private.hotkeyRecording');
    preview.classList.add('is-recording');
  }
  const ok = $('#hotkey-ok');
  if (ok) ok.disabled = true;
  const hint = $('#hotkey-hint');
  if (hint) hint.textContent = '';
}

async function confirmHotkey() {
  if (!hotkeyPending) {
    const hint = $('#hotkey-hint');
    if (hint) hint.textContent = t('private.hotkeyEmpty');
    return;
  }
  await savePrefs({ bossHotkey: hotkeyPending });
  const btn = $('#pref-boss-hotkey');
  if (btn) btn.textContent = hotkeyLabel(hotkeyPending);
  setHotkeyDialog(false);
  toast(t('private.hotkeySaved'), 2200);
}

function bindHotkeyDialog() {
  $('#pref-boss-hotkey')?.addEventListener('click', () => setHotkeyDialog(true));
  $('#hotkey-cancel')?.addEventListener('click', () => setHotkeyDialog(false));
  $('#hotkey-scrim')?.addEventListener('click', () => setHotkeyDialog(false));
  $('#hotkey-record')?.addEventListener('click', startHotkeyRecord);
  $('#hotkey-ok')?.addEventListener('click', confirmHotkey);
  document.addEventListener('keydown', (e) => {
    const dlg = $('#hotkey-dlg');
    if (!dlg || dlg.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setHotkeyDialog(false);
      return;
    }
    if (!hotkeyRecording) return;
    e.preventDefault();
    e.stopPropagation();
    const combo = hotkeyFromEvent(e);
    if (!combo) return;
    hotkeyPending = combo;
    hotkeyRecording = false;
    const preview = $('#hotkey-preview');
    if (preview) {
      preview.textContent = hotkeyLabel(combo);
      preview.classList.remove('is-recording');
    }
    const ok = $('#hotkey-ok');
    if (ok) ok.disabled = false;
    const hint = $('#hotkey-hint');
    if (hint) hint.textContent = '';
  }, true);
}

function bindPrivacySettings() {
  $('#privacy-entry')?.addEventListener('click', enterPrivacySpace);
  // 备份勾选隐私内容时立刻验证密码，取消就自动收回勾选
  const backupPrivate = $('#backup-with-private');
  const mboxPrivate = $('#mbox-opt-private');
  backupPrivate?.addEventListener('change', async () => {
    if (backupPrivate.checked) {
      const ok = await verifyPrivacyPassword(t('backup.privateVerify'));
      if (!ok) backupPrivate.checked = false;
    }
    if (mboxPrivate) mboxPrivate.checked = backupPrivate.checked;
  });
  mboxPrivate?.addEventListener('change', async () => {
    if (mboxPrivate.checked) {
      const ok = await verifyPrivacyPassword(t('backup.privateVerify'));
      if (!ok) mboxPrivate.checked = false;
    }
    if (backupPrivate) backupPrivate.checked = mboxPrivate.checked;
  });
  $('#privacy-exit-top')?.addEventListener('click', () => exitPrivacySpace(false));
  $('#privacy-change-pass')?.addEventListener('click', changePrivacyPassword);

  const boss = $('#pref-boss');
  if (boss) {
    boss.checked = !!prefs().bossEnabled;
    boss.addEventListener('change', () => savePrefs({ bossEnabled: boss.checked }));
  }
  const bossStyle = $('#pref-boss-style');
  if (bossStyle) {
    bossStyle.value = prefs().bossStyle || 'notepad';
    bossStyle.addEventListener('change', async () => {
      await savePrefs({ bossStyle: bossStyle.value });
      refreshBoss();
    });
  }
  const tapOn = $('#pref-boss-tap-on');
  if (tapOn) {
    tapOn.checked = prefs().bossTapEnabled !== false;
    tapOn.addEventListener('change', () => savePrefs({ bossTapEnabled: tapOn.checked }));
  }
  const bossTaps = $('#pref-boss-taps');
  if (bossTaps) {
    bossTaps.value = String(prefs().bossTapCount || 4);
    bossTaps.addEventListener('change', () => {
      const n = Math.max(3, Math.min(10, Number(bossTaps.value) || 4));
      bossTaps.value = String(n);
      savePrefs({ bossTapCount: n });
    });
  }
  const hotkeyOn = $('#pref-boss-hotkey-on');
  if (hotkeyOn) {
    hotkeyOn.checked = prefs().bossHotkeyEnabled !== false;
    hotkeyOn.addEventListener('change', () => savePrefs({ bossHotkeyEnabled: hotkeyOn.checked }));
  }
  const bossVolume = $('#pref-boss-volume');
  if (bossVolume) {
    bossVolume.checked = !!prefs().bossVolume;
    bossVolume.addEventListener('change', () => savePrefs({ bossVolume: bossVolume.checked }));
  }
  // 音量键只在手机 / 平板上出现，桌面版不展示这个选项
  const native = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const volumeRow = $('#pref-boss-volume-row');
  if (volumeRow) volumeRow.hidden = !native;
  const hotkey = $('#pref-boss-hotkey');
  if (hotkey) hotkey.textContent = hotkeyLabel(prefs().bossHotkey || 'Control+Alt+KeyM');
  const idle = $('#pref-privacy-idle');
  if (idle) {
    idle.checked = prefs().privacyIdle !== false;
    idle.addEventListener('change', async () => {
      await savePrefs({ privacyIdle: idle.checked });
      refreshPrivacyIdle();
    });
  }
  const idleSec = $('#pref-privacy-idle-sec');
  if (idleSec) {
    idleSec.value = String(prefs().privacyIdleSec || 30);
    idleSec.addEventListener('change', async () => {
      const sec = Math.max(5, Math.min(600, Number(idleSec.value) || 30));
      idleSec.value = String(sec);
      await savePrefs({ privacyIdleSec: sec });
      refreshPrivacyIdle();
    });
  }
  const idleMode = $('#pref-privacy-idle-mode');
  if (idleMode) {
    setSelector(idleMode, prefs().privacyIdleMode || 'blur');
    idleMode.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-idle-mode]');
      if (!btn) return;
      setSelector(idleMode, btn.dataset.idleMode);
      await savePrefs({ privacyIdleMode: btn.dataset.idleMode });
      refreshPrivacyIdle();
    });
  }
  applyPrivacySpaceUI();
}

function bindSettings() {
  const themeSel = $('#pref-theme');
  if (themeSel) {
    setSelector(themeSel, prefs().themeMode || 'system');
    themeSel.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-value]');
      if (!btn) return;
      const mode = btn.dataset.value;
      setSelector(themeSel, mode);
      const theme = resolveTheme(mode);
      commitTheme(theme);
      await savePrefs({ themeMode: mode, theme });
    });
  }

  const langSel = $('#pref-lang');
  if (langSel) {
    setSelector(langSel, prefs().lang || 'zh');
    langSel.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-value]');
      if (!btn) return;
      setSelector(langSel, btn.dataset.value);
      await savePrefs({ lang: btn.dataset.value });
      setLang(btn.dataset.value);
      $('#tb-page').textContent = PAGE_NAMES()[currentView] || '';
      window.dispatchEvent(new CustomEvent('manbox:lang'));
    });
  }

  const translateTitles = $('#pref-translate-titles');
  if (translateTitles) {
    translateTitles.checked = !!prefs().translateTitles;
    translateTitles.addEventListener('change', async () => {
      await savePrefs({ translateTitles: translateTitles.checked });
      const state = $('#title-tr-state');
      if (state && !translateTitles.checked) state.hidden = true;
      refreshTitles();
    });
  }

  const updateCheck = $('#pref-update-check');
  if (updateCheck) {
    updateCheck.checked = prefs().updateCheck !== false;
    updateCheck.addEventListener('change', () => savePrefs({ updateCheck: updateCheck.checked }));
  }

  const keepAwakeBox = $('#pref-keep-awake');
  if (keepAwakeBox) {
    keepAwakeBox.checked = prefs().keepAwake !== false;
    keepAwakeBox.addEventListener('change', async () => {
      await savePrefs({ keepAwake: keepAwakeBox.checked });
      setKeepAwake(keepAwakeBox.checked);
    });
  }

  setSelector($('#pref-mode'), prefs().mode || 'ltr');
  setSelector($('#pref-fit'), prefs().fit || 'contain');

  $('#pref-mode').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    setSelector($('#pref-mode'), btn.dataset.mode);
    await savePrefs({ mode: btn.dataset.mode });
  });
  $('#pref-fit').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-fit]');
    if (!btn) return;
    setSelector($('#pref-fit'), btn.dataset.fit);
    await savePrefs({ fit: btn.dataset.fit });
  });

  const motion = $('#pref-motion');
  motion.checked = prefs().motion !== false;
  motion.addEventListener('change', async () => {
    applyMotion(motion.checked);
    await savePrefs({ motion: motion.checked });
  });

  // 阅读界面：全屏、时钟、秒
  const readerFullscreen = $('#pref-reader-fullscreen');
  if (readerFullscreen) {
    readerFullscreen.checked = !!prefs().readerFullscreen;
    readerFullscreen.addEventListener('change', () => savePrefs({ readerFullscreen: readerFullscreen.checked }));
  }
  const readerClock = $('#pref-reader-clock');
  const clockSeconds = $('#pref-reader-clock-seconds');
  const syncClockSeconds = () => {
    if (!clockSeconds) return;
    clockSeconds.disabled = !(readerClock && readerClock.checked);
  };
  if (readerClock) {
    readerClock.checked = prefs().readerClock !== false;
    readerClock.addEventListener('change', () => {
      savePrefs({ readerClock: readerClock.checked });
      syncClockSeconds();
    });
  }
  if (clockSeconds) {
    clockSeconds.checked = prefs().readerClockSeconds !== false;
    clockSeconds.addEventListener('change', () => savePrefs({ readerClockSeconds: clockSeconds.checked }));
  }
  syncClockSeconds();

  const seamless = $('#pref-seamless');
  if (seamless) {
    seamless.checked = !!prefs().seamless;
    seamless.addEventListener('change', () => savePrefs({ seamless: seamless.checked }));
  }

  // 隐私：模糊封面 / 模糊书名 / 书名换序号
  const privacyCover = $('#pref-privacy-cover');
  if (privacyCover) {
    privacyCover.checked = !!prefs().privacyCover;
    privacyCover.addEventListener('change', () => {
      savePrefs({ privacyCover: privacyCover.checked });
      applyPrivacy();
    });
  }
  const privacyTitle = $('#pref-privacy-title');
  if (privacyTitle) {
    privacyTitle.checked = !!prefs().privacyTitle;
    privacyTitle.addEventListener('change', () => {
      savePrefs({ privacyTitle: privacyTitle.checked });
      applyPrivacy();
    });
  }
  const serialTitle = $('#pref-serial-title');
  if (serialTitle) {
    serialTitle.checked = !!prefs().serialAsTitle;
    serialTitle.addEventListener('change', async () => {
      await savePrefs({ serialAsTitle: serialTitle.checked });
      await refresh();
    });
  }
  const privacyTags = $('#pref-privacy-tags');
  if (privacyTags) {
    privacyTags.checked = !!prefs().privacyTags;
    privacyTags.addEventListener('change', async () => {
      await savePrefs({ privacyTags: privacyTags.checked });
      applyPrivacy();
      await refresh();
    });
  }

  const ocr = $('#ocr-lang');
  ocr.value = prefs().ocrLang || 'jpn+eng';
  ocr.addEventListener('change', () => savePrefs({ ocrLang: ocr.value }));

  const provider = $('#mt-provider');
  provider.value = prefs().mtProvider || 'auto';
  const toggleAi = () => { $('#ai-fields').hidden = provider.value !== 'ai'; };
  toggleAi();
  provider.addEventListener('change', () => {
    savePrefs({ mtProvider: provider.value });
    toggleAi();
  });

  const aiBase = $('#ai-base');
  aiBase.value = prefs().aiBase || '';
  aiBase.addEventListener('change', () => savePrefs({ aiBase: aiBase.value.trim() }));

  const aiKey = $('#ai-key');
  aiKey.value = prefs().aiKey || '';
  aiKey.addEventListener('change', () => savePrefs({ aiKey: aiKey.value.trim() }));

  const aiModel = $('#ai-model');
  aiModel.value = prefs().aiModel || '';
  aiModel.addEventListener('change', () => savePrefs({ aiModel: aiModel.value.trim() }));

  const trCover = $('#pref-tr-cover');
  if (trCover) {
    trCover.checked = prefs().trCover !== false;
    trCover.addEventListener('change', () => savePrefs({ trCover: trCover.checked }));
  }

  bindCore();
  bindColorize();
  bindStorage();
  // 横竖屏切换时关掉重特效，窗口尺寸动画更顺
  window.manbox?.onWindowAnimating?.((on) => {
    document.body.classList.toggle('is-win-animating', !!on);
  });
  // 本地核心（Koharu 流水线）只有桌面版有，其它端连这张设置卡都不该出现
  const coreCard = $('#core-card');
  if (coreCard && !coreAvailable()) coreCard.hidden = true;

  // 设置页里的原生 select 全部换成自绘下拉，手机上不再弹出系统白色列表
  enhanceSelects();
}

/* 漫画存储目录：只在桌面版出现 */
function bindStorage() {
  const card = $('#storage-card');
  if (!card) return;
  const api = window.manbox && window.manbox.storage;
  if (!api) { card.hidden = true; return; }
  card.hidden = false;
  const input = $('#storage-input');
  const paint = async () => {
    try {
      const info = await api.info();
      if (input && document.activeElement !== input) input.value = info.dir || '';
      if (info.lastError) toast(info.lastError, 5200);
    } catch (e) { /* 旧版本桌面端没有这个接口 */ }
  };
  paint();
  $('#storage-open')?.addEventListener('click', () => api.open());

  // 路径既可以手输，也可以点「选择目录」挑一个再迁移
  const migrateTo = async (dir) => {
    const target = String(dir || '').trim();
    if (!target) {
      toast(t('settings.storageEmpty'), 3600);
      if (input) input.focus();
      return;
    }
    const ok = await confirmDialog({
      title: t('settings.storage'),
      message: tf('settings.storageConfirm', { dir: target }),
      confirmText: t('settings.storageApply'),
    });
    if (!ok) return;
    const res = await api.migrate(target);
    if (!res || !res.ok) {
      toast((res && res.error) || t('settings.storageFail'), 5200);
      return;
    }
    toast(t('settings.storageMoving'), 8000);
  };

  $('#storage-apply')?.addEventListener('click', () => migrateTo(input && input.value));
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      migrateTo(input.value);
    }
  });
  $('#storage-choose')?.addEventListener('click', async () => {
    const dir = await api.choose();
    if (!dir) return;
    if (input) input.value = dir;
  });
}

/* AI 上色：模型下载 / 精度 / 自动开关 / 缓存清理 */
function bindColorize() {
  const state = $('#color-state');
  const download = $('#color-download');
  if (!state || !download) return;

  const paint = async () => {
    const info = await modelStatus().catch(() => ({ cached: false }));
    state.textContent = info.cached
      ? tf('color.modelReady', { size: modelSizeLabel(info.bytes) })
      : t('color.modelMissing');
  };
  paint();

  const quality = $('#color-longside');
  if (quality) {
    const wanted = Number(prefs().colorLongSide);
    quality.value = String([256, 384, 576].includes(wanted) ? wanted : 384);
    quality.addEventListener('change', () => savePrefs({ colorLongSide: Number(quality.value) }));
  }

  const auto = $('#pref-colorize-on');
  if (auto) {
    auto.checked = !!prefs().colorizeOn;
    auto.addEventListener('change', () => savePrefs({ colorizeOn: auto.checked }));
  }

  const back = $('#pref-color-auto');
  if (back) {
    back.checked = prefs().colorAuto !== false;
    back.addEventListener('change', () => savePrefs({ colorAuto: back.checked }));
  }

  download.addEventListener('click', async () => {
    download.disabled = true;
    try {
      await ensureModel((p) => {
        state.textContent = p.stage === 'download'
          ? tf('color.modelDownloading', { p: Math.round(p.pct) })
          : t('color.modelChecking');
      });
      await paint();
      toast(t('color.modelReadyToast'), 2400);
    } catch (e) {
      state.textContent = e.message;
      toast(e.message, 4600);
    } finally {
      download.disabled = false;
    }
  });

  $('#color-clear')?.addEventListener('click', async () => {
    await clearColorPages();
    toast(t('color.cacheCleared'));
  });

  window.addEventListener('manbox:lang', paint);
}

/* 本地核心：引擎、模型、目标语言与状态 */
function bindCore() {
  const translator = $('#core-translator');
  if (!translator) return;

  setSelector(translator, prefs().coreTranslator || 'ai');
  const toggleLocal = () => {
    const field = $('#core-local-field');
    if (field) field.hidden = prefs().coreTranslator !== 'local';
  };
  toggleLocal();

  translator.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-value]');
    if (!btn) return;
    setSelector(translator, btn.dataset.value);
    await savePrefs({ coreTranslator: btn.dataset.value });
    toggleLocal();
  });

  const localModel = $('#core-local-model');
  localModel.value = prefs().coreLocalModel || 'koharu/index-translate-2b';
  localModel.addEventListener('change', () => savePrefs({ coreLocalModel: localModel.value }));

  const target = $('#core-target');
  target.value = prefs().coreTarget || 'zh-Hans';
  target.addEventListener('change', () => savePrefs({ coreTarget: target.value }));

  const clearOnly = $('#core-clear-only');
  clearOnly.checked = prefs().coreClearOnly === true;
  clearOnly.addEventListener('change', () => savePrefs({ coreClearOnly: clearOnly.checked }));

  const check = async () => {
    const label = $('#core-state');
    if (!label) return;
    label.textContent = t('settings.coreChecking');
    if (!window.manbox?.core) {
      label.textContent = t('settings.coreNoCore');
      return;
    }
    const info = await detectCore();
    if (info.available) {
      label.textContent = t(info.running ? 'settings.coreRunning' : 'settings.coreReady');
    } else {
      label.textContent = info.reason || t('settings.coreMissing');
    }
  };
  $('#core-check')?.addEventListener('click', check);
  window.addEventListener('manbox:lang', check);
  check();
}

/* ---------- .manbox 导出 / 导入 ---------- */
let mboxMode = 'export';
let mboxImportFile = null;

function openMboxDialog(mode) {
  mboxMode = mode;
  const dlg = $('#mbox');
  const scrim = $('#mbox-scrim');
  if (!dlg || !scrim) return;
  $('#mbox-title').textContent = t(mode === 'export' ? 'manbox.exportTitle' : 'manbox.importTitle');
  $('#mbox-sub').textContent = t(mode === 'export' ? 'manbox.exportSub' : 'manbox.importSub');
  $('#mbox-opts').hidden = mode !== 'export';
  $('#mbox-pass2-field').hidden = mode !== 'export';
  $('#mbox-ok').textContent = t(mode === 'export' ? 'manbox.export' : 'manbox.import');
  $('#mbox-hint').textContent = '';
  $('#mbox-pass').value = '';
  $('#mbox-pass2').value = '';
  if (mode === 'export') {
    const priv = $('#mbox-opt-private');
    if (priv) priv.checked = !!$('#backup-with-private')?.checked;
  }
  scrim.hidden = false;
  dlg.hidden = false;
  requestAnimationFrame(() => {
    scrim.classList.add('is-open');
    dlg.classList.add('is-open');
    $('#mbox-pass').focus();
  });
  document.body.classList.add('is-dialog');
}

function closeMboxDialog() {
  const dlg = $('#mbox');
  const scrim = $('#mbox-scrim');
  if (dlg) { dlg.classList.remove('is-open'); dlg.hidden = true; }
  if (scrim) { scrim.classList.remove('is-open'); scrim.hidden = true; }
  document.body.classList.remove('is-dialog');
  mboxImportFile = null;
}

async function runMboxExport() {
  const password = $('#mbox-pass').value;
  const again = $('#mbox-pass2').value;
  const hint = $('#mbox-hint');
  if (password.length < 4) { hint.textContent = t('manbox.passShort'); return; }
  if (password !== again) { hint.textContent = t('manbox.passDiff'); return; }
  const options = {
    progress: $('#mbox-opt-progress').checked,
    settings: $('#mbox-opt-settings').checked,
    titles: $('#mbox-opt-titles').checked,
    caches: $('#mbox-opt-caches').checked,
    model: $('#mbox-opt-model').checked,
    includePrivate: !!$('#mbox-opt-private')?.checked,
  };
  if (options.includePrivate) {
    const ok = await verifyPrivacyPassword(t('backup.privateVerify'));
    if (!ok) return;
  }
  closeMboxDialog();
  busyStart(t('manbox.exporting'), t('manbox.exportWait'));
  try {
    const { exportLibrary } = await import('./backup.js');
    const res = await exportLibrary({
      password,
      options,
      appVersion: APP_VERSION,
      onProgress: (done, total) => busyProgress(total ? (done / total) * 100 : 0, tf('manbox.exportProgress', { done, total })),
    });
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const name = `Manbox-${APP_VERSION}-${stamp}.manbox`;
    if (window.manbox?.file?.save) {
      // 桌面版：交给主进程弹保存框，文件名不会变成 blob: 开头
      const bytes = await res.blob.arrayBuffer();
      const saved = await window.manbox.file.save({ name, bytes });
      if (saved && saved.ok === false && !saved.canceled) throw new Error(saved.error || 'write failed');
      busyEnd();
      if (saved && saved.canceled) return;
      toast(tf('manbox.exportDone', { n: res.comics, size: fmtBytes(res.bytes) }), 4200);
      return;
    }
    const a = document.createElement('a');
    const href = URL.createObjectURL(res.blob);
    a.download = name;
    a.href = href;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60000);
    busyEnd();
    toast(tf('manbox.exportDone', { n: res.comics, size: fmtBytes(res.bytes) }), 4200);
  } catch (e) {
    busyEnd();
    toast(tf('manbox.exportFail', { msg: e.message }), 5200);
  }
}

async function runMboxImport() {
  if (!mboxImportFile) return;
  const password = $('#mbox-pass').value;
  const hint = $('#mbox-hint');
  if (!password) { hint.textContent = t('manbox.passEmpty'); return; }
  const file = mboxImportFile;
  closeMboxDialog();
  busyStart(t('manbox.importing'), t('manbox.importWait'));
  try {
    const { importLibrary } = await import('./backup.js');
    const res = await importLibrary(file, password, {
      onProgress: (done, total) => busyProgress(total ? (done / total) * 100 : 0, tf('manbox.importProgress', { done, total })),
    });
    busyEnd();
    toast(tf('manbox.importDone', { n: res.imported, s: res.skipped }), 4600);
    setTimeout(() => location.reload(), 900);
  } catch (e) {
    busyEnd();
    toast(tf('manbox.importFail', { msg: e.message }), 5600);
  }
}

function bindData() {
  $('#manbox-file')?.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!/\.manbox$/i.test(file.name || '')) { toast(t('manbox.badFile')); return; }
    mboxImportFile = file;
    openMboxDialog('import');
  });

  const backupExport = $('#backup-export');
  if (backupExport) backupExport.addEventListener('click', () => openMboxDialog('export'));
  const backupImport = $('#backup-import');
  if (backupImport) {
    backupImport.addEventListener('click', () => $('#manbox-file').click());
    ['dragenter', 'dragover'].forEach((name) => {
      backupImport.addEventListener(name, (e) => {
        e.preventDefault();
        e.stopPropagation();
        backupImport.classList.add('is-over');
      });
    });
    ['dragleave', 'dragend'].forEach((name) => {
      backupImport.addEventListener(name, () => backupImport.classList.remove('is-over'));
    });
    backupImport.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      backupImport.classList.remove('is-over');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      if (!/\.manbox$/i.test(file.name || '')) { toast(t('manbox.badFile')); return; }
      mboxImportFile = file;
      openMboxDialog('import');
    });
  }
  $('#mbox-cancel').addEventListener('click', closeMboxDialog);
  $('#mbox-scrim').addEventListener('click', closeMboxDialog);
  $('#mbox-pass2').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && mboxMode === 'export') runMboxExport();
  });
  $('#mbox-pass').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (mboxMode === 'export') $('#mbox-pass2').focus();
    else runMboxImport();
  });
  $('#mbox-ok').addEventListener('click', () => {
    if (mboxMode === 'export') runMboxExport();
    else runMboxImport();
  });

  $('#btn-reset-settings')?.addEventListener('click', async () => {
    if (!(await confirmDialog({
      title: t('settings.reset'),
      message: t('settings.resetConfirm'),
      confirmText: t('settings.reset'),
    }))) return;
    await savePrefs({ ...PREFS_DEFAULT });
    toast(t('settings.resetDone'), 2200);
    setTimeout(() => location.reload(), 450);
  });

  $('#btn-clear').addEventListener('click', async () => {
    if (!(await confirmDialog({
      title: t('dlg.clearTitle'),
      message: t('dlg.clearBody'),
      confirmText: t('dlg.clearOk'),
      danger: true,
    }))) return;
    if (!(await confirmDialog({
      title: t('dlg.clearTitle2'),
      message: t('dlg.clearBody2'),
      confirmText: t('dlg.clearOk'),
      danger: true,
    }))) return;
    await clearAll();
    try { localStorage.removeItem('manbox:view'); } catch (e) { /* 忽略 */ }
    location.reload();
  });
}

function bindElectron() {
  const bridge = window.manbox;
  if (!bridge) return;
  document.body.classList.add('is-electron');

  // 竖屏 / 最大化 / 全屏状态统一从主进程同步，按钮图标跟着变
  const applyState = (state) => {
    if (!state) return;
    document.body.classList.toggle('is-portrait', !!state.portrait);
    document.body.classList.toggle('is-maximized', !!state.maximized);
    const cap = $('#cap-portrait');
    if (cap) {
      cap.classList.toggle('is-on', !!state.portrait);
      cap.title = state.portrait ? t('reader.landscape') : t('reader.portrait');
      cap.setAttribute('aria-label', cap.title);
    }
    const rdPortrait = $('#rd-win-portrait');
    if (rdPortrait) {
      rdPortrait.title = state.portrait ? t('reader.landscape') : t('reader.portrait');
    }
    const editPortrait = $('#rd-edit-portrait');
    if (editPortrait) {
      editPortrait.title = state.portrait ? t('reader.landscape') : t('reader.portrait');
    }
  };
  const refreshState = () => {
    if (typeof bridge.windowState === 'function') {
      bridge.windowState().then(applyState).catch(() => {});
    }
  };

  $('#cap-min').addEventListener('click', () => bridge.window('minimize'));
  $('#cap-max').addEventListener('click', () => bridge.window('maximize').catch(() => {}).finally(refreshState));
  $('#cap-close').addEventListener('click', () => bridge.window('close'));

  const togglePortrait = async () => {
    try {
      const next = await bridge.window('portrait');
      if (next && typeof next === 'object') applyState(next);
      else refreshState();
    } catch (e) {
      refreshState();
    }
  };
  $('#cap-portrait')?.addEventListener('click', togglePortrait);
  $('#portrait-exit')?.addEventListener('click', togglePortrait);
  $('#rd-win-portrait')?.addEventListener('click', togglePortrait);

  // 阅读界面里的窗口按钮
  $('#rd-win-min')?.addEventListener('click', () => bridge.window('minimize'));
  $('#rd-win-max')?.addEventListener('click', () => bridge.window('maximize').catch(() => {}).finally(refreshState));
  $('#rd-win-close')?.addEventListener('click', () => bridge.window('close'));

  // 页面工作台里的同一组窗口按钮
  $('#rd-edit-portrait')?.addEventListener('click', togglePortrait);
  $('#rd-edit-min')?.addEventListener('click', () => bridge.window('minimize'));
  $('#rd-edit-max')?.addEventListener('click', () => bridge.window('maximize').catch(() => {}).finally(refreshState));
  $('#rd-edit-winclose')?.addEventListener('click', () => bridge.window('close'));

  if (typeof bridge.onWindowState === 'function') bridge.onWindowState(applyState);
  if (typeof bridge.onMaximizeChange === 'function') {
    bridge.onMaximizeChange((max) => document.body.classList.toggle('is-maximized', !!max));
  }
  refreshState();
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return;
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

function bindTitleStatus() {
  const state = $('#title-tr-state');
  let failToast = false;
  window.addEventListener('manbox:titles-status', (e) => {
    if (!state) return;
    const pending = Number(e.detail && e.detail.pending) || 0;
    const failed = Number(e.detail && e.detail.failed) || 0;
    const on = !!prefs().translateTitles;
    state.hidden = !on || (!pending && !failed);
    state.classList.toggle('is-error', !pending && failed > 0);
    state.textContent = pending ? tf('titles.translating', { n: pending }) : (failed ? t('titles.fail') : '');
    if (!pending && failed > 0 && !failToast) {
      failToast = true;
      toast(t('titles.fail'), 5200);
    }
  });
}

function bindGlobalKeys() {
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (isReaderOpen()) return;
      nav('library');
      $('#search').focus();
    }
  });
  window.addEventListener('manbox:sync-done', async () => {
    invalidateLibraryCache();
    await refresh();
  });
  window.addEventListener('manbox:library-changed', async (e) => {
    const d = e.detail || {};
    if (d.soft && d.id) {
      applyReadingProgress(d.id, d.lastPage, d.progress);
      return;
    }
    await refresh();
  });
}

/* 手机返回键：阅读器 → 详情 → 书架，逐级返回，最后才退出 */
function installBackHandler() {
  window.manboxBack = () => {
    if (isReaderOpen()) { closeReader(); return true; }
    if (isDetailOpen()) { closeDetail(); return true; }
    if (currentView !== 'library') { nav('library'); return true; }
    return false;
  };
}

async function boot() {
  await loadPrefs();

  // 1.3.1：先判断原页是不是彩色再上色，旧的彩色页缓存一次性清掉
  if (prefs().colorCacheVersion !== 1) {
    try {
      await clearColorPages();
      await savePrefs({ colorCacheVersion: 1 });
    } catch (e) { /* 清缓存失败不影响启动 */ }
  }

  // 语言与主题：默认跟随系统
  await ensureLang(prefs().lang || 'zh');
  setLang(prefs().lang || 'zh');
  applyTheme(resolveTheme(prefs().themeMode || 'system'));
  applyMotion(prefs().motion !== false);
  applyPrivacy();
  const versionEl = $('#app-version');
  if (versionEl) versionEl.textContent = APP_VERSION;
  const paintFoot = () => {
    const foot = $('#foot-brand');
    if (foot) foot.textContent = tf('library.footer', { v: APP_VERSION });
  };
  paintFoot();
  window.addEventListener('manbox:lang', paintFoot);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if ((prefs().themeMode || 'system') === 'system') commitTheme(systemTheme());
  });

  initReader();
  bindTitleStatus();
  await initLibrary();
  bindSearchHistory($('#search'), 'library', () => {
    const s = $('#search');
    if (s) s.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // 同步页不在首屏：等界面出来再加载模块，别让局域网扫描抢启动
  idle(() => {
    import('./sync.js').then((m) => m.initSync()).catch((e) => console.warn('[sync] 初始化失败：', e));
  });
  bindNav();
  bindTheme();
  bindSettings();
  applyPersonal();
  bindPersonal();
  bindPrivacySettings();
  bindHotkeyDialog();
  bindData();
  bindElectron();
  bindGlobalKeys();
  bindPrivacyPass();
  initBoss();
  initKeepAwake();
  await loadSecretState();
  bindSecretTap($('#settings-title'));
  /* 三个隐藏入口按需加载：之前解锁过就空闲时预热，否则等解锁那一刻再加载 */
  if (secretUnlocked()) idle(ensureSecretViews);
  window.addEventListener('manbox:secret', (e) => {
    if (e.detail && e.detail.unlocked) ensureSecretViews();
  });
  idle(() => {
    import('./tour.js').then((m) => m.initTours()).catch(() => { /* 教程失败不影响使用 */ });
  });
  initPrivacySession(() => { if (getSpace() === 'private') exitPrivacySpace(true); });
  initPrivacyIdle();
  registerSW();

  nav('library');
  installBackHandler();

  // 更新检查：等书架、同步都就绪后再问一次 GitHub，别抢首屏
  idle(() => {
    import('./update.js').then((m) => {
      m.initUpdateDialog(APP_VERSION);
      if (prefs().updateCheck !== false) setTimeout(() => { m.checkUpdate(APP_VERSION); }, 2800);
    }).catch(() => { /* 更新模块加载失败不影响使用 */ });
  });

  // Esc 关闭抽屉（阅读器打开时保留）
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !isReaderOpen()) {
      const remoteDetail = document.querySelector('.remote-detail:not([hidden]) [data-close-detail]');
      if (remoteDetail) { remoteDetail.click(); return; }
      const sheet = $('#sheet');
      if (sheet && sheet.classList.contains('is-open')) $('#sheet-close').click();
    }
  });

  // 原生窗口最大化状态（Electron）
  if (window.manbox?.onMaximizeChange) {
    window.manbox.onMaximizeChange((max) => {
      document.body.classList.toggle('is-maximized', !!max);
    });
  }
}

boot().catch((e) => {
  console.error(e);
  toast(tf('main.bootFail', { msg: e.message }), 5000);
});
