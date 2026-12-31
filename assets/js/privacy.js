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

/* ---------- 六格密码 ---------- */
const PIN_LEN = 6;
const pinGroups = { 1: [], 2: [] };
let pinSubmitting = false;

function buildPin(groupId, slot) {
  const host = passNode(groupId);
  if (!host) return [];
  if (pinGroups[slot].length === 6) return pinGroups[slot];
  host.innerHTML = '';
  const inputs = [];
  for (let i = 0; i < PIN_LEN; i++) {
    const el = document.createElement('input');
    el.type = 'password';
    el.inputMode = 'numeric';
    el.autocomplete = 'off';
    el.maxLength = 1;
    el.autocapitalize = 'off';
    el.spellcheck = false;
    el.setAttribute('pattern', '[0-9]*');
    el.setAttribute('enterkeyhint', 'next');
    el.className = 'pin-box';
    el.setAttribute('aria-label', '第 ' + (i + 1) + ' 位数字');
    host.appendChild(el);
    inputs.push(el);
  }
  pinGroups[slot] = inputs;
  inputs.forEach((el, i) => bindPinInput(host, inputs, el, i));
  return inputs;
}

function pinValue(slot) {
  return (pinGroups[slot] || []).map((el) => el.value).join('');
}

function clearPin(slot) {
  (pinGroups[slot] || []).forEach((el) => { el.value = ''; });
}

function focusPin(slot, index = 0) {
  const list = pinGroups[slot] || [];
  const el = list[Math.max(0, Math.min(index, list.length - 1))];
  if (el) { try { el.focus(); } catch (e) { /* 忽略 */ } }
}

/* 手机键盘上的「下一格 / 完成」不该被当成提交，先定位到还没填的那一格 */
function firstEmpty(slot) {
  const list = pinGroups[slot] || [];
  const hit = list.findIndex((el) => !el.value);
  return hit < 0 ? PIN_LEN - 1 : hit;
}

function focusEmpty(slot) {
  focusPin(slot, firstEmpty(slot));
}

function setPinError(on) {
  ['privacy-pass-1', 'privacy-pass-2'].forEach((id) => {
    const host = passNode(id);
    if (!host) return;
    host.classList.toggle('is-error', !!on);
  });
}

function fillPin(slot, digits) {
  const list = pinGroups[slot] || [];
  const chars = String(digits || '').replace(/\D/g, '').slice(0, PIN_LEN).split('');
  chars.forEach((c, i) => { if (list[i]) list[i].value = c; });
  if (chars.length) focusPin(slot, Math.min(chars.length, PIN_LEN - 1));
}

function bindPinInput(host, list, el, index) {
  el.addEventListener('input', () => {
    const raw = el.value.replace(/\D/g, '');
    if (!raw) { el.value = ''; updatePinButton(); return; }
    // 一次贴进多位：往后铺开
    if (raw.length > 1) {
      fillPin(host.id === 'privacy-pass-2' ? 2 : 1, raw);
      updatePinButton();
      maybeAutoSubmit();
      return;
    }
    el.value = raw.slice(-1);
    if (index < PIN_LEN - 1) focusPin(host.id === 'privacy-pass-2' ? 2 : 1, index + 1);
    updatePinButton();
    maybeAutoSubmit();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !el.value && index > 0) {
      e.preventDefault();
      const prev = list[index - 1];
      if (prev) { prev.value = ''; prev.focus(); }
    }
    if (e.key === 'ArrowLeft' && index > 0) { e.preventDefault(); list[index - 1].focus(); }
    if (e.key === 'ArrowRight' && index < PIN_LEN - 1) { e.preventDefault(); list[index + 1].focus(); }
    if (e.key === 'Enter') {
      e.preventDefault();
      const slot = host.id === 'privacy-pass-2' ? 2 : 1;
      // 两排都填满才算提交，否则只是跳到下一格，避免把已输的内容清空
      if (pinValue(slot).length < PIN_LEN) { focusEmpty(slot); return; }
      submitPin();
    }
  });
  el.addEventListener('paste', (e) => {
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!text) return;
    e.preventDefault();
    fillPin(host.id === 'privacy-pass-2' ? 2 : 1, text);
    updatePinButton();
    maybeAutoSubmit();
  });
  el.addEventListener('focus', () => { try { el.select(); } catch (e) { /* 忽略 */ } });
}

function updatePinButton() {
  const btn = passNode('privacy-pass-ok');
  if (!btn) return;
  const one = pinValue(1).length === PIN_LEN;
  const two = passMode !== 'setup' || pinValue(2).length === PIN_LEN;
  btn.disabled = !(one && two) || pinSubmitting;
}

let autoTimer = 0;
function maybeAutoSubmit() {
  clearTimeout(autoTimer);
  const one = pinValue(1).length === PIN_LEN;
  const two = pinValue(2).length === PIN_LEN;
  if (passMode === 'setup') {
    // 第一排刚输满时跳到确认排——只在确认排还空着时跳一次，
    // 否则确认排每输一位都会被拽回第一格
    if (one && !two) {
      if (!pinValue(2)) setTimeout(() => focusPin(2, 0), 40);
      return;
    }
    if (!(one && two)) return;
  } else if (!one) {
    return;
  }
  autoTimer = setTimeout(() => submitPin(), 140);
}

function finishPass(value) {
  const resolve = passResolve;
  passResolve = null;
  setPassVisible(false);
  clearPin(1);
  clearPin(2);
  setPinError(false);
  pinSubmitting = false;
  if (resolve) resolve(value);
}

function passError(text) {
  const hint = passNode('privacy-pass-hint');
  if (hint) hint.textContent = text || '';
  setPinError(true);
  clearPin(1);
  clearPin(2);
  focusPin(1, 0);
  setTimeout(() => setPinError(false), 520);
  updatePinButton();
}

function openPin({ mode = 'verify', title = '', sub = '' }) {
  // 已经有一个密码弹窗在等输入时不要重开，否则用户输到一半会被清空回到第一格
  if (passResolve) return Promise.resolve(null);
  return new Promise((resolve) => {
    passResolve = resolve;
    passMode = mode;
    const passTitle = title || t('private.title');
    const passSub = sub || (mode === 'setup' ? t('private.setupSub') : t('private.verifySub'));
    passNode('privacy-pass-title').textContent = passTitle;
    // 调用方偶尔把标题当提示传进来，重复两遍很难看
    passNode('privacy-pass-sub').textContent = passSub === passTitle ? '' : passSub;
    passNode('privacy-pass-sub').hidden = !passSub || passSub === passTitle;
    passNode('privacy-pass-hint').textContent = '';
    buildPin('privacy-pass-1', 1);
    buildPin('privacy-pass-2', 2);
    clearPin(1);
    clearPin(2);
    setPinError(false);
    pinSubmitting = false;
    passNode('privacy-pass-confirm-wrap').hidden = mode !== 'setup';
    passNode('privacy-pass-ok').textContent = t(mode === 'setup' ? 'private.setup' : 'private.continue');
    updatePinButton();
    setPassVisible(true);
    setTimeout(() => focusPin(1, 0), 60);
  });
}

async function submitPin() {
  if (pinSubmitting) return;
  const one = pinValue(1);
  if (!/^\d{6}$/.test(one)) {
    // 还没输完就点继续：只把光标带到空格子，不整排清空
    focusEmpty(1);
    return;
  }
  const two = pinValue(2);
  if (passMode === 'setup' && !/^\d{6}$/.test(two)) {
    focusEmpty(2);
    return;
  }
  pinSubmitting = true;
  updatePinButton();
  try {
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
  } finally {
    pinSubmitting = false;
    if (passResolve) updatePinButton();
  }
}

export function bindPrivacyPass() {
  if (bindPrivacyPass.bound) return;
  bindPrivacyPass.bound = true;
  buildPin('privacy-pass-1', 1);
  buildPin('privacy-pass-2', 2);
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
