/* 生成应用图标：以 build/icon-source.png 为源图，输出 PNG / ICO / SVG 与各端资源
   源图是设计稿（1024×1024 蓝色书本），这里做高质量面积缩放，保证小尺寸不糊。 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ICONS = path.join(ROOT, 'icons');
const BUILD = path.join(ROOT, 'build');
fs.mkdirSync(ICONS, { recursive: true });
fs.mkdirSync(BUILD, { recursive: true });

/* ---------- PNG 编解码 ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodePNG(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodePNG(buf) {
  let pos = 8;
  let w = 0, h = 0, depth = 0, color = 0, interlace = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      depth = data[8];
      color = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  if (!channels || depth !== 8 || interlace !== 0) {
    throw new Error(`不支持的 PNG（depth=${depth} color=${color} interlace=${interlace}）`);
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(h * stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    const line = raw.subarray(p, p + stride);
    p += stride;
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 255;
    }
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * channels;
    const t = i * 4;
    if (channels >= 3) {
      rgba[t] = out[o];
      rgba[t + 1] = out[o + 1];
      rgba[t + 2] = out[o + 2];
      rgba[t + 3] = channels === 4 ? out[o + 3] : 255;
    } else {
      const g = out[o];
      rgba[t] = g; rgba[t + 1] = g; rgba[t + 2] = g;
      rgba[t + 3] = channels === 2 ? out[o + 1] : 255;
    }
  }
  return { w, h, data: rgba };
}

/* 源图是白底设计稿。Windows 快捷方式会把四角的白底原样画出来，
   看起来就像圆角图标外面多了四块白边，这里从边缘泛洪去掉外层白底。 */
function clearOuterWhite(img) {
  const { w, h, data } = img;
  const out = Buffer.from(data);
  const seen = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  const white = (i) => {
    const o = i * 4;
    const r = out[o];
    const g = out[o + 1];
    const b = out[o + 2];
    return r >= 246 && g >= 246 && b >= 246 && Math.max(r, g, b) - Math.min(r, g, b) <= 8;
  };
  const push = (i) => {
    if (seen[i] || !white(i)) return;
    seen[i] = 1;
    queue[tail++] = i;
  };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (head < tail) {
    const i = queue[head++];
    const x = i % w;
    const y = (i - x) / w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (y > 0) push(i - w);
    if (y < h - 1) push(i + w);
  }
  // 白底比例异常时说明白页和背景连通了，宁可保留原图也不误删书页
  if (tail > w * h * 0.55) return img;
  for (let i = 0; i < tail; i++) out[queue[i] * 4 + 3] = 0;

  // 紧贴透明区的浅色像素是蓝底和白底之间的抗锯齿，去掉白色并还原透明度
  const edge = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (out[i * 4 + 3] === 0) continue;
      const near = (x > 0 && out[(i - 1) * 4 + 3] === 0)
        || (x < w - 1 && out[(i + 1) * 4 + 3] === 0)
        || (y > 0 && out[(i - w) * 4 + 3] === 0)
        || (y < h - 1 && out[(i + w) * 4 + 3] === 0);
      if (near) edge.push(i);
    }
  }
  for (const i of edge) {
    const o = i * 4;
    const alpha = 1 - Math.min(out[o], out[o + 1], out[o + 2]) / 255;
    if (alpha <= 0.02 || alpha >= 0.99) continue;
    out[o] = Math.max(0, Math.min(255, Math.round((out[o] - 255 * (1 - alpha)) / alpha)));
    out[o + 1] = Math.max(0, Math.min(255, Math.round((out[o + 1] - 255 * (1 - alpha)) / alpha)));
    out[o + 2] = Math.max(0, Math.min(255, Math.round((out[o + 2] - 255 * (1 - alpha)) / alpha)));
    out[o + 3] = Math.round(alpha * 255);
  }
  return { w, h, data: out };
}

/* 面积平均缩放（预乘 alpha，避免边缘发黑） */
function resize(src, size) {
  const { w, h, data } = src;
  const out = Buffer.alloc(size * size * 4);
  const sx = w / size;
  const sy = h / size;
  for (let y = 0; y < size; y++) {
    const y0 = Math.max(0, Math.floor(y * sy));
    const y1 = Math.min(h, Math.max(y0 + 1, Math.ceil((y + 1) * sy)));
    for (let x = 0; x < size; x++) {
      const x0 = Math.max(0, Math.floor(x * sx));
      const x1 = Math.min(w, Math.max(x0 + 1, Math.ceil((x + 1) * sx)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * w + xx) * 4;
          const al = data[i + 3] / 255;
          r += data[i] * al;
          g += data[i + 1] * al;
          b += data[i + 2] * al;
          a += al;
          n++;
        }
      }
      const o = (y * size + x) * 4;
      out[o] = a > 0 ? Math.round(r / a) : 0;
      out[o + 1] = a > 0 ? Math.round(g / a) : 0;
      out[o + 2] = a > 0 ? Math.round(b / a) : 0;
      out[o + 3] = Math.round((a / Math.max(1, n)) * 255);
    }
  }
  return out;
}

function flatten(rgba) {
  const out = Buffer.from(rgba);
  for (let i = 0; i < out.length; i += 4) {
    const a = out[i + 3] / 255;
    if (a >= 1) continue;
    out[i] = Math.round(out[i] * a + 255 * (1 - a));
    out[i + 1] = Math.round(out[i + 1] * a + 255 * (1 - a));
    out[i + 2] = Math.round(out[i + 2] * a + 255 * (1 - a));
    out[i + 3] = 255;
  }
  return out;
}

/* 透明画布中间放一张小图（Android 自适应图标前景用） */
function inset(rgba, srcSize, canvasSize, scale) {
  const out = Buffer.alloc(canvasSize * canvasSize * 4);
  const target = Math.round(canvasSize * scale);
  const image = resize({ w: srcSize, h: srcSize, data: rgba }, target);
  const off = Math.round((canvasSize - target) / 2);
  for (let y = 0; y < target; y++) {
    for (let x = 0; x < target; x++) {
      const s = (y * target + x) * 4;
      const d = ((y + off) * canvasSize + x + off) * 4;
      out[d] = image[s];
      out[d + 1] = image[s + 1];
      out[d + 2] = image[s + 2];
      out[d + 3] = image[s + 3];
    }
  }
  return out;
}

function makeICO(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dirs = [];
  let offset = 6 + entries.length * 16;
  for (const e of entries) {
    const d = Buffer.alloc(16);
    d.writeUInt8(e.size >= 256 ? 0 : e.size, 0);
    d.writeUInt8(e.size >= 256 ? 0 : e.size, 1);
    d.writeUInt8(0, 2);
    d.writeUInt8(0, 3);
    d.writeUInt16LE(1, 4);
    d.writeUInt16LE(32, 6);
    d.writeUInt32LE(e.buf.length, 8);
    d.writeUInt32LE(offset, 12);
    offset += e.buf.length;
    dirs.push(d);
  }
  return Buffer.concat([header, ...dirs, ...entries.map((e) => e.buf)]);
}

const write = (file, buf) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  console.log('  ✓', path.relative(ROOT, file), `${Math.round(buf.length / 1024)} KB`);
};

/* ---------- 源图 ---------- */
const SOURCE = path.join(BUILD, 'icon-source.png');
if (!fs.existsSync(SOURCE)) {
  console.error('缺少设计稿：build/icon-source.png');
  process.exit(1);
}
const master = clearOuterWhite(decodePNG(fs.readFileSync(SOURCE)));
console.log(`源图 ${master.w}×${master.h}（已清理白底）`);

const sizes = [16, 24, 32, 48, 64, 128, 180, 192, 256, 512, 1024];
const cache = new Map();
for (const s of sizes) cache.set(s, resize(master, s));

write(path.join(ICONS, 'icon-192.png'), encodePNG(192, 192, cache.get(192)));
write(path.join(ICONS, 'icon-512.png'), encodePNG(512, 512, cache.get(512)));
write(path.join(ICONS, 'icon-1024.png'), encodePNG(1024, 1024, cache.get(1024)));
write(path.join(ICONS, 'apple-touch-icon.png'), encodePNG(180, 180, cache.get(180)));
write(path.join(ICONS, 'favicon-32.png'), encodePNG(32, 32, cache.get(32)));
write(path.join(BUILD, 'icon.png'), encodePNG(512, 512, cache.get(512)));
write(
  path.join(BUILD, 'icon.ico'),
  makeICO([16, 24, 32, 48, 64, 128, 256].map((s) => ({ size: s, buf: encodePNG(s, s, cache.get(s)) }))),
);

/* 手写的 SVG 版：和设计稿同一套形状，放大缩小都不糊 */
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0.15" y1="0" x2="0.85" y2="1">
      <stop offset="0" stop-color="#3aa4f7"/>
      <stop offset="1" stop-color="#0a5fe0"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="115" fill="url(#g)"/>
  <rect x="103" y="130" width="306" height="252" rx="27" fill="none" stroke="#fff" stroke-width="20"/>
  <path d="M206 150v212M306 150v212" stroke="#fff" stroke-width="20" stroke-linecap="round"/>
</svg>
`;
write(path.join(ICONS, 'icon.svg'), Buffer.from(svg, 'utf8'));

/* ---------- Android ---------- */
const androidRes = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
if (fs.existsSync(androidRes)) {
  const legacy = { 'mipmap-mdpi': 48, 'mipmap-hdpi': 72, 'mipmap-xhdpi': 96, 'mipmap-xxhdpi': 144, 'mipmap-xxxhdpi': 192 };
  const fg = { 'mipmap-mdpi': 108, 'mipmap-hdpi': 162, 'mipmap-xhdpi': 216, 'mipmap-xxhdpi': 324, 'mipmap-xxxhdpi': 432 };
  for (const [dir, s] of Object.entries(legacy)) {
    const buf = encodePNG(s, s, resize(master, s));
    write(path.join(androidRes, dir, 'ic_launcher.png'), buf);
    write(path.join(androidRes, dir, 'ic_launcher_round.png'), buf);
  }
  // 自适应图标前景：背景是白色，所以把小尺寸圆角图标居中放进去就够干净
  for (const [dir, s] of Object.entries(fg)) {
    write(path.join(androidRes, dir, 'ic_launcher_foreground.png'), encodePNG(s, s, inset(cache.get(1024), 1024, s, 0.66)));
  }
  fs.rmSync(path.join(androidRes, 'mipmap-anydpi-v26'), { recursive: true, force: true });
}

/* ---------- iOS ---------- */
const iosIcon = path.join(ROOT, 'ios', 'App', 'App', 'Assets.xcassets', 'AppIcon.appiconset', 'AppIcon-512@2x.png');
if (fs.existsSync(path.dirname(iosIcon))) {
  // iOS 不接受透明通道，铺白底
  write(iosIcon, encodePNG(1024, 1024, flatten(cache.get(1024))));
}

/* ---------- HarmonyOS ---------- */
const harmonyIcons = [
  path.join(ROOT, 'harmony', 'AppScope', 'resources', 'base', 'media', 'app_icon.png'),
  path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'base', 'media', 'icon.png'),
];
for (const file of harmonyIcons) {
  if (fs.existsSync(path.dirname(file))) {
    write(file, encodePNG(512, 512, cache.get(512)));
  }
}

console.log('图标生成完成');
