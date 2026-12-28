# 漫匣 MANBOX

一个安静的私人漫画室：把书带进来，它只记你读到哪一页。不需要账号，没有推荐流。

- **Windows**：Electron 无边框 Fluent 窗口 + NSIS 安装包
- **Android / HarmonyOS 4**：Capacitor 打包的 APK（已签名）
- **iOS / iPadOS**：Capacitor 工程 + Xcode / CI 构建，同一个 IPA 通用
- **Linux**：Electron AppImage / deb（GitHub Actions 构建）
- **HarmonyOS NEXT**：`harmony/` 里的 ArkTS WebView 工程，用 DevEco Studio 签名编译
- 六端共用同一套 IndexedDB 数据格式，配合自带的 Node 同步服务换设备接着读

当前版本 **1.3.3**：云同步会记住联系过的设备（升级 / 重启后仍在列表，离线标灰），手机 / 平板会自动识别网段并区分机型（iPad 不再被当成手机）；分卷改成一行一卷的列表，点「添加卷」先建空白卷，再把 ZIP 拖到对应行，封面在右侧向左渐隐；整体拖入 ZIP 只在书架顶层触发，阅读器 / 详情里拖文件不再误导入；黑白↔彩色、原文↔译文共用同一套 JS 溶解动画，六端表现一致；修好 iOS 退出阅读后封面消失、左上角退不出、滑动时图片先黑一下，以及切回原图后无法再切回 Koharu 译图；页码滑条拖动时整屏轻微压暗过渡；支持 GIF 动图（上色与去水印会跳过，避免把动图压成静态图）；桌面端独有的 Koharu 设置在其它端不再出现。

---

## 现在能做什么

| 能力 | 说明 |
| --- | --- |
| ZIP 导入 | 零依赖 ZIP 解析（store / deflate，中文文件名 GBK 兜底），按自然顺序排页 |
| 书架 | 网格 / 书脊双视图，封面铺满裁剪无白边；标题、作者、卷号、标签、出版日期、简介可编辑，改名后书架立即更新 |
| 一键填写 | 选择或拖入浏览器另存的 18comic 相册网页（.htm / .html），离线识别书名、作者、标签、出版日期与序列号，繁体转简体；书名里的 `[]` 内容自动去掉 |
| 多卷漫画 | 第一卷导入后在详情里「设为多卷漫画」，之后一卷一个压缩包继续添加；详情里一行一卷，点「添加卷」先建一个空白卷，再把 ZIP 拖到那一行导入，文件名自动成为序列号，书名 / 作者 / 标签 / 简介沿用第一卷；每行右侧有向左渐隐的封面；书架按系列合并成一张卡；随时可以「退回单卷」，整组会拆成互不影响的独立单本 |
| 桌面窗口 | 竖屏 / 横屏、最小化、最大化 / 窗口化、关闭；书架和阅读器里都能直接操作（阅读器按钮已修好拖拽区遮挡） |
| 阅读界面 | 阅读时自动全屏（可选）、顶部时钟（可关、可精确到秒）、原图 / 译图与适配切换 |
| 确认弹窗 | 删除漫画、清空数据用自绘弹窗，不再调用系统 confirm |
| 返回键 | Android 物理返回键先关阅读器、再关详情、再回书架，最后才退出 |
| 排序筛选 | 按最近添加 / 序列号 / 出版日期 / 作品名 / 作者排序，升降序可切；标签下拉多选筛选 |
| 隐私模式 | 模糊封面、模糊书名、书名换序号，或隐藏全部标签 |
| 多语言 | 中文 / English 全界面切换，书架、详情、阅读器、同步、设置即时生效 |
| 阅读 | 左滑（西文）/ 右滑（日漫）/ 上下滚动（条漫），整页与适宽两种适配；默认方式跟随设置，手动改过的书单独锁定 |
| 页码滑条 | 阅读器底部 1–N 滑条，已读部分蓝色、未读灰色；翻页与滚动模式都能拖动跳页 |
| 阅读位置 | 记住页码与滚动模式的页内偏移，切后台、关应用、再次打开都能回到原处 |
| 手势 | 双指缩放（1–4×）、双击放大、拖拽平移、滚轮翻页 |
| 动图 | ZIP 里的 GIF 按原样播放；上色与去水印会跳过错动图，不会把它压成静态图 |
| AI 上色 | 自动跳过多彩页，只给黑白页上色；先显示原图 + 加载动画，算好后黑白→彩色径向消融；结果按页缓存，可一键切回原图；可开「后台上色剩余页」，切到别的应用也继续跑 |
| 去水印 | 阅读器里「去水印」→ 涂抹水印区域 → 本机邻域扩散填充；可只清本页，也可按相同位置处理全书；修补结果写回原页，失效的译图 / 彩漫缓存自动作废 |
| 译制 | 整页识别原文 → 翻译 → 中文气泡盖住原文；日文 OCR 自动去空格，离线兜底不返回空白 |
| Koharu 本地译制 | 桌面版主按钮：检测 → 识别 → 抹字 → 翻译 → 嵌字，带阶段进度条，产出整页成品图 |
| 同步 | 同一 Wi-Fi 直接对传：发送 / 接收 / 完全同步；原图 / 译图 / 彩漫分别可选；自动查重，已有的同名同页数同体积书籍整本跳过；联系过的设备会被记住，升级 / 重启后仍留在列表里（离线标灰）；手机 / 平板自动识别本机网段，iPad 与 Android 平板会显示为平板；右侧任务概览实时显示已选书、页数、体积、目标设备与上次同步时间 |
| PWA | 浏览器里也能装（`manifest.webmanifest` + Service Worker） |

### 译制是怎么走的

1. **轻量管线（开箱可用）**：Tesseract 在本地 OCR（日 / 英 / 韩），再走公共翻译接口或你自填的 OpenAI 兼容接口。日文识别结果会先做 CJK 去空格（`今後 と も よろ し く…` → `今後ともよろしく…`），译文气泡会取气泡周围的主色调作底色、盖住原文；离线词表查不到时回退显示原句，不再出现空白译文。
2. **Koharu 本地核心（桌面推荐，桌面版独有）**：桌面版自带 `manbox-core.exe` —— 从 Koharu 裁剪出的**无界面流水线**（检测气泡 → 识别原文 → 抹字 → 翻译 → 嵌字），只保留译制必需的 crate，去掉桌面外壳、画布、PSD、桌宠等。Manbox 以隐藏子进程调用它，用户既不用安装 Koharu，也不会看到第二个窗口。面板里它是主按钮，带检测 / 识别 / 抹字 / 翻译的阶段性进度条；产出是一张整页成品图，阅读器里可随时在原图与成品图之间来回切换。Android / iOS / HarmonyOS 与普通浏览器没有本地核心，设置里不会显示这张卡。

两条路线结果都存进本机 IndexedDB（`tr` 存文字层，`trpages` 存成品图），成品图还能通过同步服务带到手机端只读。

### AI 上色

- 模型：[lookx2/manga-colorization](https://huggingface.co/lookx2/manga-colorization) 的 `manga-colorizer-int8.onnx`（单文件 32.5 MB，输入灰度 + 4 个 hint 通道，输出 RGB）。
- 运行时：ONNX Runtime Web（WASM，跑在独立 worker 里，界面不卡）。桌面版开启 SharedArrayBuffer，多线程推理；手机 WebView 自动退回单线程。
- 预处理 / 后处理按作者提供的 `reference_colorize.py` 实现：长边缩到 256 / 384 / 576、白底补齐到 32 的倍数；输出放大后用原图亮度保线稿。
- 模型不随安装包分发：首次点「上色」时从 Hugging Face 下载（失败自动换 `hf-mirror.com`），校验 SHA-256 后缓存进 IndexedDB；支持 256（手机）/ 384（桌面默认）/ 576（精细）三档。
- 开始上色前先抽样原页的饱和度：本来就是彩色的页面直接跳过，泛黄扫描件仍按黑白处理；旧版本留下的上色缓存会在升级后清一次。
- 交互：先保持原图可见并显示加载动画，算好后用「径向扩散 + 去模糊」的消融层从黑白过渡到彩色；切换上色开关不会跳动页码或滚动位置。
- 上色结果存 `colorpages`，按页缓存；设置里可一键清空。上色只作用于原图，本地译图仍优先显示。
- 设置里打开「后台上色剩余页」后，会按顺序把本卷剩下的页排队算完；窗口最小化、切到别的应用也继续（桌面版关掉了 Electron 的后台降频），每页之间留了间隔，不会一直抢满 CPU。

### 去水印

- 阅读器工具栏点「去水印」，在当前页上直接涂抹水印区域，笔刷大小可调；「清除本页」只改这一页，「全书同位置」按相同相对位置处理整本（会二次确认）。
- 修补用本机 JS 的邻域扩散填充：先按涂抹生成黑白遮罩，再从遮罩边缘一圈圈用已知像素的平均色往里填，最后只在遮罩区域内做几轮 3×3 平滑，让边缘和周围自然衔接。实时预处理 + 填充都在几十毫秒量级，不需要 GPU、不需要下载运行时。
- 修补结果写回 `pages`，同一页的译图 / 彩漫缓存自动作废，首页被改时会重建封面；超大页会先缩到长边 2400 再处理，控制手机内存。
- 为什么不用 [kiero](https://github.com/ank426/kiero)：它用 YOLO11x 检测 + LaMa 修补，需要 PyTorch / CUDA 和约 400 MB 权重，只能在电脑上跑。漫匣保留「遮罩 + 修补」的思路，把检测换成人工涂抹、把 LaMa 换成本机扩散填充，六端同一套代码，安装包不增加体积，断网也能用。
- 适合半透明角标、站点水印这类小块区域；涂抹面积越大，填充越接近周围颜色的平均，不适合整块彩色画面。

---

## 安装

| 平台 | 产物 | 位置 |
| --- | --- | --- |
| Windows x64 | `Manbox-Setup-1.3.3.exe`（NSIS，含内置核心，当前未签名） | `dist/` |
| Android / HarmonyOS 4 | `Manbox-1.3.3.apk`（已用 `android/app/manbox.keystore` 签名） | `dist/` |
| iOS / iPadOS | `Manbox-1.3.3.ipa`（未签名，需自签安装） | `dist/ios/` |
| Linux x64 | `Manbox-1.3.3-*.AppImage` / `.deb`（CI 构建，不含本地核心） | `dist/linux/` |
| HarmonyOS NEXT | `harmony/` 工程 + `dist/harmony/` 离线包，需 DevEco Studio 配置签名后编译 | `harmony/` |

Windows 首次运行若被 SmartScreen 拦下：更多信息 → 仍要运行（安装包暂未做代码签名）。

Windows 安装包现在按「所有用户」安装：双击后会直接弹 UAC 请求管理员权限，默认装到 `C:\Program Files\漫匣`。如果之前装过按用户安装的旧版，先在「设置 → 应用」里卸载旧版再装，免得出现两份。

每个版本都会在 GitHub 的 **Tags / Releases** 里留档：`v1.3.3` 这类 tag 对应源码快照，Release 里附六端安装包，方便回看每次改了什么、直接下载对应版本。

---

## 快速上手

1. 打开 Manbox → 点右上角「导入」→ 选 ZIP（或把 ZIP 拖进窗口）。
2. 书架里点封面开始读；左右滑翻页，点中间呼出工具栏。
3. 底部「译」打开整页译制面板：桌面端点「Koharu 本地译制」出整页成品图；也可以点「轻量 OCR」只叠译文气泡。底部「上色」按钮把当前页转成彩色（首次会下载模型）。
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

搜过或传过的设备会记在本机：升级、重启、换网络后仍留在列表里，只是不在线时标「离线」并置灰；下次在同一 Wi-Fi 点一次「搜索设备」就会恢复可选。手机 / 平板在完全识别不出网段时，会先扫常见网段（192.168.1 / 0 / 31、10.0.0 等）里的常见地址，命中就自动填好。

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
│       ├── translate.js       轻量译制：Tesseract OCR + 日文去空格 + 翻译引擎 + 覆盖原文气泡
│       ├── core.js            本地核心：调用 manbox-core、阶段进度、成品图缓存
│       ├── colorize.js        AI 上色：ONNX Runtime Web、模型下载校验、亮度保线稿
│       ├── sync.js            局域网同步：发现设备、发送 / 接收 / 完全同步、导入与进度
│       ├── db.js              IndexedDB：comics / pages / tr / trpages / colorpages / kv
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
- `colorpages`：AI 上色后的整页图（含所用精度）
- `kv`：偏好设置、同步状态、上色模型缓存（`colorModel`）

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
- 译制的公共翻译接口受网络影响；离线词表只覆盖常见短语，查不到时会回退显示原句（不会留空）。
- AI 上色在浏览器 WASM 里跑：桌面版多线程约 2–4 秒 / 页（384），手机单线程约 6–13 秒 / 页（建议用 256 档）。已上色的页会缓存，翻回来不再重算；首次使用需要联网下载 32.5 MB 模型。
- 彩色页识别是抽样判断：饱和度很低的淡彩页可能仍被当作黑白；泛黄扫描件则按黑白处理。
- 上色模型权重不随安装包分发，公开再分发前请先与模型作者确认许可证；漫匣只在运行时下载并校验。
- 去水印要手动涂抹：遮罩盖不全就会留下残影，涂得太大块会被周围颜色平均；纯本机处理，不联网、不上传。
- GIF 动图按原样播放，但上色与去水印会跳过它们——这两条管线都会把动图压成一张静态图。
- 关于 [18comic 的 iOS 安装页](https://18comic.vip/ios_app/index.php)：它下发的是 `com.apple.webClip.managed` 描述文件（`PayloadType` 指向 `https://jmapp3.cc/`，`FullScreen=true`），装完只是把一个网页加到主屏幕，不是原生 IPA，也不需要签名，因此谈不上「永久安装」，更绕不过 App Store 审核。漫匣不集成这类描述文件；iOS 端请使用本项目自己构建、自己签名的 IPA。

---

## 致谢与许可

- 本地译制核心参考并集成 [Koharu](https://github.com/mayocream/koharu)（Apache-2.0 / MIT），只取其流水线，不带其桌面界面。
- OCR：Tesseract.js（Apache-2.0）。
- AI 上色：[lookx2/manga-colorization](https://huggingface.co/lookx2/manga-colorization)（ONNX INT8 权重，运行时下载，不随仓库分发）；推理使用 ONNX Runtime Web（MIT）。
- 去水印：思路参考 [kiero](https://github.com/ank426/kiero)（检测 + 修补），本项目改为人工涂抹 + 本机邻域扩散填充，不依赖 OpenCV / LaMa，以适配六端离线使用。
- 本项目代码：MIT。
