/* 老板模式：把整个程序换成一款普通应用的外观。
   触发方式：连点屏幕 / 程序、桌面快捷键、同时按音量键。
   触发是全局的，不只在隐私空间里生效。 */
import { prefs } from './prefs.js';
import { t } from './i18n.js';

let active = false;
let bound = false;
let tapCount = 0;
let tapTimer = 0;
let volUpAt = 0;
let volDownAt = 0;
let lastTitle = '';

const STYLE_TITLES = {
  notepad: '无标题 - 记事本',
  calculator: '计算器',
  terminal: 'Windows PowerShell',
  code: 'main.js - Manbox - Visual Studio Code',
  weather: '天气 - 上海',
  explorer: '文件资源管理器',
  settingsapp: '设置',
  calendar: '日历 - 本周',
};

function root() {
  return document.getElementById('boss-root');
}

export function hotkeyFromEvent(e) {
  if (!e) return '';
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Meta');
  const code = e.code || '';
  if (!code || /^(Control|Alt|Shift|Meta)(Left|Right)?$/.test(code)) return '';
  return [...mods, code].join('+');
}

export function hotkeyLabel(combo) {
  return String(combo || '')
    .replace(/^Control/, 'Ctrl')
    .replace(/Key([A-Z])/, '$1')
    .replace(/Digit(\d)/, '$1')
    .replace(/Meta/, 'Cmd')
    .split('+')
    .join(' + ');
}

function matchesHotkey(e) {
  const want = prefs().bossHotkey || 'Control+Alt+KeyM';
  if (!want) return false;
  if (hotkeyFromEvent(e) === want) return true;
  // 老配置只存了 key，没有 code 时兜底
  const parts = want.split('+');
  const key = parts.pop();
  if (!key) return false;
  const mods = new Set(parts);
  const actual = new Set();
  if (e.ctrlKey) actual.add('Control');
  if (e.altKey) actual.add('Alt');
  if (e.shiftKey) actual.add('Shift');
  if (e.metaKey) actual.add('Meta');
  if (actual.size !== mods.size) return false;
  for (const m of mods) if (!actual.has(m)) return false;
  return e.key === key || e.code === key;
}

function isInteractive(target) {
  return !!(target && target.closest && target.closest('button, input, textarea, select, a, [contenteditable="true"], .boss-calc button'));
}

/* 设置快捷键时不要让原来的快捷键先触发老板模式 */
function capturing() {
  return document.body.classList.contains('is-hotkey-recording');
}

function onTap(e) {
  if (capturing()) return;
  if (!prefs().bossEnabled) return;
  if (!active && isInteractive(e.target)) return;
  if (active && isInteractive(e.target)) return;
  const need = Math.max(3, Number(prefs().bossTapCount) || 4);
  tapCount += 1;
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => { tapCount = 0; }, 900);
  if (tapCount >= need) {
    tapCount = 0;
    clearTimeout(tapTimer);
    toggleBoss();
  }
}

function onKey(e) {
  if (capturing()) return;
  if (active && e.key === 'Escape') {
    e.preventDefault();
    toggleBoss(false);
    return;
  }
  if (prefs().bossEnabled && matchesHotkey(e)) {
    e.preventDefault();
    toggleBoss();
    return;
  }
  if (prefs().bossEnabled && prefs().bossVolume && /volume/i.test(`${e.key} ${e.code}`)) {
    const up = /up/i.test(`${e.key} ${e.code}`);
    const now = Date.now();
    if (up) volUpAt = now;
    else volDownAt = now;
    if (volUpAt && volDownAt && Math.abs(volUpAt - volDownAt) < 800) {
      volUpAt = 0;
      volDownAt = 0;
      e.preventDefault();
      toggleBoss();
    }
  }
}

export function isBossActive() {
  return active;
}

export function toggleBoss(force) {
  const next = typeof force === 'boolean' ? force : !active;
  if (next === active) return;
  active = next;
  const el = root();
  if (!el) return;
  if (active) {
    lastTitle = document.title;
    document.title = STYLE_TITLES[prefs().bossStyle] || STYLE_TITLES.notepad;
    el.innerHTML = renderApp(prefs().bossStyle || 'notepad');
    el.hidden = false;
    document.body.classList.add('boss-on');
    window.dispatchEvent(new CustomEvent('manbox:bosschange', { detail: { active: true } }));
    const input = el.querySelector('.boss-terminal-input, .boss-calc-display');
    if (input) setTimeout(() => input.focus(), 60);
  } else {
    el.hidden = true;
    el.innerHTML = '';
    document.body.classList.remove('boss-on');
    document.title = lastTitle || '漫匣 · MANBOX';
    window.dispatchEvent(new CustomEvent('manbox:bosschange', { detail: { active: false } }));
  }
}

export function refreshBoss() {
  if (!active) return;
  const el = root();
  if (!el) return;
  document.title = STYLE_TITLES[prefs().bossStyle] || STYLE_TITLES.notepad;
  el.innerHTML = renderApp(prefs().bossStyle || 'notepad');
}

export function initBoss() {
  if (bound) return;
  bound = true;
  document.addEventListener('pointerup', onTap, true);
  document.addEventListener('keydown', onKey, true);
  root()?.addEventListener('click', onBossClick);
}

function onBossClick(e) {
  const btn = e.target.closest('[data-calc]');
  if (!btn) return;
  const display = root()?.querySelector('.boss-calc-display');
  if (!display) return;
  calcStep(display, btn.dataset.calc);
}

/* ---------- 科学计算器 ---------- */
function calcStep(display, key) {
  // U+2212 只是好看，算的时候要换回普通的减号
  if (key === '−') key = '-';
  let expr = display.value || '';
  if (key === 'C') { display.value = '0'; return; }
  if (key === '⌫') { display.value = expr.length > 1 ? expr.slice(0, -1) : '0'; return; }
  if (key === '=') {
    try {
      const safe = expr.replace(/×/g, '*').replace(/÷/g, '/').replace(/π/g, String(Math.PI));
      if (!/^[0-9+\-*/().%\s]+$/.test(safe)) throw new Error('bad');
      const value = Function(`"use strict";return (${safe})`)();
      display.value = String(Number(value.toPrecision(12)));
    } catch (e) {
      display.value = '错误';
    }
    return;
  }
  if (key === 'sin' || key === 'cos' || key === 'tan' || key === '√' || key === 'x²') {
    const num = Number(expr) || 0;
    const map = {
      sin: Math.sin(num * Math.PI / 180),
      cos: Math.cos(num * Math.PI / 180),
      tan: Math.tan(num * Math.PI / 180),
      '√': Math.sqrt(num),
      'x²': num * num,
    };
    display.value = String(Number(map[key].toPrecision(12)));
    return;
  }
  if (expr === '0' && /[0-9.]/.test(key)) expr = '';
  display.value = expr + key;
}

/* ---------- 伪装界面 ---------- */
function renderApp(style) {
  if (style === 'calculator') return calculatorApp();
  if (style === 'terminal') return terminalApp();
  if (style === 'code') return codeApp();
  if (style === 'weather') return weatherApp();
  if (style === 'explorer') return explorerApp();
  if (style === 'settingsapp') return settingsApp();
  if (style === 'calendar') return calendarApp();
  return notepadApp();
}

function notepadApp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `
  <div class="boss-app boss-notepad">
    <div class="boss-menubar">
      <span class="boss-appicon">▤</span>
      <b>无标题 - 记事本</b>
      <div class="boss-menu"><span>文件</span><span>编辑</span><span>格式</span><span>查看</span><span>帮助</span></div>
      <div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div>
    </div>
    <textarea class="boss-notepad-area" spellcheck="false">${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}

今天的待办：
- 整理本周的会议记录
- 把报销单拍照发给财务
- 下午三点前回复邮件
- 下班前备份项目文件

临时笔记：
接口文档还差最后两页，明天上午补齐。会议改到周四下午，记得提前订会议室。

—— 自动保存已开启</textarea>
    <div class="boss-statusbar"><span>第 1 行，第 1 列</span><span>UTF-8</span><span>100%</span><span>Windows (CRLF)</span></div>
  </div>`;
}

function calculatorApp() {
  const keys = [
    ['sin', 'cos', 'tan', 'C', '⌫'],
    ['(', ')', '%', '÷', '√'],
    ['7', '8', '9', '×', 'x²'],
    ['4', '5', '6', '−', 'π'],
    ['1', '2', '3', '+', '='],
    ['0', '.', '±'],
  ];
  return `
  <div class="boss-app boss-calc">
    <div class="boss-calc-title"><span>计算器</span><div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div></div>
    <div class="boss-calc-mode">标准　科学　程序员　日期计算</div>
    <input class="boss-calc-display" value="0" readonly aria-label="计算结果" />
    <div class="boss-calc-grid">
      ${keys.map((row) => row.map((k) => `<button type="button" data-calc="${k}" class="${k === '=' ? 'is-eq' : ''}${k === '0' ? ' is-zero' : ''}${/[0-9.]/.test(k) ? ' is-num' : ''}">${k}</button>`).join('')).join('')}
    </div>
    <div class="boss-calc-foot">记忆已清空</div>
  </div>`;
}

function terminalApp() {
  return `
  <div class="boss-app boss-terminal">
    <div class="boss-term-tabs">
      <span class="is-on">Windows PowerShell</span><span>+</span>
      <div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div>
    </div>
    <pre class="boss-term-body">Windows PowerShell
版权所有 (C) Microsoft Corporation。保留所有权利。

尝试新的跨平台 PowerShell https://aka.ms/pscore6

PS C:\\Users\\Lemon&gt; cd Documents\\Projects
PS C:\\Users\\Lemon\\Documents\\Projects&gt; git status
On branch main
Your branch is up to date with 'origin/main'.

nothing to commit, working tree clean
PS C:\\Users\\Lemon\\Documents\\Projects&gt; <span class="boss-term-caret"></span></pre>
    <div class="boss-term-inputrow"><span>PS&gt;</span><input class="boss-terminal-input" spellcheck="false" autocomplete="off" /></div>
    <div class="boss-term-status"><span>PowerShell 7.4.6</span><span>UTF-8</span><span>Ln 1, Col 1</span></div>
  </div>`;
}

function codeApp() {
  const lines = [
    ['const', ' express', ' = require', "('express')", ';', ''],
    ['const', ' path', ' = require', "('path')", ';', ''],
    ['', '', '', '', '', ''],
    ['const', ' app', ' = express', '()', ';', ''],
    ['', '', '', '', '', ''],
    ['app', '.use', '(', "express.static", "('public')", ');', ''],
    ['app', '.get', '(', "'/api/health'", ', (req, res) =&gt; {', ''],
    ['  res', '.json', '({ ', 'ok: true', ', uptime: process.uptime() });', ''],
    ['}', ');', '', '', '', ''],
    ['', '', '', '', '', ''],
    ['app', '.listen', '(3000, () =&gt; {', '', '', ''],
    ['  console', '.log', '(', "'Server ready on http://localhost:3000'", ');', ''],
    ['}', ');', '', '', '', ''],
  ];
  return `
  <div class="boss-app boss-code">
    <div class="boss-code-title"><span class="boss-code-logo">◈</span><span>main.js — manbox-docs</span><div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div></div>
    <div class="boss-code-body">
      <aside class="boss-code-side">
        <b>资源管理器</b>
        <div class="boss-code-project">MANBOX-DOCS</div>
        <ul>
          <li>▾ src</li><li class="is-file">app.js</li><li class="is-file is-on">main.js</li><li class="is-file">routes.js</li>
          <li>▸ public</li><li>package.json</li><li>README.md</li>
        </ul>
      </aside>
      <div class="boss-code-main">
        <div class="boss-code-tabs"><span class="is-on">main.js</span><span>app.js</span><span>routes.js</span></div>
        <div class="boss-code-editor">${lines.map((cols, i) => `<div class="boss-code-line"><i>${i + 1}</i><span class="k">${cols[0]}</span><span class="v">${cols[1]}</span><span class="f">${cols[2]}</span><span class="s">${cols[3]}</span><span class="p">${cols[4]}</span><span class="c">${cols[5]}</span></div>`).join('')}</div>
        <div class="boss-code-status"><span>main*</span><span>JavaScript</span><span>UTF-8</span><span>Ln 12, Col 18</span><span>空格: 2</span></div>
      </div>
    </div>
  </div>`;
}

function weatherApp() {
  return `
  <div class="boss-app boss-weather">
    <div class="boss-weather-top">
      <div class="boss-weather-city"><b>上海</b><span>中国 · 更新于 14:20</span></div>
      <div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div>
    </div>
    <div class="boss-weather-hero">
      <div class="boss-weather-ic">☀</div>
      <div><b>21°</b><span>晴</span><i>体感 20° · 最高 24° / 最低 15°</i></div>
    </div>
    <div class="boss-weather-hourly">
      ${['现在 21°', '15时 22°', '16时 23°', '17时 22°', '18时 20°', '19时 19°', '20时 18°'].map((x) => `<span>${x.split(' ')[0]}<b>${x.split(' ')[1]}</b></span>`).join('')}
    </div>
    <div class="boss-weather-grid">
      <div><b>东风 3 级</b><span>风速 12 km/h</span></div>
      <div><b>湿度 58%</b><span>露点 12°</span></div>
      <div><b>空气质量 优</b><span>AQI 32</span></div>
      <div><b>紫外线 中等</b><span>建议防晒</span></div>
    </div>
    <div class="boss-weather-week">
      ${[['今天', '晴', '24° / 15°'], ['明天', '多云', '23° / 16°'], ['周四', '小雨', '20° / 14°'], ['周五', '阴', '19° / 13°'], ['周六', '晴', '22° / 14°']].map((x) => `<div><span>${x[0]}</span><b>${x[1]}</b><i>${x[2]}</i></div>`).join('')}
    </div>
  </div>`;
}

function explorerApp() {
  return `
  <div class="boss-app boss-explorer">
    <div class="boss-exp-title"><span>▤</span><span>文件资源管理器</span><div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div></div>
    <div class="boss-exp-toolbar"><span>←</span><span>→</span><span>↑</span><input value="此电脑 > 文档 > 项目" readonly /><span>查看</span></div>
    <div class="boss-exp-body">
      <aside>
        <b>快速访问</b><span>桌面</span><span>下载</span><span>文档</span><span>图片</span><span>此电脑</span>
      </aside>
      <div class="boss-exp-main">
        <div class="boss-exp-path">名称　修改日期　类型　大小</div>
        ${[['2026 项目计划.xlsx', '2026/12/18', 'Excel', '28 KB'], ['设计稿', '2026/12/21', '文件夹', '—'], ['会议记录.docx', '2026/12/27', 'Word', '64 KB'], ['预算表.xlsx', '2026/12/28', 'Excel', '116 KB'], ['README.md', '2026/12/29', 'Markdown', '4 KB'], ['素材', '2026/12/29', '文件夹', '—']].map((r) => `<div class="boss-exp-row"><span>${r[0]}</span><span>${r[1]}</span><span>${r[2]}</span><span>${r[3]}</span></div>`).join('')}
      </div>
    </div>
    <div class="boss-exp-status"><span>6 个项目</span><span>1 个已选择</span></div>
  </div>`;
}

function settingsApp() {
  return `
  <div class="boss-app boss-settings">
    <div class="boss-set-title"><span>设置</span><div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div></div>
    <div class="boss-set-body">
      <aside>
        <b>系统</b><span class="is-on">显示</span><span>声音</span><span>通知</span><span>电源</span>
        <b>蓝牙和设备</b><span>设备</span><span>打印机</span><b>网络和 Internet</b><span>WLAN</span>
      </aside>
      <main>
        <h3>显示</h3>
        <div class="boss-set-card">
          <div><b>亮度</b><span>调整内置显示器的亮度</span></div>
          <input type="range" min="0" max="100" value="72" readonly />
          <div class="boss-set-scale"><span>夜间模式</span><i class="boss-switch is-on"></i></div>
          <div class="boss-set-scale"><span>自动调整亮度</span><i class="boss-switch is-on"></i></div>
        </div>
        <div class="boss-set-card">
          <div class="boss-set-scale"><span>缩放</span><span>125%</span></div>
          <div class="boss-set-scale"><span>显示分辨率</span><span>2560 × 1440</span></div>
          <div class="boss-set-scale"><span>方向</span><span>横向</span></div>
        </div>
        <h3>相关设置</h3>
        <div class="boss-set-links"><span>显示适配器属性</span><span>高级显示</span><span>颜色管理</span></div>
      </main>
    </div>
  </div>`;
}

function calendarApp() {
  const days = ['一', '二', '三', '四', '五', '六', '日'];
  const cells = [];
  for (let i = 0; i < 35; i++) {
    const n = i - 1;
    const day = n <= 0 ? 30 + n : n;
    cells.push(`<div class="boss-cal-cell${n === 30 ? ' is-today' : ''}${i < 2 || i > 32 ? ' is-muted' : ''}"><b>${day}</b>${n === 30 ? '<span>10:00 周会</span><span>15:00 评审</span>' : n === 31 ? '<span>14:30 客户沟通</span>' : ''}</div>`);
  }
  return `
  <div class="boss-app boss-calendar">
    <div class="boss-cal-title"><span>日历</span><div class="boss-cal-tabs"><span>日</span><span>周</span><span class="is-on">月</span></div><div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div></div>
    <div class="boss-cal-sub"><b>2026 年 12 月</b><span>今天 · 星期二</span></div>
    <div class="boss-cal-head">${days.map((d) => `<span>周${d}</span>`).join('')}</div>
    <div class="boss-cal-grid">${cells.join('')}</div>
  </div>`;
}
