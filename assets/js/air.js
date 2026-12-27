/* 设备互传：同一局域网内搜索设备，一台发送、一台接收，不用配对码 */
import { $, $$, toast, setSelector, fmtBytes } from './ui.js';
import { listComics, putComic, getPage, putPage, getTrPage, putTrPage } from './db.js';
import { prefs } from './prefs.js';

const PORT = 8123;
const S = {
  mode: 'air',
  base: '',          // 本机服务的地址（电脑内置服务 or 浏览器当前地址）
  deviceId: '',
  deviceName: '',
  target: null,      // { kind: 'host', base, name, deviceId } | { kind: 'guest', deviceId, name }
  comics: [],
  picked: new Set(),
  scanning: false,
  sending: false,
  waiting: null,     // 手机等待接收时的 { base, timer }
  inboxTimer: 0,
  logs: [],
};

function identity() {
  try {
    const saved = JSON.parse(localStorage.getItem('manbox:air-device') || 'null');
    if (saved && saved.id) return saved;
  } catch (e) { /* 忽略 */ }
  const device = {
    id: `d${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`,
    name: `Manbox-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
  };
  try { localStorage.setItem('manbox:air-device', JSON.stringify(device)); } catch (e) { /* 忽略 */ }
  return device;
}

function log(line) {
  S.logs.push(line);
  if (S.logs.length > 80) S.logs.shift();
  const box = $('#air-log');
  if (box) {
    box.textContent = S.logs.join('\n');
    box.scrollTop = box.scrollHeight;
  }
}

/* ---------- 并发池 ---------- */
async function pool(items, limit, worker) {
  const queue = [...items];
  const out = [];
  const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      try {
        const result = await worker(item);
        if (result) out.push(result);
      } catch (e) { /* 忽略单点失败 */ }
    }
  });
  await Promise.all(runners);
  return out;
}

async function probe(ip) {
  try {
    const res = await fetch(`http://${ip}:${PORT}/api/air/hello`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    if (!body || body.app !== 'manbox') return null;
    return { ip, base: `http://${ip}:${PORT}`, deviceId: body.deviceId, name: body.deviceName || ip, inbox: body.inbox || 0 };
  } catch (e) {
    return null;
  }
}

/* ---------- 扫描 ---------- */
async function scan() {
  if (S.scanning) return;
  const input = $('#air-subnet');
  let subnet = (input.value || '').trim().replace(/\.$/, '');
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(subnet)) {
    toast('先填网段，例如 192.168.3');
    return;
  }
  S.scanning = true;
  $('#air-scan').disabled = true;
  const list = $('#air-devices');
  list.innerHTML = '<p class="air-empty">正在搜索设备……</p>';
  log(`> 搜索 ${subnet}.1-254`);

  const hosts = [];
  for (let i = 1; i <= 254; i++) hosts.push(`${subnet}.${i}`);
  const found = await pool(hosts, 48, probe);

  S.scanning = false;
  $('#air-scan').disabled = false;

  const others = found.filter((item) => item.deviceId !== S.deviceId);
  log(`· 发现 ${others.length} 台设备`);
  if (!others.length) {
    list.innerHTML = '<p class="air-empty">没找到设备。确认对方也打开了漫匣，并且在同一 Wi-Fi。</p>';
    return;
  }
  renderDevices(others);
}

function renderDevices(devices) {
  const list = $('#air-devices');
  list.innerHTML = '';
  devices.forEach((device) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'air-device';
    row.innerHTML = `
      <span class="air-device-ic">▣</span>
      <span class="air-device-txt"><b>${device.name}</b><i>${device.ip || '在线等待'}${device.inbox ? ` · 待收 ${device.inbox}` : ''}</i></span>
      <span class="air-device-go">选择</span>`;
    row.addEventListener('click', () => {
      $$('.air-device', list).forEach((el) => el.classList.remove('is-on'));
      row.classList.add('is-on');
      S.target = { kind: 'host', base: device.base, name: device.name, deviceId: device.deviceId };
      log(`· 目标：${device.name}（${device.ip}）`);
      showPickers();
    });
    list.appendChild(row);
  });
}

/* ---------- 选书 ---------- */
async function showPickers() {
  S.comics = await listComics();
  S.picked = new Set(S.comics.map((c) => c.id));
  const wrap = $('#air-books');
  const list = $('#air-books-list');
  wrap.hidden = false;
  $('#air-options').hidden = false;
  list.innerHTML = '';
  if (!S.comics.length) {
    list.innerHTML = '<p class="air-empty">书架是空的。</p>';
  }
  S.comics.forEach((comic) => {
    const row = document.createElement('label');
    row.className = 'air-book';
    row.innerHTML = `
      <input type="checkbox" checked />
      <span class="air-book-txt"><b></b><i></i></span>`;
    row.querySelector('b').textContent = comic.title || '未命名';
    row.querySelector('i').textContent = `${comic.pageCount || 0} 页`;
    const box = row.querySelector('input');
    box.addEventListener('change', () => {
      if (box.checked) S.picked.add(comic.id);
      else S.picked.delete(comic.id);
      updateNote();
    });
    list.appendChild(row);
  });
  $('#air-select-all').checked = true;
  updateNote();
  $('#air-send').disabled = false;
}

function updateNote() {
  const note = $('#air-pick-note');
  if (note) note.textContent = `已选 ${S.picked.size} / ${S.comics.length} 本`;
}

/* ---------- 发送 ---------- */
function targetBase() {
  return S.target && S.target.kind === 'host' ? S.target.base : S.base;
}

async function send() {
  if (S.sending || !S.target) return;
  const picks = S.comics.filter((comic) => S.picked.has(comic.id));
  if (!picks.length) { toast('至少选一本'); return; }

  S.sending = true;
  $('#air-send').disabled = true;
  const withPages = $('#air-with-pages').checked;
  const withTr = $('#air-with-tr').checked;
  const base = targetBase();
  const me = { id: S.deviceId, name: S.deviceName };

  try {
    log(`> 发送 ${picks.length} 本到 ${S.target.name}`);
    const manifestComics = picks.map((comic) => ({
      id: comic.id,
      title: comic.title,
      author: comic.author || '',
      tags: comic.tags || [],
      serial: comic.serial || '',
      desc: comic.desc || '',
      pageCount: comic.pageCount || 0,
      createdAt: comic.createdAt || 0,
      updatedAt: comic.updatedAt || 0,
      readAt: comic.readAt || 0,
      lastPage: comic.lastPage || 0,
      progress: comic.progress || 0,
      mode: comic.mode || 'ltr',
      fit: comic.fit || 'contain',
      hasPages: withPages,
      hasTr: withTr,
    }));

    const createRes = await fetch(`${base}/api/air/packet`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromId: me.id,
        fromName: me.name,
        to: S.target.kind === 'guest' ? S.target.deviceId : null,
        comics: manifestComics,
      }),
    });
    if (!createRes.ok) throw new Error(`建包失败 ${createRes.status}`);
    const { id } = await createRes.json();
    log(`· 包 ${id}`);

    let sent = 0;
    let bytes = 0;
    for (const comic of picks) {
      if (withPages) {
        for (let i = 0; i < comic.pageCount; i++) {
          const blob = await getPage(comic.id, i);
          if (!blob) continue;
          const res = await fetch(`${base}/api/air/packet/${id}/page/${encodeURIComponent(comic.id)}/${i}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: blob,
          });
          if (!res.ok) log(`! 第 ${i + 1} 页失败 ${res.status}`);
          sent++;
          bytes += blob.size;
          if (sent % 10 === 0) log(`· 已发 ${sent} 个文件 ${fmtBytes(bytes)}`);
        }
      }
      if (withTr) {
        for (let i = 0; i < comic.pageCount; i++) {
          const row = await getTrPage(comic.id, i);
          if (!row || !row.blob) continue;
          await fetch(`${base}/api/air/packet/${id}/tr/${encodeURIComponent(comic.id)}/${i}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: row.blob,
          });
          sent++;
          bytes += row.blob.size;
        }
      }
    }

    await fetch(`${base}/api/air/packet/${id}/done`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    log(`✓ 完成：${picks.length} 本，${sent} 个文件，${fmtBytes(bytes)}`);
    toast(`已发送 ${picks.length} 本`);
  } catch (error) {
    log(`✗ ${error.message}`);
    toast(`发送失败：${error.message}`, 4200);
  } finally {
    S.sending = false;
    $('#air-send').disabled = false;
  }
}

/* ---------- 接收 ---------- */
async function fetchInbox() {
  try {
    const res = await fetch(`${S.base}/api/air/inbox`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return;
    const body = await res.json();
    renderInbox(body.packets || [], S.base);
  } catch (e) { /* 服务没起来 */ }
}

async function pollGuest() {
  if (!S.waiting) return;
  try {
    const res = await fetch(`${S.waiting.base}/api/air/pull?deviceId=${encodeURIComponent(S.deviceId)}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const body = await res.json();
      renderInbox(body.packets || [], S.waiting.base);
    }
  } catch (e) { /* 下次再试 */ }
}

function renderInbox(packets, base) {
  const list = $('#air-inbox');
  if (!list) return;
  if (!packets.length) {
    list.innerHTML = S.waiting
      ? '<p class="air-empty">正在等待电脑发送……保持本页打开。</p>'
      : '<p class="air-empty">还没有收到东西。</p>';
    return;
  }
  list.innerHTML = '';
  packets.forEach((packet) => {
    const row = document.createElement('div');
    row.className = 'air-packet';
    const total = packet.comics.reduce((sum, comic) => sum + (comic.pageCount || 0), 0);
    row.innerHTML = `
      <div class="air-packet-txt"><b></b><i></i></div>
      <button class="btn sm accent" type="button">导入</button>`;
    row.querySelector('b').textContent = `${packet.from.name} 发来 ${packet.comics.length} 本`;
    row.querySelector('i').textContent = `${total} 页 · ${new Date(packet.at).toLocaleTimeString('zh-CN')}`;
    row.querySelector('button').addEventListener('click', async (e) => {
      e.stopPropagation();
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '导入中…';
      try {
        await importPacket(base, packet);
        toast(`已导入 ${packet.comics.length} 本`);
        await fetch(`${base}/api/air/inbox/${packet.id}`, { method: 'DELETE' });
        row.remove();
        window.dispatchEvent(new CustomEvent('manbox:library-changed'));
        if (!list.children.length) list.innerHTML = '<p class="air-empty">还没有收到东西。</p>';
      } catch (error) {
        toast(`导入失败：${error.message}`, 4200);
        btn.disabled = false;
        btn.textContent = '导入';
      }
    });
    list.appendChild(row);
  });
}

async function importPacket(base, packet) {
  for (const comic of packet.comics) {
    await putComic({
      id: comic.id,
      title: comic.title,
      author: comic.author || '',
      tags: comic.tags || [],
      serial: comic.serial || '',
      desc: comic.desc || '',
      pageCount: comic.pageCount || 0,
      createdAt: comic.createdAt || Date.now(),
      updatedAt: comic.updatedAt || Date.now(),
      readAt: comic.readAt || 0,
      lastPage: comic.lastPage || 0,
      progress: comic.progress || 0,
      mode: comic.mode || 'ltr',
      fit: comic.fit || 'contain',
      cover: null,
      existed: true,
    });

    if (comic.hasPages) {
      for (let i = 0; i < comic.pageCount; i++) {
        const res = await fetch(`${base}/api/air/inbox/${packet.id}/page/${encodeURIComponent(comic.id)}/${i}`);
        if (!res.ok) continue;
        await putPage(comic.id, i, await res.blob());
      }
    }
    if (comic.hasTr) {
      for (let i = 0; i < comic.pageCount; i++) {
        const res = await fetch(`${base}/api/air/inbox/${packet.id}/tr/${encodeURIComponent(comic.id)}/${i}`);
        if (!res.ok) continue;
        await putTrPage(comic.id, i, await res.blob(), { engine: 'air' });
      }
    }
  }
}

async function joinAsReceiver() {
  const input = $('#air-host');
  let base = (input.value || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) {
    if (!base) { toast('先填电脑地址，例如 http://192.168.3.9:8123'); return; }
    base = `http://${base}`;
  }
  try {
    const res = await fetch(`${base}/api/air/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: S.deviceId, name: S.deviceName }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (S.waiting) clearInterval(S.waiting.timer);
    S.waiting = { base, timer: setInterval(pollGuest, 3000) };
    $('#air-join').textContent = '等待中…';
    toast(`已连接到 ${body.hostName || '电脑'}，保持本页打开`);
    pollGuest();
  } catch (error) {
    toast(`连接失败：${error.message}`, 4200);
  }
}

/* ---------- 初始化 ---------- */
export function initAir() {
  const me = identity();
  S.deviceId = me.id;
  S.deviceName = me.name;
  S.base = window.manbox ? `http://127.0.0.1:${PORT}` : location.origin.replace(/\/+$/, '');

  // 模式切换：互传 / 配对码
  const seg = $('#sync-mode-seg');
  if (seg) {
    setSelector(seg, 'air');
    seg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-sync-mode]');
      if (!btn) return;
      S.mode = btn.dataset.syncMode;
      setSelector(seg, S.mode);
      $('#sync-air-panel').hidden = S.mode !== 'air';
      $('#sync-code-panel').hidden = S.mode !== 'code';
      $('#btn-sync-now').hidden = S.mode !== 'code';
      if (S.mode === 'air') refreshInbox();
    });
  }

  $('#air-scan')?.addEventListener('click', scan);
  $('#air-send')?.addEventListener('click', send);
  $('#air-join')?.addEventListener('click', joinAsReceiver);
  $('#air-select-all')?.addEventListener('change', (e) => {
    const on = e.target.checked;
    S.picked = on ? new Set(S.comics.map((c) => c.id)) : new Set();
    $$('#air-books-list input[type="checkbox"]').forEach((box) => { box.checked = on; });
    updateNote();
  });

  // 电脑端：本机服务就是接收方，定期看有没有新包
  if (window.manbox) {
    $('#air-join-field')?.setAttribute('hidden', '');
    refreshInbox();
    S.inboxTimer = setInterval(() => {
      if (document.hidden) return;
      if ($('#view-sync')?.classList.contains('is-active')) refreshInbox();
    }, 4000);

    // 自动填本机网段
    window.manbox.syncInfo?.().then((info) => {
      const ip = (info.lan || [])[0];
      if (ip && $('#air-subnet')) $('#air-subnet').value = ip.split('.').slice(0, 3).join('.');
    }).catch(() => {});
  } else {
    // 手机/浏览器：没有内置服务，靠填电脑地址
    const host = $('#air-host');
    if (host && !host.value) {
      if (/^https?:$/.test(location.protocol) && !/^localhost$/.test(location.hostname)) {
        host.value = location.origin;
      } else {
        // APK：复用之前填过的同步地址，省得再输一次
        const saved = (prefs().syncServer || '').trim();
        if (saved) host.value = saved;
      }
    }
  }
}

function refreshInbox() {
  if (window.manbox) fetchInbox();
  else if (S.waiting) pollGuest();
}
