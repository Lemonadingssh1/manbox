/* 云同步：轻量 Node 服务 + 本地优先合并（元数据 LWW / 进度按阅读时间） */
import { $, toast, fmtNum, blobToDataURL, dataURLToBlob } from './ui.js';
import { listComics, getComic, putComic, deleteComic, getPage, putPage, countPages, getTrPage, putTrPage, listTrPages } from './db.js';
import { prefs, savePrefs } from './prefs.js';

let syncing = false;

function log(line, replace = false) {
  const box = $('#sync-log');
  if (!box) return;
  if (box.dataset.init !== '1' || replace) {
    box.textContent = '';
    box.dataset.init = '1';
  }
  const t = new Date();
  const stamp = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;
  box.textContent += `[${stamp}] ${line}\n`;
  const lines = box.textContent.split('\n');
  if (lines.length > 42) box.textContent = lines.slice(-42).join('\n');
  box.scrollTop = box.scrollHeight;
}

function setRing(pct) {
  const arc = $('#sync-ring-arc');
  const txt = $('#sync-ring-txt');
  const ring = $('#sync-ring');
  const c = 2 * Math.PI * 18;
  if (arc) arc.style.strokeDashoffset = String(c * (1 - Math.max(0, Math.min(1, pct / 100))));
  if (txt) txt.textContent = pct >= 100 ? '✓' : pct > 0 ? `${Math.round(pct)}%` : '—';
  if (ring) ring.classList.toggle('is-live', pct > 0 && pct < 100);
}

function setState(main, sub) {
  const s = $('#sync-state');
  if (s) s.textContent = main;
  const t = $('#sync-time');
  if (t) t.textContent = sub;
}

function normalizeBase(raw) {
  let base = (raw || '').trim().replace(/\/+$/, '');
  if (!base) {
    if (location.protocol === 'file:' || location.protocol.startsWith('capacitor')) {
      throw new Error('请先填写同步服务地址（电脑上运行 node server.js 的地址）');
    }
    base = location.origin;
  }
  return base;
}

async function req(url, options = {}, timeout = 25000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('请求超时，检查服务地址与网络');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const pickMeta = (c) => ({
  id: c.id,
  title: c.title,
  author: c.author || '',
  tags: c.tags || [],
  serial: c.serial || '',
  desc: c.desc || '',
  pageCount: c.pageCount || 0,
  createdAt: c.createdAt || 0,
  updatedAt: c.updatedAt || 0,
  readAt: c.readAt || 0,
  lastPage: c.lastPage || 0,
  progress: c.progress || 0,
  mode: c.mode || 'ltr',
  fit: c.fit || 'contain',
  deleted: !!c.deleted,
});

async function serializeForRemote(c, remote) {
  const base = pickMeta(c);
  return {
    ...base,
    cover: c.cover ? await blobToDataURL(c.cover) : null,
    pagesReady: !!(remote && remote.pagesReady && remote.pageCount === c.pageCount),
  };
}

export async function syncNow({ silent = false } = {}) {
  if (syncing) return;
  const p = prefs();
  const code = (p.syncCode || '').trim();
  if (!code) {
    if (!silent) { toast('先填一个同步码，几台设备用同一个'); navToSync(); }
    return;
  }
  let base;
  try {
    base = normalizeBase(p.syncServer);
  } catch (e) {
    if (!silent) toast(e.message, 4000);
    log(`✗ ${e.message}`, true);
    return;
  }

  syncing = true;
  const btn = $('#btn-sync-now');
  if (btn) { btn.disabled = true; btn.textContent = '同步中…'; }
  setRing(2);
  setState('正在同步…', `书库钥匙 ${code}`);
  log(`→ 连接 ${base}`, true);
  log(`→ 同步码 ${code}`);

  let pulled = 0;
  let pushed = 0;
  let pagesUp = 0;
  let pagesDown = 0;
  let trUp = 0;
  let trDown = 0;

  try {
    const spaceUrl = `${base}/api/space/${encodeURIComponent(code)}`;
    const res = await req(spaceUrl);
    const doc = await res.json().catch(() => null);
    if (!doc || typeof doc !== 'object') throw new Error('同步服务返回异常');
    const remoteComics = Array.isArray(doc.comics) ? doc.comics : [];
    log(`· 服务器上 ${remoteComics.length} 本`);
    setRing(8);

    /* 1. 拉取元数据 */
    const localList = await listComics();
    const localMap = new Map(localList.map((c) => [c.id, c]));
    const tombstones = (prefs().tombstones || []).filter((t) => Date.now() - t.updatedAt < 90 * 864e5);

    for (const r of remoteComics) {
      const l = localMap.get(r.id);
      if (r.deleted) {
        if (l && (r.updatedAt || 0) > (l.updatedAt || 0)) {
          await deleteComic(r.id);
          localMap.delete(r.id);
          pulled++;
        }
        continue;
      }
      if (!l) {
        if (tombstones.some((t) => t.id === r.id)) continue;
        const cover = r.cover ? await dataURLToBlob(r.cover).catch(() => null) : null;
        const comic = { ...pickMeta(r), cover, existed: true };
        await putComic(comic);
        localMap.set(r.id, comic);
        pulled++;
        log(`↓ 新书《${r.title}》`);
      } else {
        let changed = false;
        if ((r.updatedAt || 0) > (l.updatedAt || 0)) {
          Object.assign(l, pickMeta(r));
          if (r.cover) l.cover = await dataURLToBlob(r.cover).catch(() => l.cover);
          changed = true;
        }
        if ((r.readAt || 0) > (l.readAt || 0)) {
          l.lastPage = r.lastPage || 0;
          l.progress = r.progress || 0;
          l.readAt = r.readAt;
          changed = true;
        }
        if (changed) { await putComic(l); pulled++; }
      }
    }
    setRing(22);

    /* 2. 合并出最终文档 */
    const merged = new Map(remoteComics.map((r) => [r.id, r]));
    const freshLocal = await listComics();
    for (const l of freshLocal) {
      const r = merged.get(l.id);
      if (!r || (l.updatedAt || 0) >= (r.updatedAt || 0)) {
        merged.set(l.id, await serializeForRemote(l, r));
        pushed++;
        setRingSync(pushed, freshLocal.length, 22, 48);
      } else if ((l.readAt || 0) > (r.readAt || 0)) {
        merged.set(l.id, { ...r, lastPage: l.lastPage, progress: l.progress, readAt: l.readAt });
      }
    }
    for (const t of tombstones) {
      const r = merged.get(t.id);
      if (!r || (r.updatedAt || 0) < t.updatedAt) {
        merged.set(t.id, { id: t.id, deleted: true, updatedAt: t.updatedAt });
      }
    }
    setRing(48);

    /* 3. 上传缺失的漫画文件 */
    if (prefs().syncPages) {
      const list = await listComics();
      const need = list.filter((c) => {
        const r = merged.get(c.id);
        return c.pageCount > 0 && (!r || !r.pagesReady || r.pageCount !== c.pageCount);
      });
      let doneComics = 0;
      for (const c of need) {
        for (let i = 0; i < c.pageCount; i++) {
          const blob = await getPage(c.id, i);
          if (!blob) continue;
          const url = `${base}/api/space/${encodeURIComponent(code)}/page/${encodeURIComponent(c.id)}/${i}`;
          await req(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob }, 60000);
          pagesUp++;
          if (i % 5 === 0) setRingSync(pagesUp, c.pageCount * Math.max(need.length, 1), 48, 72);
        }
        doneComics++;
        log(`↑ 上传《${c.title}》 ${c.pageCount} 页 (${doneComics}/${need.length})`);
        const meta = merged.get(c.id) || (await serializeForRemote(c, null));
        merged.set(c.id, { ...meta, pagesReady: true, pageCount: c.pageCount });
      }
      setRing(72);
    }

    /* 4. 落盘文档 */
    const payload = {
      version: 1,
      updatedAt: Date.now(),
      comics: [...merged.values()],
    };
    await req(spaceUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, 60000);
    setRing(78);
    log(`· 已写回索引 ${payload.comics.length} 条`);

    /* 5. 拉取缺失的漫画文件 */
    if (prefs().syncPages) {
      for (const r of merged.values()) {
        if (r.deleted || !r.pagesReady || !r.pageCount) continue;
        const local = await getComic(r.id);
        if (!local) continue;
        const have = await countPages(r.id);
        if (have >= r.pageCount) continue;
        log(`↓ 拉取《${r.title}》 ${r.pageCount} 页…`);
        for (let i = 0; i < r.pageCount; i++) {
          if (await getPage(r.id, i)) continue;
          const url = `${base}/api/space/${encodeURIComponent(code)}/page/${encodeURIComponent(r.id)}/${i}`;
          try {
            const res2 = await req(url, {}, 60000);
            const blob = await res2.blob();
            await putPage(r.id, i, blob);
            pagesDown++;
            if (i % 4 === 0) setRingSync(pagesDown, r.pageCount, 78, 98);
          } catch (e) {
            log(`! 第 ${i + 1} 页拉取失败：${e.message}`);
            break;
          }
        }
      }
    }

    /* 6. 本地译图：成品图也同步，手机端只读 */
    if (prefs().syncPages) {
      try {
        const res3 = await req(`${base}/api/space/${encodeURIComponent(code)}/tr`, {}, 20000);
        const remoteTr = await res3.json().catch(() => null);
        const remoteMap = new Map(
          ((remoteTr && remoteTr.comics) || []).map((c) => [c.id, new Set(c.pages || [])])
        );

        for (const c of await listComics()) {
          const localPages = await listTrPages(c.id);
          if (!localPages.length) continue;
          const known = remoteMap.get(c.id) || new Set();
          const missing = localPages.filter((i) => !known.has(i));
          if (!missing.length) continue;
          for (const idx of missing) {
            const row = await getTrPage(c.id, idx);
            if (!row || !row.blob) continue;
            const url = `${base}/api/space/${encodeURIComponent(code)}/tr/${encodeURIComponent(c.id)}/${idx}`;
            try {
              await req(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: row.blob }, 60000);
              trUp++;
            } catch (e) {
              log(`! 译图上传失败：${e.message}`);
              break;
            }
          }
          log(`↑ 译图《${c.title}》 ${missing.length} 页`);
        }

        for (const [comicId, pageSet] of remoteMap) {
          const local = await getComic(comicId);
          if (!local) continue;
          const have = new Set(await listTrPages(comicId));
          for (const idx of pageSet) {
            if (have.has(idx)) continue;
            const url = `${base}/api/space/${encodeURIComponent(code)}/tr/${encodeURIComponent(comicId)}/${idx}`;
            try {
              const res4 = await req(url, {}, 60000);
              const blob = await res4.blob();
              await putTrPage(comicId, idx, blob, { engine: 'sync' });
              trDown++;
            } catch (e) {
              log(`! 译图下载失败：${e.message}`);
            }
          }
        }
        if (trUp || trDown) log(`· 译图 ↑${trUp} ↓${trDown}`);
      } catch (e) {
        log(`! 译图同步跳过：${e.message}`);
      }
    }

    await savePrefs({ lastSyncAt: Date.now() });
    setRing(100);
    setState('已同步', `↓ ${pulled} 本 · ↑ ${pushed} 本 · 图 ${pagesUp + pagesDown} 页`);
    log(`✓ 完成：拉取 ${pulled}，推送 ${pushed}，图片 ↑${pagesUp} ↓${pagesDown}，译图 ↑${trUp} ↓${trDown}`);
    if (!silent) toast(`同步完成 · 拉取 ${pulled} · 推送 ${pushed}`);
    window.dispatchEvent(new CustomEvent('manbox:sync-done'));
  } catch (err) {
    setRing(0);
    setState('同步失败', err.message);
    log(`✗ ${err.message}`);
    if (!silent) toast(`同步失败：${err.message}`, 4600);
  } finally {
    syncing = false;
    if (btn) { btn.disabled = false; btn.textContent = '立即同步'; }
  }
}

function setRingSync(done, total, from, to) {
  if (!total) return;
  setRing(from + Math.min(1, done / total) * (to - from));
}

function navToSync() {
  window.dispatchEvent(new CustomEvent('manbox:nav', { detail: { view: 'sync' } }));
}

export function autoSync() {
  const p = prefs();
  if (!p.syncAuto || !p.syncCode || !navigator.onLine) return;
  setTimeout(() => syncNow({ silent: true }), 1200);
}

function fillSyncUI() {
  const p = prefs();
  const code = $('#sync-code');
  if (code) code.value = p.syncCode || '';
  const server = $('#sync-server');
  if (server) server.value = p.syncServer || '';
  const pages = $('#sync-pages-auto');
  if (pages) pages.checked = p.syncPages !== false;
  const auto = $('#sync-auto');
  if (auto) auto.checked = p.syncAuto !== false;
  const last = p.lastSyncAt;
  if (last) {
    const d = new Date(last);
    setState('上次同步成功', `${d.toLocaleDateString('zh-CN')} ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`);
    setRing(100);
  } else {
    setState('尚未同步', '配置同步码后点「立即同步」');
  }
}

/* 自动找同步服务：桌面端探本机网段，浏览器端用当前地址 */
async function detectServer() {
  const input = $('#sync-server');
  if (!input) return;
  const apply = async (url) => {
    input.value = url;
    await savePrefs({ syncServer: url });
    toast(`同步地址已填写：${url}`);
  };

  if (window.manbox?.syncDetect) {
    try {
      const result = await window.manbox.syncDetect();
      const hit = (result.found || [])[0];
      if (hit) { await apply(hit.url); return; }
      toast('没找到同步服务：先在电脑上运行 node server.js', 4800);
      return;
    } catch (e) {
      toast(`探测失败：${e.message}`, 4200);
      return;
    }
  }

  // 手机通过电脑的同步服务打开页面时，当前地址就是答案
  if (/^https?:$/.test(location.protocol)) {
    await apply(location.origin);
    return;
  }
  toast('请手动填电脑的局域网 IP，例如 http://192.168.1.10:8123', 5200);
}

/* 桌面端：把「手机该填哪个地址」直接写出来 */
async function showLanHint() {
  const hint = $('#sync-lan-hint');
  if (!hint || !window.manbox?.syncInfo) return;
  try {
    const info = await window.manbox.syncInfo();
    const ip = (info.lan || [])[0];
    if (!ip) { hint.hidden = true; return; }
    hint.hidden = false;
    hint.textContent = `手机 / 平板请填：http://${ip}:${info.port}（同步码两端保持一致）`;
  } catch (e) { /* 忽略 */ }
}

export function initSync() {
  fillSyncUI();
  showLanHint();

  $('#sync-code').addEventListener('input', (e) => {
    savePrefs({ syncCode: e.target.value.trim() });
  });
  $('#sync-server').addEventListener('input', (e) => {
    savePrefs({ syncServer: e.target.value.trim() });
  });
  $('#btn-detect-server')?.addEventListener('click', detectServer);
  $('#sync-pages-auto').addEventListener('change', (e) => savePrefs({ syncPages: e.target.checked }));
  $('#sync-auto').addEventListener('change', (e) => savePrefs({ syncAuto: e.target.checked }));
  $('#btn-gen-code').addEventListener('click', async () => {
    const words = ['MOKU', 'HOSHI', 'KUMO', 'SORA', 'TSUKI', 'YORU', 'KAZE', 'MORI'];
    const code = `${words[Math.floor(Math.random() * words.length)]}-${String(Math.floor(Math.random() * 9000) + 1000)}`;
    $('#sync-code').value = code;
    await savePrefs({ syncCode: code });
    toast(`同步码：${code}`);
  });
  $('#btn-sync-now').addEventListener('click', () => syncNow());
  log('// 等待指令', true);
  if (prefs().lastSyncAt) {
    log('// 上次同步 ' + new Date(prefs().lastSyncAt).toLocaleString('zh-CN'));
  }
}
