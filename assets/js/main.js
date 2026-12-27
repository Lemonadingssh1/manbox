/* 应用入口：导航、主题、设置、PWA、原生窗口桥 */
import { $, $$, toast, setSelector, blobToDataURL, download, fmtDate, confirmDialog } from './ui.js';
import { loadPrefs, prefs, savePrefs } from './prefs.js';
import { initLibrary, refresh, isDetailOpen, closeDetail } from './library.js';
import { initReader, isReaderOpen, closeReader } from './reader.js';
import { initSync } from './sync.js';
import { listComics, clearAll } from './db.js';
import { detectCore } from './core.js';
import { setLang, t, tf } from './i18n.js';

const PAGE_NAMES = () => ({ library: t('page.library'), sync: t('page.sync'), settings: t('page.settings') });
const APP_VERSION = '1.2.6';
let currentView = 'library';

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

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.body.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#1b1b1b' : '#f3f3f3');
}

function applyMotion(on) {
  document.body.dataset.motion = on ? 'on' : 'off';
}

function nav(view) {
  currentView = view;
  $$('.view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${view}`));
  $$('[data-nav]').forEach((b) => b.classList.toggle('is-active', b.dataset.nav === view));
  $('#tb-page').textContent = PAGE_NAMES()[view] || '';
  const content = $('.content');
  if (content) content.scrollTop = 0;
}

function bindNav() {
  $$('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => nav(btn.dataset.nav));
  });
  window.addEventListener('manbox:nav', (e) => nav(e.detail.view));
}

function bindTheme() {
  $('#theme-toggle').addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await savePrefs({ theme: next, themeMode: next });
    const sel = $('#pref-theme');
    if (sel) setSelector(sel, next);
  });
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
      applyTheme(theme);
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

  bindCore();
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

function bindData() {
  $('#btn-export').addEventListener('click', async () => {
    try {
      const list = await listComics();
      const out = [];
      for (const c of list) {
        out.push({
          id: c.id, title: c.title, author: c.author, tags: c.tags, serial: c.serial,
          desc: c.desc, pageCount: c.pageCount, bytes: c.bytes,
          createdAt: c.createdAt, updatedAt: c.updatedAt, readAt: c.readAt,
          lastPage: c.lastPage, progress: c.progress, mode: c.mode, fit: c.fit,
          seriesId: c.seriesId, seriesTitle: c.seriesTitle, volumeNo: c.volumeNo, multiVolume: c.multiVolume,
          cover: c.cover ? await blobToDataURL(c.cover) : null,
        });
      }
      const payload = { app: 'manbox', version: 1, exportedAt: Date.now(), comics: out };
      download(`manbox-index-${fmtDate(Date.now()).replace(/\./g, '')}.json`,
        new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      toast(t('main.exportDone'), 3600);
    } catch (e) {
      toast(tf('main.exportFail', { msg: e.message }));
    }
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
  $('#cap-min').addEventListener('click', () => bridge.window('minimize'));
  $('#cap-max').addEventListener('click', () => bridge.window('maximize'));
  $('#cap-close').addEventListener('click', () => bridge.window('close'));

  // 竖屏模式：窗口收成手机尺寸，界面与手机端一致
  const portrait = $('#cap-portrait');
  const togglePortrait = async () => {
    const on = await bridge.window('portrait');
    if (portrait) portrait.classList.toggle('is-on', !!on);
    document.body.classList.toggle('is-portrait', !!on);
  };
  if (portrait) portrait.addEventListener('click', togglePortrait);
  $('#portrait-exit')?.addEventListener('click', togglePortrait);
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return;
  navigator.serviceWorker.register('./sw.js').catch(() => {});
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
    await refresh();
  });
  window.addEventListener('manbox:library-changed', async () => {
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

  // 语言与主题：默认跟随系统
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
    if ((prefs().themeMode || 'system') === 'system') applyTheme(systemTheme());
  });

  initReader();
  await initLibrary();
  initSync();
  bindNav();
  bindTheme();
  bindSettings();
  bindData();
  bindElectron();
  bindGlobalKeys();
  registerSW();

  nav('library');
  installBackHandler();

  // Esc 关闭抽屉（阅读器打开时保留）
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !isReaderOpen()) {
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
