/* 节点分享链接的解析与生成（桌面主进程与网页共用，纯函数、无平台依赖）。
   支持 ss / vmess / vless / trojan / hysteria2(hy2) / socks / http 与 base64 订阅。 */

const b64decode = (text) => {
  const clean = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  try {
    const bin = atob(clean + '='.repeat((4 - clean.length % 4) % 4));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch (e) {
    return '';
  }
};

const b64encode = (text) => {
  const bytes = new TextEncoder().encode(String(text || ''));
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
};

const decodeName = (hash) => {
  if (!hash) return '';
  try { return decodeURIComponent(hash); } catch (e) { return hash; }
};

const encodeName = (name) => encodeURIComponent(String(name || ''));

const splitHostPort = (value) => {
  const m = /^\[?([^\]]+)\]?:(\d+)$/.exec(String(value || ''));
  if (!m) return null;
  return { server: m[1], port: Number(m[2]) };
};

const queryOf = (search) => {
  const out = {};
  for (const [k, v] of new URLSearchParams(search || '')) out[k.toLowerCase()] = v;
  return out;
};

export function parseLink(link) {
  const raw = String(link || '').trim();
  const scheme = (raw.split('://')[0] || '').toLowerCase();
  if (scheme === 'vmess') {
    const conf = JSON.parse(b64decode(raw.slice('vmess://'.length).split('#')[0]) || '{}');
    if (!conf.add || !conf.id) return null;
    return {
      type: 'vmess', name: conf.ps || conf.add, server: conf.add, port: Number(conf.port) || 443,
      uuid: conf.id, security: conf.scy || 'auto', net: conf.net || 'tcp',
      path: conf.path || '', host: conf.host || '', serviceName: conf.path || '',
      tls: String(conf.tls || '').toLowerCase() === 'tls', sni: conf.sni || conf.host || '',
      alpn: conf.alpn ? String(conf.alpn).split(',').filter(Boolean) : [], fingerprint: conf.fp || '',
    };
  }
  if (scheme === 'vless' || scheme === 'trojan' || scheme === 'hysteria2' || scheme === 'hy2') {
    const body = raw.slice(raw.indexOf('://') + 3);
    const [beforeHash, hash] = body.split('#');
    const [userPart, rest] = beforeHash.split('@');
    if (!rest) return null;
    const [hostPart, search] = rest.split('?');
    const hp = splitHostPort(hostPart);
    if (!hp) return null;
    const q = queryOf(search);
    const security = String(q.security || '').toLowerCase();
    const base = {
      name: decodeName(hash) || hp.server, server: hp.server, port: hp.port,
      net: q.type || 'tcp', path: q.path || '', host: q.host || '', serviceName: q.servicename || q.serviceName || '',
      tls: security === 'tls' || security === 'reality' || scheme === 'trojan' || scheme === 'hysteria2' || scheme === 'hy2',
      sni: q.sni || q.peer || '', alpn: q.alpn ? String(q.alpn).split(',').filter(Boolean) : [],
      fingerprint: q.fp || '', insecure: q.allowinsecure === '1' || q.insecure === '1',
      reality: security === 'reality', pbk: q.pbk || '', sid: q.sid || '',
    };
    if (scheme === 'vless') return { ...base, type: 'vless', uuid: decodeURIComponent(userPart), flow: q.flow || '' };
    if (scheme === 'trojan') return { ...base, type: 'trojan', password: decodeURIComponent(userPart) };
    return {
      ...base, type: 'hysteria2', password: decodeURIComponent(userPart),
      obfs: q.obfs || '', obfsPassword: q['obfs-password'] || '',
    };
  }
  if (scheme === 'ss') {
    const body = raw.slice(raw.indexOf('://') + 3);
    const [beforeHash, hash] = body.split('#');
    const [main, search] = beforeHash.split('?');
    let user = '';
    let hostPart = main;
    if (main.includes('@')) {
      const at = main.lastIndexOf('@');
      user = main.slice(0, at);
      hostPart = main.slice(at + 1);
    } else {
      const decoded = b64decode(main);
      const at = decoded.lastIndexOf('@');
      if (at < 0) return null;
      user = decoded.slice(0, at);
      hostPart = decoded.slice(at + 1);
    }
    if (!user.includes(':')) user = b64decode(user);
    const hp = splitHostPort(hostPart);
    if (!hp || !user.includes(':')) return null;
    const idx = user.indexOf(':');
    const q = queryOf(search);
    return {
      type: 'shadowsocks', name: decodeName(hash) || hp.server, server: hp.server, port: hp.port,
      method: user.slice(0, idx), password: user.slice(idx + 1),
      plugin: q.plugin ? String(q.plugin).split(';')[0] : '', pluginOpts: q.plugin || '',
    };
  }
  if (scheme === 'socks' || scheme === 'http' || scheme === 'https') {
    const body = raw.slice(raw.indexOf('://') + 3);
    const [beforeHash, hash] = body.split('#');
    let user = '';
    let hostPart = beforeHash;
    if (beforeHash.includes('@')) {
      const at = beforeHash.lastIndexOf('@');
      user = beforeHash.slice(0, at);
      hostPart = beforeHash.slice(at + 1);
    }
    const hp = splitHostPort(hostPart.split('?')[0]);
    if (!hp) return null;
    if (user && !user.includes(':')) user = b64decode(user);
    const [username, password] = user ? user.split(':') : ['', ''];
    return {
      type: scheme === 'socks' ? 'socks' : 'http', name: decodeName(hash) || hp.server,
      server: hp.server, port: hp.port, username: username || '', password: password || '',
      tls: scheme === 'https',
    };
  }
  return null;
}

export function extractLinks(text) {
  const body = String(text || '');
  const re = /(?:vmess|vless|trojan|ss|hy2|hysteria2|socks|https?):\/\/[^\s"'<>\\]+/gi;
  const found = body.match(re) || [];
  if (found.length) return found;
  const decoded = b64decode(body.trim());
  if (decoded && decoded !== body) return decoded.match(re) || [];
  return [];
}

export function nodeKey(n) {
  return [n.type, n.server, n.port, n.uuid || n.password || n.method || ''].join('|');
}

export function parseNodes(text, origin, limit = 400) {
  const out = [];
  const seen = new Set();
  for (const link of extractLinks(text)) {
    let node = null;
    try { node = parseLink(link); } catch (e) { node = null; }
    if (!node || !node.server || !node.port) continue;
    const key = nodeKey(node);
    if (seen.has(key)) continue;
    seen.add(key);
    let hash = 0;
    for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
    node.id = 'n' + Math.abs(hash).toString(36) + '_' + out.length;
    node.source = origin || '';
    out.push(node);
    if (out.length >= limit) break;
  }
  return out;
}

/* 反向生成分享链接：手机上交给系统 VPN 客户端时用 */
export function toLink(n) {
  if (!n || !n.server) return '';
  const name = encodeName(n.name || n.server);
  const host = n.server + ':' + n.port;
  if (n.type === 'shadowsocks') {
    const user = b64encode((n.method || 'aes-256-gcm') + ':' + (n.password || ''));
    return 'ss://' + user + '@' + host + '#' + name;
  }
  if (n.type === 'vmess') {
    const conf = {
      v: '2', ps: n.name || n.server, add: n.server, port: String(n.port), id: n.uuid || '',
      aid: '0', scy: n.security || 'auto', net: n.net || 'tcp', type: 'none',
      host: n.host || '', path: n.path || '', tls: n.tls ? 'tls' : '', sni: n.sni || '',
    };
    return 'vmess://' + b64encode(JSON.stringify(conf));
  }
  const params = new URLSearchParams();
  if (n.type === 'vless') {
    params.set('encryption', 'none');
    if (n.flow) params.set('flow', n.flow);
  }
  if (n.reality && n.pbk) { params.set('security', 'reality'); params.set('pbk', n.pbk); if (n.sid) params.set('sid', n.sid); }
  else if (n.tls) params.set('security', 'tls');
  if (n.sni) params.set('sni', n.sni);
  if (n.fingerprint) params.set('fp', n.fingerprint);
  if (n.insecure) params.set('allowInsecure', '1');
  if (n.alpn && n.alpn.length) params.set('alpn', n.alpn.join(','));
  if (n.net && n.net !== 'tcp') params.set('type', n.net);
  if (n.path) params.set('path', n.path);
  if (n.host) params.set('host', n.host);
  if (n.serviceName) params.set('serviceName', n.serviceName);
  const query = params.toString();
  const tail = (query ? '?' + query : '') + '#' + name;
  if (n.type === 'vless') return 'vless://' + (n.uuid || '') + '@' + host + tail;
  if (n.type === 'trojan') return 'trojan://' + encodeURIComponent(n.password || '') + '@' + host + tail;
  if (n.type === 'hysteria2') {
    const extra = n.obfs ? '&obfs=' + n.obfs + (n.obfsPassword ? '&obfs-password=' + encodeURIComponent(n.obfsPassword) : '') : '';
    return 'hy2://' + encodeURIComponent(n.password || '') + '@' + host + tail.replace(/^#/, '') + extra;
  }
  if (n.type === 'socks') {
    const auth = n.username ? b64encode(n.username + ':' + (n.password || '')) + '@' : '';
    return 'socks://' + auth + host + '#' + name;
  }
  const auth = n.username ? encodeURIComponent(n.username) + ':' + encodeURIComponent(n.password || '') + '@' : '';
  return (n.tls ? 'https://' : 'http://') + auth + host + '#' + name;
}
