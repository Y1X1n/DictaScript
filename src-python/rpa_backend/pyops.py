"""Python 组件支持：探测解释器 / 运行脚本或内联代码 / pip 安装卸载 / 自定义模块目录。

与既有桌面组件同语义、同返回字段（camelCase 顶层键），
前端 python-executor.ts 与 PythonEnvModal 通过桌面桥接调用 Python subprocess。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_OUT_LIMIT = 16 * 1024 * 1024
_TRUNC_NOTE = "\n[DictaScript] 输出超过 16MB，已截断（只保留前 16MB）"

_detect_cache: dict[str, dict] = {}


# ---------------- 通用纯函数 ----------------
def parse_python_version(output: str) -> str:
    m = re.search(r"Python\s+(\d+\.\d+(?:\.\d+)?)", str(output or ""), re.I)
    return m.group(1) if m else ""


def split_args(raw) -> list[str]:
    if isinstance(raw, list):
        return [str(x) for x in raw if str(x) != ""]
    text = str(raw or "").strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [x if isinstance(x, str) else json.dumps(x, ensure_ascii=False) for x in parsed]
        except Exception:
            pass
    out = []
    for m in re.finditer(r'"([^"]*)"|\'([^\']*)\'|(\S+)', text):
        v = m.group(1) or m.group(2) or m.group(3)
        if v:
            out.append(v)
    return out


def split_module_dirs(raw) -> list[str]:
    if isinstance(raw, list):
        items = [str(x) for x in raw]
    else:
        items = re.split(r"[\r\n;,]+", str(raw or ""))
    return [s.strip().strip('"') for s in items if s.strip()]


def build_pip_install_args(packages: list[str], requirements: str = "", upgrade: bool = False, user_site: bool = False, mirror_url: str = "") -> list[str]:
    args = ["-m", "pip", "install", "--disable-pip-version-check", "--no-input"]
    if upgrade:
        args.append("--upgrade")
    if user_site:
        args.append("--user")
    mirror = str(mirror_url or "").strip()
    if mirror:
        args += ["-i", mirror]
    req = str(requirements or "").strip()
    if req:
        args += ["-r", req]
    for pkg in packages or []:
        name = str(pkg).strip()
        if name:
            args.append(name)
    return args


def build_pip_uninstall_args(packages: list[str], requirements: str = "") -> list[str]:
    args = ["-m", "pip", "uninstall", "-y", "--disable-pip-version-check"]
    req = str(requirements or "").strip()
    if req:
        args += ["-r", req]
    for pkg in packages or []:
        name = str(pkg).strip()
        if name:
            args.append(name)
    return args


def parse_pip_installed(output: str) -> tuple[list[str], int]:
    text = str(output or "")
    installed: list[str] = []
    m = re.search(r"Successfully installed ([^\r\n]+)", text, re.I)
    if m:
        for tok in m.group(1).split():
            t = tok.strip()
            if t and t not in installed:
                installed.append(t)
    satisfied = len(re.findall(r"Requirement already satisfied", text, re.I))
    return installed, satisfied


def parse_pip_list_output(output: str) -> list[dict]:
    text = str(output or "").strip()
    if not text:
        return []
    if text.startswith("[") or text.startswith("{"):
        try:
            parsed = json.loads(text)
            rows = parsed if isinstance(parsed, list) else parsed.get("packages", [])
            out = []
            for r in rows:
                if isinstance(r, dict):
                    name = str(r.get("name") or "").strip()
                    if name:
                        out.append({"name": name, "version": str(r.get("version") or "").strip()})
            return out
        except Exception:
            pass
    out = []
    for line in text.splitlines():
        m = re.match(r"^([^\s=]+)==(.+)$", line.strip())
        if m:
            out.append({"name": m.group(1), "version": m.group(2)})
    return out


def pip_succeeded(exit_code: int, output: str) -> bool:
    if exit_code != 0:
        return False
    return not re.search(r"ERROR: (Could not|Cannot|No matching distribution|Failed)", str(output or ""), re.I)


# ---------------- 模块目录 / 解释器探测 ----------------
def modules_dir() -> str:
    from .platform_utils import get_app_data_dir
    return os.path.join(get_app_data_dir(), "python-modules")


def ensure_modules_dir() -> str:
    d = modules_dir()
    try:
        os.makedirs(d, exist_ok=True)
    except Exception:
        pass
    return d


def _path_candidates(exe_name: str, path_value: str | None = None) -> list[str]:
    from .platform_utils import IS_WINDOWS
    path_value = os.environ.get("PATH", "") if path_value is None else path_value
    out: list[str] = []
    seen: set[str] = set()
    dirs = [d.strip().strip('"') for d in str(path_value).split(os.pathsep) if d.strip()]
    if IS_WINDOWS:
        sysroot = os.environ.get("SystemRoot", r"C:\Windows")
        dirs += [sysroot, os.path.join(sysroot, "System32")]
        exts = (".exe", ".EXE", "")
    else:
        exts = ("",)
    for d in dirs:
        if not d or "windowsapps" in d.lower():
            continue
        for ext in exts:
            full = os.path.join(d, exe_name + ext)
            key = full.lower()
            if key in seen:
                continue
            seen.add(key)
            if os.path.isfile(full):
                out.append(full)
    return out


def _known_python_installs() -> list[str]:
    from .platform_utils import IS_WINDOWS
    if not IS_WINDOWS:
        home = os.path.expanduser("~")
        extra_dirs = [
            os.path.join(home, ".local", "bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/Library/Frameworks/Python.framework/Versions/Current/bin",
            "/usr/bin",
        ]
        out: list[str] = []
        seen: set[str] = set()
        for d in extra_dirs:
            for name in ("python3.13", "python3.12", "python3.11", "python3"):
                exe = os.path.join(d, name)
                if exe not in seen and os.path.isfile(exe) and os.access(exe, os.X_OK):
                    seen.add(exe)
                    out.append(exe)
        return out
    roots: list[str] = []
    local = os.environ.get("LOCALAPPDATA", "")
    if local:
        roots.append(os.path.join(local, "Programs", "Python"))
    for pf in (os.environ.get("ProgramFiles", ""), os.environ.get("ProgramFiles(x86)", "")):
        if pf:
            roots.append(os.path.join(pf, "Python"))
    roots += ["C:\\", "D:\\"]
    found: list[tuple[tuple[int, int], str]] = []
    for root in roots:
        try:
            names = os.listdir(root)
        except Exception:
            continue
        for name in names:
            m = re.match(r"^Python(\d)(\d*)$", name, re.I)
            if not m:
                continue
            exe = os.path.join(root, name, "python.exe")
            if os.path.isfile(exe):
                found.append(((int(m.group(1)), int(m.group(2) or 0)), exe))
    found.sort(key=lambda x: x[0], reverse=True)
    return [x[1] for x in found]


def _candidates(mode: str) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()

    def add(exe: str, prefix: list[str], label: str) -> None:
        key = exe.lower()
        if key in seen or not exe:
            return
        seen.add(key)
        out.append({"exePath": exe, "prefixArgs": prefix, "label": label})

    if mode == "py":
        for exe in _path_candidates("py"):
            add(exe, ["-3"], "py -3")
    elif mode == "python":
        for exe in _path_candidates("python") + _path_candidates("python3") + _known_python_installs():
            add(exe, [], exe)
    else:
        for exe in _path_candidates("py"):
            add(exe, ["-3"], "py -3")
        for exe in _path_candidates("python") + _path_candidates("python3") + _known_python_installs():
            add(exe, [], exe)
        # 开发态（venv）兜底；Nuitka 运行时 sys.executable 是 runtime.exe，不会命中
        base = os.path.basename(sys.executable or "").lower()
        if base.startswith("python") and not getattr(sys, "frozen", False):
            add(sys.executable, [], sys.executable)
    return out


def _run_process(exe: str, args: list[str], cwd: str = "", env: dict | None = None, timeout_ms: int = 0, stdin: str | None = None) -> dict:
    started = time.time()
    resolved_env = env if env is not None else os.environ.copy()
    cwd_ok = cwd if cwd and os.path.isdir(cwd) else None
    stdin_data = None if stdin is None else str(stdin).encode("utf-8")
    try:
        proc = subprocess.Popen(
            [exe, *args],
            cwd=cwd_ok,
            env=resolved_env,
            stdin=subprocess.PIPE if stdin_data is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **({"creationflags": CREATE_NO_WINDOW} if sys.platform == "win32" else {}),
        )
    except Exception as exc:  # noqa: BLE001
        return {"stdout": "", "stderr": str(exc), "exitCode": -1, "timedOut": False, "durationMs": int((time.time() - started) * 1000), "error": str(exc)}

    timed_out = False
    out_raw = b""
    err_raw = b""
    try:
        out_raw, err_raw = proc.communicate(input=stdin_data, timeout=(timeout_ms / 1000.0) if timeout_ms > 0 else None)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            if sys.platform == "win32":
                subprocess.run(
                    [os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "taskkill.exe"), "/pid", str(proc.pid), "/T", "/F"],
                    capture_output=True,
                    timeout=10,
                    creationflags=CREATE_NO_WINDOW,
                )
            else:
                proc.kill()
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            out_raw, err_raw = proc.communicate(timeout=5)
        except Exception:
            out_raw, err_raw = b"", b""

    def clean(raw: bytes) -> tuple[str, bool]:
        truncated = len(raw) > _OUT_LIMIT
        text = raw[:_OUT_LIMIT].decode("utf-8", errors="replace")
        return (text + _TRUNC_NOTE if truncated else text), truncated

    stdout, _ = clean(out_raw or b"")
    stderr, _ = clean(err_raw or b"")
    return {
        "stdout": stdout,
        "stderr": stderr,
        "exitCode": int(proc.returncode if proc.returncode is not None else -1),
        "timedOut": timed_out,
        "durationMs": int((time.time() - started) * 1000),
    }


def detect(mode: str = "auto", custom_path: str = "", refresh: bool = False) -> dict:
    mode = str(mode or "auto")
    custom_path = str(custom_path or "")
    key = f"{mode}|{custom_path}"
    if not refresh and key in _detect_cache:
        return dict(_detect_cache[key])

    def probe(exe: str, prefix: list[str], label: str) -> dict | None:
        res = _run_process(exe, [*prefix, "--version"], timeout_ms=8000)
        raw = f"{res.get('stdout', '')} {res.get('stderr', '')}".strip()
        version = parse_python_version(raw)
        if not version or res.get("exitCode") != 0 or res.get("timedOut"):
            return None
        real = exe
        if prefix:
            r = _run_process(exe, [*prefix, "-c", "import sys;print(sys.executable)"], timeout_ms=8000)
            guess = (r.get("stdout") or "").strip().splitlines()
            if r.get("exitCode") == 0 and guess:
                real = guess[-1].strip()
        return {"ok": True, "exePath": exe, "prefixArgs": list(prefix), "version": version, "realPath": real, "label": label}

    if mode == "custom":
        exe = custom_path.strip().strip('"')
        if exe and os.path.isdir(exe):
            if sys.platform == "win32":
                exe = os.path.join(exe, "python.exe")
            else:
                for rel in ("bin/python3", "bin/python", "python3", "python"):
                    cand = os.path.join(exe, rel)
                    if os.path.isfile(cand):
                        exe = cand
                        break
        info = probe(exe, [], exe) if exe and os.path.isfile(exe) else None
        result = info or {
            "ok": False,
            "exePath": "",
            "prefixArgs": [],
            "version": "",
            "realPath": "",
            "label": "",
            "error": f"自定义解释器不可用：{exe}（文件不存在或不是 Python）" if exe else "未填写自定义解释器路径",
        }
        _detect_cache[key] = result
        return dict(result)

    for cand in _candidates(mode):
        info = probe(cand["exePath"], cand["prefixArgs"], cand["label"])
        if info:
            _detect_cache[key] = info
            return dict(info)
    result = {
        "ok": False,
        "exePath": "",
        "prefixArgs": [],
        "version": "",
        "realPath": "",
        "label": "",
        "error": "未在本机找到 Python 解释器（可在面板里填「自定义解释器路径」，或先安装 Python 3 并勾选 Add to PATH）",
    }
    _detect_cache[key] = result
    return dict(result)


# ---------------- 运行 / pip ----------------
def _build_env(extra_dirs: list[str]) -> dict:
    dirs = [d for d in extra_dirs if d and os.path.isdir(d)]
    inherited = [d for d in str(os.environ.get("PYTHONPATH", "")).split(os.pathsep) if d]
    merged: list[str] = []
    for d in [*dirs, *inherited]:
        if d not in merged:
            merged.append(d)
    env = os.environ.copy()
    env.update({
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1",
        "PYTHONUNBUFFERED": "1",
        "PYTHONPATH": os.pathsep.join(merged),
    })
    return env


def _timeout_ms(timeout_sec, default_sec: float = 300.0) -> int:
    if timeout_sec is None or timeout_sec == "":
        return int(default_sec * 1000)
    try:
        n = float(timeout_sec)
    except Exception:
        return int(default_sec * 1000)
    return 0 if n <= 0 else int(n * 1000)


def _interp(req: dict) -> dict:
    return detect(req.get("interpreter") or "auto", req.get("interpreterPath") or "", bool(req.get("refreshInterpreter")))


def run(req: dict | None = None) -> dict:
    req = req or {}
    mod_dir = ensure_modules_dir()
    interp = _interp(req)
    if not interp.get("ok"):
        msg = interp.get("error") or "未找到 Python 解释器"
        return {"ok": False, "stdout": "", "stderr": msg, "exitCode": -1, "timedOut": False, "durationMs": 0,
                "interpreter": interp, "modulesDir": mod_dir, "command": "", "error": msg}

    args = split_args(req.get("args"))
    timeout_ms = _timeout_ms(req.get("timeoutSec"), 300.0)
    module_dirs = split_module_dirs(req.get("moduleDirs"))
    work_dir = str(req.get("workDir") or "").strip().strip('"')
    source = "code" if str(req.get("source") or "script") == "code" else "script"
    temp_file = ""
    try:
        if source == "code":
            tmp_dir = os.path.join(tempfile.gettempdir(), "free-rpa-python")
            os.makedirs(tmp_dir, exist_ok=True)
            temp_file = os.path.join(tmp_dir, f"run-{int(time.time() * 1000)}-{os.urandom(3).hex()}.py")
            with open(temp_file, "w", encoding="utf-8") as fh:
                fh.write(str(req.get("code") or ""))
            script_file = temp_file
        else:
            script_file = str(req.get("scriptPath") or "").strip().strip('"')
            if not script_file:
                msg = "未填写 Python 脚本路径"
                return {"ok": False, "stdout": "", "stderr": msg, "exitCode": -1, "timedOut": False, "durationMs": 0,
                        "interpreter": interp, "modulesDir": mod_dir, "command": "", "error": msg}
            if not os.path.exists(script_file):
                msg = f"脚本文件不存在：{script_file}"
                return {"ok": False, "stdout": "", "stderr": msg, "exitCode": -1, "timedOut": False, "durationMs": 0,
                        "interpreter": interp, "modulesDir": mod_dir, "command": "", "error": msg}
            if os.path.isdir(script_file):
                msg = f"脚本路径是目录而不是 .py 文件：{script_file}"
                return {"ok": False, "stdout": "", "stderr": msg, "exitCode": -1, "timedOut": False, "durationMs": 0,
                        "interpreter": interp, "modulesDir": mod_dir, "command": "", "error": msg}

        if work_dir and not os.path.isdir(work_dir):
            msg = f"工作目录不存在：{work_dir}" if not os.path.exists(work_dir) else f"工作目录不是文件夹：{work_dir}"
            return {"ok": False, "stdout": "", "stderr": msg, "exitCode": -1, "timedOut": False, "durationMs": 0,
                    "interpreter": interp, "modulesDir": mod_dir, "command": "", "error": msg}

        env = _build_env([mod_dir, *module_dirs, work_dir])
        argv = [*interp.get("prefixArgs", []), script_file, *args]
        cwd = work_dir or os.path.dirname(script_file)
        res = _run_process(interp["exePath"], argv, cwd=cwd, env=env, timeout_ms=timeout_ms, stdin=req.get("stdin"))
        command = " ".join([interp["exePath"], *argv])
        timed_out = bool(res.get("timedOut"))
        error = ""
        stderr = res.get("stderr", "")
        if timed_out:
            error = f"执行超时（{round(timeout_ms / 1000)} 秒，已强制结束）"
            stderr = (stderr + "\n[DictaScript] 执行超时，进程已结束").strip()
        elif res.get("error"):
            error = str(res["error"])
        out = dict(res)
        out.update({
            "ok": res.get("exitCode") == 0 and not timed_out,
            "interpreter": interp,
            "modulesDir": mod_dir,
            "command": command,
            "scriptFile": script_file,
            "stderr": stderr,
            "error": error,
        })
        return out
    finally:
        if temp_file:
            try:
                os.remove(temp_file)
            except Exception:
                pass


def pip_install(req: dict | None = None) -> dict:
    req = req or {}
    mod_dir = ensure_modules_dir()
    raw_pkgs = req.get("packages")
    packages = [str(p).strip() for p in (raw_pkgs if isinstance(raw_pkgs, list) else split_args(raw_pkgs)) if str(p).strip()]
    requirements = str(req.get("requirements") or "").strip()
    if not packages and not requirements:
        msg = "没有要安装的包：请填包名（如 requests）或 requirements.txt 路径"
        return {"ok": False, "success": False, "installed": [], "alreadySatisfied": 0, "output": msg, "exitCode": -1,
                "timedOut": False, "interpreter": None, "modulesDir": mod_dir, "error": msg}
    if requirements and not os.path.isfile(requirements):
        msg = f"requirements.txt 不存在：{requirements}"
        return {"ok": False, "success": False, "installed": [], "alreadySatisfied": 0, "output": msg, "exitCode": -1,
                "timedOut": False, "interpreter": None, "modulesDir": mod_dir, "error": msg}
    interp = _interp(req)
    if not interp.get("ok"):
        msg = interp.get("error") or "未找到 Python 解释器"
        return {"ok": False, "success": False, "installed": [], "alreadySatisfied": 0, "output": msg, "exitCode": -1,
                "timedOut": False, "interpreter": interp, "modulesDir": mod_dir, "error": msg}
    args = build_pip_install_args(packages, requirements, bool(req.get("upgrade")), bool(req.get("userSite")), str(req.get("mirrorUrl") or ""))
    argv = [*interp.get("prefixArgs", []), *args]
    timeout_ms = _timeout_ms(req.get("timeoutSec"), 600.0)
    res = _run_process(interp["exePath"], argv, env=_build_env([mod_dir]), timeout_ms=timeout_ms)
    output = (res.get("stdout", "") + ("\n" + res["stderr"] if res.get("stderr") else "")).strip()
    installed, satisfied = parse_pip_installed(output)
    ok = pip_succeeded(res.get("exitCode", -1), output) and not res.get("timedOut")
    lines = [l for l in output.splitlines() if l.strip()]
    return {
        "ok": ok,
        "success": ok,
        "installed": installed,
        "alreadySatisfied": satisfied,
        "output": output,
        "exitCode": res.get("exitCode", -1),
        "timedOut": bool(res.get("timedOut")),
        "durationMs": res.get("durationMs", 0),
        "command": " ".join([interp["exePath"], *argv]),
        "interpreter": interp,
        "modulesDir": mod_dir,
        "error": "安装超时（已强制结束）" if res.get("timedOut") else ("" if ok else (lines[-1] if lines else "安装失败")),
    }


def pip_list(opts: dict | None = None) -> dict:
    opts = opts or {}
    interp = _interp(opts)
    mod_dir = ensure_modules_dir()
    if not interp.get("ok"):
        return {"ok": False, "packages": [], "error": interp.get("error") or "未找到 Python 解释器", "interpreter": interp, "modulesDir": mod_dir}
    env = _build_env([mod_dir])
    argv = [*interp.get("prefixArgs", []), "-m", "pip", "list", "--format=json", "--disable-pip-version-check"]
    res = _run_process(interp["exePath"], argv, env=env, timeout_ms=120000)
    if res.get("exitCode") != 0:
        argv = [*interp.get("prefixArgs", []), "-m", "pip", "list", "--format=freeze", "--disable-pip-version-check"]
        res = _run_process(interp["exePath"], argv, env=env, timeout_ms=120000)
    packages = parse_pip_list_output(res.get("stdout", ""))
    output = (res.get("stdout", "") + ("\n" + res["stderr"] if res.get("stderr") else "")).strip()
    # 空环境（还没有任何第三方包）也是成功，不能按包数量判失败
    ok = res.get("exitCode") == 0
    return {"ok": ok, "packages": packages, "output": output, "interpreter": interp, "modulesDir": mod_dir, "error": "" if res.get("exitCode") == 0 else output}


def pip_uninstall(req: dict | None = None) -> dict:
    req = req or {}
    mod_dir = ensure_modules_dir()
    raw_pkgs = req.get("packages")
    packages = [str(p).strip() for p in (raw_pkgs if isinstance(raw_pkgs, list) else split_args(raw_pkgs)) if str(p).strip()]
    requirements = str(req.get("requirements") or "").strip()
    if not packages and not requirements:
        msg = "没有要卸载的包"
        return {"ok": False, "success": False, "removed": [], "output": msg, "exitCode": -1, "timedOut": False,
                "interpreter": None, "modulesDir": mod_dir, "error": msg}
    interp = _interp(req)
    if not interp.get("ok"):
        msg = interp.get("error") or "未找到 Python 解释器"
        return {"ok": False, "success": False, "removed": [], "output": msg, "exitCode": -1, "timedOut": False,
                "interpreter": interp, "modulesDir": mod_dir, "error": msg}
    argv = [*interp.get("prefixArgs", []), *build_pip_uninstall_args(packages, requirements)]
    res = _run_process(interp["exePath"], argv, env=_build_env([mod_dir]), timeout_ms=_timeout_ms(req.get("timeoutSec"), 300.0))
    output = (res.get("stdout", "") + ("\n" + res["stderr"] if res.get("stderr") else "")).strip()
    removed: list[str] = []
    m = re.search(r"Successfully uninstalled ([^\r\n]+)", output, re.I)
    if m:
        for tok in m.group(1).split():
            t = tok.strip()
            if t and t not in removed:
                removed.append(t)
    ok = res.get("exitCode") == 0 and not res.get("timedOut")
    lines = [l for l in output.splitlines() if l.strip()]
    return {
        "ok": ok,
        "success": ok,
        "removed": removed,
        "output": output,
        "exitCode": res.get("exitCode", -1),
        "timedOut": bool(res.get("timedOut")),
        "interpreter": interp,
        "modulesDir": mod_dir,
        "error": "卸载超时（已强制结束）" if res.get("timedOut") else ("" if ok else (lines[-1] if lines else "卸载失败")),
    }


def open_modules_dir() -> dict:
    d = ensure_modules_dir()
    try:
        os.startfile(d)  # type: ignore[attr-defined]
        return {"dir": d, "ok": True}
    except Exception as exc:  # noqa: BLE001
        return {"dir": d, "ok": False, "error": str(exc)}
