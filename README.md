# 漫匣 MANBOX

一个安静的私人漫画室：把书带进来，它只记你读到哪一页。不需要账号，没有推荐流。

- **Windows**：Electron 无边框 Fluent 窗口 + NSIS 安装包
- **Android**：Capacitor 打包的 APK（已签名）
- **iOS**：Capacitor 工程 + Xcode / CI 构建
- 三端共用同一套 IndexedDB 数据格式，配合自带的 Node 同步服务换设备接着读

当前版本 **1.1.0**：新增内置译制核心（桌面端本地抹字 + 翻译 + 嵌字），译图可同步到手机。

---

## 现在能做什么

| 能力 | 说明 |
| --- | --- |
| ZIP 导入 | 零依赖 ZIP 解析（store / deflate，中文文件名 GBK 兜底），按自然顺序排页 |
| 书架 | 网格 / 书脊双视图，封面、标题、作者、卷号、标签、简介可编辑 |
| 阅读 | 左滑（西文）/ 右滑（日漫）/ 上下滚动（条漫），整页与适宽两种适配 |
| 手势 | 双指缩放（1–4×）、双击放大、拖拽平移、滚轮翻页 |
| 进度 | 每本书记住页码与百分比，书架首屏「接着读」 |
| 译制 | 整页识别原文 → 翻译 → 中文气泡浮在原图上，结果按页缓存 |
| 同步 | 自带 Node 服务，同步码即钥匙；书库元数据 + 页面图片都能同步 |
| PWA | 浏览器里也能装（`manifest.webmanifest` + Service Worker） |

### 译制是怎么走的

1. **轻量管线（默认，开箱可用）**：Tesseract 在本地 OCR（日 / 英 / 韩），再走公共翻译接口或你自填的 OpenAI 兼容接口，译文用悬浮气泡盖在原文位置，不改动原图。
2. **本地核心（内置，无需另装）**：桌面版自带 `manbox-core.exe` —— 从 Koharu 裁剪出的**无界面流水线**（检测气泡 → 识别原文 → 抹字 → 翻译 → 嵌字），只保留译制必需的 crate，去掉桌面外壳、画布、PSD、桌宠等。Manbox 以隐藏子进程调用它，用户既不用安装 Koharu，也不会看到第二个窗口。产出是一张整页成品图，阅读器里可随时切回原图。

两条路线结果都存进本机 IndexedDB（`tr` 存文字层，`trpages` 存成品图），成品图还能通过同步服务带到手机端只读。

---

## 安装

| 平台 | 产物 | 位置 |
| --- | --- | --- |
| Windows x64 | `Manbox-Setup-1.1.0.exe`（NSIS，含内置核心，当前未签名） | `dist/` |
| Android | `Manbox-1.1.0.apk`（已用 `android/app/manbox.keystore` 签名） | `dist/` |
| iOS | Xcode 工程，需在 macOS 上签名后安装 | `ios/App/App.xcodeproj` |

Windows 首次运行若被 SmartScreen 拦下：更多信息 → 仍要运行（安装包暂未做代码签名）。

---

## 快速上手

1. 打开 Manbox → 点右上角「导入」→ 选 ZIP（或把 ZIP 拖进窗口）。
2. 书架里点封面开始读；左右滑翻页，点中间呼出工具栏。
3. 底部「译」打开整页译制面板 → 点「识别并翻译本页」。
4. 想在手机上看：电脑上 `node server.js`，两端填同一个同步码 → 点「立即同步」。

---

## 跨设备同步

### 设备互传（推荐，同一 Wi-Fi，无配对码）

同步服务内置在桌面版里：**打开 Manbox 就已经在跑**，监听 `0.0.0.0:8123`，数据落在 `userData/sync-data/`。

1. 两台设备都打开漫匣 → 同步页 →「设备互传」
2. 发送端点「搜索设备」（电脑会自动填本机网段），选中目标设备
3. 勾选要带过去的书（支持全选），决定是否连同页图、本地译图，点「发送」
4. 接收端保持页面打开：电脑会自动出现在收件箱；手机填一次电脑地址后点「等待接收」

不需要配对码。电脑 ↔ 电脑是直接推送；电脑 → 手机由手机主动拉取（手机无法监听端口）；手机 → 电脑也是直接推送。

### 配对码（跨网络 / 手动）

- 两端在「同步」页填同一个同步码与服务器地址（例如 `http://192.168.1.10:8123`）。
- 电脑端同步页会直接显示「手机 / 平板请填：http://<当前局域网 IP>:8123」，点「自动填写」可自动探测。
- 合并规则：元数据按更新时间取新，阅读进度按最近阅读时间取新，删除用墓碑标记防复活。
- 「同步漫画文件」打开后，页面图片也会推送；手机端只读已同步的页面。

接口：

```
GET/PUT /api/space/:code                          # 书库索引
GET/PUT /api/space/:code/page/:comicId/:idx       # 单页原图
GET/PUT /api/space/:code/tr/:comicId/:idx         # 单页译图（本地核心成品）
GET     /api/space/:code/tr                       # 哪些书的哪些页已有译图
```

---

## 开发

```bash
npm install
npm run start        # Electron 桌面调试
npm run dev          # 起本地 Node 同步服务（8123）
npm run icons        # 重新生成 icons/
npm run build:win    # 打 Windows 安装包（dist/）
npm run sign:win     # 生成签名脚本/自签证书流程
npm run cap:sync     # 同步 Web 资源到 android/ 与 ios/
npm run build:android# 打 Android APK
```

### 目录

```
.
├── index.html                 单页外壳：书架 / 同步 / 设置 / 阅读器
├── manifest.webmanifest       PWA 清单
├── sw.js                      Service Worker
├── server.js                  零依赖同步服务
├── assets/
│   ├── css/app.css            Fluent 风格样式（浅色 / 深色）
│   └── js/
│       ├── main.js            入口：导航、主题、设置绑定、PWA
│       ├── library.js         书架、导入、详情抽屉
│       ├── reader.js          阅读器：三种翻页、缩放、译制面板、原图/译图切换
│       ├── translate.js       轻量译制：Tesseract OCR + 翻译引擎 + 气泡层
│       ├── core.js            本地核心：调用 manbox-core、进度、成品图缓存
│       ├── sync.js            同步客户端：拉取 / 推送 / 合并（含译图）
│       ├── db.js              IndexedDB：comics / pages / tr / trpages / kv
│       ├── prefs.js           本机偏好
│       ├── ui.js              DOM / Toast / 文本自适应等工具
│       ├── zip.js             零依赖 ZIP 解析
│       └── demo.js            示例书
├── electron/
│   ├── main.cjs               无边框窗口、外链拦截、内置核心子进程管理
│   └── preload.cjs            contextBridge：窗口控制 + core.translate
├── native/                    内置译制核心（裁剪自 Koharu，见 native/README.md）
│   ├── Cargo.toml             只保留流水线所需 15 个 crate
│   ├── crates/                koharu-pipeline / scene / renderer / ml / llm / runtime …
│   └── manbox-core/           无窗口 CLI：translate 单页 / serve 常驻
├── icons/                     应用图标（16–1024）
├── build/                     electron-builder 资源（ico、NSIS 脚本）
├── tools/                     构建脚本（win / android / 图标 / web 同步 / 签名）
├── android/                   Capacitor Android 工程
├── ios/                       Capacitor iOS 工程
└── dist/                      安装包与 APK
```

### 数据

- `comics`：书库元数据（含封面 Blob）
- `pages`：原图页（按 `[comicId, idx]`）
- `tr`：轻量译制的文字层（每页一份）
- `trpages`：本地核心产出的整页成品图
- `kv`：偏好设置、同步状态

清空入口在「设置 → 本机数据」，会同时清掉以上所有 store。

---

## 构建与签名

- Windows 应用：`electron-builder` + NSIS，`build/installer.nsh` 定制安装向导；产物 `dist/Manbox-Setup-<版本>.exe`。打包前先把 `native/target/release/manbox-core.exe` 编出来，它会作为 `resources/core/manbox-core.exe` 随包分发。
- 内置核心：`cd native && cargo build --release -p manbox-core`。需要 MSVC C++ 工具链与 LLVM 的 `libclang.dll`（bindgen 用），模型与推理后端在首次运行时按需下载到 `userData/core`。
- Android：`tools/build-android.mjs` 走 Gradle + `android/app/manbox.keystore`（keystore 与口令不随仓库分发）。
- iOS：`tools/sync-web.mjs` 同步 Web 资源后 `npx cap sync ios`，在 macOS 上用 Xcode 签名。

---

## 已知限制

- Windows 安装包暂未做代码签名，SmartScreen 会提示。
- iOS 需要 macOS 与开发者账号，仓库只保留工程与 CI 流程。
- 本地核心只在桌面版运行：手机端没有推理能力，只读同步过来的译图。
- 本地核心首次使用要下载检测 / 识别 / 修复模型（约 1–2GB）与推理后端；翻译若选内置本地模型，另需 2–7GB。选「AI 接口」则不需要翻译大模型。
- 译制的公共翻译接口受网络影响；离线词表只覆盖示例文本。

---

## 致谢与许可

- 本地译制核心参考并集成 [Koharu](https://github.com/mayocream/koharu)（Apache-2.0 / MIT），只取其流水线，不带其桌面界面。
- OCR：Tesseract.js（Apache-2.0）。
- 本项目代码：MIT。
