/* Kumo：线路节点。
   桌面版：主进程拉起 sing-box 内核，在本机起一个混合代理，程序请求走这条线路。
   手机版：应用内起不了内核（Android 要 libbox + VPN 服务，iOS 要 NetworkExtension 能力），
           所以这里负责订阅、节点、测速与选路，连接交给系统里的 VPN 客户端（v2rayNG / Shadowrocket 等），
           连上之后程序的流量自然跟着系统 VPN 走。 */
import { esc, toast } from './ui.js';
import { getKV, setKV } from './db.js';
import { parseNodes, toLink } from './kumo-parse.js';

const S = {
  inited: false,
  desktop: false,
  core: false,
  running: false,
  port: 0,
  current: null,
  nodes: [],
  ms: new Map(),
  busy: '',
  subs: [],
  auto: true,
  probe: null,
  logs: [],
  testing: false,
  loading: false,
};

const SETTINGS_KEY = 'kumo.settings';
/* 图标直接内联：不再依赖外部图片 + 蒙版，手机上个别 WebView 会把蒙版图吞掉 */
const KUMO_ICON = '<svg viewBox="0 0 24 24" fill="none"><circle cx="5.6" cy="12" r="2.1" stroke="currentColor" stroke-width="1.5"/><circle cx="18.4" cy="6.2" r="2.1" stroke="currentColor" stroke-width="1.5"/><circle cx="18.4" cy="17.8" r="2.1" stroke="currentColor" stroke-width="1.5"/><path d="M7.6 11.2 16.3 7.1M7.6 12.8l8.7 4.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const api = () => (window.manbox && window.manbox.kumo) || null;
const shell = () => document.getElementById('kumo-shell');
const pick = (sel) => { const el = shell(); return el ? el.querySelector(sel) : null; };

const PROTO = { shadowsocks: 'SS', vmess: 'VMess', vless: 'VLESS', trojan: 'Trojan', hysteria2: 'Hy2', socks: 'SOCKS', http: 'HTTP' };
const msText = (ms) => (ms == null ? '—' : ms < 0 ? '超时' : ms + ' ms');
const msClass = (ms) => (ms == null ? '' : ms < 0 || ms > 700 ? 'is-bad' : ms <= 250 ? 'is-good' : 'is-mid');

/* 手机端用的公开节点源：与主进程保持一致（镜像在前） */
const PUBLIC_SOURCES = [
  ['https://cdn.jsdelivr.net/gh/barry-far/V2ray-Config@main/All_Configs_Sub.txt',
    'https://gcore.jsdelivr.net/gh/barry-far/V2ray-Config@main/All_Configs_Sub.txt',
    'https://raw.githubusercontent.com/barry-far/V2ray-config/main/All_Configs_Sub.txt'],
  ['https://cdn.jsdelivr.net/gh/roosterkid/openproxylist@main/V2RAY_RAW.txt',
    'https://raw.githubusercontent.com/roosterkid/openproxylist/refs/heads/main/V2RAY_RAW.txt'],
  ['https://cdn.jsdelivr.net/gh/ShatakVPN/ConfigForge-V2Ray@main/configs/all.txt',
    'https://raw.githubusercontent.com/ShatakVPN/ConfigForge-V2Ray/main/configs/all.txt'],
  ['https://cdn.jsdelivr.net/gh/F0rc3Run/F0rc3Run@main/Best-Results/proxies.txt',
    'https://raw.githubusercontent.com/F0rc3Run/F0rc3Run/main/Best-Results/proxies.txt'],
];
const PROBE_URLS = ['https://app-api.pixiv.net/', 'https://i.pximg.net/', 'https://www.google.com/'];

function sorted() {
  const rank = (n) => {
    const ms = S.ms.get(n.id);
    return ms == null || ms < 0 ? 99999 : ms;
  };
  return S.nodes.slice().sort((a, b) => rank(a) - rank(b));
}

/* ---------- 手机端：直接用浏览器的网络能力 ---------- */
async function fetchText(url, timeout = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'text/plain, application/json, */*' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function timeFetch(url, timeout = 3500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const started = performance.now();
  try {
    await fetch(url, { mode: 'no-cors', signal: ctrl.signal, cache: 'no-store' });
    return Math.round(performance.now() - started);
  } catch (e) {
    return -1;
  } finally {
    clearTimeout(timer);
  }
}

async function mobileLatency(nodes) {
  const list = nodes.slice(0, 150);
  const out = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length) {
      const n = list[cursor++];
      const scheme = n.tls || Number(n.port) === 443 ? 'https' : 'http';
      out.push({ id: n.id, ms: await timeFetch(scheme + '://' + n.server + ':' + n.port + '/') });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return out;
}

async function mobileNodes(subs) {
  const errors = [];
  const all = [];
  const seen = new Set();
  const one = async (urls) => {
    for (const url of urls) {
      try {
        const nodes = parseNodes(await fetchText(url), url);
        if (!nodes.length) { errors.push(url + '：没有可用节点'); continue; }
        nodes.forEach((n) => {
          const key = [n.type, n.server, n.port, n.uuid || n.password || n.method || ''].join('|');
          if (seen.has(key) || all.length >= 400) return;
          seen.add(key);
          all.push(n);
        });
        return;
      } catch (e) {
        errors.push(url + '：' + (e.message || e));
      }
    }
  };
  await Promise.all([...PUBLIC_SOURCES.map(one), ...(subs || []).map((url) => one([url]))].map((p) => p.catch(() => {})));
  return { nodes: all, errors };
}

async function mobileProbe() {
  const results = [];
  for (const url of PROBE_URLS) {
    const host = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
    results.push({ host, ms: await timeFetch(url, 5000) });
  }
  const ok = results.filter((x) => x.ms >= 0);
  return {
    results,
    avg: ok.length ? Math.round(ok.reduce((sum, x) => sum + x.ms, 0) / ok.length) : -1,
    failed: results.length - ok.length,
  };
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try { document.execCommand('copy'); } catch (e) { /* 复制不了就算了 */ }
  area.remove();
}

/* ---------- 状态 ---------- */
async function refreshStatus() {
  const a = api();
  if (!a) {
    S.desktop = false;
    const saved = await getKV(SETTINGS_KEY, {}).catch(() => ({})) || {};
    if (Array.isArray(saved.subscriptions)) S.subs = saved.subscriptions;
    if (typeof saved.auto === 'boolean') S.auto = saved.auto;
    if (saved.current) S.current = saved.current;
    paint();
    return;
  }
  S.desktop = true;
  const st = await a.status().catch(() => null);
  if (!st) return;
  S.core = !!st.coreInstalled;
  S.running = !!st.running;
  S.port = st.port;
  if (st.node) S.current = st.node;
  S.logs = st.logs || [];
  const saved = st.settings || {};
  if (Array.isArray(saved.subscriptions)) S.subs = saved.subscriptions;
  if (typeof saved.auto === 'boolean') S.auto = saved.auto;
  paint();
}

async function saveSettings(patch) {
  const a = api();
  if (a) { await a.settings(patch).catch(() => {}); return; }
  const cur = await getKV(SETTINGS_KEY, {}).catch(() => ({})) || {};
  await setKV(SETTINGS_KEY, { ...cur, ...patch }).catch(() => {});
}

async function loadNodes() {
  if (S.loading) return;
  S.loading = true;
  S.busy = '正在拉取节点…';
  paint();
  try {
    const out = api() ? await api().nodes(S.subs) : await mobileNodes(S.subs);
    S.nodes = out.nodes || [];
    S.ms = new Map();
    if (out.errors && out.errors.length) console.warn('[kumo] 部分节点源失败：', out.errors);
    S.busy = S.nodes.length ? '已拉到 ' + S.nodes.length + ' 个节点，正在测速…' : '没有拉到节点，换个网络再试，或加一个订阅';
    paint();
    if (S.nodes.length) await testAll(true);
  } catch (e) {
    S.busy = '拉取失败：' + (e.message || e);
  } finally {
    S.loading = false;
    paint();
  }
}

async function testAll(quiet) {
  if (!S.nodes.length || S.testing) return;
  S.testing = true;
  if (!quiet) { S.busy = '正在测速…'; paint(); }
  try {
    const res = api() ? await api().latency(S.nodes) : await mobileLatency(S.nodes);
    const map = new Map();
    (res || []).forEach((r) => map.set(r.id, r.ms));
    S.ms = map;
    S.busy = '';
  } catch (e) {
    S.busy = '测速失败：' + (e.message || e);
  } finally {
    S.testing = false;
    paint();
  }
}

async function connect(node) {
  const a = api();
  if (!a) {
    /* 手机端：只记录「当前节点」，实际连接交给系统客户端 */
    S.current = node;
    await saveSettings({ current: node });
    paint();
    return;
  }
  if (!S.core) { toast('先下载内核', 2600); return; }
  S.busy = '正在连接 ' + (node.name || node.server) + '…';
  paint();
  const out = await a.start(node).catch((e) => ({ ok: false, error: String(e) }));
  if (!out || !out.ok) {
    S.busy = '连接失败：' + ((out && out.error) || '未知错误');
    paint();
    return;
  }
  S.current = node;
  S.running = true;
  S.port = out.port;
  S.busy = '';
  const p = await a.ping().catch(() => null);
  if (p && p.ok) S.ms.set(node.id, p.ms);
  toast('已走线路：' + (node.name || node.server) + (p && p.ok ? ' · ' + p.ms + ' ms' : ''), 3200);
  paint();
}

async function disconnect() {
  const a = api();
  if (a) await a.stop().catch(() => {});
  S.running = false;
  S.busy = '';
  paint();
  toast(a ? '已恢复直连' : '已取消选择', 2200);
}

async function autoPick(silent) {
  const usable = sorted().filter((n) => S.ms.get(n.id) > 0);
  if (!usable.length) {
    if (!silent) toast('没有测出可用节点，先点「测速」', 2600);
    return null;
  }
  await connect(usable[0]);
  return usable[0];
}

async function probeNetwork(allowAuto) {
  const a = api();
  const out = a ? await a.probe().catch(() => null) : await mobileProbe().catch(() => null);
  if (!out) return;
  S.probe = out;
  const bad = out.avg < 0 || out.avg > 700 || out.failed > 0;
  if (allowAuto && bad && S.auto && !S.running && S.nodes.length) {
    const best = await autoPick(true);
    if (best) {
      if (a) toast('网络不太好，已自动换到最快线路', 3600);
      else toast('网络不太好，最快线路：' + (best.name || best.server) + '（点「用系统客户端打开」）', 4200);
    }
  }
  paint();
}

function openInClient() {
  const link = toLink(S.current);
  if (!link) { toast('先选一个节点', 2200); return; }
  try { window.open(link, '_blank'); } catch (e) { /* WebView 不给跳就靠剪贴板 */ }
  copyText(link);
  toast('已尝试用系统客户端打开，链接也复制好了', 3200);
}

function paint() {
  const el = shell();
  if (!el) return;
  const cur = S.current;
  const list = sorted();
  const usable = list.filter((n) => S.ms.get(n.id) > 0).length;
  const probeText = !S.probe ? '未检测' : S.probe.avg < 0 ? '连不上' : S.probe.avg + ' ms';
  const connected = S.desktop ? S.running : false;
  const link = cur ? toLink(cur) : '';
  el.innerHTML = `
    <div class="km">
      <div class="km-head">
        <span class="km-ico" aria-hidden="true">${KUMO_ICON}</span>
        <div>
          <div class="km-title">Kumo</div>
          <div class="km-sub">${connected && cur ? '已连接 · ' + esc(cur.name || cur.server) : (cur ? '已选 · ' + esc(cur.name || cur.server) : '未连接 · 当前直连')}</div>
        </div>
        <span class="km-pill ${connected ? 'is-on' : ''}">${connected ? '线路已开' : (S.desktop ? '直连' : '交给系统客户端')}</span>
      </div>

      ${S.desktop ? '' : `
      <section class="km-card">
        <h3>手机端怎么连</h3>
        <div class="km-note">这里负责订阅、节点、测速与选路；连接交给系统里的 VPN 客户端（v2rayNG / Shadowrocket / sing-box 等），连上后程序的流量会跟着系统 VPN 走。应用内直接起内核还没做：Android 需要把 sing-box 的 libbox 与 VpnService 一起打进包里（要单独做原生服务并在真机上验证），iOS 的 NetworkExtension 必须用付费开发者账号签名才能携带，未签名包带不了。</div>
        <div class="km-row">
          <button class="km-btn is-primary" data-act="open-client" ${cur ? '' : 'disabled'}>用系统客户端打开</button>
          <button class="km-btn" data-act="copy-link" ${cur ? '' : 'disabled'}>复制链接</button>
        </div>
        ${link ? '<div class="km-link" data-act="copy-link">' + esc(link) + '</div>' : ''}
      </section>`}

      <section class="km-card">
        <div class="km-row">
          <button class="km-btn is-primary" data-act="toggle">${connected ? '断开线路' : '连接最快线路'}</button>
          <button class="km-btn" data-act="auto">自动选最快</button>
          <button class="km-btn" data-act="test" ${S.testing ? 'disabled' : ''}>测速</button>
          <button class="km-btn" data-act="refresh" ${S.loading ? 'disabled' : ''}>刷新节点</button>
          <button class="km-btn" data-act="probe">检测网络</button>
        </div>
        <div class="km-stat">
          <div><b>直连质量</b><span>${probeText}</span></div>
          <div><b>节点</b><span>${S.nodes.length}</span></div>
          <div><b>可用</b><span>${usable}</span></div>
          <div><b>当前延迟</b><span>${cur && S.ms.has(cur.id) ? msText(S.ms.get(cur.id)) : '—'}</span></div>
        </div>
        <label class="km-switch">
          <input type="checkbox" data-act="auto-mode" ${S.auto ? 'checked' : ''}>
          <span>网络不好时自动选最快线路</span>
        </label>
        ${S.busy ? '<div class="km-busy">' + esc(S.busy) + '</div>' : ''}
      </section>

      <section class="km-card">
        <h3>节点</h3>
        <div class="km-list">
          ${list.length ? list.slice(0, 200).map((n) => {
            const ms = S.ms.has(n.id) ? S.ms.get(n.id) : null;
            const on = cur && cur.id === n.id;
            return '<div class="km-node' + (on ? ' is-on' : '') + '" data-act="pick" data-id="' + esc(n.id) + '">'
              + '<span class="km-proto">' + esc(PROTO[n.type] || n.type) + '</span>'
              + '<span class="km-name">' + esc(n.name || n.server) + '</span>'
              + '<span class="km-meta">' + esc(n.server) + ':' + Number(n.port) + '</span>'
              + '<span class="km-ms ' + msClass(ms) + '">' + msText(ms) + '</span>'
              + '</div>';
          }).join('') : '<div class="km-empty">还没有节点，点「刷新节点」拉一次</div>'}
        </div>
      </section>

      <section class="km-card">
        <h3>订阅</h3>
        <textarea class="km-text" data-act="subs" placeholder="一行一个订阅地址（base64 订阅，或 vless / vmess / trojan / ss / hy2 分享链接）">${esc(S.subs.join('\n'))}</textarea>
        <div class="km-row"><button class="km-btn" data-act="save-subs">保存订阅</button></div>
      </section>

      ${S.desktop ? `
      <section class="km-card">
        <h3>内核</h3>
        <div class="km-row">
          <span class="km-core">${S.core ? 'sing-box 已就绪' : '还没下载内核'}</span>
          <button class="km-btn" data-act="install-core">${S.core ? '重新下载' : '下载内核'}</button>
          <button class="km-btn" data-act="speed" ${S.running ? '' : 'disabled'}>测下载速度</button>
        </div>
        <div class="km-log">${esc(S.logs.slice(-12).join('\n'))}</div>
      </section>` : ''}
    </div>`;
}

function bind() {
  const el = shell();
  if (!el) return;
  el.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    if (act === 'pick') {
      const node = S.nodes.find((x) => x.id === t.dataset.id);
      if (node) await connect(node);
      return;
    }
    if (act === 'toggle') { if (S.running) await disconnect(); else await autoPick(false); return; }
    if (act === 'auto') { await autoPick(false); return; }
    if (act === 'test') { await testAll(false); return; }
    if (act === 'refresh') { await loadNodes(); return; }
    if (act === 'probe') { await probeNetwork(true); return; }
    if (act === 'open-client') { openInClient(); return; }
    if (act === 'copy-link') {
      const link = toLink(S.current);
      if (link) { copyText(link); toast('链接已复制', 1800); }
      return;
    }
    if (act === 'save-subs') {
      const box = pick('[data-act="subs"]');
      S.subs = String((box && box.value) || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      await saveSettings({ subscriptions: S.subs });
      toast('订阅已保存', 2000);
      await loadNodes();
      return;
    }
    if (act === 'install-core' && api()) {
      S.busy = '正在下载内核…';
      paint();
      const out = await api().installCore().catch((err) => ({ ok: false, error: String(err) }));
      S.busy = out && out.ok ? '内核已就绪' : '下载失败：' + ((out && out.error) || '未知错误');
      await refreshStatus();
      return;
    }
    if (act === 'speed' && api()) {
      S.busy = '正在测下载速度…';
      paint();
      const out = await api().speed().catch((err) => ({ ok: false, error: String(err) }));
      S.busy = out && out.ok ? '下载速度 ' + out.mbps + ' Mbps' : '测速失败：' + ((out && out.error) || '未知错误');
      paint();
    }
  });
  el.addEventListener('change', async (e) => {
    const t = e.target.closest('[data-act="auto-mode"]');
    if (!t) return;
    S.auto = !!t.checked;
    await saveSettings({ auto: S.auto });
    if (S.auto) await probeNetwork(true);
  });
}

export async function initKumoView() {
  const el = shell();
  if (!el || S.inited) return;
  S.inited = true;
  bind();
  await refreshStatus();
  if (!S.nodes.length) await loadNodes(); else paint();
  probeNetwork(true);
  window.addEventListener('manbox:view', (e) => {
    if (e.detail && e.detail.view === 'kumo') refreshStatus();
  });
  /* 解锁后每隔几分钟看一眼网络，不好的话自动选最快线路 */
  setInterval(() => { if (S.auto && !S.running) probeNetwork(true); }, 5 * 60 * 1000);
}
