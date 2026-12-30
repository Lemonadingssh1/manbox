/* 隐私空间：六位密码、空间状态、离开自动上锁与闲置遮罩。
   密码只在本机做 PBKDF2 摘要，不写进备份、不同步。 */
import { $, toast } from './ui.js';
import { prefs } from './prefs.js';
import { t, tf } from './i18n.js';

const AUTH_KEY = 'manbox-privacy-auth';
const ITERATIONS = 120000;
let space = 'main';
let hiddenAt = 0;
let idleTimer = 0;
let idleHideTimer = 0;
let idleShown = false;
let idleBound = false;
let lockHandler = null;

/* ---------- 空间状态 ---------- */
export function getSpace() {
  return space;
}

export function setSpace(next) {
  space = next === 'private' ? 'private' : 'main';
  document.body.classList.toggle('privacy-space', space === 'private');
  if (space !== 'private') hideIdle();
}

/* ---------- 密码摘要 ---------- */
function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function readAuth() {
  try {
    const raw = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
    if (!raw || !raw.salt || !raw.hash) return null;
    return raw;
  } catch (e) {
    return null;
  }
}

export function hasPrivacyPassword() {
  return !!readAuth();
}

async function digest(pin, salt, iterations) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return bytesToHex(bits);
}

async function savePassword(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await digest(pin, salt, ITERATIONS);
  localStorage.setItem(AUTH_KEY, JSON.stringify({
    salt: bytesToHex(salt),
    hash,
    iterations: ITERATIONS,
    at: Date.now(),
  }));
}

export async function verifyPasswordValue(pin) {
  const auth = readAuth();
  if (!auth) return false;
  if (!/^\d{6}$/.test(pin)) return false;
  const hash = await digest(pin, hexToBytes(auth.salt), Number(auth.iterations) || ITERATIONS);
  return hash === auth.hash;
}

/* ---------- 密码弹窗 ---------- */
let passResolve = null;
let passMode = 'verify';

function passNode(id) {
  return document.getElementById(id);
}

function setPassVisible(open) {
  const dlg = passNode('privacy-pass-dlg');
  const scrim = passNode('privacy-pass-scrim');
  if (!dlg || !scrim) return;
  if (open) {
    scrim.hidden = false;
    dlg.hidden = false;
    document.body.classList.add('is-dialog');
    requestAnimationFrame(() => {
      scrim.classList.add('is-open');
      dlg.classList.add('is-open');
    });
  } else {
    scrim.classList.remove('is-open');
    dlg.classList.remove('is-open');
    dlg.hidden = true;
    scrim.hidden = true;
    document.body.classList.remove('is-dialog');
    // 弹窗期间计时器可能已经烧完，关掉后重新开始算闲置
    if (space === 'private') resetIdle();
  }
}

function finishPass(value) {
  const resolve = passResolve;
  passResolve = null;
  setPassVisible(false);
  passNode('privacy-pass-1').value = '';
  passNode('privacy-pass-2').value = '';
  if (resolve) resolve(value);
}

function passError(text) {
  const hint = passNode('privacy-pass-hint');
  if (hint) hint.textContent = text || '';
  const first = passNode('privacy-pass-1');
  if (first) {
    first.classList.add('is-shake');
    setTimeout(() => first.classList.remove('is-shake'), 420);
    first.focus();
    first.select();
  }
}

function openPin({ mode = 'verify', title = '', sub = '' }) {
  return new Promise((resolve) => {
    if (passResolve) finishPass(null);
    passResolve = resolve;
    passMode = mode;
    const passTitle = title || t('private.title');
    const passSub = sub || (mode === 'setup' ? t('private.setupSub') : t('private.verifySub'));
    passNode('privacy-pass-title').textContent = passTitle;
    // 调用方偶尔把标题当提示传进来，重复两遍很难看
    passNode('privacy-pass-sub').textContent = passSub === passTitle ? '' : passSub;
    passNode('privacy-pass-sub').hidden = !passSub || passSub === passTitle;
    passNode('privacy-pass-hint').textContent = '';
    passNode('privacy-pass-1').value = '';
    passNode('privacy-pass-2').value = '';
    passNode('privacy-pass-1').classList.remove('is-shake');
    passNode('privacy-pass-confirm-wrap').hidden = mode !== 'setup';
    passNode('privacy-pass-ok').textContent = t(mode === 'setup' ? 'private.setup' : 'private.continue');
    setPassVisible(true);
    setTimeout(() => passNode('privacy-pass-1')?.focus(), 60);
  });
}

async function submitPin() {
  const one = passNode('privacy-pass-1').value.replace(/\D/g, '').slice(0, 6);
  const two = passNode('privacy-pass-2').value.replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(one)) {
    passError(t('private.pinSix'));
    return;
  }
  if (passMode === 'setup') {
    if (one !== two) {
      passError(t('private.pinDiff'));
      return;
    }
    await savePassword(one);
    finishPass(true);
    return;
  }
  const ok = await verifyPasswordValue(one);
  if (!ok) {
    passError(t('private.pinWrong'));
    return;
  }
  finishPass(true);
}

export function bindPrivacyPass() {
  if (bindPrivacyPass.bound) return;
  bindPrivacyPass.bound = true;
  const clean = (e) => {
    const input = e.target;
    if (!input || !input.id || !input.id.startsWith('privacy-pass-')) return;
    const pos = input.selectionStart;
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    try { input.setSelectionRange(pos, pos); } catch (err) { /* 部分输入法不支持 */ }
  };
  passNode('privacy-pass-1')?.addEventListener('input', clean);
  passNode('privacy-pass-2')?.addEventListener('input', clean);
  passNode('privacy-pass-1')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (passMode === 'setup') passNode('privacy-pass-2')?.focus();
      else submitPin();
    }
  });
  passNode('privacy-pass-2')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitPin(); }
  });
  passNode('privacy-pass-ok')?.addEventListener('click', submitPin);
  passNode('privacy-pass-cancel')?.addEventListener('click', () => finishPass(null));
  passNode('privacy-pass-scrim')?.addEventListener('click', () => finishPass(null));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && passNode('privacy-pass-dlg') && !passNode('privacy-pass-dlg').hidden) {
      e.preventDefault();
      finishPass(null);
    }
  });
}

/* 进入隐私空间、导出隐私内容之前统一走这里：没设过就先设置，设过就验证 */
export async function ensurePrivacyPassword(message) {
  if (!hasPrivacyPassword()) {
    const ok = await openPin({ mode: 'setup', title: t('private.setupTitle'), sub: t('private.setupSub') });
    if (!ok) return false;
    toast(t('private.setupDone'), 3000);
    return true;
  }
  return verifyPrivacyPassword(message);
}

export async function verifyPrivacyPassword(message) {
  if (!hasPrivacyPassword()) return ensurePrivacyPassword(message);
  const ok = await openPin({ mode: 'verify', title: t('private.verifyTitle'), sub: message || t('private.verifySub') });
  return !!ok;
}

export async function changePrivacyPassword() {
  if (hasPrivacyPassword()) {
    const ok = await openPin({ mode: 'verify', title: t('private.changeTitle'), sub: t('private.changeSub') });
    if (!ok) return false;
  }
  const made = await openPin({ mode: 'setup', title: t('private.newPassTitle'), sub: t('private.setupSub') });
  if (made) toast(t('private.passChanged'), 3000);
  return !!made;
}

/* ---------- 离开程序一分钟自动上锁 ---------- */
export function initPrivacySession(onLock) {
  lockHandler = onLock || null;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (space === 'private') hiddenAt = Date.now();
      clearIdleTimer();
      hideIdle();
      return;
    }
    if (space === 'private' && hiddenAt && Date.now() - hiddenAt > 60000) {
      hiddenAt = 0;
      if (lockHandler) lockHandler();
      return;
    }
    hiddenAt = 0;
    resetIdle();
  });
}

/* ---------- 闲置遮罩 ---------- */
function idleVeil() {
  return document.getElementById('privacy-veil');
}

function idleEnabled() {
  return space === 'private'
    && prefs().privacyIdle !== false
    && !document.body.classList.contains('boss-on')
    && !document.body.classList.contains('is-dialog');
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = 0;
  }
}

function hideIdle() {
  idleShown = false;
  const veil = idleVeil();
  if (!veil) return;
  clearTimeout(idleHideTimer);
  veil.classList.remove('is-on');
  // 等透明度渐变走完再真正隐藏，回到正常画面也要有过渡
  idleHideTimer = setTimeout(() => {
    if (!idleShown) veil.hidden = true;
  }, 760);
}

function showIdle() {
  if (!idleEnabled() || document.hidden) return;
  const veil = idleVeil();
  if (!veil) return;
  clearTimeout(idleHideTimer);
  idleShown = true;
  veil.dataset.mode = prefs().privacyIdleMode === 'black' ? 'black' : 'blur';
  veil.hidden = false;
  requestAnimationFrame(() => veil.classList.add('is-on'));
}

function resetIdle() {
  clearIdleTimer();
  if (idleShown) hideIdle();
  if (!idleEnabled()) return;
  const sec = Math.max(5, Number(prefs().privacyIdleSec) || 30);
  idleTimer = setTimeout(showIdle, sec * 1000);
}

export function refreshPrivacyIdle() {
  if (space === 'private') resetIdle();
  else hideIdle();
}

export function initPrivacyIdle() {
  if (idleBound) return;
  idleBound = true;
  const veil = idleVeil();
  if (veil) {
    ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach((name) => {
      veil.addEventListener(name, (e) => {
        e.preventDefault();
        e.stopPropagation();
        hideIdle();
        resetIdle();
      }, { capture: true, passive: false });
    });
  }
  const wake = () => { if (space === 'private') resetIdle(); };
  ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart'].forEach((name) => {
    document.addEventListener(name, wake, { passive: true });
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resetIdle();
  });
  window.addEventListener('manbox:bosschange', () => {
    hideIdle();
    resetIdle();
  });
  refreshPrivacyIdle();
}
