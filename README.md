# 漫匣 MANBOX

一个安静的私人漫画室：把书带进来，它只记你读到哪一页。不需要账号，没有推荐流。

- **Windows**：Electron 无边框 Fluent 窗口 + NSIS 安装包
- **Android / HarmonyOS 4**：Capacitor 打包的 APK（已签名）
- **iOS / iPadOS**：Capacitor 工程 + Xcode / CI 构建，同一个 IPA 通用
- **Linux**：Electron AppImage / deb（GitHub Actions 构建）
- **HarmonyOS NEXT**：`harmony/` 里的 ArkTS WebView 工程，用 DevEco Studio 签名编译
- 六端共用同一套 IndexedDB 数据格式，配合自带的 Node 同步服务换设备接着读

当前版本 **1.2.7**：桌面阅读界面加入横屏 / 竖屏、最小化、最大化 / 窗口化、关闭按钮；设置里可开「阅读时全屏」与阅读时钟，时钟可精确到秒；竖屏进入/退出重做（记住最大化、全屏与窗口尺寸）；确认弹窗层级抬高；修好分卷上传误判、拖入网页被漫画导入抢走、拖拽提示卡住这些 1.2.6 遗留问题。

---

## 现在能做什么

| 能力 | 说明 |
| --- | --- |
| ZIP 导入 | 零依赖 ZIP 解析（store / deflate，中文文件名 GBK 兜底），按自然顺序排页 |
| 书架 | 网格 / 书脊双视图，封面、标题、作者、卷号、标签、出版日期、简介可编辑 |
| 一键填写 | 选择或拖入浏览器另存的 18comic 相册网页（.htm / .html），离线识别书名、作者、标签、出版日期与序列号，繁体转简体；书名里的 `[]` 内容自动去掉 |
| 多卷漫画 | 第一卷导入后在详情里「设为多卷漫画」，之后一卷一个压缩包继续添加；书架按系列合并成一张卡，详情里切换分卷 |
| 桌面窗口 | 竖屏 / 横屏、最小化、最大化 / 窗口化、关闭；书架和阅读器里都能直接操作 |
| 阅读界面 | 阅读时自动全屏（可选）、顶部时钟（可关、可精确到秒）、原图 / 译图与适配切换 |
| 确认弹窗 | 删除漫画、清空数据用自绘弹窗，不再调用系统 confirm |
| 返回键 | Android 物理返回键先关阅读器、再关详情、再回书架，最后才退出 |
| 排序筛选 | 按最近添加 / 序列号 / 出版日期 / 作品名 / 作者排序，升降序可切；标签下拉多选筛选 |
| 隐私模式 | 模糊封面、模糊书名、书名换序号，或隐藏全部标签 |
| 多语言 | 中文 / English 全界面切换，书架、详情、阅读器、同步、设置即时生效 |
| 阅读 | 左滑（西文）/ 右滑（日漫）/ 上下滚动（条漫），整页与适宽两种适配 |
| 手势 | 双指缩放（1–4×）、双击放大、拖拽平移、滚轮翻页 |
| 进度 | 每本书记住页码与百分比，书架首屏「接着读」 |
| 译制 | 整页识别原文 → 翻译 → 中文气泡浮在原图上，结果按页缓存 |
| 同步 | 同一 Wi-Fi 直接对传：发送 / 接收 / 完全同步，按设备选择，带进度与扫描动画 |
| PWA | 浏览器里也能装（`manifest.webmanifest` + Service Worker） |

### 译制是怎么走的

1. **轻量管线（默认，开箱可用）**：Tesseract 在本地 OCR（日 / 英 / 韩），再走公共翻译接口或你自填的 OpenAI 兼容接口，译文用悬浮气泡盖在原文位置，不改动原图。
2. **本地核心（内置，无需另装）**：桌面版自带 `manbox-core.exe` —— 从 Koharu 裁剪出的**无界面流水线**（检测气泡 → 识别原文 → 抹字 → 翻译 → 嵌字），只保留译制必需的 crate，去掉桌面外壳、画布、PSD、桌宠等。Manbox 以隐藏子进程调用它，用户既不用安装 Koharu，也不会看到第二个窗口。产出是一张整页成品图，阅读器里可随时切回原图。

两条路线结果都存进本机 IndexedDB（`tr` 存文字层，`trpages` 存成品图），成品图还能通过同步服务带到手机端只读。

---

## 安装

| 平台 | 产物 | 位置 |
| --- | --- | --- |
| Windows x64 | `Manbox-Setup-1.2.7.exe`（NSIS，含内置核心，当前未签名） | `dist/` |
| Android / HarmonyOS 4 | `Manbox-1.2.7.apk`（已用 `android/app/manbox.keystore` 签名） | `dist/` |
| iOS / iPadOS | `Manbox-1.2.7.ipa`（未签名，需自签安装） | `dist/ios/` |
| Linux x64 | `Manbox-1.2.7-*.AppImage` / `.deb`（CI 构建，不含本地核心） | `dist/linux/` |
| HarmonyOS NEXT | `harmony/` 工程 + `dist/harmony/` 离线包，需 DevEco Studio 配置签名后编译 | `harmony/` |

Windows 首次运行若被 SmartScreen 拦下：更多信息 → 仍要运行（安装包暂未做代码签名）。

Windows 安装包现在按「所有用户」安装：双击后会直接弹 UAC 请求管理员权限，默认装到 `C:\Program Files\漫匣`。如果之前装过按用户安装的旧版，先在「设置 → 应用」里卸载旧版再装，免得出现两份。

每个版本都会在 GitHub 的 **Tags / Releases** 里留档：`v1.2.6` 这类 tag 对应源码快照，Release 里附六端安装包，方便回看每次改了什么、直接下载对应版本。

---

## 快速上手

1. 打开 Manbox → 点右上角「导入」→ 选 ZIP（或把 ZIP 拖进窗口）。
2. 书架里点封面开始读；左右滑翻页，点中间呼出工具栏。
3. 底部「译」打开整页译制面板 → 点「识别并翻译本页」。
4. 想在手机上看：电脑上打开 Manbox（同步服务随应用启动），手机同步页点「搜索设备」→ 勾选电脑 → 选「接收」或「完全同步」。

---

## 跨设备同步（同一 Wi-Fi，无账号、无同步码）

同步服务内置在桌面版里：**打开 Manbox 就已经在跑**，监听 `0.0.0.0:8123`，数据落在 `userData/sync-data/.air/`。

同步页有三种方式：

| 方式 | 做什么 | 对方要做什么 |
| --- | --- | --- |
| 发送 | 勾设备、勾书，直接推过去 | 在「待收」里点「导入」 |
| 接收 | 勾设备，向对方要书 | 点一次「同意」 |
| 完全同步 | 两边互相补齐缺的书，不删除任何一本 | 点一次「同意」 |

1. 两台设备连同一个 Wi-Fi，都打开漫匣的同步页
2. 手机点「搜索设备」：电脑和手机都会自动识别本机网段并填好，识别不出来时再手填
3. 勾选要对哪台设备收发（搜到后默认勾上，可取消）
4. 发送：挑书 →「开始发送」；接收 / 完全同步：点按钮 → 对方点「同意」→ 两边自动传，进度条和日志在页面下方

电脑 ↔ 电脑直接推送；电脑 ↔ 手机都经电脑上的服务中转（手机不监听端口）。传输中可以切到书架，不会中断。

接口：

```
GET    /api/air/hello                          # 我是谁（扫描用，附带本机局域网地址）
POST   /api/air/beacon                         # 手机报到，顺带取收件箱 / 请求
GET    /api/air/peers?deviceId=                 # 电脑取在线设备 / 收件箱 / 请求
POST   /api/air/packet                          # 建包（toId 指定收件设备）
PUT    /api/air/packet/:id/(page|tr)/:comic/:i    # 传单页
POST   /api/air/packet/:id/done                  # 收尾
GET    /api/air/inbox?deviceId=                  # 收件箱
GET    /api/air/inbox/:id/(page|tr)/:comic/:i     # 下单页
DELETE /api/air/inbox/:id                        # 忽略 / 已导入
POST   /api/air/request                          # 发起接收 / 完全同步
POST   /api/air/request/:id/reply                # 同意 / 拒绝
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
│       ├── sync.js            局域网同步：发现设备、发送 / 接收 / 完全同步、导入与进度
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
