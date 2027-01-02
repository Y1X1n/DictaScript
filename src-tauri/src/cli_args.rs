//! CLI 参数解析（纯 std、不依赖 Tauri，可单独 `rustc --test` 验证）。
//!
//! 入口由 `cli::prepare()` 在启动 Tauri 之前调用：
//! - `运行 ...` / `校验 ...` / `导出exe ...`（英文别名 run / validate / export-robot）
//!   / `帮助` / `版本` → CLI 模式；
//! - `--run-robot` / `--robot` → 保持旧机器人模式；
//! - 无参数 → 按原行为启动编辑器（或 exe 旁 robot.json 的机器人模式）。
//!
//! 命令与选项主名跟随 GUI 叫法（运行 / 流程校验 / 导出为可运行 EXE / 变量 / 运行日志 /
//! 输出结果），英文命令与选项全部保留为别名。

#[derive(Debug, Clone, PartialEq)]
pub struct RunArgs {
    pub flow: String,
    /// 原样保留的 `--var 名称=值` 列表（类型转换在读到流程变量声明后做）
    pub vars: Vec<(String, String)>,
    pub json: bool,
    pub cwd: Option<String>,
    pub log_file: Option<String>,
    pub timeout_sec: Option<f64>,
    /// `--yes`：自动确认「确认对话框」组件
    pub assume_yes: bool,
    /// `--interactive`：允许交互（终端内输入/确认/选择/表单；默认按取消/跳过处理）
    pub interactive: bool,
    /// 从此处运行：起始节点 id 或名称
    pub from_node: Option<String>,
    /// 仅运行这一步：只执行该节点，不继续下游
    pub only_node: Option<String>,
    /// 本次额外禁用的节点（id 或名称）
    pub disable_nodes: Vec<String>,
    /// 断点节点（id 或名称）；命中时在终端确认
    pub breakpoints: Vec<String>,
    /// 单步调试模式：每个节点执行前在终端确认
    pub step: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ValidateArgs {
    pub flow: String,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExportRobotArgs {
    pub flow: String,
    pub name: Option<String>,
    pub out: Option<String>,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NewFlowArgs {
    pub file: String,
    pub name: Option<String>,
    pub force: bool,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ShowFlowArgs {
    pub flow: String,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExportFlowArgs {
    pub flow: String,
    pub out: Option<String>,
    pub name: Option<String>,
    pub json: bool,
}

/// 后端能力命令组（定时任务 / Python 环境 / AI / 浏览器 / 录制 / 组件库）：
/// Rust 只拆出 `--输出结果 json` 与帮助，具体子命令和选项由前端动作处理器解析。
#[derive(Debug, Clone, PartialEq)]
pub struct GroupArgs {
    pub group: &'static str,
    pub rest: Vec<String>,
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct VoiceArgs {
    pub json: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Run(RunArgs),
    Validate(ValidateArgs),
    ExportRobot(ExportRobotArgs),
    NewFlow(NewFlowArgs),
    ShowFlow(ShowFlowArgs),
    ExportFlow(ExportFlowArgs),
    Group(GroupArgs),
    Voice(VoiceArgs),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Parsed {
    /// 无参数：按原行为启动编辑器 / 机器人
    Editor,
    /// `--run-robot` / `--robot`：旧机器人模式
    Robot,
    Help,
    /// 查看某个命令/命令组的详细帮助（如 `运行 --帮助`、`帮助 定时`）
    CommandHelp(String),
    Version,
    Command(Command),
    /// 命令行用法错误（退出码 2）
    Usage(String),
}

/// 判断首个参数是否属于新 CLI 的保留入口（机器人模式遇到它们要让路）。
pub fn is_cli_invocation(first: Option<&str>) -> bool {
    let Some(first) = first else {
        return false;
    };
    let f = first.to_lowercase();
    group_canonical(&f).is_some()
        || matches!(
            f.as_str(),
            "run" | "运行"
                | "validate" | "校验" | "流程校验"
                | "export-robot" | "export-exe" | "导出exe" | "导出"
                | "新建" | "new" | "新建流程"
                | "查看流程" | "流程信息" | "show-flow" | "info"
                | "导出流程" | "export-flow" | "save-flow"
                | "语音助手" | "语音" | "voice"
                | "--help" | "-h" | "help" | "帮助" | "--帮助"
                | "--version" | "-v" | "version" | "版本" | "--版本"
        )
}

fn group_canonical(first_lower: &str) -> Option<&'static str> {
    match first_lower {
        "定时" | "定时任务" | "schedule" | "scheduler" => Some("schedule"),
        "python" | "python环境" | "py环境" | "py" => Some("python"),
        "ai" | "ai助手" => Some("ai"),
        "浏览器" | "browser" => Some("browser"),
        "录制" | "record" => Some("record"),
        "组件" | "组件库" | "catalog" => Some("catalog"),
        "变量" | "变量管理" | "vars" | "var" => Some("vars"),
        "元素" | "元素库" | "elements" | "element" => Some("elements"),
        "节点" | "节点管理" | "nodes" | "node" => Some("nodes"),
        // 撤销 / 重做是 history 组的快捷入口：`dicta undo <flow>` 等价于 `dicta history undo <flow>`
        "history" | "undo" | "redo" | "撤销" | "重做" | "历史" | "历史记录" => Some("history"),
        _ => None,
    }
}

/// `dicta undo <flow>` / `dicta redo <flow>`：把快捷入口还原成 history 组的子命令
fn history_rest(first_lower: &str, rest: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(rest.len() + 1);
    match first_lower {
        "undo" | "撤销" => out.push("undo".to_string()),
        "redo" | "重做" => out.push("redo".to_string()),
        _ => {}
    }
    out.extend(rest.iter().cloned());
    out
}

/// `args` 不含 argv[0]。
pub fn parse(args: &[String]) -> Parsed {
    let Some(first) = args.first() else {
        return Parsed::Editor;
    };
    let first_l = first.to_lowercase();
    let wants_help = |rest: &[String]| {
        rest.iter().any(|a| matches!(a.as_str(), "--help" | "-h" | "--帮助" | "帮助"))
    };
    match first_l.as_str() {
        "run" | "运行" => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            match parse_run(&args[1..]) {
                Ok(run) => Parsed::Command(Command::Run(run)),
                Err(err) => Parsed::Usage(err),
            }
        }
        "validate" | "校验" | "流程校验" => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            match parse_validate(&args[1..]) {
                Ok(v) => Parsed::Command(Command::Validate(v)),
                Err(err) => Parsed::Usage(err),
            }
        }
        "export-robot" | "export-exe" | "导出exe" | "导出" => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            match parse_export_robot(&args[1..]) {
                Ok(e) => Parsed::Command(Command::ExportRobot(e)),
                Err(err) => Parsed::Usage(err),
            }
        }
        "新建" | "新建流程" | "new" => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            match parse_new_flow(&args[1..]) {
                Ok(v) => Parsed::Command(Command::NewFlow(v)),
                Err(err) => Parsed::Usage(err),
            }
        }
        "查看流程" | "流程信息" | "show-flow" | "info" => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            match parse_show_flow(&args[1..]) {
                Ok(v) => Parsed::Command(Command::ShowFlow(v)),
                Err(err) => Parsed::Usage(err),
            }
        }
        "导出流程" | "export-flow" | "save-flow" => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            match parse_export_flow(&args[1..]) {
                Ok(v) => Parsed::Command(Command::ExportFlow(v)),
                Err(err) => Parsed::Usage(err),
            }
        }
        "语音助手" | "语音" | "voice" => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            match parse_voice(&args[1..]) {
                Ok(v) => Parsed::Command(Command::Voice(v)),
                Err(err) => Parsed::Usage(err),
            }
        }
        _ if group_canonical(&first_l).is_some() => {
            if wants_help(&args[1..]) {
                return Parsed::CommandHelp(first.clone());
            }
            let group = group_canonical(&first_l).unwrap();
            let group_args = if group == "history" { history_rest(&first_l, &args[1..]) } else { args[1..].to_vec() };
            match parse_group(&group_args, group) {
                Ok(v) => Parsed::Command(Command::Group(v)),
                Err(err) => Parsed::Usage(err),
            }
        }
        "--help" | "-h" | "help" | "帮助" | "--帮助" => match args.get(1) {
            Some(topic) => Parsed::CommandHelp(topic.clone()),
            None => Parsed::Help,
        },
        "--version" | "-v" | "version" | "版本" | "--版本" => Parsed::Version,
        "--run-robot" | "--robot" => Parsed::Robot,
        _ => {
            // 其他非选项参数（例如把文件拖到 exe 图标上）沿用旧行为：忽略参数、打开编辑器
            if !first.starts_with('-') {
                Parsed::Editor
            } else {
                Parsed::Usage(format!("Unknown option: {first}"))
            }
        }
    }
}

fn split_flag(arg: &str) -> (&str, Option<&str>) {
    match arg.split_once('=') {
        Some((f, v)) if f.starts_with("--") => (f, Some(v)),
        _ => (arg, None),
    }
}

fn take_value(args: &[String], i: &mut usize, flag: &str, inline: Option<&str>) -> Result<String, String> {
    if let Some(v) = inline {
        return Ok(v.to_string());
    }
    *i += 1;
    args.get(*i).cloned().ok_or_else(|| format!("{flag} is missing a value"))
}

fn reject_inline(flag: &str, inline: Option<&str>) -> Result<(), String> {
    if inline.is_some() {
        return Err(format!("Option {flag} does not take a value"));
    }
    Ok(())
}

fn parse_run(args: &[String]) -> Result<RunArgs, String> {
    let mut flow: Option<String> = None;
    let mut vars: Vec<(String, String)> = Vec::new();
    let mut json = false;
    let mut cwd: Option<String> = None;
    let mut log_file: Option<String> = None;
    let mut timeout_sec: Option<f64> = None;
    let mut assume_yes = false;
    let mut interactive = false;
    let mut from_node: Option<String> = None;
    let mut only_node: Option<String> = None;
    let mut disable_nodes: Vec<String> = Vec::new();
    let mut breakpoints: Vec<String> = Vec::new();
    let mut step = false;
    let mut end_opts = false;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !end_opts && arg == "--" {
            end_opts = true;
            i += 1;
            continue;
        }
        if !end_opts && arg.starts_with('-') && arg != "-" {
            let (flag, inline) = split_flag(arg);
            match flag {
                "--json" => {
                    reject_inline(flag, inline)?;
                    json = true;
                }
                "--输出结果" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if !value.trim().eq_ignore_ascii_case("json") {
                        return Err(format!("--output-result only supports json, got: {value}"));
                    }
                    json = true;
                }
                "--yes" | "--自动确认" => {
                    reject_inline(flag, inline)?;
                    assume_yes = true;
                }
                "--interactive" | "--交互" => {
                    reject_inline(flag, inline)?;
                    interactive = true;
                }
                "--step" | "--单步" => {
                    reject_inline(flag, inline)?;
                    step = true;
                }
                "--from-node" | "--从节点" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    let value = value.trim().to_string();
                    if value.is_empty() {
                        return Err(format!("{flag} cannot be empty"));
                    }
                    from_node = Some(value);
                }
                "--only-node" | "--仅节点" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    let value = value.trim().to_string();
                    if value.is_empty() {
                        return Err(format!("{flag} cannot be empty"));
                    }
                    only_node = Some(value);
                }
                "--disable" | "--禁用节点" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    disable_nodes.extend(split_node_list(&value));
                }
                "--breakpoint" | "--断点" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    breakpoints.extend(split_node_list(&value));
                }
                "--var" | "--变量" => {
                    let raw = take_value(args, &mut i, flag, inline)?;
                    let Some((name, value)) = raw.split_once('=') else {
                        return Err(format!("--var expects name=value, got: {raw}"));
                    };
                    let name = name.trim();
                    if name.is_empty() {
                        return Err(format!("--var is missing a variable name: {raw}"));
                    }
                    vars.push((name.to_string(), value.to_string()));
                }
                "--cwd" | "--工作目录" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if value.trim().is_empty() {
                        return Err("--cwd cannot be empty".to_string());
                    }
                    cwd = Some(value);
                }
                "--log-file" | "--日志" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if value.trim().is_empty() {
                        return Err("--log-file cannot be empty".to_string());
                    }
                    log_file = Some(value);
                }
                "--timeout" | "--超时" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    let secs: f64 = value
                        .trim()
                        .parse()
                        .map_err(|_| format!("--timeout expects a positive number of seconds, got: {value}"))?;
                    if !secs.is_finite() || secs <= 0.0 || secs > 31_536_000.0 {
                        return Err(format!("--timeout expects a positive number of seconds (<= 31536000), got: {value}"));
                    }
                    timeout_sec = Some(secs);
                }
                _ => return Err(format!("Unknown option: {arg}")),
            }
            i += 1;
            continue;
        }
        if flow.is_some() {
            return Err(format!("Only one flow file is allowed; unexpected argument: {arg}"));
        }
        if arg.is_empty() {
            return Err("Flow file path cannot be empty".to_string());
        }
        flow = Some(arg.clone());
        i += 1;
    }

    let flow = flow.ok_or_else(|| "Missing flow file path".to_string())?;
    Ok(RunArgs {
        flow, vars, json, cwd, log_file, timeout_sec, assume_yes, interactive,
        from_node, only_node, disable_nodes, breakpoints, step,
    })
}

fn split_node_list(raw: &str) -> Vec<String> {
    raw.split([',', '，']).map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| s.to_string()).collect()
}

fn parse_validate(args: &[String]) -> Result<ValidateArgs, String> {
    let mut flow: Option<String> = None;
    let mut json = false;
    let mut end_opts = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !end_opts && arg == "--" {
            end_opts = true;
            i += 1;
            continue;
        }
        if !end_opts && arg.starts_with('-') && arg != "-" {
            let (flag, inline) = split_flag(arg);
            match flag {
                "--json" => {
                    reject_inline(flag, inline)?;
                    json = true;
                }
                "--输出结果" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if !value.trim().eq_ignore_ascii_case("json") {
                        return Err(format!("--output-result only supports json, got: {value}"));
                    }
                    json = true;
                }
                _ => return Err(format!("Unknown option: {arg}")),
            }
            i += 1;
            continue;
        }
        if flow.is_some() {
            return Err(format!("Only one flow file is allowed; unexpected argument: {arg}"));
        }
        if arg.is_empty() {
            return Err("Flow file path cannot be empty".to_string());
        }
        flow = Some(arg.clone());
        i += 1;
    }
    let flow = flow.ok_or_else(|| "Missing flow file path".to_string())?;
    Ok(ValidateArgs { flow, json })
}

fn parse_export_robot(args: &[String]) -> Result<ExportRobotArgs, String> {
    let mut flow: Option<String> = None;
    let mut name: Option<String> = None;
    let mut out: Option<String> = None;
    let mut json = false;
    let mut end_opts = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !end_opts && arg == "--" {
            end_opts = true;
            i += 1;
            continue;
        }
        if !end_opts && arg.starts_with('-') && arg != "-" {
            let (flag, inline) = split_flag(arg);
            match flag {
                "--json" => {
                    reject_inline(flag, inline)?;
                    json = true;
                }
                "--输出结果" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if !value.trim().eq_ignore_ascii_case("json") {
                        return Err(format!("--output-result only supports json, got: {value}"));
                    }
                    json = true;
                }
                "--name" | "--名称" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if value.trim().is_empty() {
                        return Err("--name cannot be empty".to_string());
                    }
                    name = Some(value.trim().to_string());
                }
                "--out" | "--目录" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if value.trim().is_empty() {
                        return Err("--out cannot be empty".to_string());
                    }
                    out = Some(value);
                }
                _ => return Err(format!("Unknown option: {arg}")),
            }
            i += 1;
            continue;
        }
        if flow.is_some() {
            return Err(format!("Only one flow file is allowed; unexpected argument: {arg}"));
        }
        if arg.is_empty() {
            return Err("Flow file path cannot be empty".to_string());
        }
        flow = Some(arg.clone());
        i += 1;
    }
    let flow = flow.ok_or_else(|| "Missing flow file path".to_string())?;
    Ok(ExportRobotArgs { flow, name, out, json })
}

fn parse_new_flow(args: &[String]) -> Result<NewFlowArgs, String> {
    let mut file: Option<String> = None;
    let mut name: Option<String> = None;
    let mut force = false;
    let mut json = false;
    let mut end_opts = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !end_opts && arg == "--" {
            end_opts = true;
            i += 1;
            continue;
        }
        if !end_opts && arg.starts_with('-') && arg != "-" {
            let (flag, inline) = split_flag(arg);
            match flag {
                "--json" => {
                    reject_inline(flag, inline)?;
                    json = true;
                }
                "--输出结果" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if !value.trim().eq_ignore_ascii_case("json") {
                        return Err(format!("--output-result only supports json, got: {value}"));
                    }
                    json = true;
                }
                "--name" | "--名称" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if value.trim().is_empty() {
                        return Err("--name cannot be empty".to_string());
                    }
                    name = Some(value.trim().to_string());
                }
                "--force" | "--覆盖" => {
                    reject_inline(flag, inline)?;
                    force = true;
                }
                _ => return Err(format!("Unknown option: {arg}")),
            }
            i += 1;
            continue;
        }
        if file.is_some() {
            return Err(format!("Only one flow file is allowed; unexpected argument: {arg}"));
        }
        if arg.is_empty() {
            return Err("Flow file path cannot be empty".to_string());
        }
        file = Some(arg.clone());
        i += 1;
    }
    let file = file.ok_or_else(|| "Missing flow file path".to_string())?;
    Ok(NewFlowArgs { file, name, force, json })
}

fn parse_show_flow(args: &[String]) -> Result<ShowFlowArgs, String> {
    let mut flow: Option<String> = None;
    let mut json = false;
    let mut end_opts = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !end_opts && arg == "--" {
            end_opts = true;
            i += 1;
            continue;
        }
        if !end_opts && arg.starts_with('-') && arg != "-" {
            let (flag, inline) = split_flag(arg);
            match flag {
                "--json" => {
                    reject_inline(flag, inline)?;
                    json = true;
                }
                "--输出结果" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if !value.trim().eq_ignore_ascii_case("json") {
                        return Err(format!("--output-result only supports json, got: {value}"));
                    }
                    json = true;
                }
                _ => return Err(format!("Unknown option: {arg}")),
            }
            i += 1;
            continue;
        }
        if flow.is_some() {
            return Err(format!("Only one flow file is allowed; unexpected argument: {arg}"));
        }
        if arg.is_empty() {
            return Err("Flow file path cannot be empty".to_string());
        }
        flow = Some(arg.clone());
        i += 1;
    }
    let flow = flow.ok_or_else(|| "Missing flow file path".to_string())?;
    Ok(ShowFlowArgs { flow, json })
}

fn parse_export_flow(args: &[String]) -> Result<ExportFlowArgs, String> {
    let mut flow: Option<String> = None;
    let mut out: Option<String> = None;
    let mut name: Option<String> = None;
    let mut json = false;
    let mut end_opts = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if !end_opts && arg == "--" {
            end_opts = true;
            i += 1;
            continue;
        }
        if !end_opts && arg.starts_with('-') && arg != "-" {
            let (flag, inline) = split_flag(arg);
            match flag {
                "--json" => {
                    reject_inline(flag, inline)?;
                    json = true;
                }
                "--输出结果" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if !value.trim().eq_ignore_ascii_case("json") {
                        return Err(format!("--output-result only supports json, got: {value}"));
                    }
                    json = true;
                }
                "--name" | "--名称" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if value.trim().is_empty() {
                        return Err("--name cannot be empty".to_string());
                    }
                    name = Some(value.trim().to_string());
                }
                "--out" | "--输出" => {
                    let value = take_value(args, &mut i, flag, inline)?;
                    if value.trim().is_empty() {
                        return Err("--out cannot be empty".to_string());
                    }
                    out = Some(value);
                }
                _ => return Err(format!("Unknown option: {arg}")),
            }
            i += 1;
            continue;
        }
        if flow.is_some() {
            return Err(format!("Only one flow file is allowed; unexpected argument: {arg}"));
        }
        if arg.is_empty() {
            return Err("Flow file path cannot be empty".to_string());
        }
        flow = Some(arg.clone());
        i += 1;
    }
    let flow = flow.ok_or_else(|| "Missing flow file path".to_string())?;
    Ok(ExportFlowArgs { flow, out, name, json })
}

fn parse_voice(args: &[String]) -> Result<VoiceArgs, String> {
    let mut json = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let (flag, inline) = split_flag(arg);
        match flag {
            "--json" => {
                reject_inline(flag, inline)?;
                json = true;
            }
            "--输出结果" => {
                let value = take_value(args, &mut i, flag, inline)?;
                if !value.trim().eq_ignore_ascii_case("json") {
                    return Err(format!("--output-result only supports json, got: {value}"));
                }
                json = true;
            }
            _ => return Err(format!("Unknown option: {arg}")),
        }
        i += 1;
    }
    Ok(VoiceArgs { json })
}

fn parse_group(args: &[String], group: &'static str) -> Result<GroupArgs, String> {
    let mut rest: Vec<String> = Vec::new();
    let mut json = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let (flag, inline) = split_flag(arg);
        match flag {
            "--json" => {
                reject_inline(flag, inline)?;
                json = true;
            }
            "--输出结果" => {
                let value = take_value(args, &mut i, flag, inline)?;
                if !value.trim().eq_ignore_ascii_case("json") {
                    return Err(format!("--output-result only supports json, got: {value}"));
                }
                json = true;
            }
            _ => rest.push(arg.clone()),
        }
        i += 1;
    }
    Ok(GroupArgs { group, rest, json })
}

/// Detailed help for one command or command group. Accepts English names and legacy Chinese aliases.
pub fn command_help(topic: &str, program: &str) -> String {
    let key = topic.trim().to_lowercase();
    let text = match key.as_str() {
        "run" | "运行" => format!("run <flow-file> [options] — Run a flow (GUI: Run)\n\nOptions:\n  --var <name>=<value>      Set a flow variable initial value (typed by declaration; repeatable)\n  --from-node <node>        Start from this node, skipping earlier steps (node id or label)\n  --only-node <node>        Run only this node, do not continue downstream\n  --disable <list>          Disable nodes for this run (comma-separated ids or labels)\n  --breakpoint <list>       Break on these nodes; requires --interactive\n  --step                    Step mode: confirm every node before execution; requires --interactive\n                            At the prompt: Enter=next, c=continue automatically, q=stop\n  --json                    Print one result JSON line on stdout; logs/prompts go to stderr\n  --cwd <dir>               Working directory while the flow runs (also applies to the Python backend)\n  --log-file <file>         Append run logs to this file\n  --timeout <seconds>       Force-stop after N seconds (exit code 1)\n  --yes                     Auto-confirm confirm dialogs\n  --interactive             Enable terminal prompts for input/confirm/select/form/file-path dialogs\n\nExamples:\n  {program} run flow.rpa.json\n  {program} run flow.rpa.json --var city=Beijing --json\n  {program} run flow.rpa.json --from-node n2 --interactive\n  {program} run flow.rpa.json --breakpoint n2 --interactive\n  {program} run flow.rpa.json --step --interactive\n\nExit codes: 0 success; 1 flow failure/timeout or validation problems; 2 argument or flow-file error; 3 completed with failed steps (partial); 130 stopped by the user (q at a step/breakpoint prompt or Ctrl+C).\n"),
        "validate" | "校验" | "流程校验" => format!("validate <flow-file> [--json] — Validate a flow without executing it (GUI: flow validation)\n\nUses the same rules as the editor pre-run validation.\n\nExamples:\n  {program} validate flow.rpa.json\n  {program} validate flow.rpa.json --json\n\nExit codes: 0 valid (warnings allowed); 1 validation problems; 2 argument or flow-file error.\n"),
        "new" | "新建" | "新建流程" => format!("new <flow-file> [options] — Create a new flow file (GUI: New flow)\n\nOptions:\n  --name <name>          Flow name (defaults to the file stem)\n  --force                Overwrite an existing file\n  --json                 Print the result as JSON\n\nExample:\n  {program} new demo.rpa.json --name Demo\n\nExit codes: 0 success; 1 file exists/write failed; 2 argument error.\n"),
        "info" | "查看流程" | "show-flow" | "流程信息" => format!("info <flow-file> [--json] — Show flow structure and steps\n\nOutput: name/file/id/description, node/edge/variable/element counts, and a step list.\n\nExamples:\n  {program} info flow.rpa.json\n  {program} info flow.rpa.json --json\n\nExit codes: 0 success; 2 argument or flow-file error.\n"),
        "export-flow" | "导出流程" | "save-flow" => format!("export-flow <input-flow> [options] — Save/export a .rpa.json flow (GUI: Save / Export flow file)\n\nOptions:\n  --out <file>           Output path (default: <flow-name>.rpa.json in the current directory)\n  --name <name>          Rename the flow while exporting\n  --json                 Print the result as JSON\n\nAccepts .rpa.json and robot.json; output is normalized to WorkflowData.\n\nExample:\n  {program} export-flow robot.json --out my-flow.rpa.json --name My Flow\n\nExit codes: 0 success; 1 write failed; 2 argument or flow-file error.\n"),
        "export-exe" | "export-robot" | "导出exe" | "导出" => format!("export-exe <flow-file> [options] — Export a portable runnable EXE folder (GUI: Export as runnable EXE)\n\nOptions:\n  --name <name>          Robot name (defaults to the flow name)\n  --out <dir>            Parent directory (default: current directory; creates <name>/ inside)\n  --json                 Print the result as JSON\n\nExample:\n  {program} export-exe flow.rpa.json --name MyRobot --out D:\\Robots\n\nExit codes: 0 success; 1 export failed (requires a release build); 2 argument or flow-file error.\n"),
        "schedule" | "定时" | "定时任务" | "scheduler" => format!("schedule <subcommand> ... — Scheduled tasks (GUI: Scheduled tasks)\n\nSubcommands:\n  list / status                     Show tasks and scheduler status\n  create [options]                  Create a task (requires at least --name and --workflow)\n  update <task-id> [options]        Update a task\n  delete <task-id>                  Delete a task and its run logs\n  enable / disable <task-id>        Toggle a task\n  run <task-id>                     Run a task now (retries, auto-disable, log archive)\n  logs <task-id>                    List run logs\n  read-log <task-id> <log-file>     Read one run log\n  clear-logs <task-id>              Clear run logs\n  reveal-logs <task-id>             Open the log directory\n\nCreate/update options:\n  --name <name>            Task name\n  --workflow <file>        Flow file (.rpa.json)\n  --type <type>            daily / weekly / interval / once / cron (default: daily)\n  --time <HH:MM>           daily/weekly trigger time\n  --weekday <0-7|Mon..Sun> weekly trigger weekday\n  --minutes <n>            interval minutes\n  --cron <expr>            5-field cron expression\n  --fire-at <ISO time>     one-shot trigger time (ISO 8601, e.g. 2027-01-01T09:00 or 2027-01-01 09:00)\n  --retry-times <n>        Retry count on failure\n  --retry-interval <sec>   Retry interval in seconds\n  --disable-after <n>      Auto-disable after N consecutive failures\n  --disable / --enable     Initial enabled state\n  --json                   Print the result as JSON\n\nSubcommand aliases: create/add, update/edit, remove/delete/rm, enable/disable, run/run-now.\n\nExamples:\n  {program} schedule list\n  {program} schedule create --name Morning --workflow flow.rpa.json --type daily --time 09:00\n  {program} schedule run <task-id>\n\nExit codes: 0 success; 1 run/operation failed; 2 argument error; 3 completed with failed steps (partial).\n\nNote: each CLI process loads its own copy of schedules.json. Avoid editing or running the same task from the CLI while the editor is open; the editor may overwrite CLI changes on its next save. Run 'schedule list' to refresh.\n"),
        "python" | "python环境" | "py环境" | "py" => format!("python <subcommand> ... — Python environment (GUI: Python environment)\n\nSubcommands:\n  detect [options]              Detect the interpreter (version/path)\n  packages [options]            List installed packages\n  install [packages...] [options]\n  uninstall <packages...> [options]\n  modules-dir [--open]          Custom modules directory (--open opens it)\n  open-modules-dir              Open the modules directory\n\nOptions:\n  --interpreter <auto|py|python|path>  Interpreter (a path is treated as custom)\n  --interpreter-path <python.exe>      Custom interpreter path\n  --refresh                             Re-detect\n  --mirror <tsinghua|aliyun|tencent|ustc|official|custom|URL>\n  --requirements <requirements.txt>    Install from a requirements file (relative paths resolve from the caller cwd)\n  --upgrade / --user                    pip --upgrade / --user\n  --timeout <seconds>                   pip timeout\n\nUnknown --mirror names are rejected (no silent fallback).\n\nExamples:\n  {program} python detect\n  {program} python packages\n  {program} python install requests pandas --mirror tsinghua\n\nExit codes: 0 success; 1 operation failed; 2 argument error.\n"),
        "ai" | "ai助手" => format!("ai <subcommand> ... — AI assistant (GUI: AI assistant)\n\nSubcommands:\n  config                       Show the current AI config (API key masked)\n  set [options]                Save config (--base-url/--model/--api-key/--temperature/--timeout)\n  models [options]             List models (--base-url/--api-key)\n  test                         Test the current connection\n  chat <prompt> [options]      Chat (--history <json> --current <flow> --system --temperature --max-tokens --timeout)\n  generate <instruction> [options]\n                               Generate a flow (--out <file> --current <flow> --no-inspect --force)\n  repair <flow-file> <problem> [--out <file>] [--no-inspect] [--force]\n                               Ask AI to repair failed steps in a flow\n\n--out refuses to overwrite an existing file unless --force is passed.\n\nExamples:\n  {program} ai config\n  {program} ai generate \"Open Baidu and search weather\" --out weather.rpa.json\n  {program} ai repair flow.rpa.json \"step 2 click timed out\" --out fixed.rpa.json\n\nExit codes: 0 success; 1 call/generation failed; 2 argument error.\n"),
        "browser" | "浏览器" => format!("browser <subcommand> ... — Browser management (GUI: Browser & picker)\n\nSubcommands:\n  diagnose / status             Check system browsers and login profiles\n  start <edge|chrome|internal>  Start external Edge/Chrome or the built-in Chromium\n  pick                          Start the picker browser (Edge, then Chrome, then internal)\n  --json                        Print the result as JSON\n\nExamples:\n  {program} browser diagnose\n  {program} browser start edge\n  {program} browser pick\n\nExit codes: 0 success; 1 start/diagnose failed; 2 argument error.\n"),
        "record" | "录制" => format!("record <output-flow-file> [options] — Record desktop actions into a flow (GUI: Record)\n\nOptions:\n  --duration <seconds>            Stop automatically after N seconds\n  --no-mouse / --no-keyboard / --no-scroll   Disable corresponding event capture\n  --force                         Overwrite an existing output file\n  --json                          Print the result as JSON\n\nWithout --duration, press Enter in the terminal to stop. The result is written as a .rpa.json flow.\nExisting target files require --force.\n\nExample:\n  {program} record recorded.rpa.json --duration 5\n\nExit codes: 0 success; 1 no convertible actions/backend failure; 2 argument error.\n"),
        "catalog" | "组件" | "组件库" => format!("catalog <subcommand> ... — Component catalog (GUI: Component library)\n\nSubcommands:\n  list [--category <category>] [--search <text>]   List components (filter by category/keyword)\n  show <activity-type>                              Show parameters, defaults and outputs\n  --json                                            Print the result as JSON\n\nExamples:\n  {program} catalog list --category browser\n  {program} catalog show browser.open\n\nExit codes: 0 success; 2 argument error/component not found.\n"),
        "vars" | "变量" | "变量管理" => format!("vars <subcommand> ... — Flow variable management (GUI: Variables panel)\n\nSubcommands:\n  list <flow-file>\n  add <flow-file> --name <name> [--type <type>] [--default-value <value>] [--description <text>]\n      (upsert: omitted --type/--default-value/--description keep the existing variable's values)\n  set <flow-file> <name> [--type <type>] [--default-value <value>] [--description <text>]\n  rename <flow-file> <old-name> <new-name>   (rewrites {{{{old-name}}}} references in node configs)\n  delete <flow-file> <name>\n  --json                  Print the result as JSON\n\nVariable types: string / number / boolean / object / array / page / element\n\nExamples:\n  {program} vars list flow.rpa.json\n  {program} vars add flow.rpa.json --name city --type string --default-value Beijing\n\nExit codes: 0 success; 2 argument/variable-not-found/type error.\n"),
        "nodes" | "节点" | "节点管理" => format!("nodes <subcommand> ... — Flow node management (GUI: list/canvas node editing)\n\nSubcommands:\n  list <flow-file>                          List nodes (id, label, type, disabled)\n  tree <flow-file>                          Show the nested step tree like the GUI list mode\n                                            (blocks: if true/if false, loop body, try/catch...)\n  edges <flow-file>                        List edges (id, source, target, handle)\n  connect <flow-file> --from <node> --to <node> [--handle <handle>]\n      Validates the source node's outlets (condition: true/false/done; loops: loop/done;\n      flow.end has none; plain nodes: default) and allows only one edge per outlet.\n  disconnect <flow-file> --edge <edge-id> | --from <node> --to <node> [--handle <handle>]\n  add <flow-file> --type <activity-type> [--label <label>] [--config <json>] [--after <node>]\n      [--parent <container> [--handle <branch>] [--index <n>]]\n      (requires a start node for root insertion)\n  remove <flow-file> <node-id-or-label>\n  set-config <flow-file> <node> --config <json>\n  rename <flow-file> <node> <new-label>\n  disable / enable <flow-file> <node>         Persist disabled state (the start node cannot be disabled)\n  layout <flow-file> [--base-x n] [--base-y n]\n                                            Auto-layout node positions from the flow structure\n  --json                                    Print the result as JSON\n\nNotes: insertion uses the same list model as the editor; branches/loops are preserved.\nEvery editing subcommand is recorded in the undo history (see: undo / history).\n\nExamples:\n  {program} nodes list flow.rpa.json\n  {program} nodes tree flow.rpa.json\n  {program} nodes add flow.rpa.json --type data.setVariable --label SetCity \n  {program} nodes disable flow.rpa.json SetCity\n  {program} nodes connect flow.rpa.json --from n1 --to n2 --handle default\n  {program} nodes disconnect flow.rpa.json --from n1 --to n2\n  {program} nodes layout flow.rpa.json\n\nExit codes: 0 success; 2 argument/node-not-found/activity-not-found error.\n"),
        "elements" | "元素" | "元素库" => format!("elements <subcommand> ... — Element library management (GUI: Element library)\n\nSubcommands:\n  list <flow-file>                       List elements (including reference counts)\n  add <flow-file> --name <name> --selector <selector> [--type css|xpath|text] [--description <text>]\n  set <flow-file> <id-or-name> [--selector <selector>] [--type <type>] [--name <name>] [--description <text>]\n  selector <flow-file> <id-or-name>       Print the selector (equivalent to GUI Copy selector)\n  rename <flow-file> <id-or-name> <new-name>\n  delete <flow-file> <id-or-name>         Delete and clear node references\n  --json                                 Print the result as JSON\n\nNote: visual picking/re-picking requires the GUI. The CLI can add or update selectors manually.\n\nExamples:\n  {program} elements list flow.rpa.json\n  {program} elements set flow.rpa.json \"Login button\" --selector \"#login\"\n\nExit codes: 0 success; 2 argument/element-not-found/type error.\n"),
        "history" | "undo" | "redo" | "撤销" | "重做" | "历史" | "历史记录" => format!("undo <flow-file> [--force]       Restore the state before the last CLI edit (GUI: Undo)\nredo <flow-file> [--force]       Re-apply an undone edit (GUI: Redo)\nhistory <flow-file>              List the undo history (* marks the state on disk)\nhistory clear <flow-file>        Drop the history\n--json                           Print the result as JSON\n\nEvery editing command (nodes / vars / elements) records the previous and new state in\nthe history sidecar next to the flow file: replace the flow's trailing .json with .history.json\n(e.g. demo.rpa.json -> demo.rpa.history.json; max 50 entries, like the GUI undo stack).\nUndo/redo refuse when the flow was saved by something else after the last entry;\nuse --force to discard those outside changes.\n\nExamples:\n  {program} history flow.rpa.json\n  {program} undo flow.rpa.json\n  {program} redo flow.rpa.json\n  {program} history clear flow.rpa.json\n\nExit codes: 0 success; 1 nothing to undo/redo or outside changes (use --force); 2 argument/flow-file error.\n"),
        "voice" | "语音助手" | "语音" => format!("voice [options] — Open the bundled voice assistant (GUI: Voice assistant)\n\nOptions:\n  --json                  Print the result as JSON (includes pid/path)\n\nRequires voice-assistant\\DictaScript 语音助手.exe in the install directory (Windows).\n\nExit codes: 0 launch requested; 1 not found/launch failed; 2 argument error.\n"),
        _ => format!("Unknown command: {topic}\n\nRun '{program} help' for the full command list, or '{program} help <command>' for details.\n"),
    };
    text.replace("{program}", program)
}

pub fn help_text(program: &str, version: &str) -> String {
    format!(
        r#"DictaScript {version} — local-first Windows automation (RPA) platform

Usage:
  DictaScript.exe                       Open the GUI (no arguments)
  {program} run <flow-file> [options]   Run a flow
  {program} validate <flow-file> [--json]
                                        Validate a flow without executing it
  {program} new <flow-file> [options]   Create a new flow file
  {program} info <flow-file> [--json]   Show flow structure and steps
  {program} export-flow <flow-file> [options]
                                        Save/export a .rpa.json flow
  {program} export-exe <flow-file> [options]
                                        Export a portable runnable EXE folder
  {program} schedule <subcommand> ...   Scheduled tasks (list/create/update/delete/run/logs)
  {program} python <subcommand> ...     Python environment (detect/packages/install/uninstall)
  {program} ai <subcommand> ...         AI assistant (config/chat/generate/repair)
  {program} browser <subcommand> ...    Browser management (diagnose/start/pick)
  {program} record <output-flow-file> [options]
                                        Record desktop actions into a flow
  {program} catalog <subcommand> ...    Component catalog (list/show)
  {program} vars <subcommand> ...       Flow variables (list/add/set/rename/delete)
  {program} elements <subcommand> ...   Element library (list/add/set/selector/rename/delete)
  {program} nodes <subcommand> ...      Flow nodes (list/tree/edges/connect/disconnect/add/remove/set-config/rename/disable/enable/layout)
  {program} undo <flow-file>            Restore the state before the last CLI edit (GUI: Undo)
  {program} redo <flow-file>            Re-apply an undone edit (GUI: Redo)
  {program} history <flow-file>         List / clear the undo history (--json)
  {program} voice                       Open the bundled voice assistant
  {program} version | --version         Show version
  {program} help | --help               Show this help

Run options:
  --var <name>=<value>      Set a flow variable initial value (typed; repeatable)
  --from-node <node>        Start from this node (id or label)
  --only-node <node>        Run only this node
  --disable <list>          Disable nodes for this run (comma-separated ids or labels)
  --breakpoint <list>       Break on these nodes; requires --interactive
  --step                    Step mode; requires --interactive
                            Prompt: Enter=next, c=continue automatically, q=stop
  --json                    Print one result JSON line on stdout; logs/prompts go to stderr
  --cwd <dir>               Working directory (also applies to the Python backend)
  --log-file <file>         Append run logs to this file
  --timeout <seconds>       Force-stop after N seconds (exit code 1)
  --yes                     Auto-confirm confirm dialogs
  --interactive             Enable terminal prompts for input/confirm/select/form/file-path dialogs

Command details:
  {program} <command> --help     Show help for one command
  {program} help <command>       Same as above

Exit codes:
  0    Success
  1    Flow failure/timeout, validation problems, or operation failure
  2    Argument or flow-file error
  3    Flow completed but one or more steps failed (partial; robot mode uses 2 for this)
  130  Stopped by the user (q at a step/breakpoint prompt or Ctrl+C)

Examples:
  {program} run flow.rpa.json --var city=Beijing --json
  {program} run flow.rpa.json --from-node n2 --interactive
  {program} run flow.rpa.json --step --interactive
  {program} validate flow.rpa.json --json
  {program} export-exe flow.rpa.json --name MyRobot --out D:\Robots
  {program} schedule list --json
  {program} ai generate "Open Baidu and search weather" --out weather.rpa.json

Notes:
  - {program} with no arguments prints this help. Use DictaScript.exe (no arguments) to open the GUI.
  - The terminal launcher (dicta.exe) is built for Windows only; the installer does not add it to PATH,
    so run it from the install directory (or add that directory to PATH yourself).
  - The terminal launcher waits for completion and returns the real exit code.
  - Legacy flags --run-robot <file> and --robot <file> remain supported.
  - Scheduled tasks: CLI and an open editor each keep an in-memory copy of schedules.json; avoid editing
    or running the same task from both at once (the editor may overwrite CLI changes on its next save).
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| x.to_string()).collect()
    }

    fn run_args(items: &[&str]) -> RunArgs {
        match parse(&s(items)) {
            Parsed::Command(Command::Run(r)) => r,
            other => panic!("expected Run, got {other:?}"),
        }
    }

    fn validate_args(items: &[&str]) -> ValidateArgs {
        match parse(&s(items)) {
            Parsed::Command(Command::Validate(v)) => v,
            other => panic!("expected Validate, got {other:?}"),
        }
    }

    fn export_args(items: &[&str]) -> ExportRobotArgs {
        match parse(&s(items)) {
            Parsed::Command(Command::ExportRobot(e)) => e,
            other => panic!("expected ExportRobot, got {other:?}"),
        }
    }

    #[test]
    fn empty_args_is_editor() {
        assert_eq!(parse(&[]), Parsed::Editor);
        assert!(!is_cli_invocation(None));
    }

    #[test]
    fn help_and_version() {
        assert_eq!(parse(&s(&["--help"])), Parsed::Help);
        assert_eq!(parse(&s(&["-h"])), Parsed::Help);
        assert_eq!(parse(&s(&["help"])), Parsed::Help);
        assert_eq!(parse(&s(&["--version"])), Parsed::Version);
        assert_eq!(parse(&s(&["-V"])), Parsed::Version);
        assert_eq!(parse(&s(&["version"])), Parsed::Version);
        assert_eq!(parse(&s(&["run", "a.json", "--help"])), Parsed::CommandHelp("run".to_string()));
        assert_eq!(parse(&s(&["validate", "a.json", "--help"])), Parsed::CommandHelp("validate".to_string()));
        assert_eq!(parse(&s(&["export-robot", "-h"])), Parsed::CommandHelp("export-robot".to_string()));
        assert_eq!(parse(&s(&["帮助", "运行"])), Parsed::CommandHelp("运行".to_string()));
        assert_eq!(parse(&s(&["help", "schedule"])), Parsed::CommandHelp("schedule".to_string()));
    }

    #[test]
    fn robot_flags_stay_robot() {
        assert_eq!(parse(&s(&["--run-robot", "r.json"])), Parsed::Robot);
        assert_eq!(parse(&s(&["--robot"])), Parsed::Robot);
    }

    #[test]
    fn run_minimal() {
        let r = run_args(&["run", "flow.rpa.json"]);
        assert_eq!(r.flow, "flow.rpa.json");
        assert!(r.vars.is_empty() && !r.json && r.cwd.is_none() && r.log_file.is_none() && r.timeout_sec.is_none());
        assert!(!r.assume_yes && !r.interactive);
    }

    #[test]
    fn run_full_options() {
        let r = run_args(&[
            "run", "flow.json", "--var", "city=北京", "--var=expr=a=b", "--json", "--cwd", "work",
            "--log-file=out.log", "--timeout", "12.5", "--yes", "--interactive",
        ]);
        assert_eq!(r.flow, "flow.json");
        assert_eq!(r.vars, vec![
            ("city".to_string(), "北京".to_string()),
            ("expr".to_string(), "a=b".to_string()),
        ]);
        assert!(r.json);
        assert_eq!(r.cwd.as_deref(), Some("work"));
        assert_eq!(r.log_file.as_deref(), Some("out.log"));
        assert_eq!(r.timeout_sec, Some(12.5));
        assert!(r.assume_yes);
        assert!(r.interactive);
    }

    #[test]
    fn run_options_any_order_and_empty_value() {
        let r = run_args(&["run", "--json", "--var", "empty=", "--log-file", "x.log", "a.json"]);
        assert_eq!(r.flow, "a.json");
        assert_eq!(r.vars, vec![("empty".to_string(), String::new())]);
    }

    #[test]
    fn run_double_dash_allows_dash_path() {
        let r = run_args(&["run", "--json", "--", "-weird.json"]);
        assert_eq!(r.flow, "-weird.json");
        assert!(r.json);
    }

    #[test]
    fn run_usage_errors() {
        for args in [
            vec!["run"],
            vec!["run", "a.json", "b.json"],
            vec!["run", "a.json", "--var", "novalue"],
            vec!["run", "a.json", "--var", "=x"],
            vec!["run", "a.json", "--timeout", "0"],
            vec!["run", "a.json", "--timeout", "-3"],
            vec!["run", "a.json", "--timeout", "abc"],
            vec!["run", "a.json", "--timeout", "1e300"],
            vec!["run", "a.json", "--cwd"],
            vec!["run", "a.json", "--cwd", " "],
            vec!["run", "a.json", "--bogus"],
            vec!["run", "a.json", "--json=1"],
            vec!["run", "a.json", "--yes=1"],
            vec!["run", "a.json", "--interactive=1"],
            vec!["--bogus"],
        ] {
            assert!(
                matches!(parse(&s(&args)), Parsed::Usage(_)),
                "expected usage error for {args:?}, got {:?}",
                parse(&s(&args))
            );
        }
    }

    #[test]
    fn unknown_positional_keeps_editor_behavior() {
        assert_eq!(parse(&s(&["some-dragged-file.rpa.json"])), Parsed::Editor);
        assert_eq!(parse(&s(&["rnu"])), Parsed::Editor);
        assert!(matches!(parse(&s(&["--bogus"])), Parsed::Usage(_)));
    }

    #[test]
    fn validate_args_parse() {
        let v = validate_args(&["validate", "flow.json"]);
        assert_eq!(v.flow, "flow.json");
        assert!(!v.json);
        let v = validate_args(&["validate", "--json", "flow.json"]);
        assert!(v.json);
        for args in [
            vec!["validate"],
            vec!["validate", "a.json", "b.json"],
            vec!["validate", "a.json", "--json=1"],
            vec!["validate", "a.json", "--var", "x=1"],
            vec!["validate", "a.json", "--bogus"],
        ] {
            assert!(matches!(parse(&s(&args)), Parsed::Usage(_)), "expected usage error for {args:?}");
        }
    }

    #[test]
    fn export_robot_args_parse() {
        let e = export_args(&["export-robot", "flow.json"]);
        assert_eq!(e.flow, "flow.json");
        assert!(e.name.is_none() && e.out.is_none() && !e.json);
        let e = export_args(&[
            "export-robot", "flow.json", "--name", "我的机器人", "--out=D:\\Robots", "--json",
        ]);
        assert_eq!(e.flow, "flow.json");
        assert_eq!(e.name.as_deref(), Some("我的机器人"));
        assert_eq!(e.out.as_deref(), Some("D:\\Robots"));
        assert!(e.json);
        let e = export_args(&["export-robot", "--name=短名", "flow.json"]);
        assert_eq!(e.name.as_deref(), Some("短名"));
        for args in [
            vec!["export-robot"],
            vec!["export-robot", "a.json", "b.json"],
            vec!["export-robot", "a.json", "--name"],
            vec!["export-robot", "a.json", "--name", " "],
            vec!["export-robot", "a.json", "--out"],
            vec!["export-robot", "a.json", "--bogus"],
            vec!["export-robot", "a.json", "--json=1"],
        ] {
            assert!(matches!(parse(&s(&args)), Parsed::Usage(_)), "expected usage error for {args:?}");
        }
    }

    #[test]
    fn chinese_commands_and_options_are_primary_aliases() {
        // 中文命令 = GUI 叫法；英文别名同样可用
        let r = run_args(&[
            "运行", "flow.json", "--变量", "city=北京", "--输出结果", "json", "--日志", "out.log",
            "--工作目录", "work", "--超时", "12.5", "--自动确认", "--交互",
        ]);
        assert_eq!(r.flow, "flow.json");
        assert_eq!(r.vars, vec![("city".to_string(), "北京".to_string())]);
        assert!(r.json && r.assume_yes && r.interactive);
        assert_eq!(r.log_file.as_deref(), Some("out.log"));
        assert_eq!(r.cwd.as_deref(), Some("work"));
        assert_eq!(r.timeout_sec, Some(12.5));
        assert_eq!(run_args(&["run", "a.json"]).flow, "a.json");

        let v = validate_args(&["校验", "flow.json", "--输出结果=json"]);
        assert_eq!(v.flow, "flow.json");
        assert!(v.json);
        assert!(validate_args(&["流程校验", "a.json"]).flow.eq("a.json"));
        assert!(validate_args(&["validate", "a.json"]).flow.eq("a.json"));

        let e = export_args(&["导出exe", "flow.json", "--名称", "我的机器人", "--目录", "out", "--输出结果", "json"]);
        assert_eq!(e.flow, "flow.json");
        assert_eq!(e.name.as_deref(), Some("我的机器人"));
        assert_eq!(e.out.as_deref(), Some("out"));
        assert!(e.json);
        assert_eq!(export_args(&["export-exe", "a.json"]).flow, "a.json");
        assert_eq!(export_args(&["export-robot", "a.json"]).flow, "a.json");
        assert_eq!(export_args(&["导出", "a.json"]).flow, "a.json");

        assert_eq!(parse(&s(&["帮助"])), Parsed::Help);
        assert_eq!(parse(&s(&["版本"])), Parsed::Version);
        assert_eq!(parse(&s(&["运行", "a.json", "--帮助"])), Parsed::CommandHelp("运行".to_string()));
    }

    #[test]
    fn chinese_option_usage_errors() {
        for args in [
            vec!["运行", "a.json", "--输出结果"],
            vec!["运行", "a.json", "--输出结果", "xml"],
            vec!["运行", "a.json", "--输出结果", "json=1"],
            vec!["校验", "a.json", "--输出结果"],
            vec!["校验", "a.json", "--输出结果", "text"],
            vec!["校验", "a.json", "--自动确认"],
            vec!["导出exe", "a.json", "--名称"],
            vec!["导出exe", "a.json", "--目录", " "],
            vec!["导出exe", "a.json", "--输出结果", "xml"],
            vec!["运行", "a.json", "--自动确认=1"],
            vec!["运行", "a.json", "--交互=x"],
        ] {
            assert!(
                matches!(parse(&s(&args)), Parsed::Usage(_)),
                "expected usage error for {args:?}, got {:?}",
                parse(&s(&args))
            );
        }
    }

    #[test]
    fn new_show_export_voice_parse() {
        let Parsed::Command(Command::NewFlow(n)) = parse(&s(&["新建", "a.rpa.json", "--名称", "甲", "--覆盖", "--输出结果", "json"])) else {
            panic!("expected NewFlow");
        };
        assert_eq!(n.file, "a.rpa.json");
        assert_eq!(n.name.as_deref(), Some("甲"));
        assert!(n.force && n.json);

        assert!(matches!(parse(&s(&["查看流程", "a.rpa.json", "--output"])), Parsed::Usage(_)));

        let Parsed::Command(Command::ShowFlow(v)) = parse(&s(&["查看流程", "--json", "a.rpa.json"])) else {
            panic!("expected ShowFlow");
        };
        assert!(v.json && v.flow == "a.rpa.json");

        let Parsed::Command(Command::ExportFlow(e)) = parse(&s(&["导出流程", "a.json", "--输出", "b.rpa.json", "--名称", "乙", "--输出结果", "json"])) else {
            panic!("expected ExportFlow");
        };
        assert_eq!(e.flow, "a.json");
        assert_eq!(e.out.as_deref(), Some("b.rpa.json"));
        assert_eq!(e.name.as_deref(), Some("乙"));
        assert!(e.json);

        let Parsed::Command(Command::Voice(v)) = parse(&s(&["语音助手", "--json"])) else {
            panic!("expected Voice");
        };
        assert!(v.json);
    }

    #[test]
    fn group_commands_parse() {
        let Parsed::Command(Command::Group(g)) = parse(&s(&["定时", "列表", "--输出结果", "json"])) else { panic!("expected group") };
        assert_eq!(g.group, "schedule");
        assert_eq!(g.rest, vec!["列表".to_string()]);
        assert!(g.json);

        let Parsed::Command(Command::Group(g)) = parse(&s(&["python", "安装", "requests", "--镜像", "tsinghua"])) else { panic!("expected group") };
        assert_eq!(g.group, "python");
        assert_eq!(g.rest, vec!["安装", "requests", "--镜像", "tsinghua"]);
        assert!(!g.json);

        for (first, expected) in [
            ("ai", "ai"), ("AI助手", "ai"), ("浏览器", "browser"), ("录制", "record"), ("组件", "catalog"), ("schedule", "schedule"),
            ("变量", "vars"), ("vars", "vars"), ("元素", "elements"), ("元素库", "elements"), ("节点", "nodes"), ("nodes", "nodes"),
        ] {
            match parse(&s(&[first, "x"])) {
                Parsed::Command(Command::Group(g)) => assert_eq!(g.group, expected, "{first}"),
                other => panic!("expected group for {first}, got {other:?}"),
            }
        }
    }

    #[test]
    fn run_control_flags_parse() {
        let r = run_args(&[
            "运行", "a.json", "--从节点", "n2", "--仅节点", "N3", "--禁用节点", "n4，n5", "--断点", "n1,n2",
            "--单步", "--交互",
        ]);
        assert_eq!(r.from_node.as_deref(), Some("n2"));
        assert_eq!(r.only_node.as_deref(), Some("N3"));
        assert_eq!(r.disable_nodes, vec!["n4".to_string(), "n5".to_string()]);
        assert_eq!(r.breakpoints, vec!["n1".to_string(), "n2".to_string()]);
        assert!(r.step && r.interactive);
        assert!(matches!(parse(&s(&["运行", "a.json", "--单步=1"])), Parsed::Usage(_)));
        assert!(matches!(parse(&s(&["运行", "a.json", "--断点"])), Parsed::Usage(_)));
    }

    #[test]
    fn cli_invocation_detection() {
        for first in [
            "run", "运行", "validate", "校验", "流程校验", "export-robot", "export-exe", "导出exe", "导出",
            "新建", "new", "查看流程", "info", "导出流程", "export-flow", "语音助手", "voice",
            "定时", "schedule", "python", "ai", "浏览器", "browser", "录制", "record", "组件", "catalog",
            "变量", "vars", "元素", "元素库", "elements", "节点", "节点管理", "nodes",
            "undo", "redo", "history", "撤销", "重做",
            "--help", "帮助", "--version", "版本",
        ] {
            assert!(is_cli_invocation(Some(first)), "expected CLI invocation: {first}");
        }
        assert!(!is_cli_invocation(Some("--run-robot")));
        assert!(!is_cli_invocation(Some("robot.json")));
    }

    #[test]
    fn history_shortcuts_and_group() {
        let group = |items: &[&str]| match parse(&s(items)) {
            Parsed::Command(Command::Group(g)) => g,
            other => panic!("expected Group, got {other:?}"),
        };
        let undo = group(&["undo", "flow.json", "--force", "--json"]);
        assert_eq!((undo.group, undo.json), ("history", true));
        assert_eq!(undo.rest, s(&["undo", "flow.json", "--force"]));
        let redo = group(&["redo", "flow.json"]);
        assert_eq!(redo.rest, vec!["redo", "flow.json"]);
        assert_eq!(group(&["撤销", "a.json"]).rest, vec!["undo", "a.json"]);
        assert_eq!(group(&["重做", "a.json"]).rest, vec!["redo", "a.json"]);
        assert_eq!(group(&["history", "list", "a.json"]).rest, vec!["list", "a.json"]);
        assert_eq!(group(&["历史", "a.json"]).rest, vec!["a.json"]);
        assert_eq!(parse(&s(&["undo", "--help"])), Parsed::CommandHelp("undo".to_string()));
        assert_eq!(parse(&s(&["help", "history"])), Parsed::CommandHelp("history".to_string()));
    }

    #[test]
    fn command_help_pages() {
        let run = command_help("run", "dicta");
        assert!(run.contains("run <flow-file>") && run.contains("--from-node") && run.contains("--step"));
        let sched = command_help("schedule", "dicta");
        assert!(sched.contains("run <task-id>") && sched.contains("--retry-times"));
        let els = command_help("elements", "dicta");
        assert!(els.contains("set <flow-file>") && els.contains("selector"));
        let nodes = command_help("nodes", "dicta");
        assert!(nodes.contains("tree <flow-file>") && nodes.contains("connect <flow-file>"));
        let undo = command_help("undo", "dicta");
        assert!(undo.contains("redo <flow-file>") && undo.contains("history clear") && undo.contains("--force"));
        assert!(command_help("nope", "dicta").contains("Unknown command"));
    }

    #[test]
    fn help_text_mentions_all_commands_and_exit_codes() {
        let text = help_text("dicta", "0.9.0");
        assert!(text.contains("dicta run <flow-file>"));
        assert!(text.contains("dicta validate <flow-file>"));
        assert!(text.contains("dicta export-exe <flow-file>"));
        assert!(text.contains("dicta undo <flow-file>") && text.contains("dicta redo <flow-file>") && text.contains("dicta history <flow-file>"));
        assert!(text.contains("nodes <subcommand> ...      Flow nodes (list/tree/edges"));
        assert!(text.contains("--var") && text.contains("--json") && text.contains("--log-file"));
        assert!(text.contains("--yes") && text.contains("--interactive"));
        assert!(text.contains("run") && text.contains("validate") && text.contains("export-exe"));
        assert!(text.contains("0    Success") && text.contains("130  Stopped by the user") && text.contains("2    Argument or flow-file error"));
        assert!(text.contains("3    Flow completed but one or more steps failed"));
        assert!(command_help("run", "dicta").contains("130 stopped by the user"));
        assert!(command_help("run", "dicta").contains("3 completed with failed steps"));
        assert!(command_help("voice", "dicta").contains("DictaScript 语音助手.exe"));
        assert!(text.contains("--run-robot"));
    }
}
