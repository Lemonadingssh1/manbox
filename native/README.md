# manbox-core

漫匣内置的漫画译制核心：**没有界面**，只做「检测 → 识别 → 抹字 → 翻译 → 嵌字 → 出图」。

源码裁剪自 [Koharu](https://github.com/koharu-rs/koharu) 0.128.0（Apache-2.0 / MIT），只保留流水线与它必需的 crate：

```
crates/
├── koharu-pipeline        五个阶段的编排与调度
├── koharu-scene           页面/图层/文本的文档模型（.khr 项目）
├── koharu-renderer        嵌字排版与渲染（vello）
├── koharu-runtime         运行时依赖与模型的下载/加载
├── koharu-ml              检测、识别、修复模型
├── koharu-llm             翻译模型（本地 llama.cpp 或托管接口）
├── koharu-config          配置与密钥
├── koharu-bindgen         FFI 绑定生成
├── koharu-torch(-sys)     libtorch 绑定
├── koharu-llama(-sys)     llama.cpp 绑定
├── koharu-diffusion(-sys) 修复模型的扩散后端
└── koharu-leptonica       图像预处理
```

去掉的部分：桌面外壳（Tauri / CEF 窗口）、画布编辑器、PSD 导入导出、桌宠、MCP Agent、Sentry 上报。这些是「其他有的没的」，与译制无关。

## 用法

```bash
# 单页
manbox-core translate -i page.png -o out.png --target zh-Hans

# 常驻：从 stdin 逐行读 JSON，模型只加载一次
echo '{"input":"C:\\tmp\\p.png","output":"C:\\tmp\\o.png"}' | manbox-core serve
```

进度与结果都是一行一个 JSON：

```json
{"kind":"ready","version":"0.1.0"}
{"kind":"stage","stage":"detect","state":"started"}
{"kind":"stage","stage":"translate","state":"finished"}
{"kind":"done","output":"C:\\tmp\\o.png","texts":12,"translated":12}
```

## 翻译引擎

| 方式 | `--translator` | 说明 |
| --- | --- | --- |
| 复用漫匣的 AI 接口 | `openai_compatible/<模型名>` | 通过 `MANBOX_CORE_API_BASE` / `MANBOX_CORE_API_KEY` 传入地址与 Key，不落盘 |
| 内置本地模型 | `koharu/index-translate-2b`（默认）或 `koharu/index-translate-9b` | 自动下载 GGUF，断网可用，体积 2–8GB |

## 目录与隐私

- 配置目录由 `MANBOX_CORE_HOME` 决定（漫匣把它指向自己的数据目录），不会碰用户已装的 Koharu 的 `~/.koharu`。
- 每页会在输出旁边建一个临时 `.manbox.khr` 项目，出图后立即删除。
- 模型与推理后端从 Hugging Face 拉取；Manbox 启动核心时默认把 `HF_ENDPOINT` 设为 `https://hf-mirror.com`（国内直连 huggingface.co 不通）。想用官方源就自己设这个环境变量。

## 构建

需要 MSVC C++ 工具链与 LLVM（`libclang`，给 bindgen 用）：

```bash
cargo build --release -p manbox-core
# 产物：target/release/manbox-core.exe
```

首次运行时按需下载推理后端与模型，缓存进 `MANBOX_CORE_HOME/store`。

## 许可

裁剪部分沿用上游：Apache-2.0 / MIT。`LICENSE-APACHE` 与 `LICENSE-MIT` 随本目录保留。
