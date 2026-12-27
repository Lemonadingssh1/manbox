# 漫匣 HarmonyOS 壳

一个最小 Stage 模型工程：`EntryAbility` 启动后由 `Web` 组件加载 `rawfile/index.html`，网页资源与 Windows / Android / iOS 完全同一套。

## 生成网页资源

```bash
npm run build:harmony
```

会把 `index.html`、`manifest.webmanifest`、`sw.js`、`assets/`、`icons/` 复制到
`entry/src/main/resources/rawfile/`，并生成应用图标。

## 用 DevEco Studio 编译

1. DevEco Studio 5.0 及以上 → Open → 选择本目录（`harmony/`）。
2. `File → Project Structure → Signing Configs` 勾选自动签名（需要华为账号）。
3. 选择 `entry` 模块，Build → Build Hap(s)/APP(s) → Build Hap(s)。
4. 产物在 `entry/build/default/outputs/default/entry-default-signed.hap`，用 hdc 安装：

```bash
hdc install entry/build/default/outputs/default/entry-default-signed.hap
```

## 说明

- 目标 SDK：HarmonyOS 5.0.0(12)，设备类型：phone / tablet / 2in1。
- 网页层已经做过手机 / 平板 / 宽屏适配，ArkWeb 里就是手机端那一套布局。
- 本地核心（`manbox-core.exe`）只在 Windows 桌面版提供；HarmonyOS 上隐藏「本地核心」入口。
- 同步、导入、阅读、译图查看等功能都走网页层，不依赖原生插件。
