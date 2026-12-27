/* Android APK 构建：Capacitor + Gradle，自动签名 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = path.join(ROOT, 'android');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const isWin = process.platform === 'win32';
const run = (cmd, args, cwd = ROOT) => {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: isWin });
  if (r.status !== 0) throw new Error(`${cmd} 失败（exit ${r.status}）`);
};

// 1. Web 资源
run('node', ['tools/sync-web.mjs']);
if (fs.existsSync(ANDROID)) {
  run('npx', ['cap', 'sync', 'android']);
}

// 2. Android 工程
if (!fs.existsSync(ANDROID)) {
  run('npx', ['cap', 'add', 'android']);
}

// 2.1 国内镜像 + 本机 SDK 路径（构建期临时改造，工程模板保持官方默认）
const wrapperProps = path.join(ANDROID, 'gradle', 'wrapper', 'gradle-wrapper.properties');
if (fs.existsSync(wrapperProps)) {
  let wp = fs.readFileSync(wrapperProps, 'utf8');
  wp = wp.replace(
    /distributionUrl=.*/,
    'distributionUrl=https\\://mirrors.cloud.tencent.com/gradle/gradle-8.11.1-all.zip',
  );
  fs.writeFileSync(wrapperProps, wp);
  console.log('✓ Gradle 下载源已切到腾讯镜像');
}

const sdkDir = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk');
fs.writeFileSync(path.join(ANDROID, 'local.properties'), `sdk.dir=${sdkDir.replace(/\\/g, '/')}\n`);

const buildGradlePath = path.join(ANDROID, 'build.gradle');
let buildGradle = fs.readFileSync(buildGradlePath, 'utf8');
if (!buildGradle.includes('maven.aliyun.com')) {
  buildGradle = buildGradle.replace(
    /repositories\s*\{\s*google\(\)\s*mavenCentral\(\)\s*\}/g,
    `repositories {
        maven { url 'https://maven.aliyun.com/repository/google' }
        maven { url 'https://maven.aliyun.com/repository/central' }
        google()
        mavenCentral()
    }`,
  );
  fs.writeFileSync(buildGradlePath, buildGradle);
  console.log('✓ Maven 仓库已加入阿里云镜像');
}

// 3. 目标 SDK（本机只装了较新的 platform）
const varsPath = path.join(ANDROID, 'variables.gradle');
if (fs.existsSync(varsPath)) {
  let vars = fs.readFileSync(varsPath, 'utf8');
  vars = vars.replace(/minSdkVersion\s*=\s*\d+/, 'minSdkVersion = 24')
    .replace(/compileSdkVersion\s*=\s*\d+/, 'compileSdkVersion = 36')
    .replace(/targetSdkVersion\s*=\s*\d+/, 'targetSdkVersion = 36');
  fs.writeFileSync(varsPath, vars);
  console.log('✓ variables.gradle 已指向 SDK 36 / minSdk 24');
}

// 3.1 允许局域网 http 同步服务
const manifestPath = path.join(ANDROID, 'app', 'src', 'main', 'AndroidManifest.xml');
if (fs.existsSync(manifestPath)) {
  let mf = fs.readFileSync(manifestPath, 'utf8');
  if (!mf.includes('usesCleartextTraffic')) {
    mf = mf.replace('<application', '<application\n        android:usesCleartextTraffic="true"');
    fs.writeFileSync(manifestPath, mf);
    console.log('✓ 已允许明文 HTTP（局域网同步）');
  }
}

// 3.2 版本号（versionCode = 主 * 10000 + 次 * 100 + 修订）
const appGradle = path.join(ANDROID, 'app', 'build.gradle');
if (fs.existsSync(appGradle)) {
  const [major, minor, patch] = VERSION.split('.').map((n) => Number(n) || 0);
  const versionCode = major * 10000 + minor * 100 + patch;
  let ag = fs.readFileSync(appGradle, 'utf8');
  ag = ag.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
    .replace(/versionName\s+"[\d.]+"/, `versionName "${VERSION}"`);
  fs.writeFileSync(appGradle, ag);
  console.log(`✓ 版本 ${VERSION}（versionCode ${versionCode}）`);
}

// 4. 签名
const keystore = path.join(ANDROID, 'app', 'manbox.keystore');
const signingScript = path.join(ANDROID, 'signing.gradle');
const storePass = 'manbox2026';
if (!fs.existsSync(keystore)) {
  run('keytool', [
    '-genkeypair', '-v',
    '-keystore', keystore,
    '-alias', 'manbox',
    '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
    '-storepass', storePass, '-keypass', storePass,
    '-dname', 'CN=Manbox,OU=App,O=Manbox,L=Shanghai,ST=Shanghai,C=CN',
  ]);
}
fs.writeFileSync(signingScript, `allprojects { project ->
    project.afterEvaluate {
        if (project.plugins.hasPlugin('com.android.application')) {
            project.android {
                buildToolsVersion = '36.1.0'
                signingConfigs {
                    release {
                        storeFile project.file('manbox.keystore')
                        storePassword '${storePass}'
                        keyAlias 'manbox'
                        keyPassword '${storePass}'
                    }
                }
                buildTypes {
                    release {
                        signingConfig signingConfigs.release
                        minifyEnabled false
                    }
                }
            }
        }
    }
}
`);

// 5. 图标
run('node', ['tools/make-icons.mjs']);

// 6. 构建
run(isWin ? 'gradlew.bat' : './gradlew', ['assembleRelease', '-I', 'signing.gradle', '--no-daemon'], ANDROID);

const apk = path.join(ANDROID, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
if (!fs.existsSync(apk)) throw new Error('没有找到构建产物 app-release.apk');
const outDir = path.join(ROOT, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `Manbox-${VERSION}.apk`);
fs.copyFileSync(apk, out);
console.log(`\n✓ APK 已生成：${out}`);
