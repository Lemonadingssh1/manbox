/* 更新检查：启动时向 GitHub 要最新 Release；桌面版在程序内下载并自动拉起安装器 */
import { $, fmtBytes, toast } from './ui.js';
import { prefs } from './prefs.js';
import { t, tf } from './i18n.js';

const REPO = 'Lemonadingssh1/manbox';
let checking = false;
let shownTag = '';
let bound = false;
const state = {
  version: '',
  rel: null,
  busy: false,
  controller: null,
  progressBound: false,
};

function versionParts(v) {
  return String(v || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
}

function isNewer(tag, current) {
  const a = versionParts(tag);
  const b = versionParts(current);
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

function platform() {
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  if (/windows|win32|win64/i.test(ua) || /^win/i.test(navigator.platform || '')) return 'windows';
  if (/macintosh|mac os x/i.test(ua)) return 'mac';
  return 'linux';
}

function pickAsset(rel) {
  const assets = Array.isArray(rel && rel.assets) ? rel.assets : [];
  const find = (re) => assets.find((a) => re.test(a.name || ''));
  const os = platform();
  if (os === 'windows') return find(/\.exe$/i) || find(/setup.*\.exe$/i);
  if (os === 'android') return find(/\.apk$/i);
  if (os === 'ios') return find(/\.ipa$/i);
  if (os === 'mac') {
    // Apple Silicon 与 Intel 的 dmg 要分开选，否则一边会拿到跑不了的架构
    const arm = window.manbox && window.manbox.arch === 'arm64';
    const archRe = arm ? /arm64.*\.dmg$/i : /x64.*\.dmg$/i;
    return find(archRe) || find(/\.dmg$/i) || find(/\.zip$/i);
  }
  return find(/\.appimage$/i) || find(/\.tar\.gz$/i) || find(/\.deb$/i);
}

function canAutoInstall() {
  // Windows / macOS 桌面版都在程序内下载，不打开 GitHub 页面
  const os = platform();
  if (os !== 'windows' && os !== 'mac') return false;
  return !!(window.manbox && window.manbox.updater && typeof window.manbox.updater.download === 'function');
}

function openExternal(url) {
  if (!url) return;
  try { window.open(url, '_blank', 'noopener'); } catch (e) { /* 系统拦截时静默 */ }
}

function setProgress(pct, text) {
  const wrap = $('#update-prog');
  const bar = $('#update-bar');
  const label = $('#update-prog-text');
  const number = $('#update-prog-pct');
  if (wrap) wrap.hidden = false;
  if (bar && bar.parentElement) bar.parentElement.classList.toggle('is-indeterminate', pct == null);
  if (bar && pct != null) bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  if (number) number.textContent = pct == null ? '' : `${Math.round(pct)}%`;
  if (label) label.textContent = text || '';
}

function clearProgress() {
  const wrap = $('#update-prog');
  const bar = $('#update-bar');
  if (wrap) wrap.hidden = true;
  if (bar && bar.parentElement) bar.parentElement.classList.remove('is-indeterminate');
  if (bar) bar.style.width = '0%';
  const label = $('#update-prog-text');
  const number = $('#update-prog-pct');
  if (label) label.textContent = '';
  if (number) number.textContent = '';
}

function showHint(text) {
  const hint = $('#update-hint');
  if (!hint) return;
  hint.textContent = text || '';
  hint.hidden = !text;
}

function setActionState({ goText, goDisabled = false, laterDisabled = false, manual = false } = {}) {
  const go = $('#update-go');
  const later = $('#update-later');
  const manualBtn = $('#update-manual');
  if (go) {
    if (goText) go.textContent = goText;
    go.disabled = !!goDisabled;
  }
  if (later) later.disabled = !!laterDisabled;
  if (manualBtn) manualBtn.hidden = !manual;
}

function hideUpdate(force = false) {
  if (state.busy && !force) return;
  const dlg = $('#update-dlg');
  const scrim = $('#update-scrim');
  if (dlg) { dlg.classList.remove('is-open'); dlg.hidden = true; }
  if (scrim) { scrim.classList.remove('is-open'); scrim.hidden = true; }
  document.body.classList.remove('is-dialog');
  state.busy = false;
  state.rel = null;
  clearProgress();
  showHint('');
}

function showUpdate(rel) {
  const dlg = $('#update-dlg');
  const scrim = $('#update-scrim');
  if (!dlg || !scrim) return;
  state.rel = rel;
  const version = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
  $('#update-title').textContent = tf('update.title', { v: version });
  const notes = String(rel.body || '')
    .replace(/\r/g, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .trim();
  $('#update-notes').textContent = notes || t('update.noNotes');
  const asset = pickAsset(rel);
  clearProgress();
  showHint('');
  const auto = canAutoInstall();
  if (auto) {
    setActionState({ goText: t('update.go'), manual: false });
    showHint(t(platform() === 'mac' ? 'update.macAutoHint' : 'update.autoHint'));
  } else if (platform() === 'ios') {
    setActionState({ goText: t('update.downloadIpa'), manual: false });
    showHint(t('update.iosHint'));
  } else if (asset) {
    setActionState({ goText: t('update.download'), manual: true });
    showHint(t('update.browserHint'));
  } else {
    // 没有对应安装包时不再跳 GitHub 发布页
    setActionState({ goText: t('update.noPackage'), goDisabled: true, manual: false });
    showHint(t('update.noAsset'));
  }
  const go = $('#update-go');
  if (go) go.onclick = () => startUpdate(rel);
  const manualBtn = $('#update-manual');
  if (manualBtn) {
    manualBtn.onclick = () => { if (asset) openExternal(asset.browser_download_url); };
  }
  scrim.hidden = false;
  dlg.hidden = false;
  document.body.classList.add('is-dialog');
  // 后台标签页里 rAF 会被节流，先同步触发重排再加 is-open
  void dlg.offsetWidth;
  scrim.classList.add('is-open');
  dlg.classList.add('is-open');
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name || 'Manbox-update';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function startUpdate(rel) {
  if (state.busy) return;
  const asset = pickAsset(rel);
  if (!asset) {
    // 不打开 GitHub：只提示当前系统暂时没有安装包
    showHint(t('update.noAsset'));
    setActionState({ goText: t('update.noPackage'), goDisabled: true, manual: false });
    return;
  }
  state.busy = true;
  state.rel = rel;
  setActionState({
    goText: t('update.downloading'),
    goDisabled: true,
    laterDisabled: true,
    manual: false,
  });
  showHint('');
  const version = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
  try {
    if (canAutoInstall()) {
      setProgress(0, t('update.starting'));
      const res = await window.manbox.updater.download({
        url: asset.browser_download_url,
        version,
        name: asset.name,
      });
      if (!res || !res.ok) throw new Error((res && res.error) || t('update.downloadFailShort'));
      const mac = platform() === 'mac';
      setProgress(100, t(mac ? 'update.macInstalling' : 'update.installing'));
      showHint(t(mac ? 'update.macInstallingHint' : 'update.installingHint'));
      const installed = await window.manbox.updater.install(res.path);
      if (!installed || !installed.ok) throw new Error((installed && installed.error) || t('update.installFail'));
      if (mac) {
        // dmg 已经打开，程序不退出，用户把漫匣拖进「应用程序」即可
        state.busy = false;
        showHint(t('update.macOpened'));
        setActionState({ goText: t('update.downloadedShort'), goDisabled: true, laterDisabled: false, manual: false });
      }
      return;
    }
    if (platform() === 'ios') {
      // 直接打开发布附件本身（IPA），不经过 GitHub 发布页
      openExternal(asset.browser_download_url);
      showHint(t('update.iosOpened'));
      state.busy = false;
      setActionState({ goText: t('update.downloadIpa'), manual: false });
      return;
    }
    await downloadInBrowser(asset);
  } catch (err) {
    state.busy = false;
    setActionState({ goText: t('update.retry'), goDisabled: false, laterDisabled: false, manual: true });
    showHint(tf('update.downloadFail', { msg: err && err.message ? err.message : String(err) }));
    setProgress(0, t('update.downloadFailShort'));
  }
}

async function downloadInBrowser(asset) {
  state.controller = new AbortController();
  setProgress(null, t('update.connecting'));
  let res;
  try {
    res = await fetch(asset.browser_download_url, {
      cache: 'no-store',
      signal: state.controller.signal,
    });
  } catch (e) {
    // 跨域或网络不允许 fetch 时，退回系统下载（仍然不打开 GitHub 页面）
    openExternal(asset.browser_download_url);
    clearProgress();
    showHint(t('update.fallback'));
    state.busy = false;
    setActionState({ goText: t('update.download'), manual: true });
    return;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || Number(asset.size) || 0;
  let received = 0;
  let blob;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength || 0;
        const pct = total ? (received / total) * 100 : null;
        setProgress(pct, tf('update.downloadingSize', { done: fmtBytes(received), total: total ? fmtBytes(total) : '—' }));
      }
    }
    blob = new Blob(chunks, { type: 'application/octet-stream' });
  } else {
    blob = await res.blob();
    received = blob.size;
  }
  triggerDownload(blob, asset.name);
  setProgress(100, t('update.downloaded'));
  showHint(t('update.browserDone'));
  state.busy = false;
  state.controller = null;
  setActionState({ goText: t('update.downloadedShort'), goDisabled: true, laterDisabled: false, manual: true });
}

function manualStatus(text) {
  const el = $('#pref-update-state');
  if (el) el.textContent = text || '';
}

export function initUpdateDialog(currentVersion) {
  state.version = String(currentVersion || '');
  manualStatus(tf('settings.updateIdle', { v: state.version }));
  if (bound) return;
  bound = true;
  $('#update-later')?.addEventListener('click', () => hideUpdate());
  $('#update-scrim')?.addEventListener('click', () => hideUpdate());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#update-dlg') && !$('#update-dlg').hidden) hideUpdate();
  });
  const manualBtn = $('#pref-update-now');
  if (manualBtn) {
    manualBtn.addEventListener('click', async () => {
      if (checking) return;
      const prev = manualBtn.textContent;
      manualBtn.disabled = true;
      manualBtn.textContent = t('update.checking');
      manualStatus(t('update.checking'));
      await checkUpdate(state.version, { manual: true });
      manualBtn.disabled = false;
      manualBtn.textContent = prev;
    });
  }
  if (window.manbox && window.manbox.updater && !state.progressBound) {
    state.progressBound = true;
    window.manbox.updater.onProgress((p) => {
      if (!p || !state.busy) return;
      const total = Number(p.total) || 0;
      const received = Number(p.received) || 0;
      const pct = total ? (received / total) * 100 : null;
      setProgress(pct, tf('update.downloadingSize', {
        done: fmtBytes(received),
        total: total ? fmtBytes(total) : '—',
      }));
    });
  }
}

export async function checkUpdate(currentVersion, { manual = false } = {}) {
  if (checking) {
    if (manual) manualStatus(t('update.checking'));
    return null;
  }
  if (!manual && prefs().updateCheck === false) return null;
  checking = true;
  if (manual) manualStatus(t('update.checking'));
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rel = await res.json();
    if (!rel || !rel.tag_name) throw new Error(t('update.badRelease'));
    if (!isNewer(rel.tag_name, currentVersion)) {
      if (manual) {
        manualStatus(tf('update.latest', { v: currentVersion }));
        toast(t('update.latestToast'));
      }
      return null;
    }
    if (!manual && shownTag === rel.tag_name) return null;
    shownTag = rel.tag_name;
    if (manual) manualStatus(tf('update.found', { v: String(rel.tag_name).replace(/^v/i, '') }));
    showUpdate(rel);
    return rel;
  } catch (e) {
    if (manual) {
      manualStatus(tf('update.checkFailShort', { msg: e.message || String(e) }));
      toast(tf('update.checkFail', { msg: e.message || String(e) }), 4200);
    }
    return null;
  } finally {
    checking = false;
  }
}
