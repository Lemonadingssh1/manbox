/* 老板模式的伪装界面：外壳（壁纸 / 窗口 / 任务栏 / 开始菜单 / 右键菜单）
   加三个主力应用（表格 / 记事本 / 计算器）。其它应用沿用 boss.js 里的旧实现。
   目标：看起来像真的在干活，而且能真的操作——单元格能改、能求和排序，编辑器能查字，计算器有历史。 */

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const BOSS_STYLE_TITLES = {
  sheet: '季度经营分析.xlsx - 表格',
  notepad: '无标题 - 记事本',
  calculator: '计算器',
};

const APPS = [
  { id: 'sheet', name: '表格', icon: '▦' },
  { id: 'notepad', name: '记事本', icon: '▤' },
  { id: 'calculator', name: '计算器', icon: '▣' },
  { id: 'terminal', name: '终端', icon: '▸' },
  { id: 'code', name: 'VS Code', icon: '◇' },
  { id: 'explorer', name: '文件资源管理器', icon: '▤' },
  { id: 'weather', name: '天气', icon: '☀' },
  { id: 'calendar', name: '日历', icon: '▦' },
  { id: 'settingsapp', name: '设置', icon: '⚙' },
];

const clockText = () => new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

/* ---------- 表格数据 ---------- */
const SHEETS = [
  {
    name: '经营',
    head: ['项目', '1月', '2月', '3月', '4月', '5月', '6月', '合计'],
    rows: [
      ['营业收入', 128.4, 131.2, 142.7, 138.9, 151.3, 163.8],
      ['营业成本', 76.2, 78.9, 84.1, 82.6, 89.4, 96.2],
      ['毛利', 52.2, 52.3, 58.6, 56.3, 61.9, 67.6],
      ['销售费用', 12.4, 12.9, 13.6, 13.1, 14.2, 15.1],
      ['管理费用', 8.6, 8.7, 9.1, 8.9, 9.3, 9.8],
      ['研发费用', 10.2, 10.6, 11.4, 11.9, 12.6, 13.4],
      ['净利润', 21.0, 20.1, 24.5, 22.4, 25.8, 29.3],
    ],
    tail: ['备注', '', '', '', '', '', '', ''],
  },
  {
    name: '预算',
    head: ['科目', '预算', '实际', '差额', '执行率', '', '', ''],
    rows: [
      ['市场推广', 32.0, 29.6, 2.4, 0.925],
      ['差旅报销', 8.5, 9.4, -0.9, 1.106],
      ['设备采购', 15.0, 14.2, 0.8, 0.947],
      ['软件订阅', 6.2, 6.2, 0, 1],
      ['培训费用', 3.6, 3.1, 0.5, 0.861],
    ],
    tail: ['合计', '', '', '', '', '', '', ''],
  },
  {
    name: '明细',
    head: ['客户', '地区', '订单数', '金额', '回款', '状态', '', ''],
    rows: [
      ['华东经销商', '上海', 42, 86.5, 86.5, '已结清'],
      ['华北经销商', '北京', 31, 64.2, 52.0, '部分回款'],
      ['华南经销商', '广州', 27, 55.8, 55.8, '已结清'],
      ['西南经销商', '成都', 18, 36.4, 20.0, '待回款'],
      ['线上渠道', '全国', 96, 128.9, 128.9, '已结清'],
    ],
    tail: ['合计', '', '', '', '', '', '', ''],
  },
];

const COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
const state = {
  sheet: 0,
  sel: { r: 1, c: 1 },
  range: null,
  data: null,
  notepad: { font: 14, wrap: true },
  calc: { history: [], mem: 0 },
};

function sheetData() {
  if (!state.data) state.data = SHEETS.map((s) => ({ head: s.head.slice(), rows: s.rows.map((r) => r.slice()), tail: s.tail.slice() }));
  return state.data[state.sheet];
}

function cellText(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number') {
    if (Math.abs(v) < 1 && v !== 0) return (v * 100).toFixed(1) + '%';
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  }
  return String(v);
}

function cellAddr(r, c) {
  return COLS[c] + (r + 1);
}

function readCell(r, c) {
  const d = sheetData();
  if (r === 0) return d.head[c] || '';
  if (r >= 1 && r <= d.rows.length) return d.rows[r - 1][c];
  if (r === d.rows.length + 1) return d.tail[c] || '';
  return '';
}

function writeCell(r, c, value) {
  const d = sheetData();
  const num = Number(value);
  const v = value === '' ? '' : (Number.isFinite(num) && String(num) === String(value).trim() ? num : value);
  if (r === 0) { d.head[c] = v; return; }
  if (r >= 1 && r <= d.rows.length) { d.rows[r - 1][c] = v; return; }
  if (r === d.rows.length + 1) { d.tail[c] = v; return; }
}

const TOTAL_ROWS = 14;

function renderSheet() {
  const d = sheetData();
  const rows = [];
  for (let r = 0; r < TOTAL_ROWS; r++) {
    const cells = [];
    for (let c = 0; c < COLS.length; c++) {
      const v = readCell(r, c);
      const cls = ['boss-cell'];
      if (r === 0) cls.push('is-head');
      if (r === d.rows.length + 1) cls.push('is-tail');
      if (typeof v === 'number') cls.push('is-num');
      cells.push(`<div class="${cls.join(' ')}" data-sheet-cell data-r="${r}" data-c="${c}">${esc(cellText(v))}</div>`);
    }
    rows.push(`<div class="boss-row"><div class="boss-rownum">${r + 1}</div>${cells.join('')}</div>`);
  }
  return `
  <div class="boss-app boss-sheet">
    <div class="boss-sheet-tabs"><span class="is-on">开始</span><span>插入</span><span>公式</span><span>数据</span><span>视图</span></div>
    <div class="boss-sheet-toolbar">
      <button type="button" data-sheet="sum">Σ 求和</button>
      <button type="button" data-sheet="avg">平均</button>
      <button type="button" data-sheet="sort-asc">升序</button>
      <button type="button" data-sheet="sort-desc">降序</button>
      <span class="boss-sheet-sep"></span>
      <button type="button" data-sheet="bold"><b>B</b></button>
      <button type="button" data-sheet="pct">%</button>
      <button type="button" data-sheet="yen">¥</button>
      <button type="button" data-sheet="clear">清除格式</button>
      <span class="boss-sheet-file">季度经营分析.xlsx</span>
    </div>
    <div class="boss-sheet-formula">
      <span data-sheet-ref>A1</span>
      <input data-sheet-formula spellcheck="false" autocomplete="off" placeholder="在此输入内容，回车写入单元格" />
    </div>
    <div class="boss-sheet-grid" data-sheet-grid tabindex="0">
      <div class="boss-row boss-rowhead"><div class="boss-rownum"></div>${COLS.map((c) => `<div class="boss-colhead">${c}</div>`).join('')}</div>
      ${rows.join('')}
    </div>
    <div class="boss-sheet-foot">
      <div class="boss-sheet-sheets">${SHEETS.map((s, i) => `<span data-sheet-tab="${i}" class="${i === state.sheet ? 'is-on' : ''}">${esc(s.name)}</span>`).join('')}</div>
      <div class="boss-sheet-stat" data-sheet-stat>就绪</div>
    </div>
  </div>`;
}

function selection() {
  const a = state.sel;
  const b = state.range || a;
  return {
    r1: Math.min(a.r, b.r), r2: Math.max(a.r, b.r),
    c1: Math.min(a.c, b.c), c2: Math.max(a.c, b.c),
  };
}

function selectionStats() {
  const s = selection();
  const nums = [];
  let count = 0;
  for (let r = s.r1; r <= s.r2; r++) {
    for (let c = s.c1; c <= s.c2; c++) {
      const v = readCell(r, c);
      if (v !== '' && v != null) count += 1;
      if (typeof v === 'number') nums.push(v);
    }
  }
  const sum = nums.reduce((acc, n) => acc + n, 0);
  return { count, sum, avg: nums.length ? sum / nums.length : 0, nums: nums.length };
}

function paintSelection() {
  const root = document.getElementById('boss-root');
  if (!root) return;
  const s = selection();
  root.querySelectorAll('[data-sheet-cell]').forEach((cell) => {
    const r = Number(cell.dataset.r);
    const c = Number(cell.dataset.c);
    const inRange = r >= s.r1 && r <= s.r2 && c >= s.c1 && c <= s.c2;
    cell.classList.toggle('is-sel', inRange);
    cell.classList.toggle('is-cursor', r === state.sel.r && c === state.sel.c);
  });
  const ref = root.querySelector('[data-sheet-ref]');
  if (ref) ref.textContent = cellAddr(state.sel.r, state.sel.c);
  const input = root.querySelector('[data-sheet-formula]');
  if (input && document.activeElement !== input) input.value = String(readCell(state.sel.r, state.sel.c) ?? '');
  const stat = root.querySelector('[data-sheet-stat]');
  if (stat) {
    const st = selectionStats();
    stat.textContent = st.nums
      ? `求和 ${st.sum.toFixed(1)}　平均 ${st.avg.toFixed(1)}　计数 ${st.count}`
      : `计数 ${st.count}`;
  }
}

function moveCursor(dr, dc, extend) {
  const r = Math.max(0, Math.min(TOTAL_ROWS - 1, state.sel.r + dr));
  const c = Math.max(0, Math.min(COLS.length - 1, state.sel.c + dc));
  if (extend) { if (!state.range) state.range = { r: state.sel.r, c: state.sel.c }; } else state.range = null;
  state.sel = { r, c };
  paintSelection();
}

function applySheetAction(action) {
  const d = sheetData();
  if (action === 'sum' || action === 'avg') {
    const st = selectionStats();
    if (!st.nums) return;
    const value = action === 'sum' ? Number(st.sum.toFixed(1)) : Number(st.avg.toFixed(1));
    const target = Math.min(TOTAL_ROWS - 1, selection().r2 + 1);
    writeCell(target, state.sel.c, value);
  } else if (action === 'sort-asc' || action === 'sort-desc') {
    const col = state.sel.c;
    const dir = action === 'sort-asc' ? 1 : -1;
    d.rows.sort((a, b) => {
      const av = a[col];
      const bv = b[col];
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av ?? '').localeCompare(String(bv ?? ''), 'zh-CN') * dir;
    });
  } else if (action === 'bold' || action === 'pct' || action === 'yen' || action === 'clear') {
    const root = document.getElementById('boss-root');
    const s = selection();
    root?.querySelectorAll('[data-sheet-cell]').forEach((cell) => {
      const r = Number(cell.dataset.r);
      const c = Number(cell.dataset.c);
      if (r < s.r1 || r > s.r2 || c < s.c1 || c > s.c2) return;
      if (action === 'clear') cell.classList.remove('is-bold', 'is-pct', 'is-yen');
      else cell.classList.toggle('is-' + action);
    });
    return;
  }
  rerenderApp();
}

function rerenderApp() {
  const root = document.getElementById('boss-root');
  if (!root) return;
  const holder = root.querySelector('.boss-app');
  if (!holder) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = renderSheet().trim();
  const next = wrap.firstElementChild;
  holder.replaceWith(next);
  paintSelection();
}

/* ---------- 记事本 ---------- */
const NOTE_TEXT = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}

今天的待办：
- 整理本周的会议记录
- 把报销单拍照发给财务
- 下午三点前回复邮件
- 下班前备份项目文件

临时笔记：
接口文档还差最后两页，明天上午补齐。会议改到周四下午，记得提前订会议室。`;
};

function renderNotepad() {
  return `
  <div class="boss-app boss-notepad">
    <div class="boss-menubar">
      <span class="boss-appicon">▤</span>
      <b>无标题 - 记事本</b>
      <div class="boss-menu"><span>文件</span><span>编辑</span><span>格式</span><span>查看</span><span>帮助</span></div>
      <div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div>
    </div>
    <div class="boss-np-toolbar">
      <button type="button" data-np="new">新建</button>
      <button type="button" data-np="save">保存</button>
      <span class="boss-sheet-sep"></span>
      <button type="button" data-np="wrap">自动换行</button>
      <button type="button" data-np="find">查找</button>
      <button type="button" data-np="date">时间/日期</button>
      <span class="boss-sheet-sep"></span>
      <button type="button" data-np="font-">A−</button>
      <button type="button" data-np="font+">A+</button>
    </div>
    <div class="boss-np-find" data-np-findbar hidden>
      <input data-np-find spellcheck="false" placeholder="查找内容" />
      <span data-np-count>0 个匹配</span>
      <button type="button" data-np="findnext">下一个</button>
      <button type="button" data-np="findclose">×</button>
    </div>
    <div class="boss-np-body">
      <div class="boss-np-gutter" data-np-gutter></div>
      <textarea class="boss-notepad-area" data-np-area spellcheck="false">${esc(NOTE_TEXT())}</textarea>
    </div>
    <div class="boss-statusbar"><span data-np-pos>第 1 行，第 1 列</span><span data-np-chars>0 个字符</span><span>UTF-8</span><span>100%</span><span>Windows (CRLF)</span></div>
  </div>`;
}

function notepadSync() {
  const root = document.getElementById('boss-root');
  const area = root?.querySelector('[data-np-area]');
  if (!area) return;
  const gutter = root.querySelector('[data-np-gutter]');
  if (gutter) {
    const lines = area.value.split('\n').length;
    let html = '';
    for (let i = 1; i <= lines; i++) html += `<i>${i}</i>`;
    gutter.innerHTML = html;
    gutter.scrollTop = area.scrollTop;
  }
  const pos = root.querySelector('[data-np-pos]');
  if (pos) {
    const upto = area.value.slice(0, area.selectionStart || 0);
    const row = upto.split('\n').length;
    const col = upto.length - upto.lastIndexOf('\n');
    pos.textContent = `第 ${row} 行，第 ${col} 列`;
  }
  const chars = root.querySelector('[data-np-chars]');
  if (chars) chars.textContent = area.value.length + ' 个字符';
  area.style.fontSize = state.notepad.font + 'px';
  area.style.whiteSpace = state.notepad.wrap ? 'pre-wrap' : 'pre';
}

function notepadAction(action) {
  const root = document.getElementById('boss-root');
  const area = root?.querySelector('[data-np-area]');
  if (!area) return false;
  if (action === 'new') { area.value = ''; notepadSync(); return true; }
  if (action === 'save') {
    const status = root.querySelector('[data-np-pos]');
    if (status) status.textContent = '已保存到 本地文档';
    return true;
  }
  if (action === 'wrap') { state.notepad.wrap = !state.notepad.wrap; notepadSync(); return true; }
  if (action === 'font-' || action === 'font+') {
    state.notepad.font = Math.max(11, Math.min(22, state.notepad.font + (action === 'font+' ? 1 : -1)));
    notepadSync();
    return true;
  }
  if (action === 'date') {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())} ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const at = area.selectionStart || 0;
    area.value = area.value.slice(0, at) + stamp + area.value.slice(area.selectionEnd || at);
    notepadSync();
    return true;
  }
  if (action === 'find') {
    const bar = root.querySelector('[data-np-findbar]');
    if (bar) { bar.hidden = !bar.hidden; bar.querySelector('input')?.focus(); }
    return true;
  }
  if (action === 'findclose') {
    const bar = root.querySelector('[data-np-findbar]');
    if (bar) bar.hidden = true;
    return true;
  }
  if (action === 'findnext') {
    const key = root.querySelector('[data-np-find]')?.value || '';
    const count = root.querySelector('[data-np-count]');
    if (!key) { if (count) count.textContent = '0 个匹配'; return true; }
    const text = area.value;
    let total = 0;
    let at = text.indexOf(key);
    while (at >= 0) { total += 1; at = text.indexOf(key, at + key.length); }
    if (count) count.textContent = total + ' 个匹配';
    const from = (area.selectionEnd || 0);
    let next = text.indexOf(key, from);
    if (next < 0) next = text.indexOf(key);
    if (next >= 0) {
      area.focus();
      area.setSelectionRange(next, next + key.length);
    }
    notepadSync();
    return true;
  }
  return false;
}

/* ---------- 计算器 ---------- */
function renderCalc(displayValue) {
  const keys = [
    ['MC', 'MR', 'M+', 'C', '⌫'],
    ['sin', 'cos', 'tan', '%', '√'],
    ['7', '8', '9', '÷', 'x²'],
    ['4', '5', '6', '−', 'π'],
    ['1', '2', '3', '+', '='],
    ['0', '.', '±'],
  ];
  const tape = state.calc.history.slice(-4).map((h) => `<div class="boss-calc-tape-row" data-calc-reuse="${esc(h.value)}"><span>${esc(h.expr)}</span><b>${esc(h.value)}</b></div>`).join('');
  return `
  <div class="boss-app boss-calc">
    <div class="boss-calc-title"><span>计算器</span><div class="boss-winbtns"><i>—</i><i>▢</i><i>×</i></div></div>
    <div class="boss-calc-mode">标准　科学　程序员　日期计算</div>
    <div class="boss-calc-tape">${tape || '<div class="boss-calc-tape-empty">暂无历史</div>'}</div>
    <input class="boss-calc-display" value="${esc(displayValue == null ? '0' : displayValue)}" readonly aria-label="计算结果" />
    <div class="boss-calc-grid">
      ${keys.map((row) => row.map((k) => `<button type="button" data-calc="${k}" class="${k === '=' ? 'is-eq' : ''}${k === '0' ? ' is-zero' : ''}${/[0-9.]/.test(k) ? ' is-num' : ''}">${k}</button>`).join('')).join('')}
    </div>
    <div class="boss-calc-foot" data-calc-foot>${state.calc.mem ? 'M = ' + state.calc.mem : '记忆已清空'}</div>
  </div>`;
}

function calcEval(expr) {
  const safe = expr.replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-').replace(/π/g, String(Math.PI));
  if (!/^[0-9+\-*/().%\s]+$/.test(safe)) throw new Error('bad');
  return Function(`"use strict";return (${safe})`)();
}

function calcStep(display, key) {
  let expr = display.value || '';
  if (key === 'C') { display.value = '0'; return; }
  if (key === '⌫') { display.value = expr.length > 1 ? expr.slice(0, -1) : '0'; return; }
  if (key === 'MC') { state.calc.mem = 0; return; }
  if (key === 'MR') { display.value = String(state.calc.mem || 0); return; }
  if (key === 'M+') { state.calc.mem = Number((state.calc.mem + (Number(expr) || 0)).toFixed(6)); return; }
  if (key === '±') { display.value = String(-(Number(expr) || 0)); return; }
  if (key === '=') {
    try {
      const value = Number(calcEval(expr).toPrecision(12));
      state.calc.history.push({ expr, value: String(value) });
      if (state.calc.history.length > 20) state.calc.history.shift();
      display.value = String(value);
    } catch (e) {
      display.value = '错误';
    }
    return;
  }
  if (['sin', 'cos', 'tan', '√', 'x²'].includes(key)) {
    const num = Number(expr) || 0;
    const map = {
      sin: Math.sin(num * Math.PI / 180), cos: Math.cos(num * Math.PI / 180), tan: Math.tan(num * Math.PI / 180),
      '√': Math.sqrt(num), 'x²': num * num,
    };
    display.value = String(Number(map[key].toPrecision(12)));
    return;
  }
  if (expr === '0' && /[0-9.]/.test(key)) expr = '';
  display.value = expr + key;
}

function rerenderCalc(displayValue) {
  const root = document.getElementById('boss-root');
  const holder = root?.querySelector('.boss-app');
  if (!holder) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = renderCalc(displayValue).trim();
  holder.replaceWith(wrap.firstElementChild);
}

/* ---------- 外壳 ---------- */
export function renderBossDesktop(style, renderLegacyApp) {
  let app = '';
  if (style === 'sheet') app = renderSheet();
  else if (style === 'notepad') app = renderNotepad();
  else if (style === 'calculator') app = renderCalc();
  else app = renderLegacyApp ? renderLegacyApp(style) : '';
  const title = BOSS_STYLE_TITLES[style] || APPS.find((a) => a.id === style)?.name || '应用';
  const icon = APPS.find((a) => a.id === style)?.icon || '▤';
  return `
    <div class="boss-desktop">
      <div class="boss-wall"></div>
      <div class="boss-deskicons">
        ${APPS.slice(0, 5).map((a) => `<button type="button" data-boss-open="${a.id}"><i>${a.icon}</i><span>${esc(a.name)}</span></button>`).join('')}
      </div>
      <div class="boss-window" data-boss-win>
        <div class="boss-titlebar">
          <span class="boss-appicon">${icon}</span>
          <b class="boss-wintitle">${esc(title)}</b>
          <div class="boss-winbtns">
            <button type="button" data-boss-win="min" aria-label="最小化">—</button>
            <button type="button" data-boss-win="max" aria-label="最大化">▢</button>
            <button type="button" data-boss-win="close" aria-label="关闭">×</button>
          </div>
        </div>
        ${app}
      </div>
      <div class="boss-ctx" data-boss-ctx hidden>
        <button type="button" data-boss-open="sheet">打开 表格</button>
        <button type="button" data-boss-open="notepad">打开 记事本</button>
        <button type="button" data-boss-ctx="refresh">刷新</button>
        <button type="button" data-boss-ctx="sort">排序方式</button>
        <button type="button" data-boss-ctx="wall">切换壁纸</button>
      </div>
    </div>
    <div class="boss-taskbar">
      <button class="boss-start-btn" type="button" data-boss-start aria-label="开始">⊞</button>
      <div class="boss-search"><input data-boss-search spellcheck="false" placeholder="在此键入以搜索" /></div>
      <div class="boss-task-apps">
        ${APPS.slice(0, 6).map((a) => `<button type="button" data-boss-open="${a.id}" title="${esc(a.name)}" class="${style === a.id ? 'is-on' : ''}">${a.icon}</button>`).join('')}
      </div>
      <div class="boss-tray"><span>▮</span><span>▰</span><span data-boss-clock>${clockText()}</span></div>
      <div class="boss-start" id="boss-start" hidden>
        <input class="boss-start-search" data-boss-startsearch spellcheck="false" placeholder="搜索应用" />
        <div class="boss-start-head"><b>已固定</b><span>所有应用 ›</span></div>
        <div class="boss-start-grid" data-boss-startgrid>
          ${APPS.map((a) => `<button type="button" data-boss-open="${a.id}" data-name="${esc(a.name)}"><i>${a.icon}</i><span>${esc(a.name)}</span></button>`).join('')}
        </div>
        <div class="boss-start-foot"><span>本地账户</span><button type="button" data-boss-power aria-label="电源">⏻</button></div>
      </div>
    </div>`;
}

export function afterBossRender(root) {
  const clock = root.querySelector('[data-boss-clock]');
  if (clock) {
    clearInterval(root._clockTimer);
    root._clockTimer = setInterval(() => { clock.textContent = clockText(); }, 15000);
  }
  if (root.querySelector('.boss-sheet')) paintSelection();
  if (root.querySelector('.boss-notepad')) notepadSync();
  const wall = root.querySelector('.boss-wall');
  if (wall) {
    const idx = Number(root.dataset.wall || 0) % 3;
    wall.dataset.wall = String(idx);
  }
}

/* 点击：返回 true 表示已处理，外层不用再走旧逻辑 */
export function handleBossClick(root, e) {
  const win = e.target.closest('[data-boss-win]');
  if (win && e.target.closest('button[data-boss-win]')) {
    const btn = e.target.closest('button[data-boss-win]');
    const box = root.querySelector('.boss-window');
    if (box) {
      if (btn.dataset.bossWin === 'min') box.classList.toggle('is-min');
      else if (btn.dataset.bossWin === 'max') box.classList.toggle('is-max');
      else { box.classList.remove('is-min', 'is-max'); root.querySelector('.boss-deskicons')?.classList.add('is-flash'); }
    }
    return true;
  }
  if (e.target.closest('[data-boss-power]')) {
    const start = root.querySelector('#boss-start');
    if (start) start.hidden = true;
    root.querySelector('.boss-window')?.classList.add('is-min');
    return true;
  }
  if (e.target.closest('[data-boss-ctx]')) {
    const btn = e.target.closest('[data-boss-ctx] button');
    if (btn && btn.dataset.bossCtx === 'wall') {
      const wall = root.querySelector('.boss-wall');
      if (wall) {
        const next = (Number(wall.dataset.wall || 0) + 1) % 3;
        wall.dataset.wall = String(next);
        root.dataset.wall = String(next);
      }
      return true;
    }
    if (btn && btn.dataset.bossCtx === 'refresh') { root.querySelector('.boss-wall')?.classList.remove('is-flash'); return true; }
    return true;
  }
  const ctx = root.querySelector('[data-boss-ctx]');
  if (ctx && !e.target.closest('[data-boss-ctx]') && !e.target.closest('.boss-window') && !e.target.closest('.boss-taskbar')) ctx.hidden = true;

  const cell = e.target.closest('[data-sheet-cell]');
  if (cell) {
    const r = Number(cell.dataset.r);
    const c = Number(cell.dataset.c);
    if (e.shiftKey) state.range = state.range || { r: state.sel.r, c: state.sel.c };
    else state.range = null;
    state.sel = { r, c };
    paintSelection();
    return true;
  }
  const sheetTab = e.target.closest('[data-sheet-tab]');
  if (sheetTab) {
    state.sheet = Number(sheetTab.dataset.sheetTab) || 0;
    state.sel = { r: 1, c: 1 };
    state.range = null;
    rerenderApp();
    return true;
  }
  const sheetBtn = e.target.closest('[data-sheet]');
  if (sheetBtn && sheetBtn.tagName === 'BUTTON') {
    applySheetAction(sheetBtn.dataset.sheet);
    return true;
  }
  const npBtn = e.target.closest('[data-np]');
  if (npBtn && npBtn.tagName === 'BUTTON') {
    notepadAction(npBtn.dataset.np);
    return true;
  }
  const calcBtn = e.target.closest('[data-calc]');
  if (calcBtn) {
    const display = root.querySelector('.boss-calc-display');
    if (display) {
      calcStep(display, calcBtn.dataset.calc);
      if (calcBtn.dataset.calc === '=' || /^(MC|M\+)$/.test(calcBtn.dataset.calc)) rerenderCalc(display.value);
    }
    return true;
  }
  const reuse = e.target.closest('[data-calc-reuse]');
  if (reuse) {
    const display = root.querySelector('.boss-calc-display');
    if (display) display.value = reuse.dataset.calcReuse;
    return true;
  }
  return false;
}

export function handleBossKeydown(root, e) {
  const formula = e.target.closest('[data-sheet-formula]');
  if (formula && e.key === 'Enter') {
    e.preventDefault();
    writeCell(state.sel.r, state.sel.c, formula.value.trim());
    rerenderApp();
    return true;
  }
  const grid = e.target.closest('[data-sheet-grid]');
  if (grid) {
    const map = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (map[e.key]) {
      e.preventDefault();
      moveCursor(map[e.key][0], map[e.key][1], e.shiftKey);
      return true;
    }
    if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      root.querySelector('[data-sheet-formula]')?.focus();
      return true;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      writeCell(state.sel.r, state.sel.c, '');
      rerenderApp();
      return true;
    }
  }
  const area = e.target.closest('[data-np-area]');
  if (area) {
    setTimeout(notepadSync, 0);
    return false;
  }
  const display = e.target.closest('.boss-calc-display');
  if (display || root.querySelector('.boss-calc')) {
    if (e.target.closest('input')) return false;
    const key = e.key;
    if (/^[0-9.+\-*/()%]$/.test(key)) {
      const input = root.querySelector('.boss-calc-display');
      if (input) calcStep(input, key === '*' ? '×' : key === '/' ? '÷' : key === '-' ? '−' : key);
      return true;
    }
    if (key === 'Enter' || key === '=') {
      const input = root.querySelector('.boss-calc-display');
      if (input) { calcStep(input, '='); rerenderCalc(input.value); }
      return true;
    }
    if (key === 'Backspace') {
      const input = root.querySelector('.boss-calc-display');
      if (input) calcStep(input, '⌫');
      return true;
    }
  }
  return false;
}

export function handleBossInput(root, e) {
  if (e.target.closest('[data-np-area]')) { notepadSync(); return true; }
  const search = e.target.closest('[data-boss-search], [data-boss-startsearch]');
  if (search) {
    const key = search.value.trim().toLowerCase();
    const start = root.querySelector('#boss-start');
    if (search.dataset.bossStartsearch !== undefined && start && start.hidden) start.hidden = false;
    root.querySelectorAll('[data-boss-startgrid] button').forEach((btn) => {
      const name = (btn.dataset.name || '').toLowerCase();
      btn.hidden = !!key && !name.includes(key);
    });
    return true;
  }
  return false;
}

export { state as bossUiState, COLS as bossCols, readCell as bossReadCell, writeCell as bossWriteCell, TOTAL_ROWS as bossTotalRows };
