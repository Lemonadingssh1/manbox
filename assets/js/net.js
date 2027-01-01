/* 跨端网络层：桌面版走 Electron 主进程，手机走 CapacitorHttp，浏览器退回 fetch。
   第三方接口和图片通常没有 CORS 头，桌面 / App 可以直连，浏览器只能靠对方允许跨域。 */

function base64ToBytes(b64) {
  // 新内核自带原生解码，比 atob + 逐字节循环快得多；没有就退回老办法
  if (typeof Uint8Array.fromBase64 === 'function') {
    try { return Uint8Array.fromBase64(String(b64 || '')); } catch (e) { /* 退回逐字节解析 */ }
  }
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function nativeHttp() {
  const cap = window.Capacitor;
  if (!cap || !cap.isNativePlatform || !cap.isNativePlatform()) return null;
  return (cap.Plugins && cap.Plugins.CapacitorHttp) || null;
}

function makeResponse(status, headers, bytes) {
  const h = headers || {};
  const lower = {};
  for (const [k, v] of Object.entries(h)) lower[String(k).toLowerCase()] = v;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: lower,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => new TextDecoder().decode(bytes),
    json: async () => JSON.parse(new TextDecoder().decode(bytes)),
  };
}

/* 统一的请求入口：返回 { ok, status, headers, text(), json(), arrayBuffer() } */
function hasHeader(headers, name) {
  const want = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === want);
}

export async function netRequest(url, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  const raw = opts.body == null ? null : opts.body;
  const jsonBody = raw != null && typeof raw === 'object' && !(raw instanceof Uint8Array) && !(raw instanceof ArrayBuffer);
  const body = raw == null
    ? null
    : (typeof raw === 'string' ? raw : JSON.stringify(raw));
  /* 服务端按 application/json 解析请求体，缺这个头会被判成参数无效（422） */
  if (jsonBody && !hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
  const timeout = opts.timeout || 30000;

  if (window.manbox && window.manbox.netFetch) {
    const out = await window.manbox.netFetch({ url, method, headers, body, timeout });
    if (!out) throw new Error('network');
    if (out.bodyBase64 == null) throw new Error(out.error || 'network');
    return makeResponse(out.status || 0, out.headers, base64ToBytes(out.bodyBase64));
  }

  const http = nativeHttp();
  if (http) {
    const out = await http.request({
      url, method, headers,
      data: body == null ? undefined : body,
      responseType: 'arraybuffer',
      connectTimeout: timeout,
      readTimeout: timeout,
    });
    const status = Number(out.status) || 0;
    const data = typeof out.data === 'string' ? out.data : '';
    return makeResponse(status, out.headers, base64ToBytes(data));
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method, headers,
      body: body == null ? undefined : body,
      signal: ctrl.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const outHeaders = {};
    res.headers.forEach((v, k) => { outHeaders[k] = v; });
    return makeResponse(res.status, outHeaders, bytes);
  } finally {
    clearTimeout(timer);
  }
}

/* 流式下载（仅桌面 Electron）：动图 ZIP 边下边解析，不用等整包 */
const streamHandlers = new Map();
let streamBound = false;
let streamSeq = 0;
function bindStream() {
  if (streamBound || !window.manbox || typeof window.manbox.onNetStream !== 'function') return;
  streamBound = true;
  window.manbox.onNetStream((msg) => {
    const h = streamHandlers.get(msg.id);
    if (!h) return;
    if (msg.type === 'head') { if (h.onHead) h.onHead(msg.data); return; }
    if (msg.type === 'data') { if (h.onData) h.onData(new Uint8Array(msg.data)); return; }
    streamHandlers.delete(msg.id);
    if (msg.type === 'end') { if (h.onEnd) h.onEnd(); }
    else if (msg.type === 'error') { if (h.onError) h.onError(msg.data || 'stream error'); }
  });
}

export function streamDownload(url, opts = {}, handlers = {}) {
  if (!window.manbox || typeof window.manbox.netStream !== 'function') return null;
  bindStream();
  const id = 'st' + (++streamSeq) + Date.now().toString(36);
  streamHandlers.set(id, handlers);
  window.manbox.netStream({
    id: id,
    url: url,
    headers: opts.headers || {},
    timeout: opts.timeout || 180000,
  }).then((res) => {
    if (!res || res.ok === false) {
      streamHandlers.delete(id);
      if (handlers.onError) handlers.onError((res && res.error) || 'stream failed');
    }
  }).catch((err) => {
    streamHandlers.delete(id);
    if (handlers.onError) handlers.onError(String(err));
  });
  return {
    abort() {
      streamHandlers.delete(id);
      try { window.manbox.netStreamAbort(id); } catch (e) { /* 忽略 */ }
    },
  };
}

export async function netJSON(url, opts = {}) {
  const res = await netRequest(url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!res.ok) {
    const msg = (data && (data.detail || (data.error && (data.error.user_message || data.error.message)) || data.message)) || `HTTP ${res.status}`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* 图片统一转成 blob URL：能带 Referer / Authorization，也不受 <img> 的跨域限制 */
const imageCache = new Map();
const IMAGE_LIMIT = 160;

export async function netImageURL(url, headers = {}, key = '') {
  const k = key || url;
  const hit = imageCache.get(k);
  if (hit) return hit;
  const res = await netRequest(url, { headers, timeout: 45000 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers['content-type'] || 'image/jpeg';
  const blob = new Blob([await res.arrayBuffer()], { type });
  const obj = URL.createObjectURL(blob);
  imageCache.set(k, obj);
  if (imageCache.size > IMAGE_LIMIT) {
    const first = imageCache.entries().next().value;
    if (first) {
      try { URL.revokeObjectURL(first[1]); } catch (e) { /* 忽略 */ }
      imageCache.delete(first[0]);
    }
  }
  return obj;
}

export function clearImageCache() {
  for (const url of imageCache.values()) {
    try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
  }
  imageCache.clear();
}
