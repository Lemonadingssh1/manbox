/* 更新检查：启动时向 GitHub 要最新 Release，有新版就弹更新公告 */
import { $ } from './ui.js';
import { prefs } from './prefs.js';
import { t, tf } from './i18n.js';

const REPO = 'Lemonadingssh1/manbox';
let checking = false;
let shownTag = '';
let bound = false;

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

function hideUpdate() {
  const dlg = $('#update-dlg');
  const scrim = $('#update-scrim');
  if (dlg) { dlg.classList.remove('is-open'); dlg.hidden = true; }
  if (scrim) { scrim.classList.remove('is-open'); scrim.hidden = true; }
  document.body.classList.remove('is-dialog');
}

function showUpdate(rel) {
  const dlg = $('#update-dlg');
  const scrim = $('#update-scrim');
  if (!dlg || !scrim) return;
  const version = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
  $('#update-title').textContent = tf('update.title', { v: version });
  const notes = String(rel.body || '')
    .replace(/\r/g, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .trim();
  $('#update-notes').textContent = notes || t('update.noNotes');
  const go = $('#update-go');
  go.onclick = () => {
    const url = rel.html_url || `https://github.com/${REPO}/releases/latest`;
    try { window.open(url, '_blank', 'noopener'); } catch (e) { /* 打不开就给个提示 */ }
    hideUpdate();
  };
  scrim.hidden = false;
  dlg.hidden = false;
  document.body.classList.add('is-dialog');
  // 后台标签页里 rAF 会被节流，先同步触发重排再加 is-open
  void dlg.offsetWidth;
  scrim.classList.add('is-open');
  dlg.classList.add('is-open');
}

export function initUpdateDialog() {
  if (bound) return;
  bound = true;
  $('#update-later')?.addEventListener('click', hideUpdate);
  $('#update-scrim')?.addEventListener('click', hideUpdate);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#update-dlg') && !$('#update-dlg').hidden) hideUpdate();
  });
}

export async function checkUpdate(currentVersion) {
  if (checking || prefs().updateCheck === false) return null;
  checking = true;
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const rel = await res.json();
    if (!rel || !rel.tag_name) return null;
    if (!isNewer(rel.tag_name, currentVersion)) return null;
    if (shownTag === rel.tag_name) return null;
    shownTag = rel.tag_name;
    showUpdate(rel);
    return rel;
  } catch (e) {
    return null;
  } finally {
    checking = false;
  }
}
