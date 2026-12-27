/* 首次运行的示例漫画：用 canvas 画页 → 打成真 ZIP → 走正式导入流程 */
import { buildZip } from './zip.js';

const PALETTES = [
  { paper: '#f4ede2', ink: '#191512', accent: '#c2452f', soft: 'rgba(194,69,47,.14)' },
  { paper: '#e9eff6', ink: '#14181d', accent: '#0f6cbd', soft: 'rgba(15,108,189,.14)' },
  { paper: '#f2e9ef', ink: '#1c1620', accent: '#7a4a8c', soft: 'rgba(122,74,140,.13)' },
  { paper: '#eaf1e8', ink: '#151b16', accent: '#3f7a52', soft: 'rgba(63,122,82,.14)' },
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function drawBubble(ctx, x, y, w, h, lines, tail, ink) {
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = ink;
  ctx.lineWidth = 2;
  roundRect(ctx, x, y, w, h, 22);
  ctx.fill();
  ctx.stroke();

  // 气泡尾巴
  ctx.beginPath();
  if (tail === 'bl') {
    ctx.moveTo(x + 40, y + h - 2);
    ctx.lineTo(x + 28, y + h + 26);
    ctx.lineTo(x + 74, y + h - 2);
  } else {
    ctx.moveTo(x + w - 70, y + h - 2);
    ctx.lineTo(x + w - 40, y + h + 26);
    ctx.lineTo(x + w - 34, y + h - 2);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x + 12, y + h - 4, w - 24, 5);

  const lh = 38;
  const start = y + h / 2 - ((lines.length - 1) * lh) / 2 + 10;
  ctx.fillStyle = ink;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 26px "Yu Gothic UI","Hiragino Sans","Noto Sans JP","Microsoft YaHei UI",sans-serif';
  lines.forEach((line, i) => ctx.fillText(line, x + w / 2, start + i * lh));
  ctx.restore();
}

function drawHalftone(ctx, cx, cy, r, color) {
  ctx.save();
  ctx.fillStyle = color;
  for (let y = -r; y <= r; y += 11) {
    for (let x = -r; x <= r; x += 11) {
      if (x * x + y * y > r * r) continue;
      ctx.beginPath();
      ctx.arc(cx + x + (Math.floor(y / 11) % 2 ? 5 : 0), cy + y, 1.7, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function canvases() {
  return {
    make: () => {
      const c = document.createElement('canvas');
      c.width = 900;
      c.height = 1280;
      return c;
    },
  };
}

function drawPage({ page, total, palette, lines, chapter, seed, title, lang }) {
  const { make } = canvases();
  const c = make();
  const ctx = c.getContext('2d');
  const rand = mulberry32(seed * 97 + page * 131);
  const W = c.width;
  const H = c.height;

  // 纸底
  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, palette.paper);
  grad.addColorStop(1, palette.soft);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // 装饰圆 + 半调
  ctx.save();
  ctx.globalAlpha = 0.55;
  ctx.fillStyle = palette.soft;
  ctx.beginPath();
  ctx.arc(W - 120 + rand() * 60, 150 + rand() * 160, 190 + rand() * 70, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  drawHalftone(ctx, 130, 340 + rand() * 300, 120, palette.accent + '22');

  // 页眉
  ctx.fillStyle = palette.ink;
  ctx.font = '600 22px "Cascadia Mono",Consolas,monospace';
  ctx.textAlign = 'left';
  ctx.fillText(`${title.toUpperCase()}`, 56, 74);
  ctx.font = '500 20px "Cascadia Mono",Consolas,monospace';
  ctx.fillStyle = palette.accent;
  ctx.fillText(chapter, 56, 106);

  // 大三格
  const m = 56;
  const gap = 16;
  const topY = 140;
  const topH = 380;
  const bottomY = topY + topH + gap;
  const bottomH = 640;

  ctx.strokeStyle = palette.ink;
  ctx.lineWidth = 2.2;

  // 上左：大特写
  ctx.save();
  ctx.beginPath();
  ctx.rect(m, topY, 380, topH);
  ctx.clip();
  ctx.fillStyle = palette.soft;
  ctx.fillRect(m, topY, 380, topH);
  ctx.fillStyle = palette.accent;
  ctx.beginPath();
  ctx.arc(m + 150 + rand() * 80, topY + 170 + rand() * 60, 90 + rand() * 40, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = palette.ink;
  ctx.lineWidth = 1.6;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.moveTo(m + 30, topY + 120 + i * 60 + rand() * 20);
    ctx.bezierCurveTo(m + 140, topY + 90 + i * 55, m + 240, topY + 190 + i * 40, m + 350, topY + 130 + i * 55);
    ctx.stroke();
  }
  ctx.restore();
  ctx.strokeRect(m, topY, 380, topH);

  // 上右：小格
  ctx.save();
  ctx.beginPath();
  ctx.rect(m + 380 + gap, topY, W - (m * 2) - 380 - gap, topH);
  ctx.clip();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(m + 380 + gap, topY, W - (m * 2) - 380 - gap, topH);
  ctx.strokeStyle = palette.ink;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let i = 0; i < 9; i++) {
    const y = topY + 40 + i * 38;
    ctx.moveTo(m + 396 + gap, y);
    ctx.lineTo(W - m - 16, y + (rand() - 0.5) * 14);
  }
  ctx.stroke();
  ctx.fillStyle = palette.accent;
  ctx.fillRect(m + 380 + gap + 22, topY + 22, 34, 34);
  ctx.restore();
  ctx.strokeRect(m + 380 + gap, topY, W - (m * 2) - 380 - gap, topH);

  // 下：主格
  ctx.save();
  ctx.beginPath();
  ctx.rect(m, bottomY, W - m * 2, bottomH);
  ctx.clip();
  const g2 = ctx.createLinearGradient(0, bottomY, 0, bottomY + bottomH);
  g2.addColorStop(0, '#ffffff');
  g2.addColorStop(1, palette.soft);
  ctx.fillStyle = g2;
  ctx.fillRect(m, bottomY, W - m * 2, bottomH);

  // 剪影山脊
  ctx.fillStyle = palette.ink;
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.moveTo(m, bottomY + bottomH);
  ctx.lineTo(m, bottomY + 380);
  for (let x = 0; x <= W - m * 2; x += 60) {
    ctx.lineTo(m + x, bottomY + 350 + Math.sin(x / 90 + page) * 40 + rand() * 24);
  }
  ctx.lineTo(W - m, bottomY + bottomH);
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = 1;

  // 月亮
  ctx.fillStyle = palette.accent;
  ctx.beginPath();
  ctx.arc(W - m - 150, bottomY + 160, 62, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  ctx.strokeRect(m, bottomY, W - m * 2, bottomH);

  // 对话框
  const bw = lang === 'jp' ? 400 : 430;
  const bh = 150;
  drawBubble(ctx, W / 2 - bw / 2, bottomY + 120, bw, bh, lines, 'bl', palette.ink);

  // 页脚
  ctx.fillStyle = palette.ink;
  ctx.globalAlpha = 0.55;
  ctx.font = '500 18px "Cascadia Mono",Consolas,monospace';
  ctx.textAlign = 'left';
  ctx.fillText(`MANBOX SAMPLE · ${String(page).padStart(2, '0')}`, m, H - 34);
  ctx.textAlign = 'right';
  ctx.fillText(`${page} / ${total}`, W - m, H - 34);
  ctx.globalAlpha = 1;

  return c;
}

async function makeComic({ title, chapter, lang, author, tags, serial, pages }) {
  const files = [];
  for (let i = 0; i < pages.length; i++) {
    const palette = PALETTES[(i + (lang === 'en' ? 1 : 0)) % PALETTES.length];
    const canvas = drawPage({
      page: i + 1,
      total: pages.length,
      palette,
      lines: pages[i],
      chapter,
      seed: i + (lang === 'en' ? 41 : 7),
      title: lang === 'en' ? 'The Quiet Orbit' : '星屑便',
      lang,
    });
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    const data = new Uint8Array(await blob.arrayBuffer());
    files.push({ name: `${String(i + 1).padStart(2, '0')}.jpg`, data });
  }
  return {
    blob: buildZip(files),
    meta: { title, author, tags, serial },
  };
}

export async function demoComics() {
  const jp = await makeComic({
    title: '星屑便',
    chapter: '第 1 話 · 夜の郵便屋',
    lang: 'jp',
    author: '月岛 澪',
    tags: ['科幻', '治愈', '短篇'],
    serial: '01',
    pages: [
      ['今日もまた、', '星が落ちてきた。'],
      ['この街には、夜だけ', '現れる郵便屋がいる。'],
      ['届け先は——', '十年前のわたし。'],
      ['「お届けものだ。」', '「……えっ、わたし？」'],
      ['封筒の中には、', 'まだ見ぬ夏の写真。'],
      ['「未来は、', 'そんなに悪くないよ。」'],
      ['星屑が、', '道しるべになってゆく。'],
      ['第 1 話 了', 'つづく'],
    ],
  });
  const en = await makeComic({
    title: 'The Quiet Orbit',
    chapter: 'CH.01 · Last Train',
    lang: 'en',
    author: 'R. Vale',
    tags: ['Sci-Fi', 'Slice of Life'],
    serial: '01',
    pages: [
      ['The station was empty,', 'except for one light.'],
      ['"You are late,"', 'the attendant said.'],
      ['"The last train left', 'eleven years ago."'],
      ['I bought a ticket', 'anyway.'],
      ['Somewhere above,', 'a quiet orbit turned.'],
      ['TO BE CONTINUED'],
    ],
  });
  return [jp, en];
}
