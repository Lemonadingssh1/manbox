/* 前台保持屏幕常亮。
   桌面端交给主进程的电源锁（更稳），网页与手机端用 Wake Lock API；
   手机端另有原生兜底（Android 的 KEEP_SCREEN_ON、iOS 的 isIdleTimerDisabled）。
   页面切到后台、窗口失焦时立刻放开。开关在设置里，默认开启。 */
import { prefs } from './prefs.js';

let lock = null;
let wanted = true;

/* 三条原生通道：Electron 主进程 / Android 注入的 ManboxNative / iOS 的脚本消息处理器 */
function setNative(on) {
  const electron = window.manbox && window.manbox.keepAwake;
  if (electron && typeof electron.set === 'function') {
    try {
      const p = electron.set(on);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* 拿不到电源锁就算了 */ }
    return;
  }
  const android = window.ManboxNative;
  if (android && typeof android.setKeepAwake === 'function') {
    try { android.setKeepAwake(!!on); } catch (e) { /* 忽略 */ }
    return;
  }
  const ios = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.manboxNative;
  if (ios && typeof ios.postMessage === 'function') {
    try { ios.postMessage({ action: 'keepAwake', on: !!on }); } catch (e) { /* 忽略 */ }
  }
}

async function apply() {
  const on = wanted && document.visibilityState === 'visible';
  setNative(on);
  if (!on) {
    if (lock) {
      try { await lock.release(); } catch (e) { /* 已释放 */ }
      lock = null;
    }
    return;
  }
  if (!lock && navigator.wakeLock && navigator.wakeLock.request) {
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { lock = null; });
    } catch (e) {
      lock = null;
    }
  }
}

/* 设置里的开关：立刻生效并记住 */
export function setKeepAwake(on) {
  wanted = !!on;
  apply();
}

export function initKeepAwake() {
  wanted = prefs().keepAwake !== false;
  apply();
  document.addEventListener('visibilitychange', () => { apply(); });
  window.addEventListener('focus', () => { apply(); });
  window.addEventListener('blur', () => { apply(); });
  window.addEventListener('pageshow', () => { apply(); });
  window.addEventListener('pagehide', () => { setNative(false); });
}
