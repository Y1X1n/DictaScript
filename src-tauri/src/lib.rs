mod cli;
mod cli_args;

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, Window};

/// 无边框窗口的最小化 / 最大化切换 / 关闭 / 从最小化恢复（编辑器工具栏的自绘窗口按钮用）。
#[tauri::command]
fn app_minimize(window: Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn app_maximize(window: Window) -> Result<(), String> {
    let maxed = window.is_maximized().map_err(|e| e.to_string())?;
    if maxed {
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        window.maximize().map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn app_close(window: Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn app_restore(window: Window) -> Result<(), String> {
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

// ==================== 机器人（便携 EXE）/ 运行模式 ====================
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppPaths {
    exe_path: String,
    exe_dir: String,
    parent_dir: String,
    app_version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunnerInfo {
    mode: &'static str,
    file: String,
    title: String,
    workflow_json: String,
    auto_close: bool,
    exe_dir: String,
    app_version: String,
}

#[derive(serde::Deserialize)]
struct LogOpts {
    line: String,
}

#[derive(serde::Deserialize)]
struct FinishedOpts {
    success: bool,
    message: String,
    #[serde(default)]
    cancelled: bool,
    #[serde(default)]
    partial: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportOpts {
    name: String,
    workflow: serde_json::Value,
    parent_dir: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RobotExportResult {
    pub(crate) ok: bool,
    pub(crate) out_dir: String,
    pub(crate) exe_path: String,
    pub(crate) files: u64,
    pub(crate) bytes: u64,
    pub(crate) hardlinked: u64,
}

#[derive(serde::Deserialize)]
struct RevealOpts {
    target: String,
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|x| x.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 机器人模式：`--run-robot <文件>` / `--robot <文件>`（命令行、计划任务，跑完自动退出），
/// 或 exe 同级目录下存在 robot.json（双击导出产物用，跑完保留窗口看结果）。
fn robot_mode() -> Option<(PathBuf, bool)> {
    let args: Vec<String> = std::env::args().collect();
    // 新 CLI 入口（run / help / version）优先，不被 exe 旁的 robot.json 抢走
    if cli_args::is_cli_invocation(args.get(1).map(String::as_str)) {
        return None;
    }
    for flag in ["--run-robot", "--robot"] {
        if let Some(i) = args.iter().position(|a| a == flag) {
            let file = args.get(i + 1).cloned().unwrap_or_default();
            return Some((PathBuf::from(file), true));
        }
    }
    let beside = exe_dir().join("robot.json");
    if beside.is_file() {
        return Some((beside, false));
    }
    None
}

/// 解析 robot.json（{format,name,workflow}）或直接的流程 JSON；返回 (标题, 流程)。
pub(crate) fn normalize_robot(raw: &str, file: &Path) -> Result<(String, serde_json::Value), String> {
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("机器人文件解析失败：{e}"))?;
    if let Some(workflow) = value.get("workflow") {
        let name = value
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let title = if name.is_empty() {
            workflow
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("DictaScript 机器人")
                .to_string()
        } else {
            name
        };
        Ok((title, workflow.clone()))
    } else {
        let title = value
            .get("name")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                file.file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| "DictaScript 机器人".to_string())
            });
        Ok((title, value))
    }
}

fn robot_log_path() -> Option<PathBuf> {
    let (file, _) = robot_mode()?;
    if file.as_os_str().is_empty() {
        return None;
    }
    let dir = file.parent().map(|p| p.to_path_buf()).unwrap_or_else(exe_dir);
    Some(dir.join("robot.log"))
}

fn append_robot_log(line: &str) {
    if let Some(path) = robot_log_path() {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let text = format!("{} {}\n", iso_now(), line);
        use std::io::Write;
        if let Ok(mut fh) = fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = fh.write_all(text.as_bytes());
        }
    }
}

/// 运行模式判断（给前端决定渲染编辑器还是运行器）；不读 robot.json，避免坏文件导致白屏。
#[tauri::command]
fn runner_mode() -> bool {
    robot_mode().is_some()
}

/// 运行器信息：机器人模式下返回标题/流程/是否跑完自动退出；普通模式返回 null。
#[tauri::command]
fn runner_info(window: Window) -> Result<Option<RunnerInfo>, String> {
    let Some((file, auto_close)) = robot_mode() else {
        return Ok(None);
    };
    if file.as_os_str().is_empty() {
        return Err("--run-robot 缺少机器人文件路径".to_string());
    }
    let raw = fs::read_to_string(&file)
        .map_err(|e| format!("读取机器人文件失败（{}）：{e}", file.display()))?;
    let (title, workflow) = normalize_robot(&raw, &file)?;
    let _ = window.set_title(&format!("DictaScript 机器人 - {title}"));
    Ok(Some(RunnerInfo {
        mode: "robot",
        file: file.to_string_lossy().to_string(),
        title,
        workflow_json: serde_json::to_string_pretty(&workflow).unwrap_or_else(|_| "{}".to_string()),
        auto_close,
        exe_dir: exe_dir().to_string_lossy().to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    }))
}

/// 机器人运行日志（逐行追加到 robot.log）。
#[tauri::command]
fn robot_log(opts: LogOpts) -> Result<(), String> {
    append_robot_log(&opts.line);
    Ok(())
}

/// 机器人运行结束：写 robot.log 收尾；命令行/计划任务模式按结果设置退出码并自动退出。
/// 退出码：0 成功 / 1 失败 / 130 用户主动停止。
#[tauri::command]
fn robot_finished(app: AppHandle, opts: FinishedOpts) -> Result<(), String> {
    let Some((_, auto_close)) = robot_mode() else {
        return Ok(());
    };
    if opts.cancelled {
        append_robot_log(&format!("[robot] 运行已停止{}", if opts.message.is_empty() { String::new() } else { format!("：{}", opts.message) }));
    } else if opts.partial {
        let message = if opts.message.is_empty() { "完成但有失败步骤".to_string() } else { opts.message.clone() };
        append_robot_log(&format!("[robot] {message}"));
    } else if opts.success {
        append_robot_log(&format!("[robot] 运行成功{}", if opts.message.is_empty() { String::new() } else { format!("：{}", opts.message) }));
    } else {
        append_robot_log(&format!("[robot] 运行失败：{}", if opts.message.is_empty() { "未知错误".to_string() } else { opts.message }));
    }
    if auto_close {
        // 0=全部成功，2=完成但有失败步骤，1=失败，130=用户取消（与常见 SIGINT 约定一致）。
        let code = robot_exit_code(opts.success, opts.cancelled, opts.partial);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(700));
            app.exit(code);
        });
    }
    Ok(())
}

fn robot_exit_code(success: bool, cancelled: bool, partial: bool) -> i32 {
    if cancelled {
        130
    } else if partial {
        2
    } else if success {
        0
    } else {
        1
    }
}

#[tauri::command]
fn app_paths() -> Result<AppPaths, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let parent = dir.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| dir.clone());
    Ok(AppPaths {
        exe_path: exe.to_string_lossy().to_string(),
        exe_dir: dir.to_string_lossy().to_string(),
        parent_dir: parent.to_string_lossy().to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    })
}

fn safe_robot_name(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_control() || matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            continue;
        }
        out.push(ch);
    }
    let out = out.trim().trim_end_matches(['.', ' ']).to_string();
    let out: String = out.chars().take(60).collect();
    if out.is_empty() || out == "." || out == ".." {
        "DictaScript机器人".to_string()
    } else {
        out
    }
}

fn copy_or_link(src: &Path, dst: &Path) -> std::io::Result<bool> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    if fs::hard_link(src, dst).is_ok() {
        return Ok(true);
    }
    fs::copy(src, dst)?;
    Ok(false)
}

struct CopyStats {
    files: u64,
    bytes: u64,
    hardlinked: u64,
}

fn should_skip_top(name: &str) -> bool {
    name == "robot.json"
        || name == "robot.log"
        || name.ends_with(".log")
        || name == "@AutomationLog.txt"
        || name == "nuitka-crash-report.xml"
}

fn copy_tree(
    src_dir: &Path,
    dst_dir: &Path,
    rel: &Path,
    top: bool,
    current_exe: &str,
    robot_exe: &str,
    stats: &mut CopyStats,
) -> Result<(), String> {
    let entries = fs::read_dir(src_dir).map_err(|e| format!("读取目录失败（{}）：{e}", src_dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let rel_path = rel.join(&name);
        if path.is_dir() {
            fs::create_dir_all(dst_dir.join(&rel_path)).map_err(|e| format!("创建目录失败：{e}"))?;
            copy_tree(&path, dst_dir, &rel_path, false, current_exe, robot_exe, stats)?;
            continue;
        }
        if top {
            if should_skip_top(&name) {
                continue;
            }
            if name != current_exe && (name.ends_with(".exe") || name.ends_with(".pdb")) {
                // 只带上当前 exe；别的 exe（如旧壳/调试壳）不要复制
                continue;
            }
        }
        let target = if top && name == current_exe {
            dst_dir.join(robot_exe)
        } else {
            dst_dir.join(&rel_path)
        };
        let linked = copy_or_link(&path, &target).map_err(|e| format!("复制失败（{}）：{e}", path.display()))?;
        stats.files += 1;
        stats.bytes += fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if linked {
            stats.hardlinked += 1;
        }
    }
    Ok(())
}

/// 导出便携机器人：把当前运行目录复制成 <parentDir>/<名称>/，写入 robot.json 并把当前 exe
/// 改名为 <名称>.exe。同盘用硬链接，通常瞬间完成；跨盘则完整复制。
#[tauri::command]
fn robot_export(opts: ExportOpts) -> Result<RobotExportResult, String> {
    export_robot_to(&opts.name, &opts.workflow, opts.parent_dir.as_deref())
}

/// 导出实现（编辑器里的 robot_export 命令与 CLI 的 `export-robot` 共用）。
pub(crate) fn export_robot_to(
    raw_name: &str,
    workflow: &serde_json::Value,
    parent_dir: Option<&str>,
) -> Result<RobotExportResult, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let app_dir = exe
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| "拿不到当前程序目录".to_string())?;
    let exe_name = exe
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| "拿不到当前程序文件名".to_string())?;
    if !app_dir.join("runtime").join("runtime.exe").is_file() {
        return Err("当前不是 release 打包版程序，导出不了便携运行器（请用 release-tauri/DictaScript.exe 里的这个功能）".to_string());
    }
    let name = safe_robot_name(raw_name);
    let parent = match parent_dir.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => app_dir.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| app_dir.clone()),
    };
    let out_dir = parent.join(&name);
    let app_canon = fs::canonicalize(&app_dir).unwrap_or_else(|_| app_dir.clone());
    let parent_canon = fs::canonicalize(&parent).unwrap_or_else(|_| parent.clone());
    let out_canon = parent_canon.join(&name);
    if out_canon == app_canon || out_canon.starts_with(&app_canon) {
        return Err(format!("导出目录不能放在程序目录里面：{}", out_dir.display()));
    }
    if out_dir.exists() {
        return Err(format!(
            "目标已存在：{}\n换个名字，或先把那个文件夹删掉。",
            out_dir.display()
        ));
    }
    fs::create_dir_all(&parent).map_err(|e| format!("创建导出位置失败（{}）：{e}", parent.display()))?;
    fs::create_dir_all(&out_dir).map_err(|e| format!("创建导出目录失败（{}）：{e}", out_dir.display()))?;

    let robot_exe = format!("{name}.exe");
    let mut stats = CopyStats { files: 0, bytes: 0, hardlinked: 0 };
    let result = copy_tree(&app_dir, &out_dir, Path::new(""), true, &exe_name, &robot_exe, &mut stats);
    if let Err(err) = result {
        let _ = fs::remove_dir_all(&out_dir);
        return Err(err);
    }

    let bundle = serde_json::json!({
        "format": "dictascript-robot",
        "version": 1,
        "name": name,
        "exportedAt": iso_now(),
        "workflow": workflow,
    });
    let bundle_text = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;
    fs::write(out_dir.join("robot.json"), &bundle_text).map_err(|e| format!("写入 robot.json 失败：{e}"))?;
    stats.files += 1;
    stats.bytes += bundle_text.len() as u64;

    let exe_path = out_dir.join(&robot_exe);
    if !exe_path.is_file() {
        return Err(format!("导出后没找到运行程序：{}", exe_path.display()));
    }
    Ok(RobotExportResult {
        ok: true,
        out_dir: out_dir.to_string_lossy().to_string(),
        exe_path: exe_path.to_string_lossy().to_string(),
        files: stats.files,
        bytes: stats.bytes,
        hardlinked: stats.hardlinked,
    })
}

/// 各平台「在文件管理器里定位」的命令；只构造不启动，便于测试。
fn reveal_command(p: &Path) -> std::process::Command {
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("explorer");
        if p.is_file() {
            cmd.arg(format!("/select,{}", p.display()));
        } else {
            cmd.arg(p);
        }
        cmd
    }
    #[cfg(target_os = "macos")]
    {
        // 一律用 -R 在访达中选中：直接 `open` 一个 .app 目录会把它启动起来。
        let mut cmd = std::process::Command::new("/usr/bin/open");
        cmd.arg("-R").arg(p);
        cmd
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let dir = if p.is_file() { p.parent().unwrap_or(p) } else { p };
        let mut cmd = std::process::Command::new("xdg-open");
        cmd.arg(dir);
        cmd
    }
}

/// 在资源管理器 / 访达里定位导出目录（同旧版 robot.reveal）；没能启动时返回 false。
#[tauri::command]
fn reveal_path(opts: RevealOpts) -> Result<bool, String> {
    let p = PathBuf::from(opts.target.trim());
    if p.as_os_str().is_empty() || !p.exists() {
        return Ok(false);
    }
    Ok(reveal_command(&p).spawn().is_ok())
}

// ==================== 时间工具（robot.log 用 UTC ISO 时间戳，避免引入 chrono） ====================
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub(crate) fn iso_now() -> String {
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        millis
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 命令行入口在启动 Tauri 之前处理：--help / --version / 用法或流程文件错误直接退出（不建 WebView2）；
    // run 模式返回 true，随后以隐藏窗口 + 独立数据目录启动，由前端 CliRunner 执行流程。
    let is_cli = cli::prepare();
    // debug 构建用 src-python 里的虚拟环境直接跑脚本（改 Python 立即生效）；
    // release 构建跑 `tauri-runtime build` 产出的 Nuitka 加固运行时（见 bundle.resources）。
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../src-python/main.py");
    let is_robot = robot_mode().is_some();
    let mut context = tauri::generate_context!();
    // 机器人/CLI 模式（导出 EXE / --run-robot / run）可能与编辑器同时运行。默认都用同一个
    // WebView2 user data folder，第二个会因浏览器进程占用直接启动失败
    // （HRESULT 0x8007139F）。给它们单独的数据目录，就能和编辑器并行跑。
    if is_cli {
        // Tauri 只接受相对 dataDirectory：会解析到
        // %LOCALAPPDATA%\<label>\<这个相对目录>，所以这里必须用相对路径；
        // 传绝对路径会被 Tauri 直接忽略并回退到和编辑器同一个默认目录。
        let data_dir = PathBuf::from(format!("cli-webview2-{}", std::process::id()));
        if let Some(window) = context.config_mut().app.windows.first_mut() {
            window.visible = false;
            window.skip_taskbar = true;
            window.focus = false;
            window.data_directory = Some(data_dir);
        }
        // 隐藏窗口下禁用 Chromium 后台节流：否则定时器/渲染可能被节流，等待/循环/画布类组件会走样
        append_webview2_browser_args();
    } else if is_robot {
        let data_dir = PathBuf::from(format!("robot-webview2-{}", std::process::id()));
        if let Some(window) = context.config_mut().app.windows.first_mut() {
            window.data_directory = Some(data_dir);
        }
    }
    let mut py_runtime = tauri_plugin_py_runtime::Builder::new()
        .script(script)
        .bundle("runtime")
        // 机器人/CLI 运行器没有 SchedulerRunner，不能让共享调度器在后台认领到点的任务。
        // Python 侧 Scheduler.start() 会读取该变量并保持调度线程关闭。
        .env(
            "DICTASCRIPT_RUNTIME_MODE",
            if is_cli { "cli" } else if is_robot { "robot" } else { "editor" },
        );
    // py-runtime 默认把 Python 进程 cwd 设成脚本/运行时目录；CLI 的 --cwd 要同时作用于 Python 后端，
    // 否则文件/导出等组件的相对路径仍会落在程序目录里。
    if let Some(cwd) = cli::python_cwd() {
        py_runtime = py_runtime.env("DICTASCRIPT_CLI_CWD", cwd);
    }
    tauri::Builder::default()
        .plugin(py_runtime.build())
        .setup(move |app| {
            if is_cli {
                cli::on_setup(app.handle().clone());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_minimize,
            app_maximize,
            app_close,
            app_restore,
            app_paths,
            runner_mode,
            runner_info,
            robot_log,
            robot_finished,
            robot_export,
            reveal_path,
            cli::cli_info,
            cli::cli_log,
            cli::cli_prompt,
            cli::cli_print,
            cli::cli_finished
        ])
        .build(context)
        .expect("error while building DictaScript")
        .run(|app, event| {
            // macOS：无边框窗口最小化后从窗口列表/CGWindowList 里彻底消失，
            // 用户点 Dock 图标时系统发 Reopen —— 这里把窗口恢复出来，作为唯一的找回入口。
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { has_visible_windows, .. } = event {
                if !has_visible_windows {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.unminimize();
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (&app, event);
        });
}

/// 隐藏窗口里的 WebView2 需要显式关掉后台节流；不覆盖用户已有的 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS。
fn append_webview2_browser_args() {
    let extra = "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";
    let merged = match std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
        Ok(existing) if !existing.trim().is_empty() => {
            let mut s = existing;
            for arg in extra.split_whitespace() {
                if !s.split_whitespace().any(|a| a == arg) {
                    s.push(' ');
                    s.push_str(arg);
                }
            }
            s
        }
        _ => extra.to_string(),
    };
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn reveal_selects_in_finder_and_never_launches_bundles() {
        // 目录（.app 也是目录）同样必须带 -R；这里只检查命令，不启动进程。
        let dir = std::env::temp_dir();
        let cmd = reveal_command(&dir);
        assert_eq!(cmd.get_program(), "/usr/bin/open");
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, [std::ffi::OsStr::new("-R"), dir.as_os_str()]);
    }

    #[test]
    fn reveal_reports_missing_target() {
        let reveal = |target: &str| reveal_path(RevealOpts { target: target.to_string() });
        assert_eq!(reveal("  "), Ok(false));
        assert_eq!(reveal("/definitely/not/here/dictascript"), Ok(false));
    }

    #[test]
    fn robot_exit_codes_distinguish_partial_failure_and_cancel() {
        assert_eq!(robot_exit_code(true, false, false), 0);
        assert_eq!(robot_exit_code(false, false, false), 1);
        assert_eq!(robot_exit_code(false, false, true), 2);
        assert_eq!(robot_exit_code(false, true, false), 130);
        assert_eq!(robot_exit_code(true, true, true), 130);
    }
}
