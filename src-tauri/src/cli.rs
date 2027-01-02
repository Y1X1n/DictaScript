//! CLI 运行模式：`DictaScript.exe 运行|校验|导出exe ...`（由 `dicta.exe` 启动；
//! 英文别名 run / validate / export-robot 同样可用）。
//!
//! - `导出exe` 纯 Rust 执行，不启动 Tauri；
//! - `run` / `validate` 的Flow引擎（以及校验规则）在渲染进程（TypeScript），所以仍会启动 Tauri，但：
//!   - 窗口隐藏、不进任务栏、单独 WebView2 数据目录（可与编辑器/其他 CLI 并行）；
//!   - 参数在启动 Tauri 前解析完：帮助/版本/用法错误/Flow文件错误直接退出（不建 WebView2）；
//!   - 隐藏窗口里的 `CliRunner` 跑完Flow/校验后通过 `cli_finished` 回传结果与退出码；
//!   - 日志经 `cli_log` 由 Rust 打到标准输出（`--json` 时改到标准错误），最终退出码 0/1/2/3/130。

use crate::cli_args::{
    self, Command, ExportFlowArgs, ExportRobotArgs, GroupArgs, NewFlowArgs, Parsed, RunArgs, ShowFlowArgs,
    ValidateArgs, VoiceArgs,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Run,
    Validate,
    /// 后端能力命令组（定时任务 / Python / AI / 浏览器 / 录制 / 组件库），由前端动作处理器执行
    Group,
}

struct CliState {
    action: Action,
    /// 返回给前端的动作名：run / validate / schedule / python / ai / browser / record / catalog
    action_name: String,
    /// 命令组透传给前端动作处理器的剩余参数
    group_rest: Vec<String>,
    flow_file: String,
    title: String,
    workflow_json: String,
    variables: serde_json::Value,
    json_mode: bool,
    timeout_sec: Option<f64>,
    /// `--yes`：自动确认确认框组件
    assume_yes: bool,
    /// `--interactive`：允许在终端里交互（输入/确认/选择/表单）；录制命令强制开启
    interactive: bool,
    /// `--cwd` 解析后的绝对路径；同时通过环境变量传给 Python 后端（插件默认把 Python cwd 设成脚本/运行时目录）
    cwd: Option<String>,
    /// 调用者启动 CLI 时的当前目录（命令组解析相对路径用）
    caller_cwd: String,
    // ---- 运行控制（对应 GUI 从此处运行/仅此一步/禁用节点/断点/单步） ----
    from_node: Option<String>,
    only_node: Option<String>,
    disable_nodes: Vec<String>,
    breakpoints: Vec<String>,
    step: bool,
    started: Instant,
}

static STATE: OnceLock<CliState> = OnceLock::new();
static FINISHED: AtomicBool = AtomicBool::new(false);
static LOG_FILE: Mutex<Option<File>> = Mutex::new(None);
static OUT_LOCK: Mutex<()> = Mutex::new(());
static CONSOLE_FALLBACK: OnceLock<Option<File>> = OnceLock::new();

// ==================== Windows 控制台接入 ====================

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    pub const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5; // (u32)-11
    pub const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4; // (u32)-12
    pub const STD_INPUT_HANDLE: u32 = 0xFFFF_FFF6; // (u32)-10
    pub const ATTACH_PARENT_PROCESS: u32 = 0xFFFF_FFFF;

    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetStdHandle(nstdhandle: u32) -> *mut c_void;
        pub fn GetFileType(hfile: *mut c_void) -> u32;
        pub fn AttachConsole(dwprocessid: u32) -> i32;
        pub fn SetConsoleOutputCP(wcodepageid: u32) -> i32;
        pub fn GetConsoleMode(hconsolehandle: *mut c_void, lpmode: *mut u32) -> i32;
        pub fn SetConsoleMode(hconsolehandle: *mut c_void, dwmode: u32) -> i32;
        pub fn ReadConsoleW(
            hconsoleinput: *mut c_void,
            lpbuffer: *mut u16,
            nnumberofcharstoread: u32,
            lpnumberofcharsread: *mut u32,
            pinputcontrol: *mut c_void,
        ) -> i32;
        pub fn CreateProcessW(
            lpapplicationname: *const u16,
            lpcommandline: *mut u16,
            lpprocessattributes: *mut c_void,
            lpthreadattributes: *mut c_void,
            binherithandles: i32,
            dwcreationflags: u32,
            lpenvironment: *mut c_void,
            lpcurrentdirectory: *const u16,
            lpstartupinfo: *mut StartupInfoW,
            lpprocessinformation: *mut ProcessInformation,
        ) -> i32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
    }

    #[repr(C)]
    pub struct StartupInfoW {
        pub cb: u32,
        pub lp_reserved: *mut u16,
        pub lp_desktop: *mut u16,
        pub lp_title: *mut u16,
        pub dw_x: u32,
        pub dw_y: u32,
        pub dw_x_size: u32,
        pub dw_y_size: u32,
        pub dw_x_count_chars: u32,
        pub dw_y_count_chars: u32,
        pub dw_fill_attribute: u32,
        pub dw_flags: u32,
        pub w_show_window: u16,
        pub cb_reserved2: u16,
        pub lp_reserved2: *mut u8,
        pub h_std_input: *mut c_void,
        pub h_std_output: *mut c_void,
        pub h_std_error: *mut c_void,
    }

    #[repr(C)]
    pub struct ProcessInformation {
        pub h_process: *mut c_void,
        pub h_thread: *mut c_void,
        pub dw_process_id: u32,
        pub dw_thread_id: u32,
    }

    pub fn handle_valid(h: *mut c_void) -> bool {
        !h.is_null() && h as isize != -1 && unsafe { GetFileType(h) } != 0
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 以 bInheritHandles=FALSE 启动常驻 GUI 子进程（语音助手）：不继承任何管道/句柄，
    /// 因此 dicta 包装器的 stdout/stderr 管道写端不会被它占住，命令立即返回。
    pub fn spawn_detached(exe: &std::path::Path, cwd: &std::path::Path) -> Result<u32, String> {
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        let app_wide = to_wide(&exe.to_string_lossy());
        let cmd_wide = to_wide(&format!("\"{}\" --ui", exe.to_string_lossy()));
        let cwd_wide = to_wide(&cwd.to_string_lossy());
        let mut cmd = cmd_wide;
        unsafe {
            let mut si: StartupInfoW = std::mem::zeroed();
            si.cb = std::mem::size_of::<StartupInfoW>() as u32;
            let mut pi: ProcessInformation = std::mem::zeroed();
            let ok = CreateProcessW(
                app_wide.as_ptr(),
                cmd.as_mut_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
                DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP,
                std::ptr::null_mut(),
                cwd_wide.as_ptr(),
                &mut si,
                &mut pi,
            );
            if ok == 0 {
                return Err(format!("Failed to launch voice assistant: {}", std::io::Error::last_os_error()));
            }
            if !pi.h_thread.is_null() {
                CloseHandle(pi.h_thread);
            }
            if !pi.h_process.is_null() {
                CloseHandle(pi.h_process);
            }
            Ok(pi.dw_process_id)
        }
    }
}

/// GUI 子系统 exe 从 cmd / PowerShell 直接启动时默认没有控制台句柄：
/// 有继承句柄（管道、重定向、Git Bash、包装器）时直接沿用；
/// 否则附加到父控制台，并切 UTF-8 输出代码页；仍拿不到句柄就打开 CONOUT$ 兜底。
fn init_console() {
    #[cfg(windows)]
    {
        let out_h = unsafe { win::GetStdHandle(win::STD_OUTPUT_HANDLE) };
        let err_h = unsafe { win::GetStdHandle(win::STD_ERROR_HANDLE) };
        if win::handle_valid(out_h) && win::handle_valid(err_h) {
            return;
        }
        unsafe { win::AttachConsole(win::ATTACH_PARENT_PROCESS) };
        let out_ok2 = win::handle_valid(unsafe { win::GetStdHandle(win::STD_OUTPUT_HANDLE) });
        let err_ok2 = win::handle_valid(unsafe { win::GetStdHandle(win::STD_ERROR_HANDLE) });
        if !out_ok2 || !err_ok2 {
            unsafe { win::SetConsoleOutputCP(65001) };
            if let Ok(f) = OpenOptions::new().write(true).open("CONOUT$") {
                let _ = CONSOLE_FALLBACK.set(Some(f));
            }
        }
    }
}

fn write_stream(is_err: bool, text: &str) {
    let _guard = OUT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let fallback = CONSOLE_FALLBACK.get().and_then(|o| o.as_ref());
    if let Some(f) = fallback {
        let mut f = f;
        let _ = f.write_all(text.as_bytes());
        let _ = f.flush();
        return;
    }
    if is_err {
        let mut h = std::io::stderr().lock();
        let _ = h.write_all(text.as_bytes());
        let _ = h.flush();
    } else {
        let mut h = std::io::stdout().lock();
        let _ = h.write_all(text.as_bytes());
        let _ = h.flush();
    }
}

fn out_line(line: &str) {
    write_stream(false, &format!("{line}\n"));
}

/// 纯 Rust 命令的 JSON 输出统一信封，和 run/validate/命令组保持一致：
/// {"ok":true,"error":null,"result":{...},"durationMs":N}
fn print_result_envelope(result: serde_json::Value, started: Instant) {
    let payload = serde_json::json!({
        "ok": true,
        "error": serde_json::Value::Null,
        "result": result,
        "durationMs": started.elapsed().as_millis() as u64,
    });
    out_line(&payload.to_string());
}

fn err_line(line: &str) {
    write_stream(true, &format!("{line}\n"));
}

/// 参数里是否要求 `--json` / `--输出结果 json`（解析失败前用于决定错误输出格式）。
fn json_requested(args: &[String]) -> bool {
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--json" {
            return true;
        }
        if arg == "--输出结果" {
            if let Some(v) = args.get(i + 1) {
                if v.trim().eq_ignore_ascii_case("json") {
                    return true;
                }
            }
            i += 1;
        } else if let Some(v) = arg.strip_prefix("--输出结果=") {
            if v.trim().eq_ignore_ascii_case("json") {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// 根据首个命令猜测 `--json` 错误信封形状（run / validate 与其它命令字段不同）。
fn action_hint(args: &[String]) -> Option<Action> {
    let first = args.first()?.to_lowercase();
    match first.as_str() {
        "run" | "运行" => Some(Action::Run),
        "validate" | "校验" | "流程校验" => Some(Action::Validate),
        _ => Some(Action::Group),
    }
}

/// 早期失败（启动 Tauri / 运行前）也要输出一行 JSON 信封，保证 `--json` 的 stdout 契约完整。
fn emit_early_error(json: bool, action: Option<Action>, msg: &str) {
    if !json {
        err_line(&format!("Error: {msg}"));
        return;
    }
    let payload = match action {
        Some(Action::Run) => serde_json::json!({
            "ok": false,
            "error": msg,
            "outcome": "failed",
            "failedSteps": [],
            "variables": {},
            "durationMs": 0,
        }),
        Some(Action::Validate) => serde_json::json!({
            "ok": false,
            "error": msg,
            "errors": [msg],
            "warnings": [],
            "durationMs": 0,
        }),
        _ => serde_json::json!({
            "ok": false,
            "error": msg,
            "result": serde_json::Value::Null,
            "durationMs": 0,
        }),
    };
    out_line(&payload.to_string());
}

fn fail_early(json: bool, action: Option<Action>, msg: &str, code: i32) -> ! {
    emit_early_error(json, action, msg);
    std::process::exit(code);
}

fn log_file_line(line: &str) {
    if let Ok(mut guard) = LOG_FILE.lock() {
        if let Some(f) = guard.as_mut() {
            let _ = writeln!(f, "{} {}", crate::iso_now(), line);
            let _ = f.flush();
        }
    }
}

fn program_name() -> String {
    if let Ok(name) = std::env::var("DICTASCRIPT_PROG_NAME") {
        let name = name.trim();
        if !name.is_empty() {
            return name.to_string();
        }
    }
    std::env::args()
        .next()
        .and_then(|p| Path::new(&p).file_name().map(|n| n.to_string_lossy().to_string()))
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "DictaScript.exe".to_string())
}

// ==================== 启动解析 ====================

/// 在 Tauri 启动前调用：处理 `--help/--version/用法错误/export-robot/run|validate 准备`，
/// 返回是否以 CLI 模式启动 Tauri。
pub fn prepare() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let json_hint = json_requested(&args);
    let action_hint_value = action_hint(&args);
    match cli_args::parse(&args) {
        Parsed::Editor | Parsed::Robot => false,
        Parsed::Help => {
            init_console();
            let prog = program_name();
            out_line(cli_args::help_text(&prog, env!("CARGO_PKG_VERSION")).trim_end_matches('\n'));
            std::process::exit(0);
        }
        Parsed::CommandHelp(topic) => {
            init_console();
            let prog = program_name();
            out_line(cli_args::command_help(&topic, &prog).trim_end_matches('\n'));
            std::process::exit(0);
        }
        Parsed::Version => {
            init_console();
            out_line(&format!("DictaScript {}", env!("CARGO_PKG_VERSION")));
            std::process::exit(0);
        }
        Parsed::Usage(msg) => {
            init_console();
            if json_hint {
                emit_early_error(true, action_hint_value, &msg);
            } else {
                let prog = program_name();
                err_line(&format!("Error: {msg}"));
                err_line(&format!("Run '{prog} help' for usage."));
            }
            std::process::exit(2);
        }
        Parsed::Command(Command::ExportRobot(export)) => {
            init_console();
            run_export_robot(export);
        }
        Parsed::Command(Command::Run(run)) => {
            init_console();
            let json = run.json;
            match build_run_state(run) {
                Ok(state) => {
                    let _ = STATE.set(state);
                    true
                }
                Err(msg) => fail_early(json, Some(Action::Run), &msg, 2),
            }
        }
        Parsed::Command(Command::Validate(validate)) => {
            init_console();
            let json = validate.json;
            match build_validate_state(validate) {
                Ok(state) => {
                    let _ = STATE.set(state);
                    true
                }
                Err(msg) => fail_early(json, Some(Action::Validate), &msg, 2),
            }
        }
        Parsed::Command(Command::NewFlow(args)) => {
            init_console();
            run_new_flow(args);
        }
        Parsed::Command(Command::ShowFlow(args)) => {
            init_console();
            run_show_flow(args);
        }
        Parsed::Command(Command::ExportFlow(args)) => {
            init_console();
            run_export_flow(args);
        }
        Parsed::Command(Command::Voice(args)) => {
            init_console();
            run_voice(args);
        }
        Parsed::Command(Command::Group(args)) => {
            init_console();
            let json = args.json;
            match build_group_state(args) {
                Ok(state) => {
                    let _ = STATE.set(state);
                    true
                }
                Err(msg) => fail_early(json, Some(Action::Group), &msg, 2),
            }
        }
    }
}

fn display_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    let trimmed = s.strip_prefix(r"\\?\").unwrap_or(&s);
    // 命令行参数里的正斜杠（Git Bash / MSYS 路径）与 join 出的反斜杠混在一起时统一成 Windows 风格
    #[cfg(windows)]
    {
        trimmed.replace('/', "\\")
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

struct LoadedFlow {
    file: String,
    title: String,
    workflow: serde_json::Value,
}

/// 读取并规范化Flow文件（`.rpa.json` 或导出机器人的 `robot.json`）；失败信息直接面向用户。
fn load_flow(path_arg: &str) -> Result<LoadedFlow, String> {
    let caller_cwd = std::env::current_dir().map_err(|e| format!("Failed to read the current directory: {e}"))?;
    let flow_in = Path::new(path_arg);
    let flow_candidate = if flow_in.is_absolute() { flow_in.to_path_buf() } else { caller_cwd.join(flow_in) };
    let flow_abs = fs::canonicalize(&flow_candidate)
        .map_err(|e| format!("Flow file not found: {} ({e})", display_path(&flow_candidate)))?;
    let file = display_path(&flow_abs);

    let raw = fs::read_to_string(&flow_abs).map_err(|e| format!("Failed to read flow file ({file}): {e}"))?;
    let raw = raw.trim_start_matches('\u{feff}');
    let (title, workflow) = crate::normalize_robot(raw, &flow_abs).map_err(|e| {
        let detail = e.strip_prefix("机器人文件解析失败：").unwrap_or(&e);
        format!("Flow file parse failed: {detail}")
    })?;
    if !workflow.get("nodes").map(|n| n.is_array()).unwrap_or(false) {
        return Err("Invalid flow file: missing nodes array".to_string());
    }
    Ok(LoadedFlow { file, title, workflow })
}

fn build_run_state(args: RunArgs) -> Result<CliState, String> {
    let caller_cwd = std::env::current_dir().map_err(|e| format!("Failed to read the current directory: {e}"))?;
    if (args.step || !args.breakpoints.is_empty()) && !args.interactive {
        return Err("--step / --breakpoint requires --interactive".to_string());
    }
    let caller_cwd_text = display_path(&caller_cwd);
    let loaded = load_flow(&args.flow)?;

    let declared = declared_variables(&loaded.workflow);
    let mut overrides = serde_json::Map::new();
    for (name, raw_value) in &args.vars {
        let Some(vtype) = declared.get(name.as_str()) else {
            return Err(format!("Unknown --var {name}: not declared in the flow file"));
        };
        let value = coerce_var(vtype, raw_value).map_err(|e| format!("Variable {name}: {e}"))?;
        overrides.insert(name.clone(), value);
    }

    if let Some(lf) = &args.log_file {
        let p = Path::new(lf);
        let abs = if p.is_absolute() { p.to_path_buf() } else { caller_cwd.join(p) };
        if let Some(parent) = abs.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create log directory ({}): {e}", display_path(parent)))?;
            }
        }
        let f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&abs)
            .map_err(|e| format!("Failed to open log file ({}): {e}", display_path(&abs)))?;
        *LOG_FILE.lock().unwrap_or_else(|e| e.into_inner()) = Some(f);
    }

    let mut cwd_abs: Option<String> = None;
    if let Some(cwd) = &args.cwd {
        let p = Path::new(cwd);
        let abs = if p.is_absolute() { p.to_path_buf() } else { caller_cwd.join(p) };
        if !abs.is_dir() {
            return Err(format!("--cwd directory does not exist: {}", display_path(&abs)));
        }
        std::env::set_current_dir(&abs)
            .map_err(|e| format!("Failed to change working directory ({}): {e}", display_path(&abs)))?;
        cwd_abs = Some(display_path(&abs));
    }

    let workflow_json = serde_json::to_string(&loaded.workflow).map_err(|e| format!("Failed to serialize flow: {e}"))?;
    log_file_line(&format!(
        "[info] DictaScript v{} starting flow \"{}\" ({})",
        env!("CARGO_PKG_VERSION"),
        loaded.title,
        loaded.file
    ));

    Ok(CliState {
        action: Action::Run,
        action_name: "run".to_string(),
        group_rest: Vec::new(),
        flow_file: loaded.file,
        title: loaded.title,
        workflow_json,
        variables: serde_json::Value::Object(overrides),
        json_mode: args.json,
        timeout_sec: args.timeout_sec,
        assume_yes: args.assume_yes,
        interactive: args.interactive,
        cwd: cwd_abs,
        caller_cwd: caller_cwd_text,
        from_node: args.from_node,
        only_node: args.only_node,
        disable_nodes: args.disable_nodes,
        breakpoints: args.breakpoints,
        step: args.step,
        started: Instant::now(),
    })
}

fn build_validate_state(args: ValidateArgs) -> Result<CliState, String> {
    let loaded = load_flow(&args.flow)?;
    let workflow_json = serde_json::to_string(&loaded.workflow).map_err(|e| format!("Failed to serialize flow: {e}"))?;
    let caller_cwd = std::env::current_dir().map(|d| display_path(&d)).unwrap_or_default();
    Ok(CliState {
        action: Action::Validate,
        action_name: "validate".to_string(),
        group_rest: Vec::new(),
        flow_file: loaded.file,
        title: loaded.title,
        workflow_json,
        variables: serde_json::json!({}),
        json_mode: args.json,
        timeout_sec: None,
        assume_yes: false,
        interactive: false,
        cwd: None,
        caller_cwd,
        from_node: None,
        only_node: None,
        disable_nodes: Vec::new(),
        breakpoints: Vec::new(),
        step: false,
        started: Instant::now(),
    })
}

fn build_group_state(args: GroupArgs) -> Result<CliState, String> {
    let caller_cwd = std::env::current_dir().map_err(|e| format!("Failed to read the current directory: {e}"))?;
    Ok(CliState {
        action: Action::Group,
        action_name: args.group.to_string(),
        group_rest: args.rest,
        flow_file: String::new(),
        title: String::new(),
        workflow_json: "{}".to_string(),
        variables: serde_json::json!({}),
        json_mode: args.json,
        timeout_sec: None,
        assume_yes: false,
        // 录制命令需要终端提示“按回车停止”
        interactive: args.group == "record",
        cwd: None,
        caller_cwd: display_path(&caller_cwd),
        from_node: None,
        only_node: None,
        disable_nodes: Vec::new(),
        breakpoints: Vec::new(),
        step: false,
        started: Instant::now(),
    })
}

fn run_export_robot(args: ExportRobotArgs) -> ! {
    let started = Instant::now();
    let json = args.json;
    let loaded = match load_flow(&args.flow) {
        Ok(l) => l,
        Err(msg) => fail_early(json, None, &msg, 2),
    };
    let parent = match args.out.as_deref() {
        Some(out) => {
            let p = Path::new(out);
            if p.is_absolute() {
                p.to_path_buf()
            } else {
                std::env::current_dir().map(|c| c.join(p)).unwrap_or_else(|_| p.to_path_buf())
            }
        }
        None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    };
    let parent_text = display_path(&parent);
    let name = args.name.clone().unwrap_or_else(|| loaded.title.clone());
    match crate::export_robot_to(&name, &loaded.workflow, Some(&parent_text)) {
        Ok(res) => {
            if json {
                let result = serde_json::to_value(&res).unwrap_or_else(|_| serde_json::json!({}));
                print_result_envelope(result, started);
            } else {
                out_line(&format!("Robot exported: {}", res.out_dir));
                out_line(&format!("Executable: {}", res.exe_path));
                out_line(&format!("Files: {}, {} bytes (hardlinks: {})", res.files, res.bytes, res.hardlinked));
            }
            std::process::exit(0);
        }
        Err(msg) => fail_early(json, None, &msg, 1),
    }
}

fn declared_variables(workflow: &serde_json::Value) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(list) = workflow.get("variables").and_then(|v| v.as_array()) {
        for v in list {
            if let Some(name) = v.get("name").and_then(|n| n.as_str()) {
                let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("string");
                map.insert(name.to_string(), ty.to_string());
            }
        }
    }
    map
}

fn coerce_var(vtype: &str, raw: &str) -> Result<serde_json::Value, String> {
    match vtype {
        "number" => {
            let t = raw.trim();
            if let Ok(i) = t.parse::<i64>() {
                return Ok(serde_json::Value::from(i));
            }
            match t.parse::<f64>() {
                Ok(f) if f.is_finite() => Ok(serde_json::Value::from(f)),
                _ => Err(format!("Expected a number, got: {raw}")),
            }
        }
        "boolean" => match raw.trim().to_ascii_lowercase().as_str() {
            "true" => Ok(serde_json::Value::Bool(true)),
            "false" => Ok(serde_json::Value::Bool(false)),
            _ => Err(format!("Expected true/false, got: {raw}")),
        },
        "object" | "array" => {
            let value: serde_json::Value =
                serde_json::from_str(raw).map_err(|e| format!("Expected JSON, parse failed: {e}"))?;
            let ok = if vtype == "object" { value.is_object() } else { value.is_array() };
            if !ok {
                return Err(format!("Expected JSON {vtype}, got: {raw}"));
            }
            Ok(value)
        }
        _ => Ok(serde_json::Value::String(raw.to_string())),
    }
}

fn now_flow_id() -> String {
    let dur = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format!("wf-{}-{:06}", dur.as_millis(), dur.subsec_nanos() % 1_000_000)
}

fn caller_path(cwd: &Path, raw: &str) -> PathBuf {
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    }
}

fn default_flow_name(path: &Path) -> String {
    let base = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let lower = base.to_lowercase();
    let stem = if lower.ends_with(".rpa.json") {
        base[..base.len() - ".rpa.json".len()].to_string()
    } else if lower.ends_with(".json") {
        base[..base.len() - ".json".len()].to_string()
    } else if lower.ends_with(".rpa") {
        base[..base.len() - ".rpa".len()].to_string()
    } else {
        base
    };
    let stem = stem.trim();
    if stem.is_empty() { "New Flow".to_string() } else { stem.to_string() }
}

fn safe_file_stem(name: &str) -> String {
    let mut out = String::new();
    for ch in name.trim().chars() {
        if ch.is_control() || matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let out = out.trim().trim_matches('.').trim().to_string();
    if out.is_empty() { "Flow".to_string() } else { out.chars().take(80).collect() }
}

fn run_new_flow(args: NewFlowArgs) -> ! {
    let started = Instant::now();
    let json = args.json;
    let force = args.force;
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let abs = caller_path(&cwd, &args.file);
    if abs.exists() && !force {
        fail_early(
            json,
            None,
            &format!("Target already exists: {} (use --force to overwrite)", display_path(&abs)),
            1,
        );
    }
    if let Some(parent) = abs.parent() {
        if !parent.as_os_str().is_empty() {
            if let Err(e) = fs::create_dir_all(parent) {
                fail_early(
                    json,
                    None,
                    &format!("Failed to create directory ({}): {e}", display_path(parent)),
                    1,
                );
            }
        }
    }
    let name = args.name.unwrap_or_else(|| default_flow_name(&abs));
    let now = crate::iso_now();
    let flow = serde_json::json!({
        "id": now_flow_id(),
        "name": name,
        "description": "",
        "nodes": [{
            "id": "start",
            "type": "startEnd",
            "position": {"x": 400, "y": 40},
            "data": {"label": "开始", "activityType": "start", "config": {}, "outputs": {}}
        }],
        "edges": [],
        "variables": [],
        "elements": [],
        "createdAt": now,
        "updatedAt": now,
    });
    let text = match serde_json::to_string_pretty(&flow) {
        Ok(t) => t,
        Err(e) => fail_early(json, None, &format!("Failed to serialize flow: {e}"), 1),
    };
    if let Err(e) = fs::write(&abs, format!("{text}\n")) {
        fail_early(
            json,
            None,
            &format!("Failed to write flow file ({}): {e}", display_path(&abs)),
            1,
        );
    }
    let out_path = display_path(&abs);
    if json {
        print_result_envelope(serde_json::json!({"file": out_path, "name": name}), started);
    } else {
        out_line(&format!("Created flow: {out_path} (name: {name})"));
    }
    std::process::exit(0);
}

fn run_show_flow(args: ShowFlowArgs) -> ! {
    let started = Instant::now();
    let json = args.json;
    let loaded = match load_flow(&args.flow) {
        Ok(l) => l,
        Err(msg) => fail_early(json, None, &msg, 2),
    };
    let wf = &loaded.workflow;
    let nodes = wf.get("nodes").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let edges = wf.get("edges").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let variables = wf.get("variables").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let elements = wf.get("elements").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let node_list: Vec<serde_json::Value> = nodes
        .iter()
        .map(|n| {
            let data = n.get("data");
            serde_json::json!({
                "id": n.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                "label": data.and_then(|d| d.get("label")).and_then(|v| v.as_str()).unwrap_or(""),
                "type": data.and_then(|d| d.get("activityType")).and_then(|v| v.as_str()).unwrap_or(""),
                "disabled": data.and_then(|d| d.get("disabled")).and_then(|v| v.as_bool()).unwrap_or(false),
            })
        })
        .collect();
    let result = serde_json::json!({
        "ok": true,
        "file": loaded.file,
        "id": wf.get("id").and_then(|v| v.as_str()).unwrap_or(""),
        "name": loaded.title,
        "description": wf.get("description").and_then(|v| v.as_str()).unwrap_or(""),
        "nodeCount": nodes.len(),
        "edgeCount": edges.len(),
        "nodes": node_list,
        "variables": variables,
        "elements": elements,
    });
    if json {
        print_result_envelope(result, started);
        std::process::exit(0);
    }
    out_line(&format!("Flow：{}", loaded.title));
    out_line(&format!("File: {}", loaded.file));
    if let Some(id) = wf.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        out_line(&format!("ID：{id}"));
    }
    if let Some(desc) = wf.get("description").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        out_line(&format!("Description: {desc}"));
    }
    out_line(&format!(
        "Nodes: {} / edges: {} / variables: {} / elements: {}",
        nodes.len(), edges.len(), variables.len(), elements.len()
    ));
    if !variables.is_empty() {
        out_line("Variables:");
        for v in &variables {
            let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let ty = v.get("type").and_then(|x| x.as_str()).unwrap_or("string");
            let dv = v.get("defaultValue").map(|x| x.to_string()).unwrap_or_else(|| "\"\"".to_string());
            out_line(&format!("  - {name}: {ty} = {dv}"));
        }
    }
    if !elements.is_empty() {
        out_line("Element library:");
        for e in &elements {
            let name = e.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let id = e.get("id").and_then(|x| x.as_str()).unwrap_or("");
            let st = e.get("selectorType").and_then(|x| x.as_str()).unwrap_or("");
            out_line(&format!("  - {name} [{id}] ({st})"));
        }
    }
    out_line("Steps:");
    for (i, n) in node_list.iter().enumerate() {
        let disabled = if n["disabled"].as_bool().unwrap_or(false) { " [disabled]" } else { "" };
        out_line(&format!(
            "  {}. [{}] {} ({}){}",
            i + 1,
            n["id"].as_str().unwrap_or(""),
            n["label"].as_str().unwrap_or(""),
            n["type"].as_str().unwrap_or(""),
            disabled
        ));
    }
    std::process::exit(0);
}

fn run_export_flow(args: ExportFlowArgs) -> ! {
    let started = Instant::now();
    let json = args.json;
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let loaded = match load_flow(&args.flow) {
        Ok(l) => l,
        Err(msg) => fail_early(json, None, &msg, 2),
    };
    let mut wf = loaded.workflow;
    let Some(obj) = wf.as_object_mut() else {
        fail_early(json, None, "Invalid flow file: not a JSON object", 2);
    };
    if let Some(name) = &args.name {
        obj.insert("name".to_string(), serde_json::Value::String(name.clone()));
    }
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(loaded.title.as_str())
        .to_string();
    if !obj.get("name").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false) {
        obj.insert("name".to_string(), serde_json::Value::String(name.clone()));
    }
    let now = crate::iso_now();
    let id_ok = obj.get("id").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false);
    if !id_ok {
        obj.insert("id".to_string(), serde_json::Value::String(now_flow_id()));
    }
    for (key, default) in [
        ("description", serde_json::Value::String(String::new())),
        ("edges", serde_json::Value::Array(Vec::new())),
        ("variables", serde_json::Value::Array(Vec::new())),
        ("elements", serde_json::Value::Array(Vec::new())),
    ] {
        if !obj.contains_key(key) {
            obj.insert(key.to_string(), default);
        }
    }
    if !obj.contains_key("createdAt") {
        obj.insert("createdAt".to_string(), serde_json::Value::String(now.clone()));
    }
    obj.insert("updatedAt".to_string(), serde_json::Value::String(now));
    let node_count = obj.get("nodes").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    let var_count = obj.get("variables").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);

    let out_path = match &args.out {
        Some(out) => caller_path(&cwd, out),
        None => cwd.join(format!("{}.rpa.json", safe_file_stem(&name))),
    };
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            if let Err(e) = fs::create_dir_all(parent) {
                fail_early(
                    json,
                    None,
                    &format!("Failed to create output directory ({}): {e}", display_path(parent)),
                    1,
                );
            }
        }
    }
    let text = match serde_json::to_string_pretty(&wf) {
        Ok(t) => t,
        Err(e) => fail_early(json, None, &format!("Failed to serialize flow: {e}"), 1),
    };
    if let Err(e) = fs::write(&out_path, format!("{text}\n")) {
        fail_early(
            json,
            None,
            &format!("Failed to write flow file ({}): {e}", display_path(&out_path)),
            1,
        );
    }
    let out_text = display_path(&out_path);
    if json {
        print_result_envelope(
            serde_json::json!({
                "outPath": out_text, "name": name,
                "nodeCount": node_count, "variableCount": var_count,
            }),
            started,
        );
    } else {
        out_line(&format!("Exported flow: {out_text} (name: {name})"));
    }
    std::process::exit(0);
}

fn run_voice(args: VoiceArgs) -> ! {
    let started = Instant::now();
    let json = args.json;
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => fail_early(json, None, &format!("Failed to get the current executable path: {e}"), 1),
    };
    let exe_dir = exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let voice = exe_dir.join("voice-assistant").join("DictaScript 语音助手.exe");
    if !voice.is_file() {
        fail_early(
            json,
            None,
            &format!(
                "Bundled voice assistant not found ({}). Use a complete release/install, or run the voice assistant manually in development.",
                display_path(&voice)
            ),
            1,
        );
    }
    // 语音助手是常驻窗口：Windows 上用 bInheritHandles=FALSE 分离启动，
    // 不继承 dicta.exe 的 stdout/stderr 管道写端（否则管道捕获/包装器等 EOF 会卡住）；
    // 其它平台标准流全部置空。
    #[cfg(windows)]
    let spawn_result: Result<u32, String> = win::spawn_detached(&voice, &exe_dir);
    #[cfg(not(windows))]
    let spawn_result: Result<u32, String> = std::process::Command::new(&voice)
        .arg("--ui")
        .current_dir(&exe_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|child| child.id())
        .map_err(|e| format!("Failed to launch voice assistant: {e}"));
    match spawn_result {
        Ok(pid) => {
            let path = display_path(&voice);
            if json {
                print_result_envelope(serde_json::json!({"pid": pid, "path": path}), started);
            } else {
                out_line(&format!("Voice assistant launch requested (PID {pid}): {path}"));
            }
            std::process::exit(0);
        }
        Err(e) => fail_early(json, None, &e, 1),
    }
}

/// `--cwd` 指定的绝对目录（run 模式且传了 --cwd 时）；供 lib.rs 传给 Python 后端。
pub fn python_cwd() -> Option<String> {
    STATE.get().and_then(|s| if s.action == Action::Run { s.cwd.clone() } else { None })
}

// ==================== Tauri 命令 ====================

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInfo {
    /// run / validate / schedule / python / ai / browser / record / catalog
    pub action: String,
    /// 命令组剩余参数（供前端动作处理器解析）
    pub args: Vec<String>,
    /// 调用者当前目录（解析相对路径用）
    pub cwd: String,
    pub title: String,
    pub file: String,
    pub workflow_json: String,
    /// 已按变量声明类型转换好的 --var 覆盖值
    pub variables: serde_json::Value,
    pub assume_yes: bool,
    pub interactive: bool,
    // 运行控制（GUI 从此处运行 / 仅此一步 / 禁用节点 / 断点 / 单步）
    pub from_node: Option<String>,
    pub only_node: Option<String>,
    pub disable_nodes: Vec<String>,
    pub breakpoints: Vec<String>,
    pub step: bool,
}

#[derive(Deserialize)]
pub struct CliLogOpts {
    #[serde(default)]
    pub level: String,
    #[serde(default)]
    pub message: String,
}

#[derive(Deserialize)]
pub struct CliPromptOpts {
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub secret: bool,
}

#[derive(Deserialize)]
pub struct CliPrintOpts {
    #[serde(default)]
    pub text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliFinishedOpts {
    pub success: bool,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub variables: Option<serde_json::Value>,
    #[serde(default)]
    pub errors: Option<Vec<String>>,
    #[serde(default)]
    pub warnings: Option<Vec<String>>,
    /// 命令组用法错误传 2；partial 传 3；用户停止传 130；不传则按成功/失败给 0/1
    #[serde(default)]
    pub exit_code: Option<i32>,
    /// run 结果终态：success / partial / failed / cancelled
    #[serde(default)]
    pub outcome: Option<String>,
    /// partial 时的失败步骤摘要
    #[serde(default)]
    pub failed_steps: Option<Vec<serde_json::Value>>,
}

#[tauri::command]
pub fn cli_info() -> Option<CliInfo> {
    let state = STATE.get()?;
    Some(CliInfo {
        action: state.action_name.clone(),
        args: state.group_rest.clone(),
        cwd: state.caller_cwd.clone(),
        title: state.title.clone(),
        file: state.flow_file.clone(),
        workflow_json: state.workflow_json.clone(),
        variables: state.variables.clone(),
        assume_yes: state.assume_yes,
        interactive: state.interactive,
        from_node: state.from_node.clone(),
        only_node: state.only_node.clone(),
        disable_nodes: state.disable_nodes.clone(),
        breakpoints: state.breakpoints.clone(),
        step: state.step,
    })
}

#[tauri::command]
pub fn cli_log(opts: CliLogOpts) {
    let Some(state) = STATE.get() else {
        return;
    };
    let level = if opts.level.trim().is_empty() { "info".to_string() } else { opts.level.trim().to_ascii_lowercase() };
    let line = format!("[{level}] {}", opts.message);
    if state.json_mode {
        err_line(&line);
    } else {
        out_line(&line);
    }
    log_file_line(&line);
}

/// `--交互`：在终端里输出提示并读取一行输入（不弹任何窗口）。
/// 提示与 `--输出结果 json` 下的运行日志一样写标准错误，保证 stdout 只有结果 JSON。
#[tauri::command]
pub async fn cli_prompt(opts: CliPromptOpts) -> Result<String, String> {
    let Some(state) = STATE.get() else {
        return Err("Not in CLI mode".to_string());
    };
    let allowed = match state.action {
        Action::Run => state.interactive,
        Action::Group => state.interactive && state.action_name == "record",
        Action::Validate => false,
    };
    if !allowed {
        return Err("Not in interactive mode (requires --interactive)".to_string());
    }
    let json_mode = state.json_mode;
    tauri::async_runtime::spawn_blocking(move || prompt_blocking(opts, json_mode))
        .await
        .map_err(|e| format!("Interactive input failed: {e}"))?
}

/// `--交互`：输出一行说明文字（不加 `[level]` 前缀），走与提示相同的标准输出/错误流。
#[tauri::command]
pub fn cli_print(opts: CliPrintOpts) {
    let Some(state) = STATE.get() else {
        return;
    };
    let mut text = opts.text;
    if !text.ends_with('\n') {
        text.push('\n');
    }
    write_stream(state.json_mode, &text);
}

#[cfg(windows)]
fn stdin_is_console() -> bool {
    const FILE_TYPE_CHAR: u32 = 2;
    let h = unsafe { win::GetStdHandle(win::STD_INPUT_HANDLE) };
    win::handle_valid(h) && unsafe { win::GetFileType(h) } == FILE_TYPE_CHAR
}

/// 返回是否成功切换控制台回显（只对真实控制台有效，管道输入返回 false）。
#[cfg(windows)]
fn set_stdin_echo(enabled: bool) -> bool {
    const ENABLE_ECHO_INPUT: u32 = 0x0004;
    let h = unsafe { win::GetStdHandle(win::STD_INPUT_HANDLE) };
    if !win::handle_valid(h) {
        return false;
    }
    let mut mode: u32 = 0;
    if unsafe { win::GetConsoleMode(h, &mut mode) } == 0 {
        return false;
    }
    let next = if enabled { mode | ENABLE_ECHO_INPUT } else { mode & !ENABLE_ECHO_INPUT };
    unsafe { win::SetConsoleMode(h, next) != 0 }
}

#[cfg(windows)]
fn read_console_line_wide() -> Result<String, String> {
    const CHUNK: usize = 4096;
    let h = unsafe { win::GetStdHandle(win::STD_INPUT_HANDLE) };
    let mut utf16: Vec<u16> = Vec::new();
    loop {
        let mut buf = vec![0u16; CHUNK];
        let mut read: u32 = 0;
        let ok = unsafe {
            win::ReadConsoleW(
                h,
                buf.as_mut_ptr(),
                CHUNK as u32,
                &mut read,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(format!("Failed to read terminal input: {}", std::io::Error::last_os_error()));
        }
        if read == 0 {
            break;
        }
        let slice = &buf[..read as usize];
        utf16.extend_from_slice(slice);
        if slice.iter().any(|c| *c == b'\n' as u16 || *c == b'\r' as u16) {
            break;
        }
    }
    let text = String::from_utf16_lossy(&utf16);
    Ok(text.trim_end_matches(['\r', '\n']).to_string())
}

fn prompt_blocking(opts: CliPromptOpts, json_mode: bool) -> Result<String, String> {
    if !opts.prompt.is_empty() {
        write_stream(json_mode, &opts.prompt);
    }
    #[cfg(windows)]
    {
        // 直接从 cmd/PowerShell 启动的 GUI 子系统进程可能没有 stdin 句柄：先尝试附加父控制台，再判断是否真实控制台
        let h = unsafe { win::GetStdHandle(win::STD_INPUT_HANDLE) };
        if !win::handle_valid(h) {
            unsafe { win::AttachConsole(win::ATTACH_PARENT_PROCESS) };
        }
    }
    #[cfg(windows)]
    let console_in = stdin_is_console();
    #[cfg(not(windows))]
    let console_in = false;

    #[cfg(windows)]
    let mut echo_off = false;
    #[cfg(not(windows))]
    let echo_off = false;
    #[cfg(windows)]
    if opts.secret && console_in {
        echo_off = set_stdin_echo(false);
    }

    // 真实 Windows 控制台用 ReadConsoleW 读 UTF-16：不受 CP936/CP65001 输入代码页影响，中文输入不会变成非法 UTF-8。
    // 管道/重定向仍按 UTF-8 文本行读取（stdin 的 read_line）。
    #[cfg(windows)]
    let read_res: Result<String, String> = if console_in {
        read_console_line_wide()
    } else {
        let mut line = String::new();
        match std::io::stdin().read_line(&mut line) {
            Ok(0) => Err("Input ended (no more stdin data)".to_string()),
            Ok(_) => Ok(line.trim_end_matches(['\r', '\n']).to_string()),
            Err(e) => Err(format!("Failed to read terminal input: {e}")),
        }
    };
    #[cfg(not(windows))]
    let read_res: Result<String, String> = {
        let mut line = String::new();
        match std::io::stdin().read_line(&mut line) {
            Ok(0) => Err("Input ended (no more stdin data)".to_string()),
            Ok(_) => Ok(line.trim_end_matches(['\r', '\n']).to_string()),
            Err(e) => Err(format!("Failed to read terminal input: {e}")),
        }
    };

    #[cfg(windows)]
    if echo_off {
        set_stdin_echo(true);
    }

    let input_echoed = console_in && !echo_off;
    if !input_echoed {
        write_stream(json_mode, "\n");
    }
    read_res
}

#[tauri::command]
pub fn cli_finished(app: AppHandle, opts: CliFinishedOpts) {
    let variables = opts.variables.unwrap_or_else(|| serde_json::json!({}));
    let errors = opts.errors.unwrap_or_default();
    let warnings = opts.warnings.unwrap_or_default();
    finish(
        app,
        opts.success,
        &opts.message,
        variables,
        errors,
        warnings,
        opts.exit_code,
        opts.outcome,
        opts.failed_steps.unwrap_or_default(),
    );
}

#[allow(clippy::too_many_arguments)]
fn finish(
    app: AppHandle,
    success: bool,
    message: &str,
    variables: serde_json::Value,
    errors: Vec<String>,
    warnings: Vec<String>,
    exit_code: Option<i32>,
    outcome: Option<String>,
    failed_steps: Vec<serde_json::Value>,
) {
    let Some(state) = STATE.get() else {
        return;
    };
    if FINISHED.swap(true, Ordering::SeqCst) {
        return;
    }
    let duration_ms = state.started.elapsed().as_millis() as u64;
    if state.json_mode {
        let error_json = if success {
            serde_json::Value::Null
        } else {
            serde_json::Value::String(message.to_string())
        };
        let payload = match state.action {
            Action::Run => {
                let out = outcome
                    .clone()
                    .filter(|o| matches!(o.as_str(), "success" | "partial" | "failed" | "cancelled"))
                    .unwrap_or_else(|| {
                        if success {
                            "success".to_string()
                        } else if exit_code == Some(130) {
                            "cancelled".to_string()
                        } else {
                            "failed".to_string()
                        }
                    });
                serde_json::json!({
                    "ok": success,
                    "error": error_json,
                    "outcome": out,
                    "failedSteps": failed_steps,
                    "variables": variables,
                    "durationMs": duration_ms,
                })
            }
            Action::Validate => serde_json::json!({
                "ok": success,
                "error": error_json,
                "errors": errors,
                "warnings": warnings,
                "durationMs": duration_ms,
            }),
            Action::Group => serde_json::json!({
                "ok": success,
                "error": error_json,
                "result": variables,
                "durationMs": duration_ms,
            }),
        };
        let text = serde_json::to_string(&payload)
            .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"Failed to serialize result\"}".to_string());
        out_line(&text);
    } else if !success {
        err_line(&format!("Error: {message}"));
    }
    if success {
        let verb = if state.action == Action::Run { "运行成功" } else { "成功" };
        log_file_line(&format!("[cli] {verb}（{duration_ms}ms）"));
    } else {
        log_file_line(&format!("[error] Run failed: {message}"));
    }
    let code = exit_code
        .filter(|c| (0..=255).contains(c))
        .unwrap_or(if success { 0 } else { 1 });
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        app.exit(code);
    });
}

fn format_seconds(secs: f64) -> String {
    if (secs - secs.round()).abs() < 1e-9 {
        format!("{}", secs.round() as i64)
    } else {
        format!("{secs}")
    }
}

/// Tauri setup 阶段调用：按 `--timeout` 启动看门狗；清理上次 CLI 遗留的 WebView2 数据目录。
pub fn on_setup(app: AppHandle) {
    cleanup_stale_data_dirs(&app);
    let Some(state) = STATE.get() else {
        return;
    };
    if state.action != Action::Run {
        return;
    }
    let Some(secs) = state.timeout_sec else {
        return;
    };
    let Ok(wait) = Duration::try_from_secs_f64(secs) else {
        return;
    };
    std::thread::spawn(move || {
        std::thread::sleep(wait);
        if FINISHED.swap(true, Ordering::SeqCst) {
            return;
        }
        let msg = format!("Run timed out after {} seconds and was terminated", format_seconds(secs));
        let duration_ms = STATE.get().map(|s| s.started.elapsed().as_millis() as u64).unwrap_or(0);
        if let Some(state) = STATE.get() {
            if state.json_mode {
                let payload = serde_json::json!({
                    "ok": false,
                    "error": msg,
                    "outcome": "failed",
                    "failedSteps": [],
                    "variables": {},
                    "durationMs": duration_ms,
                });
                out_line(&serde_json::to_string(&payload).unwrap_or_default());
            } else {
                err_line(&format!("Error: {msg}"));
            }
        }
        log_file_line(&format!("[error] {msg}"));
        app.exit(1);
    });
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    unsafe {
        let h = OpenProcess(SYNCHRONIZE, 0, pid);
        if h.is_null() {
            false
        } else {
            CloseHandle(h);
            true
        }
    }
}

#[cfg(not(windows))]
fn process_alive(_pid: u32) -> bool {
    true
}

/// 每次 CLI 运行用独立 WebView2 数据目录（与机器人/编辑器互不冲突）；
/// 启动时顺手清理之前遗留的 cli-webview2-* 目录（仍存活进程的目录跳过，删不掉的忽略）。
fn cleanup_stale_data_dirs(app: &AppHandle) {
    use tauri::Manager;
    if STATE.get().is_none() {
        return;
    }
    let Ok(base) = app.path().local_data_dir() else {
        return;
    };
    let my_pid = std::process::id();
    // Tauri 把相对 dataDirectory 解析到 <localDataDir>/<window label>/<relative>（即 %LOCALAPPDATA%\main\...）
    for root in [base.clone(), base.join("main")] {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(pid_text) = name.strip_prefix("cli-webview2-") else {
                continue;
            };
            let Ok(pid) = pid_text.parse::<u32>() else {
                continue;
            };
            if pid == my_pid || process_alive(pid) {
                continue;
            }
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coerce_scalars() {
        assert_eq!(coerce_var("string", "007").unwrap(), serde_json::json!("007"));
        assert_eq!(coerce_var("number", "42").unwrap(), serde_json::json!(42));
        assert_eq!(coerce_var("number", " 1.5 ").unwrap(), serde_json::json!(1.5));
        assert_eq!(coerce_var("boolean", "TRUE").unwrap(), serde_json::json!(true));
        assert_eq!(coerce_var("boolean", "false").unwrap(), serde_json::json!(false));
        assert!(coerce_var("number", "abc").is_err());
        assert!(coerce_var("number", "").is_err());
        assert!(coerce_var("boolean", "yes").is_err());
    }

    #[test]
    fn coerce_json_values() {
        assert_eq!(coerce_var("array", "[1,2]").unwrap(), serde_json::json!([1, 2]));
        assert_eq!(coerce_var("object", "{\"a\":1}").unwrap(), serde_json::json!({"a": 1}));
        assert!(coerce_var("array", "{\"a\":1}").is_err());
        assert!(coerce_var("object", "[1]").is_err());
        assert!(coerce_var("array", "not json").is_err());
        assert_eq!(coerce_var("page", "p").unwrap(), serde_json::json!("p"));
        assert_eq!(coerce_var("unknown", "x").unwrap(), serde_json::json!("x"));
    }

    #[test]
    fn declared_variables_map() {
        let wf = serde_json::json!({
            "variables": [
                { "name": "city", "type": "string" },
                { "name": "count", "type": "number" },
                { "name": "noType" }
            ]
        });
        let map = declared_variables(&wf);
        assert_eq!(map.get("city").map(String::as_str), Some("string"));
        assert_eq!(map.get("count").map(String::as_str), Some("number"));
        assert_eq!(map.get("noType").map(String::as_str), Some("string"));
        assert!(declared_variables(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn json_requested_handles_aliases() {
        let s = |items: &[&str]| items.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert!(json_requested(&s(&["run", "a.json", "--json"])));
        assert!(json_requested(&s(&["定时", "--输出结果", "json"])));
        assert!(json_requested(&s(&["x", "--输出结果=json"])));
        assert!(!json_requested(&s(&["run", "a.json"])));
        assert!(matches!(action_hint(&s(&["run", "a.json"])), Some(Action::Run)));
        assert!(matches!(action_hint(&s(&["validate", "a.json"])), Some(Action::Validate)));
        assert!(matches!(action_hint(&s(&["schedule", "list"])), Some(Action::Group)));
    }

}
