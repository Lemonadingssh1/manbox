/* Windows 安装包构建
   1) 先在临时目录产出 win-unpacked（关闭 electron-builder 自带的 rcedit 单次写资源）
   2) 用两次 rcedit 分别写图标与版本信息（分两步可避开偶发的资源提交失败，也避免签名失效导致的启动问题）
   3) 以 prepackaged 方式打 NSIS 安装包，再拷回 dist
*/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signFile, signingEnabled } from './sign-win.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGE = path.join(os.tmpdir(), 'manbox-stage');
const OUT = path.join(os.tmpdir(), 'manbox-dist');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION4 = `${pkg.version}.0`;

const env = { ...process.env };
if (!env.ELECTRON_MIRROR) env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
if (!env.ELECTRON_BUILDER_BINARIES_MIRROR) env.ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/';

// electron-builder 只负责打包；签名由本脚本在 rcedit 之后统一处理
const builderEnv = { ...env };
delete builderEnv.CSC_LINK;
delete builderEnv.CSC_KEY_PASSWORD;
delete builderEnv.WIN_CSC_LINK;
delete builderEnv.WIN_CSC_KEY_PASSWORD;

function sh(cmd, args, label) {
  console.log(`\n$ ${label || cmd + ' ' + args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', env: builderEnv, shell: process.platform === 'win32' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${label || cmd} 失败（exit ${r.status}）`);
}

function rceditPath() {
  const base = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(base, 'electron-builder', 'Cache', 'winCodeSign', 'winCodeSign-2.6.0', 'rcedit-x64.exe'),
    path.join(ROOT, 'node_modules', 'app-builder-bin', 'win', 'x64', 'rcedit.exe'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error('找不到 rcedit，请先跑一次 npx electron-builder --dir 让它下载 winCodeSign');
}

fs.rmSync(STAGE, { recursive: true, force: true });
fs.rmSync(OUT, { recursive: true, force: true });

// 0. 内置译制核心必须先在 native/ 里编出来，否则安装包里没有它
const coreExe = path.join(ROOT, 'native', 'target', 'release', 'manbox-core.exe');
if (!fs.existsSync(coreExe)) {
  throw new Error('缺少内置核心：先在 native/ 里运行 cargo build --release -p manbox-core');
}
console.log(`· 内置核心 ${(fs.statSync(coreExe).size / 1024 / 1024).toFixed(1)} MB`);

// 1. 打包目录
sh('npx', ['electron-builder', '--dir', `--config.directories.output=${STAGE}`, '--config.win.signAndEditExecutable=false', '--publish', 'never'], 'electron-builder --dir');

const appDir = path.join(STAGE, 'win-unpacked');
const exe = path.join(appDir, 'Manbox.exe');
if (!fs.existsSync(exe)) throw new Error('未找到 ' + exe);

// 2. 品牌化（在独立临时目录里改，避开 stage 目录被占用的句柄）
// 图标和版本信息必须放在同一次 rcedit 调用里：分两次写时，第二次经常 commit 失败
const rcedit = rceditPath();
const icon = path.join(ROOT, 'build', 'icon.ico');
const brandDir = path.join(os.tmpdir(), 'manbox-brand');
const stagedExe = path.join(brandDir, 'Manbox.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const calls = [[
  '--set-icon', icon,
  '--set-version-string', 'ProductName', '漫匣',
  '--set-version-string', 'FileDescription', '漫匣 · 私人漫画阅读器',
  '--set-version-string', 'CompanyName', 'Manbox',
  '--set-version-string', 'LegalCopyright', 'Copyright © 2026 Manbox',
  '--set-version-string', 'InternalName', 'Manbox',
  '--set-file-version', VERSION4,
  '--set-product-version', VERSION4,
]];

let brandError = null;
fs.rmSync(brandDir, { recursive: true, force: true });
fs.mkdirSync(brandDir, { recursive: true });

for (let attempt = 1; attempt <= 6; attempt++) {
  try {
    if (attempt > 1) {
      console.log(`\n· 第 ${attempt} 次尝试写资源（等待杀毒扫描释放文件）…`);
      await sleep(2500);
    }
    fs.rmSync(stagedExe, { force: true });
    fs.copyFileSync(exe, stagedExe);
    // 新复制的 180MB 文件会被实时防护扫描，等它放手再改
    await sleep(3000);
    for (const args of calls) {
      console.log(`\n$ rcedit ${args.slice(0, 2).join(' ')} ...`);
      // 走 shell 调用，和手动执行完全一致（直接 spawn 时 rcedit 偶发 Unable to commit changes）
      const line = [rcedit, stagedExe, ...args].map((part) => `"${part}"`).join(' ');
      const r = spawnSync(line, { cwd: ROOT, stdio: 'inherit', env, shell: true });
      if (r.status !== 0) throw new Error(`rcedit 退出码 ${r.status}`);
    }
    // 写回 stage，目标偶尔还被占用，退避重试
    for (let copy = 1; copy <= 6; copy++) {
      try {
        fs.copyFileSync(stagedExe, exe);
        break;
      } catch (error) {
        if (copy === 6) throw error;
        await sleep(1500);
      }
    }
    brandError = null;
    break;
  } catch (e) {
    brandError = e;
    console.warn(`! 品牌化失败：${e.message}`);
  }
}
if (brandError) throw new Error(`写入图标/版本信息失败：${brandError.message}（可稍后重跑 npm run build:win）`);

// 2.5 主程序签名（必须在 rcedit 之后，因为改资源会让已有签名失效）
if (signingEnabled()) signFile(exe);
else console.log('· 本次未签名：设置 MANBOX_PFX / MANBOX_PFX_PASSWORD 或 MANBOX_CERT_SHA1 后重跑即可');

// 3. 用已打包目录生成 NSIS 安装包
sh('npx', ['electron-builder', '--win', 'nsis', '--x64', '--prepackaged', appDir, '--publish', 'never', `--config.directories.output=${OUT}`], 'electron-builder --prepackaged');

const dist = path.join(ROOT, 'dist');
fs.mkdirSync(dist, { recursive: true });
for (const f of fs.readdirSync(OUT)) {
  if (!f.endsWith('.exe')) continue;
  const src = path.join(OUT, f);
  // 3.5 安装包签名
  if (signingEnabled()) signFile(src);
  fs.copyFileSync(src, path.join(dist, f));
  console.log(`✓ dist/${f}`);
}
console.log('\n完成。安装包在 dist/ 下。');
