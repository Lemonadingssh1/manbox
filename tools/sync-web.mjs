/* 把 Web 资源同步到 www/，供 Capacitor 打包 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WWW = path.join(ROOT, 'www');

fs.rmSync(WWW, { recursive: true, force: true });
fs.mkdirSync(WWW, { recursive: true });

const items = ['index.html', 'manifest.webmanifest', 'sw.js'];
for (const item of items) {
  fs.copyFileSync(path.join(ROOT, item), path.join(WWW, item));
}
for (const dir of ['assets', 'icons']) {
  fs.cpSync(path.join(ROOT, dir), path.join(WWW, dir), { recursive: true });
}

console.log('✓ www/ 已生成');
