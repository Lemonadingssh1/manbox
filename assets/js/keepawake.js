/* 前台保持屏幕常亮。
   桌面端交给主进程的电源锁（更稳），网页与手机端用 Wake Lock API；
   手机端另有原生兜底（Android 的 KEEP_SCREEN_ON、iOS 的 isIdleTimerDisabled）。
   页面切到后台、窗口失焦时立刻放开。 */
let lock = null;
let wanted = true;

const native = () => (window.manbox && window.manbox.keepAwake) || null;

async function apply() {
  const on = wanted && document.visibilityState === 'visible';
  const n = native();
  if (n) {
    try { await n.set(on); } catch (e) { /* 拿不到电源锁就算了 */ }
  }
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

export function initKeepAwake() {
  wanted = true;
  apply();
  document.addEventListener('visibilitychange', () => { apply(); });
  window.addEventListener('focus', () => { apply(); });
  window.addEventListener('blur', () => { apply(); });
  window.addEventListener('pageshow', () => { wanted = true; apply(); });
  window.addEventListener('pagehide', () => { wanted = false; apply(); });
}
