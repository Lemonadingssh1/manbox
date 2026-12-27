/* 生成应用图标：PNG / ICO / SVG（Fluent 圆角方块 + 书本字形） */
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
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
}

function render(size, { background = true, pad = 0 } = {}) {
  const w = size;
  const h = size;
  const buf = Buffer.alloc(w * h * 4);
  const cx = w / 2;
  const cy = h / 2;
  const radius = w * 0.225;
  const inner = 1 - pad;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let r = 0, g = 0, b = 0, a = 0;

      if (background) {
        const d = sdRoundRect(px, py, cx, cy, cx - 0.5, cy - 0.5, radius);
        const cov = clamp(0.5 - d, 0, 1);
        if (cov > 0) {
          const t = clamp((px * 0.55 + py * 0.45) / w, 0, 1);
          r = lerp(66, 11, t);
          g = lerp(158, 92, t);
          b = lerp(235, 171, t);
          // 顶部高光
          const gloss = clamp((cy - py) / h, 0, 1) * 0.16;
          r = clamp(r + 255 * gloss * 0.2, 0, 255);
          g = clamp(g + 255 * gloss * 0.2, 0, 255);
          b = clamp(b + 255 * gloss * 0.12, 0, 255);
          a = cov;
        }
      }

      // 书本字形
      const bw = w * 0.29 * inner;
      const bh = h * 0.245 * inner;
      const gd = Math.abs(sdRoundRect(px, py, cx, cy, bw, bh, w * 0.042 * inner)) - w * 0.028 * inner;
      let ga = clamp(0.5 - gd, 0, 1);

      const lw = w * 0.026 * inner;
      const halfSpan = bh * 0.88;
      const dy = Math.abs(py - cy) - halfSpan;
      const colA = Math.abs(px - (cx - w * 0.072 * inner)) - lw / 2;
      const colB = Math.abs(px - (cx + w * 0.072 * inner)) - lw / 2;
      const line = Math.max(
        Math.max(0, Math.min(clamp(0.5 - colA, 0, 1), clamp(0.5 - dy, 0, 1))),
        Math.max(0, Math.min(clamp(0.5 - colB, 0, 1), clamp(0.5 - dy, 0, 1))),
      );
      ga = Math.max(ga, line);

      if (ga > 0.001) {
        r = 255 * ga + r * (1 - ga);
        g = 255 * ga + g * (1 - ga);
        b = 255 * ga + b * (1 - ga);
        a = Math.max(a, ga);
      }

      const i = (y * w + x) * 4;
      buf[i] = Math.round(r);
      buf[i + 1] = Math.round(g);
      buf[i + 2] = Math.round(b);
      buf[i + 3] = Math.round(a * 255);
    }
  }
  return encodePNG(w, h, buf);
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

const sizes = [16, 24, 32, 48, 64, 128, 180, 192, 256, 512, 1024];
const cache = new Map();
for (const s of sizes) cache.set(s, render(s));

write(path.join(ICONS, 'icon-192.png'), cache.get(192));
write(path.join(ICONS, 'icon-512.png'), cache.get(512));
write(path.join(ICONS, 'icon-1024.png'), cache.get(1024));
write(path.join(ICONS, 'apple-touch-icon.png'), cache.get(180));
write(path.join(ICONS, 'favicon-32.png'), cache.get(32));
write(path.join(BUILD, 'icon.png'), cache.get(512));
write(path.join(BUILD, 'icon.ico'), makeICO([16, 24, 32, 48, 64, 128, 256].map((s) => ({ size: s, buf: cache.get(s) }))));

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#429eea"/>
      <stop offset="1" stop-color="#0b5cab"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="115" fill="url(#g)"/>
  <rect x="147" y="128" width="218" height="256" rx="22" fill="none" stroke="#fff" stroke-width="27"/>
  <path d="M219 148v216M293 148v216" stroke="#fff" stroke-width="25" stroke-linecap="round"/>
</svg>
`;
write(path.join(ICONS, 'icon.svg'), Buffer.from(svg, 'utf8'));

/* Android 资源（若已生成 android 工程则直接覆盖） */
const androidRes = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');
if (fs.existsSync(androidRes)) {
  const legacy = { 'mipmap-mdpi': 48, 'mipmap-hdpi': 72, 'mipmap-xhdpi': 96, 'mipmap-xxhdpi': 144, 'mipmap-xxxhdpi': 192 };
  const fg = { 'mipmap-mdpi': 108, 'mipmap-hdpi': 162, 'mipmap-xhdpi': 216, 'mipmap-xxhdpi': 324, 'mipmap-xxxhdpi': 432 };
  for (const [dir, s] of Object.entries(legacy)) {
    const buf = cache.get(s) || render(s);
    write(path.join(androidRes, dir, 'ic_launcher.png'), buf);
    write(path.join(androidRes, dir, 'ic_launcher_round.png'), buf);
  }
  for (const [dir, s] of Object.entries(fg)) {
    write(path.join(androidRes, dir, 'ic_launcher_foreground.png'), render(s, { background: false, pad: 0.18 }));
  }
  fs.rmSync(path.join(androidRes, 'mipmap-anydpi-v26'), { recursive: true, force: true });
}

console.log('图标生成完成');
