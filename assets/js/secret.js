/* 隐藏入口：在设置页连点标题解锁书架 / 设置里的两个入口。
   解锁状态只存在本机，不同步、不写日志。 */
import { getKV, setKV } from './db.js';
import { toast } from './ui.js';

const KEY = 'secret.entry';
let unlocked = false;

export function secretUnlocked() {
  return unlocked;
}

export function applySecretState() {
  document.body.classList.toggle('secret-on', unlocked);
}

export async function loadSecretState() {
  unlocked = !!(await getKV(KEY, false).catch(() => false));
  applySecretState();
}

async function toggleSecret() {
  unlocked = !unlocked;
  applySecretState();
  await setKV(KEY, unlocked).catch(() => {});
  // 入口模块按需加载：解锁那一刻通知外面把模块和样式拉起来
  window.dispatchEvent(new CustomEvent('manbox:secret', { detail: { unlocked } }));
  toast(unlocked ? '已显示隐藏入口' : '已隐藏入口', 1800);
}

/* 连点 7 次：每次间隔不超过 800ms，中途停下重新计数 */
export function bindSecretTap(el) {
  if (!el) return;
  let count = 0;
  let timer = 0;
  el.addEventListener('click', () => {
    // 只在隐私空间的设置里计数，普通书架里点多少下都不会有反应
    if (!document.body.classList.contains('privacy-space')) { count = 0; return; }
    count += 1;
    clearTimeout(timer);
    timer = setTimeout(() => { count = 0; }, 800);
    el.classList.add('is-secret-tap');
    setTimeout(() => el.classList.remove('is-secret-tap'), 160);
    if (count >= 7) {
      count = 0;
      clearTimeout(timer);
      toggleSecret();
    }
  });
}
