/* Windows 代码签名
   支持两种证书来源：
     1) PFX 文件      MANBOX_PFX=D:\certs\manbox.pfx  MANBOX_PFX_PASSWORD=***
     2) 证书存储/令牌  MANBOX_CERT_SHA1=<指纹>  （USB 令牌会弹 PIN，可加 MANBOX_CERT_STORE=machine）
   可选：MANBOX_TIMESTAMP=<时间戳地址>，默认 http://timestamp.digicert.com
   用法：node tools/sign-win.mjs dist\Manbox-Setup-1.0.0.exe [更多文件...]
*/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TS_DEFAULT = 'http://timestamp.digicert.com';

export function signConfig() {
  const pfx = process.env.MANBOX_PFX || process.env.CSC_LINK || '';
  return {
    pfx: pfx && fs.existsSync(pfx) ? pfx : pfx,
    password: process.env.MANBOX_PFX_PASSWORD || process.env.CSC_KEY_PASSWORD || '',
    sha1: (process.env.MANBOX_CERT_SHA1 || '').replace(/\s/g, ''),
    store: process.env.MANBOX_CERT_STORE === 'machine' ? 'machine' : 'user',
    timestamp: process.env.MANBOX_TIMESTAMP || TS_DEFAULT,
  };
}

export function signingEnabled() {
  const c = signConfig();
  return !!(c.pfx || c.sha1);
}

export function findSigntool() {
  const base = process.env.LOCALAPPDATA || '';
  const candidates = [
    process.env.MANBOX_SIGNTOOL,
    path.join(base, 'electron-builder', 'Cache', 'winCodeSign', 'winCodeSign-2.6.0', 'windows-10', 'x64', 'signtool.exe'),
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin\\x64\\signtool.exe',
    'signtool.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'signtool.exe') return c;
    if (fs.existsSync(c)) return c;
  }
  return 'signtool.exe';
}

function runTool(tool, args) {
  console.log(`\n$ ${path.basename(tool)} ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`);
  return spawnSync(tool, args, { stdio: 'inherit', env: process.env });
}

function signOnce(file, cfg, withTimestamp) {
  const args = ['sign', '/fd', 'SHA256', '/d', 'Manbox Comic Reader'];
  if (withTimestamp) args.push('/td', 'SHA256', '/tr', cfg.timestamp);
  if (cfg.pfx) {
    args.push('/f', cfg.pfx, '/p', cfg.password);
  } else {
    if (cfg.store === 'machine') args.push('/sm');
    args.push('/sha1', cfg.sha1);
  }
  args.push(file);
  return runTool(findSigntool(), args);
}

/** 签名并校验；未配置证书时返回 false（不报错） */
export function signFile(file) {
  const cfg = signConfig();
  if (!cfg.pfx && !cfg.sha1) {
    console.log('· 未配置签名证书（MANBOX_PFX / MANBOX_CERT_SHA1），跳过签名');
    return false;
  }
  if (!fs.existsSync(file)) throw new Error('文件不存在：' + file);
  if (cfg.pfx && !fs.existsSync(cfg.pfx)) throw new Error('证书不存在：' + cfg.pfx);

  console.log(`\n→ 签名 ${path.basename(file)}`);
  let r = signOnce(file, cfg, true);
  if (r.status !== 0) {
    console.warn('! 带时间戳签名失败，尝试不带时间戳重试');
    r = signOnce(file, cfg, false);
  }
  if (r.status !== 0) throw new Error(`签名失败（exit ${r.status}）`);

  const v = runTool(findSigntool(), ['verify', '/pa', '/v', file]);
  if (v.status !== 0) {
    const msg = '签名已写入，但证书链未通过校验（自签名证书通常如此；对外分发请用受信任 CA 证书）';
    if (process.env.MANBOX_SIGN_STRICT === '1') throw new Error(msg);
    console.warn('! ' + msg);
  } else {
    console.log(`✓ 已签名并校验：${path.basename(file)}`);
  }
  return true;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.log('用法：node tools/sign-win.mjs <文件1> [文件2 ...]');
    console.log('环境变量：MANBOX_PFX / MANBOX_PFX_PASSWORD 或 MANBOX_CERT_SHA1');
    process.exit(1);
  }
  if (!signingEnabled()) {
    console.error('未检测到证书。请设置 MANBOX_PFX + MANBOX_PFX_PASSWORD，或 MANBOX_CERT_SHA1。');
    process.exit(2);
  }
  for (const f of files) signFile(path.resolve(f));
}
