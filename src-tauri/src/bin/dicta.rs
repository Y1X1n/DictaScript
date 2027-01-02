//! DictaScript 终端 CLI 启动器：`dicta.exe <命令> ...`（如 `dicta 运行 <流程文件>`；英文别名 run 也可）
//!
//! 主程序 `DictaScript.exe` 是 GUI 子系统程序：直接从 PowerShell / cmd 调用时提示符可能先返回、
//! 退出码也拿不到。本程序是真正的控制台子系统程序：隐藏拉起主程序、转发标准输出/标准错误、
//! 等待流程结束并原样返回退出码；Ctrl+C 时会终止主程序。

use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use serde_json::json;

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};

    static CHILD_HANDLE: AtomicUsize = AtomicUsize::new(0);
    static JOB_HANDLE: AtomicUsize = AtomicUsize::new(0);
    static OLD_OUTPUT_CP: AtomicU32 = AtomicU32::new(0);
    static OLD_INPUT_CP: AtomicU32 = AtomicU32::new(0);
    static CTRL_REQUESTED: AtomicBool = AtomicBool::new(false);

    const CTRL_C_EVENT: u32 = 0;
    const CTRL_BREAK_EVENT: u32 = 1;
    const CTRL_CLOSE_EVENT: u32 = 2;
    const CTRL_LOGOFF_EVENT: u32 = 5;
    const CTRL_SHUTDOWN_EVENT: u32 = 6;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_SET_QUOTA: u32 = 0x0100;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn TerminateProcess(handle: *mut c_void, exit_code: u32) -> i32;
        fn TerminateJobObject(job: *mut c_void, exit_code: u32) -> i32;
        fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetConsoleOutputCP() -> u32;
        fn SetConsoleOutputCP(code_page: u32) -> i32;
        fn GetConsoleCP() -> u32;
        fn SetConsoleCP(code_page: u32) -> i32;
    }

    /// 终止子进程及 Job Object 里的全部后代（Python 后端 / WebView2 等）
    pub fn terminate_child(exit_code: u32) {
        let job = JOB_HANDLE.load(Ordering::SeqCst);
        if job != 0 {
            unsafe {
                TerminateJobObject(job as *mut c_void, exit_code);
            }
        }
        let raw = CHILD_HANDLE.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                TerminateProcess(raw as *mut c_void, exit_code);
            }
        }
    }

    unsafe extern "system" fn on_ctrl(event: u32) -> i32 {
        if matches!(
            event,
            CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT | CTRL_LOGOFF_EVENT | CTRL_SHUTDOWN_EVENT
        ) {
            CTRL_REQUESTED.store(true, Ordering::SeqCst);
            terminate_child(130);
            restore_console();
        }
        // TRUE：阻止默认处理器直接终止包装器（0xC000013A）；让主线程走完 wait / 输出线程回收 / 清理并按 130 退出
        1
    }

    pub fn install_ctrl_handler() {
        unsafe {
            SetConsoleCtrlHandler(Some(on_ctrl), 1);
        }
    }

    pub fn set_child_pid(pid: u32) {
        // 用 Job Object 把主进程及其后代进程归到一组，Ctrl+C 时整棵进程树一起清理
        let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
        if !job.is_null() {
            JOB_HANDLE.store(job as usize, Ordering::SeqCst);
        }
        // 持有真实进程句柄，避免子进程退出后 PID 被复用导致误杀其他进程
        let h = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, 0, pid) };
        if !h.is_null() {
            CHILD_HANDLE.store(h as usize, Ordering::SeqCst);
            if !job.is_null() {
                unsafe {
                    AssignProcessToJobObject(job, h);
                }
            }
        }
    }

    pub fn clear_child_pid() {
        let raw = CHILD_HANDLE.swap(0, Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                CloseHandle(raw as *mut c_void);
            }
        }
        let job = JOB_HANDLE.swap(0, Ordering::SeqCst);
        if job != 0 {
            unsafe {
                CloseHandle(job as *mut c_void);
            }
        }
    }

    pub fn ctrl_requested() -> bool {
        CTRL_REQUESTED.load(Ordering::SeqCst)
    }

    /// 临时把控制台输入/输出代码页切到 UTF-8，原代码页存入静态变量供正常退出/Ctrl+C 恢复。
    pub fn use_utf8_console() {
        unsafe {
            let old_out = GetConsoleOutputCP();
            if old_out != 0 && old_out != 65001 {
                SetConsoleOutputCP(65001);
                OLD_OUTPUT_CP.store(old_out, Ordering::SeqCst);
            }
            let old_in = GetConsoleCP();
            if old_in != 0 && old_in != 65001 {
                SetConsoleCP(65001);
                OLD_INPUT_CP.store(old_in, Ordering::SeqCst);
            }
        }
    }

    pub fn restore_console() {
        let old_out = OLD_OUTPUT_CP.swap(0, Ordering::SeqCst);
        if old_out != 0 {
            unsafe {
                SetConsoleOutputCP(old_out);
            }
        }
        let old_in = OLD_INPUT_CP.swap(0, Ordering::SeqCst);
        if old_in != 0 {
            unsafe {
                SetConsoleCP(old_in);
            }
        }
    }
}

fn locate_app() -> Result<PathBuf, String> {
    let self_exe = std::env::current_exe().map_err(|e| format!("Failed to get the launcher path: {e}"))?;
    let self_canon = std::fs::canonicalize(&self_exe).ok();
    if let Ok(explicit) = std::env::var("DICTASCRIPT_APP_EXE") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            if let (Some(a), Some(b)) = (&self_canon, std::fs::canonicalize(&p).ok()) {
                if a == &b {
                    return Err("DICTASCRIPT_APP_EXE points at the launcher itself; refusing to spawn recursively".to_string());
                }
            }
            return Ok(p);
        }
    }
    let dir = self_exe.parent().ok_or_else(|| "Failed to get the launcher directory".to_string())?;
    for name in [
        "DictaScript.exe",
        "DictaScript-debug.exe",
        "dictascript.exe",
        "dictascript-debug.exe",
        "DictaScript-debug",
        "DictaScript",
        "dictascript",
    ] {
        let cand = dir.join(name);
        if !cand.is_file() {
            continue;
        }
        if let (Some(a), Some(b)) = (&self_canon, std::fs::canonicalize(&cand).ok()) {
            if a == &b {
                continue;
            }
        }
        return Ok(cand);
    }
    Err(format!(
        "Main program DictaScript not found (it should be beside the launcher): {}",
        dir.display()
    ))
}

fn fail(msg: String, code: u8) -> ! {
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    let wants_json = args.iter().enumerate().any(|(i, a)| {
        a == "--json"
            || a.to_string_lossy().eq_ignore_ascii_case("--输出结果=json")
            || (a == "--输出结果"
                && args
                    .get(i + 1)
                    .map(|v| v.to_string_lossy().trim().eq_ignore_ascii_case("json"))
                    .unwrap_or(false))
    });
    if wants_json {
        println!("{}", json!({"ok": false, "error": msg, "result": null, "durationMs": 0}));
    } else {
        let _ = writeln!(std::io::stderr(), "Error: {msg}");
    }
    std::process::exit(code as i32);
}

fn main() -> ExitCode {
    let app = match locate_app() {
        Ok(p) => p,
        Err(msg) => fail(msg, 1),
    };

    #[cfg(windows)]
    {
        win::install_ctrl_handler();
    }
    #[cfg(windows)]
    win::use_utf8_console();

    let prog_name = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .unwrap_or_else(|| "dicta.exe".to_string());

    // 无参数时按 CLI 习惯显示帮助（GUI 仍用 DictaScript.exe 无参数启动）
    let mut forward: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if forward.is_empty() {
        forward.push("--help".into());
    }
    let mut child = match Command::new(&app)
        .args(forward)
        .env("DICTASCRIPT_PROG_NAME", prog_name)
        .stdin(Stdio::inherit())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            #[cfg(windows)]
            win::restore_console();
            fail(format!("Failed to launch {}: {e}", app.display()), 1);
        }
    };

    #[cfg(windows)]
    {
        win::set_child_pid(child.id());
        // 极短窗口内按过 Ctrl+C：子进程还没登记时已收到事件，这里补一次终止
        if win::ctrl_requested() {
            win::terminate_child(130);
        }
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let t_out = std::thread::spawn(move || {
        if let Some(s) = stdout {
            pump(s, false);
        }
    });
    let t_err = std::thread::spawn(move || {
        if let Some(s) = stderr {
            pump(s, true);
        }
    });

    let status = child.wait();
    #[cfg(windows)]
    let ctrl_requested = win::ctrl_requested();
    #[cfg(windows)]
    win::clear_child_pid();
    let _ = t_out.join();
    let _ = t_err.join();
    #[cfg(windows)]
    win::restore_console();

    #[cfg(windows)]
    if ctrl_requested {
        // 与 help / README 承诺一致：Ctrl+C 以 130 退出，且已完成子进程等待与清理
        return ExitCode::from(130);
    }

    match status {
        Ok(s) => {
            // Windows 异常终止码是负数 i32（如 0xC0000005）；clamp 会把它变成 0（成功）。
            // 只有真正的 0 才映射为 0，其余保持非零。
            let raw = s.code().unwrap_or(1) as u32;
            let code = if raw == 0 { 0u8 } else { (raw & 0xFF).max(1) as u8 };
            ExitCode::from(code)
        }
        Err(e) => {
            fail(format!("Failed waiting for {}: {e}", app.display()), 1);
        }
    }
}

fn pump<R: std::io::Read>(mut reader: R, is_err: bool) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let data = &buf[..n];
                if is_err {
                    let mut h = std::io::stderr().lock();
                    let _ = h.write_all(data);
                    let _ = h.flush();
                } else {
                    let mut h = std::io::stdout().lock();
                    let _ = h.write_all(data);
                    let _ = h.flush();
                }
            }
            Err(_) => break,
        }
    }
}
