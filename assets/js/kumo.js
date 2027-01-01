/* Kumo：线路节点。节点来自公开列表与自己的订阅，桌面版用 sing-box 内核在本机起一个混合代理。
   网络不好时自动测速并换到最快线路；手机端没有可以拉起内核的通道，只做提示。 */
import { esc, toast } from './ui.js';

const S = {
  inited: false,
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

const api = () => (window.manbox && window.manbox.kumo) || null;
const shell = () => document.getElementById('kumo-shell');
const pick = (sel) => { const el = shell(); return el ? el.querySelector(sel) : null; };

const PROTO = { shadowsocks: 'SS', vmess: 'VMess', vless: 'VLESS', trojan: 'Trojan', hysteria2: 'Hy2', socks: 'SOCKS', http: 'HTTP' };
const msText = (ms) => (ms == null ? '—' : ms < 0 ? '超时' : ms + ' ms');
const msClass = (ms) => (ms == null ? '' : ms < 0 || ms > 700 ? 'is-bad' : ms <= 250 ? 'is-good' : 'is-mid');

function sorted() {
  const rank = (n) => {
    const ms = S.ms.get(n.id);
    return ms == null || ms < 0 ? 99999 : ms;
  };
  return S.nodes.slice().sort((a, b) => rank(a) - rank(b));
}

async function refreshStatus() {
  const a = api();
  if (!a) return;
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

async function loadNodes() {
  const a = api();
  if (!a || S.loading) return;
  S.loading = true;
  S.busy = '正在拉取节点…';
  paint();
  try {
    const out = await a.nodes(S.subs);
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
  const a = api();
  if (!a || !S.nodes.length || S.testing) return;
  S.testing = true;
  if (!quiet) { S.busy = '正在测速…'; paint(); }
  try {
    const res = await a.latency(S.nodes);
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
  if (!a) return;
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
  if (!a) return;
  await a.stop().catch(() => {});
  S.running = false;
  S.busy = '';
  paint();
  toast('已恢复直连', 2200);
}

async function autoPick(silent) {
  const usable = sorted().filter((n) => S.ms.get(n.id) > 0);
  if (!usable.length) {
    if (!silent) toast('没有测出可用节点，先点「测速」', 2600);
    return;
  }
  await connect(usable[0]);
}

async function probeNetwork(allowAuto) {
  const a = api();
  if (!a) return;
  const out = await a.probe().catch(() => null);
  if (!out) return;
  S.probe = out;
  const bad = out.avg < 0 || out.avg > 700 || out.failed > 0;
  if (allowAuto && bad && S.auto && !S.running && S.nodes.length) {
    await autoPick(true);
    toast('网络不太好，已自动换到最快线路', 3600);
  }
  paint();
}

async function saveSettings(patch) {
  const a = api();
  if (!a) return;
  await a.settings(patch).catch(() => {});
}

function paint() {
  const el = shell();
  if (!el) return;
  if (!api()) {
    el.innerHTML = '<div class="km"><div class="km-card"><div class="km-empty">线路功能只在桌面版可用</div></div></div>';
    return;
  }
  const cur = S.current;
  const list = sorted();
  const usable = list.filter((n) => S.ms.get(n.id) > 0).length;
  const probeText = !S.probe ? '未检测' : S.probe.avg < 0 ? '连不上' : S.probe.avg + ' ms';
  el.innerHTML = `
    <div class="km">
      <div class="km-head">
        <i class="km-ico" aria-hidden="true"></i>
        <div>
          <div class="km-title">Kumo</div>
          <div class="km-sub">${S.running && cur ? '已连接 · ' + esc(cur.name || cur.server) : '未连接 · 当前直连'}</div>
        </div>
        <span class="km-pill ${S.running ? 'is-on' : ''}">${S.running ? '线路已开' : '直连'}</span>
      </div>

      <section class="km-card">
        <div class="km-row">
          <button class="km-btn is-primary" data-act="toggle">${S.running ? '断开线路' : '连接最快线路'}</button>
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
          <span>网络不好时自动换到最快线路</span>
        </label>
        ${S.busy ? '<div class="km-busy">' + esc(S.busy) + '</div>' : ''}
      </section>

      <section class="km-card">
        <h3>节点</h3>
        <div class="km-list">
          ${list.length ? list.slice(0, 200).map((n) => {
            const ms = S.ms.has(n.id) ? S.ms.get(n.id) : null;
            const on = cur && cur.id === n.id && S.running;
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

      <section class="km-card">
        <h3>内核</h3>
        <div class="km-row">
          <span class="km-core">${S.core ? 'sing-box 已就绪' : '还没下载内核'}</span>
          <button class="km-btn" data-act="install-core">${S.core ? '重新下载' : '下载内核'}</button>
          <button class="km-btn" data-act="speed" ${S.running ? '' : 'disabled'}>测下载速度</button>
        </div>
        <div class="km-log">${esc(S.logs.slice(-12).join('\n'))}</div>
      </section>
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
    if (act === 'save-subs') {
      const box = pick('[data-act="subs"]');
      S.subs = String((box && box.value) || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      await saveSettings({ subscriptions: S.subs });
      toast('订阅已保存', 2000);
      await loadNodes();
      return;
    }
    if (act === 'install-core') {
      S.busy = '正在下载内核…';
      paint();
      const out = await api().installCore().catch((e) => ({ ok: false, error: String(e) }));
      S.busy = out && out.ok ? '内核已就绪' : '下载失败：' + ((out && out.error) || '未知错误');
      await refreshStatus();
      return;
    }
    if (act === 'speed') {
      S.busy = '正在测下载速度…';
      paint();
      const out = await api().speed().catch((e) => ({ ok: false, error: String(e) }));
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
  if (!api()) { paint(); return; }
  await refreshStatus();
  if (!S.nodes.length) await loadNodes(); else paint();
  probeNetwork(true);
  window.addEventListener('manbox:view', (e) => {
    if (e.detail && e.detail.view === 'kumo') refreshStatus();
  });
  /* 解锁后每隔几分钟看一眼网络，不好的话自动换线 */
  setInterval(() => { if (S.auto && !S.running) probeNetwork(true); }, 5 * 60 * 1000);
}
