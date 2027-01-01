#!/usr/bin/env node
/* 版本号一处改全处：node tools/bump-version.mjs 1.7.0
   任何一个位置没匹配上都会报错退出，避免再次漏改（历史上 main.js 的版本号漏提交过好几次）。
   官网更新日志、README 的文字说明不在这里改，需要手动补。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const next = process.argv[2];

if (!/^\d+\.\d+\.\d+$/.test(next || '')) {
  console.error('用法：node tools/bump-version.mjs <x.y.z>');
  process.exit(1);
}

const pkgFile = path.join(ROOT, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
const prev = pkg.version;
if (prev === next) {
  console.error(`当前已经是 ${next}，不用改`);
  process.exit(1);
}

const codeOf = (v) => v.split('.').map(Number).reduce((sum, n, i) => sum + n * [10000, 100, 1][i], 0);
const prevCode = codeOf(prev);
const nextCode = codeOf(next);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const changed = [];
let missed = 0;

function edit(rel, rules) {
  const file = path.join(ROOT, rel);
  let text = fs.readFileSync(file, 'utf8');
  const before = text;
  for (const [pattern, replacement, label] of rules) {
    const re = new RegExp(pattern, 'g');
    const hits = text.match(re);
    if (!hits || !hits.length) {
      console.error(`✗ ${rel}：找不到「${label}」`);
      missed += 1;
      continue;
    }
    text = text.replace(re, replacement);
    console.log(`  ${rel}：${label} × ${hits.length}`);
  }
  if (text !== before) {
    fs.writeFileSync(file, text);
    changed.push(rel);
  }
}

/* 安装包文件名：Manbox-Setup-1.6.22.exe / Manbox-1.6.22-arm64.dmg / Manbox-1.6.22.apk … */
const artifactRule = [
  `(Manbox(?:-Setup)?-)${esc(prev)}(?=-|\\.)`,
  `$1${next}`,
  '安装包文件名',
];
const downloadRule = [
  `releases/download/v${esc(prev)}/`,
  `releases/download/v${next}/`,
  'Release 下载链接',
];

console.log(`${prev} → ${next}（versionCode ${prevCode} → ${nextCode}）`);

edit('package.json', [[`"version": "${esc(prev)}"`, `"version": "${next}"`, 'version']]);
edit('package-lock.json', [[`"version": "${esc(prev)}"`, `"version": "${next}"`, 'version']]);
edit('assets/js/main.js', [[`const APP_VERSION = '${esc(prev)}'`, `const APP_VERSION = '${next}'`, 'APP_VERSION']]);
edit('index.html', [
  [`id="foot-brand">漫匣 ${esc(prev)}`, `id="foot-brand">漫匣 ${next}`, '页脚版本'],
  [`<span id="app-version">${esc(prev)}</span>`, `<span id="app-version">${next}</span>`, '关于页版本'],
]);
edit('sw.js', [[`const VERSION = 'manbox-v${esc(prev)}'`, `const VERSION = 'manbox-v${next}'`, '缓存版本']]);
edit('android/app/build.gradle', [
  [`versionCode ${prevCode}`, `versionCode ${nextCode}`, 'versionCode'],
  [`versionName "${esc(prev)}"`, `versionName "${next}"`, 'versionName'],
]);
edit('ios/App/App.xcodeproj/project.pbxproj', [
  [`CURRENT_PROJECT_VERSION = ${prevCode};`, `CURRENT_PROJECT_VERSION = ${nextCode};`, 'CURRENT_PROJECT_VERSION'],
  [`MARKETING_VERSION = ${esc(prev)};`, `MARKETING_VERSION = ${next};`, 'MARKETING_VERSION'],
]);
edit('site/styles.css', [[`content: "${esc(prev)}"`, `content: "${next}"`, '官网版本角标']]);
edit('site/app.js', [downloadRule, artifactRule]);
edit('site/index.html', [
  downloadRule,
  artifactRule,
  [`<b>v${esc(prev)}</b>`, `<b>v${next}</b>`, '首页版本号'],
  [`class="app-ver">${esc(prev)}<`, `class="app-ver">${next}<`, '下载区版本号'],
  [`当前版本 <b>${esc(prev)}</b>`, `当前版本 <b>${next}</b>`, '下载区说明'],
  [`<span>v${esc(prev)} · `, `<span>v${next} · `, '页脚版本'],
]);

console.log(`\n已改 ${changed.length} 个文件：${changed.join('、')}`);
if (missed) {
  console.error(`有 ${missed} 处没匹配上，请手工检查（上面标了 ✗ 的位置）`);
  process.exit(1);
}
console.log('剩下要手动补：site/index.html 的更新日志、README 的版本说明、Git tag。');
