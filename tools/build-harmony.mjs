/* 把 Web 资源同步到 HarmonyOS 工程 rawfile，并准备好图标 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAW = path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'rawfile');

fs.rmSync(RAW, { recursive: true, force: true });
fs.mkdirSync(RAW, { recursive: true });

for (const item of ['index.html', 'manifest.webmanifest', 'sw.js']) {
  fs.copyFileSync(path.join(ROOT, item), path.join(RAW, item));
}
for (const dir of ['assets', 'icons']) {
  fs.cpSync(path.join(ROOT, dir), path.join(RAW, dir), { recursive: true });
}

const icon = path.join(ROOT, 'icons', 'icon-512.png');
const targets = [
  path.join(ROOT, 'harmony', 'AppScope', 'resources', 'base', 'media', 'app_icon.png'),
  path.join(ROOT, 'harmony', 'entry', 'src', 'main', 'resources', 'base', 'media', 'icon.png'),
];
for (const target of targets) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(icon, target);
}

console.log('✓ HarmonyOS rawfile 与图标已生成');
