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
let currentStyle = '';
let clockTimer = 0;
let calOffset = 0;
let wxLoading = false;

const STYLE_TITLES = {
  notepad: '无标题 - 记事本',
  calculator: '计算器',
  terminal: 'Windows PowerShell',
  code: 'main.js - Manbox - Visual Studio Code',
  weather: '天气',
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
  if (!prefs().bossEnabled || prefs().bossTapEnabled === false) return;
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
  if (prefs().bossEnabled && prefs().bossHotkeyEnabled !== false && matchesHotkey(e)) {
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
    currentStyle = prefs().bossStyle || 'notepad';
    document.title = STYLE_TITLES[currentStyle] || STYLE_TITLES.notepad;
    el.innerHTML = renderDesktop(currentStyle);
    el.hidden = false;
    document.body.classList.add('boss-on');
    bindBossEvents();
    afterDesktopRender(currentStyle);
    window.dispatchEvent(new CustomEvent('manbox:bosschange', { detail: { active: true } }));
    const input = el.querySelector('.boss-terminal-input, .boss-calc-display');
    if (input) setTimeout(() => input.focus(), 60);
  } else {
    clearInterval(clockTimer);
    clockTimer = 0;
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
  currentStyle = prefs().bossStyle || 'notepad';
  document.title = STYLE_TITLES[currentStyle] || STYLE_TITLES.notepad;
  el.innerHTML = renderDesktop(currentStyle);
  bindBossEvents();
  afterDesktopRender(currentStyle);
}

function openBossStyle(style) {
  currentStyle = style || 'notepad';
  calOffset = 0;
  const el = root();
  if (!el) return;
  document.title = STYLE_TITLES[currentStyle] || STYLE_TITLES.notepad;
  el.innerHTML = renderDesktop(currentStyle);
  bindBossEvents();
  afterDesktopRender(currentStyle);
}

function renderDesktop(style) {
  return `
    <div class="boss-desktop">${renderApp(style)}</div>
    <div class="boss-taskbar">
      <button class="boss-start-btn" type="button" data-boss-start aria-label="开始">⊞</button>
      <div class="boss-task-apps">
        ${['notepad', 'calculator', 'explorer', 'code', 'weather'].map((id) => {
          const icons = { notepad: '▤', calculator: '▦', explorer: '▣', code: '◇', weather: '☀' };
          const names = { notepad: '记事本', calculator: '计算器', explorer: '文件资源管理器', code: 'Visual Studio Code', weather: '天气' };
          return `<button type="button" data-boss-open="${id}" title="${names[id]}" class="${style === id ? 'is-on' : ''}">${icons[id]}</button>`;
        }).join('')}
      </div>
      <div class="boss-tray"><span data-boss-clock>${clockText()}</span><span>中</span><span>▮</span><span>▰</span></div>
      <div class="boss-start" id="boss-start" hidden>
        <div class="boss-start-head"><b>已固定</b><span>所有应用 ›</span></div>
        <div class="boss-start-grid">
          <button type="button" data-boss-open="notepad">▤<span>记事本</span></button>
          <button type="button" data-boss-open="calculator">▦<span>计算器</span></button>
          <button type="button" data-boss-open="code">◇<span>VS Code</span></button>
          <button type="button" data-boss-open="explorer">▣<span>文件</span></button>
          <button type="button" data-boss-open="settingsapp">⚙<span>设置</span></button>
          <button type="button" data-boss-open="calendar">▦<span>日历</span></button>
          <button type="button" data-boss-open="weather">☀<span>天气</span></button>
          <button type="button" data-boss-open="terminal">▸<span>终端</span></button>
        </div>
      </div>
    </div>`;
}

function clockText() {
  return new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function afterDesktopRender(style) {
  clearInterval(clockTimer);
  clockTimer = setInterval(() => {
    const node = root()?.querySelector('[data-boss-clock]');
    if (node) node.textContent = clockText();
  }, 15000);
  if (style === 'weather') loadWeather();
}

function bindBossEvents() {
  const el = root();
  if (!el || el.dataset.bound === '1') return;
  el.dataset.bound = '1';
  el.addEventListener('keydown', onBossKeydown);
}

export function initBoss() {
  if (bound) return;
  bound = true;
  document.addEventListener('pointerup', onTap, true);
  document.addEventListener('keydown', onKey, true);
  root()?.addEventListener('click', onBossClick);
}

function onBossClick(e) {
  const el = root();
  if (!el) return;
  const start = el.querySelector('#boss-start');
  if (e.target.closest('[data-boss-start]')) {
    if (start) start.hidden = !start.hidden;
    return;
  }
  const open = e.target.closest('[data-boss-open]');
  if (open) {
    if (start) start.hidden = true;
    openBossStyle(open.dataset.bossOpen);
    return;
  }
  if (start && !e.target.closest('#boss-start')) start.hidden = true;

  const calcBtn = e.target.closest('[data-calc]');
  if (calcBtn) {
    const display = el.querySelector('.boss-calc-display');
    if (display) calcStep(display, calcBtn.dataset.calc);
    return;
  }
  if (e.target.closest('[data-boss-wx-refresh]')) {
    loadWeather(true);
    return;
  }
  const navBtn = e.target.closest('[data-boss-cal]');
  if (navBtn) {
    calOffset += Number(navBtn.dataset.bossCal) || 0;
    openBossStyle('calendar');
    return;
  }
  const calCell = e.target.closest('.boss-cal-cell');
  if (calCell) {
    calCell.classList.toggle('is-sel');
    return;
  }
  const sw = e.target.closest('.boss-switch');
  if (sw) {
    sw.classList.toggle('is-on');
    return;
  }
  const expRow = e.target.closest('.boss-exp-row');
  if (expRow) {
    expRow.classList.toggle('is-on');
    const count = el.querySelectorAll('.boss-exp-row.is-on').length;
    const status = el.querySelector('.boss-exp-status span:last-child');
    if (status) status.textContent = `${count} 个已选择`;
    return;
  }
  const tab = e.target.closest('.boss-code-tabs span, .boss-code-side li.is-file, .boss-set-body aside span, .boss-cal-tabs span');
  if (tab) {
    const siblings = tab.parentElement.children;
    for (const node of siblings) node.classList.remove('is-on');
    tab.classList.add('is-on');
  }
}

const TERM_OUT = {
  'git status': "On branch main\nYour branch is up to date with 'origin/main'.\n\nnothing to commit, working tree clean",
  'dir': '    目录: C:\\Users\\Lemon\\Documents\\Projects\n\nMode    LastWriteTime     Length Name\n----    -------------     ------ ----\nd----   2026/12/29    14:20 src\n-a---   2026/12/29    11:02       1824 package.json',
  'whoami': 'desktop\\lemon',
  'hostname': 'DESKTOP-8F3K2M1',
  'node -v': 'v22.12.0',
  'npm -v': '10.9.0',
  'help': '常用命令: cd, dir, git status, node -v, whoami, hostname, cls, echo',
};
function termReply(cmd) {
  const key = cmd.toLowerCase();
  if (key === 'cls' || key === 'clear') return 'CLEAR';
  if (key.startsWith('echo ')) return cmd.slice(5);
  if (TERM_OUT[key]) return TERM_OUT[key];
  if (key === 'cd' || key.startsWith('cd ')) return '';
  return `'${cmd.split(/\s+/)[0]}' 不是内部或外部命令，也不是可运行的程序\n或批处理文件。`;
}

function onBossKeydown(e) {
  const input = e.target.closest('.boss-terminal-input');
  if (!input || e.key !== 'Enter') return;
  e.preventDefault();
  const cmd = input.value.trim();
  input.value = '';
  if (!cmd) return;
  const body = root()?.querySelector('.boss-term-body');
  if (!body) return;
  const reply = termReply(cmd);
  if (reply === 'CLEAR') {
    body.innerHTML = `<span class="boss-term-caret"></span>`;
    return;
  }
  const caret = body.querySelector('.boss-term-caret');
  const line = document.createTextNode(`${cmd}\n${reply ? `${reply}\n` : ''}PS C:\\Users\\Lemon\\Documents\\Projects> `);
  if (caret) body.insertBefore(line, caret);
  else body.appendChild(line);
  body.scrollTop = body.scrollHeight;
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
      <div class="boss-weather-city"><b data-wx-city>正在定位…</b><span data-wx-sub>获取当前位置的实时天气</span></div>
      <button class="boss-weather-refresh" type="button" data-boss-wx-refresh aria-label="刷新天气">⟳</button>
      <div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div>
    </div>
    <div class="boss-weather-hero">
      <div class="boss-weather-ic" data-wx-icon>◌</div>
      <div><b data-wx-temp>--°</b><span data-wx-cond>正在加载</span><i data-wx-range>当前位置 · 实时天气</i></div>
    </div>
    <div class="boss-weather-hourly" data-wx-hourly>
      ${Array.from({ length: 7 }, () => '<span>--<b>--°</b></span>').join('')}
    </div>
    <div class="boss-weather-grid">
      <div><b data-wx-wind>—</b><span data-wx-wind-sub>风速 —</span></div>
      <div><b data-wx-hum>湿度 —</b><span data-wx-hum-sub>露点 —</span></div>
      <div><b data-wx-rain>降水 —</b><span data-wx-rain-sub>未来一小时</span></div>
      <div><b data-wx-uv>紫外线 —</b><span data-wx-uv-sub>—</span></div>
    </div>
    <div class="boss-weather-week" data-wx-week></div>
    <div class="boss-weather-src" data-wx-src>天气数据来自 Open-Meteo</div>
  </div>`;
}

const WMO = [
  [[0, '晴', '☀'], [1, '大部晴朗', '🌤'], [2, '多云', '⛅'], [3, '阴', '☁']],
  [[45, '雾', '🌫'], [48, '雾凇', '🌫']],
  [[51, '毛毛雨', '🌦'], [53, '毛毛雨', '🌦'], [55, '毛毛雨', '🌦'], [56, '冻毛毛雨', '🌧'], [57, '冻毛毛雨', '🌧']],
  [[61, '小雨', '🌦'], [63, '中雨', '🌧'], [65, '大雨', '🌧'], [66, '冻雨', '🌧'], [67, '冻雨', '🌧']],
  [[71, '小雪', '🌨'], [73, '中雪', '🌨'], [75, '大雪', '❄'], [77, '雪粒', '🌨']],
  [[80, '阵雨', '🌦'], [81, '阵雨', '🌧'], [82, '强阵雨', '⛈']],
  [[85, '阵雪', '🌨'], [86, '阵雪', '🌨']],
  [[95, '雷阵雨', '⛈'], [96, '雷暴伴冰雹', '⛈'], [99, '雷暴伴冰雹', '⛈']],
];
function weatherInfo(code) {
  for (const group of WMO) {
    const hit = group.find(([c]) => c === Number(code));
    if (hit) return { text: hit[1], icon: hit[2] };
  }
  return { text: '多云', icon: '⛅' };
}

function setWx(sel, text) {
  const node = root()?.querySelector(sel);
  if (node) node.textContent = text;
}

function roundTemp(n) {
  return Number.isFinite(Number(n)) ? `${Math.round(Number(n))}°` : '--°';
}

function fetchJSON(url, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal, cache: 'no-store' })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .finally(() => clearTimeout(timer));
}

function currentPosition() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(pos),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 5000, maximumAge: 600000 },
    );
  });
}

async function locateByIP() {
  const providers = [
    async () => {
      const ip = await fetchJSON('https://ipwho.is/', 5000);
      if (!ip || ip.success === false || !Number.isFinite(ip.latitude)) throw new Error('bad');
      return { lat: ip.latitude, lon: ip.longitude, city: ip.city || '', region: ip.region || '' };
    },
    async () => {
      const ip = await fetchJSON('https://ipapi.co/json/', 5000);
      if (!Number.isFinite(ip.latitude)) throw new Error('bad');
      return { lat: ip.latitude, lon: ip.longitude, city: ip.city || '', region: ip.region || '' };
    },
  ];
  // 两个定位服务同时问，谁先返回用谁，避免一个超时后再白等一轮
  const settled = await Promise.allSettled(providers.map((fn) => fn()));
  const hit = settled.find((item) => item.status === 'fulfilled' && item.value);
  if (!hit) throw new Error('无法定位');
  return hit.value;
}

async function reverseCity(lat, lon) {
  try {
    const data = await fetchJSON(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=zh`, 6000);
    return { city: data.city || data.locality || '', region: data.principalSubdivision || '' };
  } catch (e) {
    return { city: '', region: '' };
  }
}

async function loadWeather(force = false) {
  if (!root()?.querySelector('.boss-weather')) return;
  if (wxLoading) return;
  wxLoading = true;
  setWx('[data-wx-sub]', '正在获取当前位置…');
  if (force) setWx('[data-wx-city]', '正在定位…');
  try {
    const pos = await currentPosition();
    let lat;
    let lon;
    let placePromise;
    if (pos) {
      lat = pos.coords.latitude;
      lon = pos.coords.longitude;
      placePromise = reverseCity(lat, lon);
    } else {
      const ip = await locateByIP();
      lat = ip.lat;
      lon = ip.lon;
      placePromise = Promise.resolve({ city: ip.city, region: ip.region });
    }
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
      + '&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m'
      + '&hourly=temperature_2m,weather_code,precipitation_probability'
      + '&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max'
      + '&timezone=auto&forecast_days=7';
    // 天气和城市反查同时进行，不用等完一个再等下一个
    const [data, place] = await Promise.all([fetchJSON(url, 9000), placePromise]);
    renderWeather(data, { city: place.city || '当前位置', region: place.region });
  } catch (e) {
    setWx('[data-wx-city]', '当前位置');
    setWx('[data-wx-sub]', '天气加载失败');
    setWx('[data-wx-cond]', '点击右上角刷新重试');
    setWx('[data-wx-range]', '请检查网络连接');
    setWx('[data-wx-src]', '无法连接天气服务');
  } finally {
    wxLoading = false;
  }
}

function windDir(deg) {
  const dirs = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
  return dirs[Math.round(((Number(deg) || 0) % 360) / 45) % 8];
}

function renderWeather(data, place) {
  const cur = data.current || {};
  const daily = data.daily || {};
  const info = weatherInfo(cur.weather_code);
  const now = new Date();
  setWx('[data-wx-city]', place.city);
  setWx('[data-wx-sub]', `${place.region ? `${place.region} · ` : ''}更新于 ${now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  setWx('[data-wx-icon]', info.icon);
  setWx('[data-wx-temp]', roundTemp(cur.temperature_2m));
  setWx('[data-wx-cond]', info.text);
  setWx('[data-wx-range]', `体感 ${roundTemp(cur.apparent_temperature)} · 最高 ${roundTemp((daily.temperature_2m_max || [])[0])} / 最低 ${roundTemp((daily.temperature_2m_min || [])[0])}`);

  const times = data.hourly?.time || [];
  const temps = data.hourly?.temperature_2m || [];
  const codes = data.hourly?.weather_code || [];
  const rains = data.hourly?.precipitation_probability || [];
  let start = times.findIndex((t) => new Date(t) >= new Date(now.getTime() - 30 * 60000));
  if (start < 0) start = 0;
  const hourly = root()?.querySelector('[data-wx-hourly]');
  if (hourly) {
    hourly.innerHTML = times.slice(start, start + 7).map((t, i) => {
      const h = new Date(t).getHours();
      const label = i === 0 ? '现在' : `${String(h).padStart(2, '0')}时`;
      return `<span>${label}<b>${roundTemp(temps[start + i])}</b><i>${weatherInfo(codes[start + i]).icon}</i></span>`;
    }).join('');
  }

  setWx('[data-wx-wind]', `${windDir(cur.wind_direction_10m)}风 ${Math.round(Number(cur.wind_speed_10m) || 0)} km/h`);
  setWx('[data-wx-wind-sub]', `风速 ${Math.round(Number(cur.wind_speed_10m) || 0)} km/h`);
  setWx('[data-wx-hum]', `湿度 ${Math.round(Number(cur.relative_humidity_2m) || 0)}%`);
  setWx('[data-wx-hum-sub]', `降水 ${Number(cur.precipitation) || 0} mm`);
  const rainNow = rains[start];
  setWx('[data-wx-rain]', `降水 ${Number.isFinite(Number(rainNow)) ? `${Math.round(Number(rainNow))}%` : '—'}`);
  setWx('[data-wx-rain-sub]', '未来一小时');
  const uv = Number((daily.uv_index_max || [])[0]);
  const uvText = !Number.isFinite(uv) ? '—' : uv < 3 ? '低' : uv < 6 ? '中等' : uv < 8 ? '高' : '很高';
  setWx('[data-wx-uv]', `紫外线 ${uvText}`);
  setWx('[data-wx-uv-sub]', Number.isFinite(uv) ? `UV 指数 ${uv.toFixed(1)}` : '暂无数据');

  const week = root()?.querySelector('[data-wx-week]');
  if (week) {
    const names = ['今天', '明天', '后天'];
    week.innerHTML = (daily.time || []).slice(0, 5).map((t, i) => {
      const d = new Date(`${t}T00:00:00`);
      const label = names[i] || `周${'日一二三四五六'[d.getDay()]}`;
      const di = weatherInfo((daily.weather_code || [])[i]);
      return `<div><span>${label}</span><b>${di.icon} ${di.text}</b><i>${roundTemp((daily.temperature_2m_max || [])[i])} / ${roundTemp((daily.temperature_2m_min || [])[i])}</i></div>`;
    }).join('');
  }
  setWx('[data-wx-src]', '实时天气 · Open-Meteo');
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
  const base = new Date();
  base.setDate(1);
  base.setMonth(base.getMonth() + calOffset);
  const year = base.getFullYear();
  const month = base.getMonth();
  const firstDow = (new Date(year, month, 1).getDay() + 6) % 7;
  const total = new Date(year, month + 1, 0).getDate();
  const prevTotal = new Date(year, month, 0).getDate();
  const today = new Date();
  const cells = [];
  const events = {
    5: ['10:00 周会'],
    12: ['14:30 客户沟通', '16:00 评审'],
    18: ['09:30 项目同步'],
    23: ['15:00 分享会'],
  };
  for (let i = 0; i < 42; i++) {
    let day;
    let muted = false;
    let m = month;
    let y = year;
    if (i < firstDow) {
      day = prevTotal - firstDow + i + 1;
      muted = true;
      m = month - 1;
    } else if (i >= firstDow + total) {
      day = i - firstDow - total + 1;
      muted = true;
      m = month + 1;
    } else {
      day = i - firstDow + 1;
    }
    const date = new Date(y, m, day);
    const isToday = !muted && date.toDateString() === today.toDateString();
    const ev = !muted && events[day] ? events[day].map((x) => `<span>${x}</span>`).join('') : '';
    cells.push(`<div class="boss-cal-cell${isToday ? ' is-today' : ''}${muted ? ' is-muted' : ''}"><b>${day}</b>${ev}</div>`);
  }
  const label = `${year} 年 ${month + 1} 月`;
  return `
  <div class="boss-app boss-calendar">
    <div class="boss-cal-title"><span>日历</span><div class="boss-cal-tabs"><span>日</span><span>周</span><span class="is-on">月</span></div><div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div></div>
    <div class="boss-cal-sub">
      <button type="button" class="boss-cal-nav" data-boss-cal="-1" aria-label="上个月">‹</button>
      <b>${label}</b>
      <button type="button" class="boss-cal-nav" data-boss-cal="1" aria-label="下个月">›</button>
      <span>今天 · 周${'日一二三四五六'[today.getDay()]}</span>
    </div>
    <div class="boss-cal-head">${days.map((d) => `<span>周${d}</span>`).join('')}</div>
    <div class="boss-cal-grid">${cells.join('')}</div>
  </div>`;
}
