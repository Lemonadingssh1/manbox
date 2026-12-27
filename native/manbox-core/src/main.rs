//! manbox-core：漫匣内置的漫画译制核心（无窗口）
//!
//! 一张图进来：检测气泡 → 识别原文 → 抹掉原文 → 翻译 → 嵌字，成品图出去。
//!
//! 两种用法：
//!   manbox-core translate -i page.png -o out.png [--target zh-Hans]
//!                         [--translator openai_compatible/deepseek-chat]
//!                         [--stages detect,recognize,inpaint,translate]
//!   manbox-core serve     从 stdin 逐行读 JSON 请求，模型只加载一次，适合阅读器连续翻页
//!
//! 进度一律以一行一个 JSON 写到 stdout，Electron 按行解析。

use std::{
    collections::BTreeSet,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{bail, Context as _, Result};
use koharu_pipeline::{Event, Outcome, Pipeline, PipelineConfig, Request, Stage, Target};
use koharu_renderer::{Renderer, RendererConfig};
use koharu_scene::{Content, Edit, Hash, Meta, Op, Session};
use parking_lot::Mutex;
use serde_json::{Value, json};

/// 一次请求要跑什么
#[derive(Clone)]
struct Options {
    /// `vendor/model`，如 `openai_compatible/deepseek-chat` 或 `koharu/index-translate-2b`
    translator: String,
    /// BCP 47，如 `zh-Hans`
    target: String,
    stages: BTreeSet<Stage>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            translator: default_translator(),
            target: std::env::var("MANBOX_CORE_TARGET").unwrap_or_else(|_| "zh-Hans".to_owned()),
            stages: [
                Stage::Detect,
                Stage::Recognize,
                Stage::Inpaint,
                Stage::Translate,
            ]
            .into_iter()
            .collect(),
        }
    }
}

/// 翻译引擎：Manbox 用环境变量指定；否则有接口地址就走 OpenAI 兼容接口，没有就用自带的本地模型。
fn default_translator() -> String {
    if let Ok(model) = std::env::var("MANBOX_CORE_TRANSLATOR") {
        if !model.trim().is_empty() {
            return model.trim().to_owned();
        }
    }
    if std::env::var("MANBOX_CORE_API_BASE").is_ok() {
        let model = std::env::var("MANBOX_CORE_API_MODEL")
            .ok()
            .filter(|model| !model.trim().is_empty())
            .unwrap_or_else(|| "gpt-4o-mini".to_owned());
        return format!("openai_compatible/{model}");
    }
    "koharu/index-translate-2b".to_owned()
}

/// 一页的统计
#[derive(Default)]
struct Counts {
    texts: usize,
    translated: usize,
}

fn main() -> Result<()> {
    // 模型线程持有自己的运行时；主线程只负责读取请求与输出进度。
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("创建运行时失败")?;
    runtime.block_on(run())
}

async fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map(String::as_str).unwrap_or("serve");

    match command {
        "serve" => {
            let pipeline = Pipeline::new(PipelineConfig::default());
            emit(json!({"kind": "ready", "version": env!("CARGO_PKG_VERSION")}));
            serve(pipeline).await
        }
        "translate" => {
            let mut options = Options::default();
            let mut input: Option<PathBuf> = None;
            let mut output: Option<PathBuf> = None;
            let mut index = 1;
            while index < args.len() {
                let flag = args[index].as_str();
                let value = args.get(index + 1).cloned().unwrap_or_default();
                match flag {
                    "-i" | "--input" => input = Some(PathBuf::from(value)),
                    "-o" | "--output" => output = Some(PathBuf::from(value)),
                    "--target" => options.target = value,
                    "--translator" => options.translator = value,
                    "--stages" => options.stages = parse_stages(&value)?,
                    "--version" | "-V" => {
                        println!("manbox-core {}", env!("CARGO_PKG_VERSION"));
                        return Ok(());
                    }
                    "--help" | "-h" => {
                        println!(
                            "manbox-core translate -i <输入图> -o <输出图> [--target zh-Hans] [--translator vendor/model] [--stages detect,recognize,inpaint,translate]\nmanbox-core serve"
                        );
                        return Ok(());
                    }
                    other => bail!("未知参数 `{other}`"),
                }
                index += 2;
            }
            let input = input.context("缺少 -i / --input")?;
            let output = output.context("缺少 -o / --output")?;
            let pipeline = Pipeline::new(PipelineConfig::default());
            let result = translate_one(&pipeline, &input, &output, &options, None).await;
            match result {
                Ok(counts) => {
                    emit(json!({
                        "kind": "done",
                        "output": output.to_string_lossy(),
                        "texts": counts.texts,
                        "translated": counts.translated,
                    }));
                    Ok(())
                }
                Err(error) => {
                    emit(json!({"kind": "error", "message": format!("{error:#}")}));
                    Err(error)
                }
            }
        }
        "--version" | "-V" => {
            println!("manbox-core {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "--help" | "-h" => {
            println!(
                "manbox-core translate -i <输入图> -o <输出图> [--target zh-Hans] [--translator vendor/model] [--stages detect,recognize,inpaint,translate]\nmanbox-core serve"
            );
            Ok(())
        }
        other => bail!("未知命令 `{other}`，可用 translate / serve"),
    }
}

/// 常驻模式：每行一个请求，处理完再来下一个；模型留在显存里。
async fn serve(pipeline: Pipeline) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let line = line.trim().to_owned();
        if line.is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(error) => {
                emit(json!({"kind": "error", "message": format!("请求不是 JSON：{error}")}));
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let input = request.get("input").and_then(Value::as_str).map(PathBuf::from);
        let output = request.get("output").and_then(Value::as_str).map(PathBuf::from);
        let (Some(input), Some(output)) = (input, output) else {
            emit(json!({"id": id, "kind": "error", "message": "请求缺少 input / output 路径"}));
            continue;
        };

        let mut options = Options::default();
        if let Some(target) = request.get("target").and_then(Value::as_str) {
            options.target = target.to_owned();
        }
        if let Some(translator) = request.get("translator").and_then(Value::as_str) {
            options.translator = translator.to_owned();
        }
        if let Some(stages) = request.get("stages").and_then(Value::as_array) {
            match stages.iter().filter_map(Value::as_str).collect::<Vec<_>>().as_slice() {
                [] => {}
                names => options.stages = parse_stages(&names.join(","))?,
            }
        }

        match translate_one(&pipeline, &input, &output, &options, Some(&id)).await {
            Ok(counts) => emit(json!({
                "id": id,
                "kind": "done",
                "output": output.to_string_lossy(),
                "texts": counts.texts,
                "translated": counts.translated,
            })),
            Err(error) => emit(json!({
                "id": id,
                "kind": "error",
                "message": format!("{error:#}"),
            })),
        }
    }
    Ok(())
}

/// 一页的完整流水线：导入 → 跑阶段 → 渲染 → 写图。
async fn translate_one(
    pipeline: &Pipeline,
    input: &Path,
    output: &Path,
    options: &Options,
    id: Option<&Value>,
) -> Result<Counts> {
    let bytes = std::fs::read(input).with_context(|| format!("读不到 {}", input.display()))?;

    // 每页一个临时项目文件，放在输出旁边，结束就删掉。
    let project_path = output.with_extension("manbox.khr");
    if project_path.exists() {
        let _ = std::fs::remove_file(&project_path);
    }

    let mut meta = Meta::default();
    for (kernel, faces) in RendererConfig::default().styles {
        meta.styles.insert(kernel, faces.into_iter().collect());
    }
    let mut session = Session::create(&project_path, meta).context("建立项目失败")?;
    let hash = Hash::of(&bytes);
    session
        .apply(Edit {
            label: "导入".to_owned(),
            ops: vec![
                Op::AddFile { bytes },
                Op::AddPage {
                    id: None,
                    index: 0,
                    size: None,
                    background: Some(hash),
                    region: None,
                    name: None,
                },
            ],
        })
        .context("导入图片失败")?;
    let page = {
        let project = session.project();
        let page = project.pages().next().context("项目里没有页面")?.id;
        page
    };

    let config = request_config(options)?;
    let session = Arc::new(Mutex::new(session));
    let mut events = pipeline.events();
    let run = pipeline.run(
        Arc::clone(&session),
        Request {
            target: Target::Project,
            stages: options.stages.clone(),
            config: Some(config),
        },
    )?;

    let mut failure: Option<String> = None;
    loop {
        let event = match events.recv().await {
            Ok(event) => event,
            // 落后太多就跳过，不能因此丢掉结局
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        };
        match event {
            Event::Started { run: id_of_run, stage, .. } if id_of_run == run => {
                emit_tagged(id, json!({"kind": "stage", "stage": stage.to_string(), "state": "started"}));
            }
            Event::Finished { run: id_of_run, stage, .. } if id_of_run == run => {
                emit_tagged(id, json!({"kind": "stage", "stage": stage.to_string(), "state": "finished"}));
            }
            Event::Failed { run: id_of_run, stage, reason, .. } if id_of_run == run => {
                emit_tagged(id, json!({
                    "kind": "stage",
                    "stage": stage.to_string(),
                    "state": "failed",
                    "reason": reason,
                }));
                failure.get_or_insert(reason);
            }
            Event::Ended { run: id, outcome } if id == run => {
                match outcome {
                    Outcome::Done => {}
                    Outcome::Stopped => bail!("任务被中止"),
                    Outcome::Failed { reason, stage, .. } => {
                        failure.get_or_insert(format!("{stage}：{reason}"));
                    }
                }
                break;
            }
            _ => {}
        }
    }

    let session = session.lock();
    let project = session.project();
    let mut counts = Counts::default();
    for layer in project.layers_of(page)? {
        if let Content::Block(block) = &layer.content {
            let source = block.source.content.text();
            if !source.trim().is_empty() {
                counts.texts += 1;
            }
            if block.translation.is_some() {
                counts.translated += 1;
            }
        }
    }

    let raster = Renderer::get()
        .render(&session, page)
        .context("渲染成品图失败")?
        .rasterize()
        .context("生成像素失败")?;
    if let Some(parent) = output.parent() {
        std::fs::create_dir_all(parent)?;
    }
    raster
        .image
        .save(output)
        .with_context(|| format!("写入 {} 失败", output.display()))?;
    drop(session);
    let _ = Session::remove(&project_path);

    // 有页面级失败、且一句都没译出来，才算整页失败：删掉半成品，把原因交回去。
    if counts.translated == 0 {
        if let Some(reason) = failure {
            let _ = std::fs::remove_file(output);
            bail!("{reason}");
        }
    }
    Ok(counts)
}

fn request_config(options: &Options) -> Result<PipelineConfig> {
    let mut config = PipelineConfig::default();
    config.translator.model = options.translator.clone();
    config.translator.target = options
        .target
        .parse()
        .with_context(|| format!("目标语言 `{}` 不是合法的 BCP 47 标签", options.target))?;
    Ok(config)
}

fn parse_stages(text: &str) -> Result<BTreeSet<Stage>> {
    let mut stages = BTreeSet::new();
    for name in text.split(',').map(str::trim).filter(|name| !name.is_empty()) {
        let stage: Stage = serde_json::from_value(Value::String(name.to_owned()))
            .with_context(|| format!("未知阶段 `{name}`，可用 detect / recognize / inpaint / translate"))?;
        stages.insert(stage);
    }
    if stages.is_empty() {
        bail!("--stages 没有给出任何阶段");
    }
    Ok(stages)
}

/// 一行一个 JSON，立刻刷出，Electron 那边逐行读。
fn emit(value: Value) {
    println!("{value}");
    let _ = std::io::stdout().flush();
}

/// 带上请求号，前端才能把进度对到某一页。
fn emit_tagged(id: Option<&Value>, mut value: Value) {
    if let (Some(id), Value::Object(map)) = (id, &mut value) {
        map.insert("id".to_owned(), id.clone());
    }
    emit(value);
}
