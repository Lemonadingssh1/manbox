/* 零依赖 ZIP 读取 / 写入（store + deflate），带中文文件名兜底 */
import { t } from './i18n.js';

export const IMAGE_RE = /\.(jpe?g|png|webp|gif|avif|bmp|svg)$/i;

const utf8 = new TextDecoder('utf-8');
const utf8Strict = new TextDecoder('utf-8', { fatal: true });
let gbk = null;
try { gbk = new TextDecoder('gbk'); } catch (e) { gbk = null; }

function decodeName(bytes, isUtf8) {
  if (isUtf8) return utf8.decode(bytes);
  try {
    return utf8Strict.decode(bytes);
  } catch (e) {
    if (gbk) {
      try { return gbk.decode(bytes); } catch (e2) { /* fallthrough */ }
    }
    return utf8.decode(bytes);
  }
}

function stripMac(name) {
  return name.replace(/\\/g, '/');
}

export function isJunkName(name) {
  const n = stripMac(name);
  if (n.endsWith('/')) return true;
  if (n.startsWith('__MACOSX/')) return true;
  if (n.split('/').some((p) => p.startsWith('._') || p === '.DS_Store' || p === 'Thumbs.db')) return true;
  return false;
}

export function naturalNameCompare(a, b) {
  return new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' }).compare(a, b);
}

/**
 * 读取 zip 文件，返回图片条目（已排序、已剔除系统垃圾文件）
 * @param {File|Blob} file
 * @param {(done:number,total:number,name:string)=>void} onProgress
 */
export async function readZipImages(file, onProgress) {
  if (file.size > 2 * 1024 * 1024 * 1024) throw new Error(t('zip.tooLarge'));
  // 先看文件头，不是 ZIP 立刻报错，别让进度层卡在解包上
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const sig = head.length >= 4
    ? ((head[0] | (head[1] << 8) | (head[2] << 16) | (head[3] << 24)) >>> 0)
    : 0;
  if (sig !== 0x04034b50 && sig !== 0x06054b50 && sig !== 0x08074b50) {
    throw new Error(t('zip.notZip'));
  }
  const buf = await file.arrayBuffer();
  const view = new DataView(buf);
  const len = buf.byteLength;

  let eocd = -1;
  const scanFrom = Math.max(0, len - 66000);
  for (let i = len - 22; i >= scanFrom; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(t('zip.notZip'));

  const totalEntries = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff) throw new Error(t('zip.zip64'));

  const images = [];
  let unsupported = 0;
  let p = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > len || view.getUint32(p, true) !== 0x02014b50) break;
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const nameBytes = new Uint8Array(buf, p + 46, nameLen);
    const name = decodeName(nameBytes, (flags & 0x800) !== 0);
    const next = p + 46 + nameLen + extraLen + commentLen;

    const encrypted = (flags & 1) !== 0;
    if (!isJunkName(name) && IMAGE_RE.test(name) && !encrypted) {
      if (method !== 0 && method !== 8) {
        unsupported++;
      } else {
        try {
          const lh = localOffset;
          if (view.getUint32(lh, true) !== 0x04034b50) throw new Error(t('zip.badHead'));
          const lNameLen = view.getUint16(lh + 26, true);
          const lExtraLen = view.getUint16(lh + 28, true);
          const start = lh + 30 + lNameLen + lExtraLen;
          const raw = file.slice(start, start + compSize);
          let blob;
          if (method === 0) {
            blob = raw;
          } else {
            if (typeof DecompressionStream === 'undefined') {
              throw new Error(t('zip.noDeflate'));
            }
            const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
            blob = await new Response(stream).blob();
          }
          images.push({ name: stripMac(name), blob, size: blob.size });
          if (onProgress) onProgress(images.length, totalEntries, name);
        } catch (err) {
          unsupported++;
        }
      }
    }
    p = next;
  }

  if (!images.length) {
    throw new Error(unsupported ? t('zip.unsupportedImages') : t('zip.noImages'));
  }

  images.sort((a, b) => naturalNameCompare(a.name, b.name));
  return { images, unsupported, totalEntries };
}

/* ---------------- ZIP 写入（仅 store，用于示例/导出） ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * @param {{name:string, data:Uint8Array}[]} files
 * @returns {Blob}
 */
export function buildZip(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.data);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, f.data.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    parts.push(lh, f.data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, f.data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    central.push(ch);

    offset += lh.length + f.data.length;
  }

  const centralSize = central.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  return new Blob([...parts, ...central, eocd], { type: 'application/zip' });
}
