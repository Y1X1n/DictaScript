# DictaScript

[![License: Apache-2.0](https://img.shields.io/github/license/Sky01-demon/DictaScript?style=flat-square)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/Sky01-demon/DictaScript?style=flat-square)](https://github.com/Sky01-demon/DictaScript/releases)
[![Platform: Windows 10/11](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4?style=flat-square)](#quick-start)

[简体中文](README.md) | English

DictaScript is a local-first Windows robotic process automation (RPA) platform that ships with a bundled desktop voice assistant.

This repository contains two products: the **DictaScript automation platform** and the **DictaScript voice assistant**. For entry points, default hotkeys, and the settings boundary between the bundled and standalone desktop assistants, see [Bundled vs. standalone desktop assistant](#bundled-vs-standalone-desktop-assistant).

![DictaScript flow canvas: open the sample orders page, extract today's orders, branch on the order count, and send a notification or record a log](docs/assets/canvas-example.png)

*Example flow canvas (synthetic data): open the sample orders page → extract today's orders → branch on the order count → send a notification / record a log.*

## Quick start

The desktop UI is currently in Chinese; UI labels below are quoted in Chinese with English translations.

### Download and install

- Installers are published in [Releases](https://github.com/Sky01-demon/DictaScript/releases). The latest release is `v0.9.2`; download `DictaScript-Setup-0.9.2.exe`.
- Requirements: Windows 10/11 x64. The installer includes the DictaScript platform, the bundled voice assistant, speech models, and license materials. External-browser element picking in the Tauri edition does not require a browser extension; `browser-extension/` remains in the source tree.
- The installer is not currently Authenticode-signed, so Windows may show an unknown publisher warning. Checksums are published with the corresponding Release.

### Run your first flow

1. Launch DictaScript. The canvas starts with the **开始 (Start)** node.
2. Drag a component from the left library onto the canvas; it is appended to the end of the flow automatically. For a first trial, try **数据处理 → 设置变量 (Data → Set Variable)** or **系统交互 → 输出日志 (System → Output Log)**.
3. Select the node, fill in its parameters, and click **运行 (Run)** in the toolbar. Results appear in the **运行日志 / 变量 / 输出结果 (Run log / Variables / Output)** tabs at the bottom.
4. For desktop, browser, or file automation, add the relevant component, configure the target element or path, and click **运行 (Run)** again to debug.
5. Click **语音助手 (Voice assistant)** in the toolbar to open the bundled assistant. Its default hotkey is `Ctrl+Alt+V`.

### Run from the command line (CLI)

`dicta.exe` in the install directory is the Windows terminal CLI entry point: it waits for completion and returns the exit code; running it with no arguments prints help. The installer does not add `dicta` to PATH automatically; run it from the install directory (for example `& "C:\Program Files\DictaScript\dicta.exe" run ...`) or add that directory to PATH yourself. Launch the GUI with `DictaScript.exe` (no arguments). Calling `DictaScript.exe ...` directly also works for CLI use (pipes/redirection, Git Bash, scripts); prefer `dicta.exe` in interactive cmd/PowerShell. The `dicta` launcher is currently built for Windows only.

Commands and options use English names (AI/script friendly; legacy Chinese aliases remain accepted). See `dicta help` for the full list:

```powershell
dicta run .\my-flow.rpa.json
dicta run .\my-flow.rpa.json --var city=Beijing --json
dicta run .\my-flow.rpa.json --from-node v2 --interactive
dicta run .\my-flow.rpa.json --step --interactive
dicta validate .\my-flow.rpa.json --json
dicta new .\demo.rpa.json --name Demo
dicta info .\demo.rpa.json
dicta nodes tree .\demo.rpa.json
dicta vars add .\demo.rpa.json --name city --type string --default-value Beijing
dicta undo .\demo.rpa.json
dicta export-exe .\demo.rpa.json --name MyRobot --out D:\Robots
dicta schedule list
dicta schedule create --name Morning --workflow .\demo.rpa.json --type daily --time 09:00
dicta schedule run <task-id>
dicta python detect
dicta ai config
dicta browser diagnose
dicta catalog list --category 浏览器
dicta record .\recorded.rpa.json --duration 5
dicta voice
dicta help
```

Mapping to GUI features:

- `run` (run): `--var` variables, `--from-node` run from node, `--only-node` only this step, `--disable` disabled nodes, `--breakpoint` breakpoints, `--step` step mode (interactive terminal: Enter=next, c=continue, q=stop; Ctrl+C stops the run), `--json` JSON result on stdout (logs/prompts on stderr), `--cwd` working directory (also applies to the Python backend), `--log-file` log file, `--timeout` timeout, `--yes` auto-confirm, `--interactive` terminal prompts for input/confirm/select/form/file-path dialogs (no window; pipe-friendly; password echo disabled on real consoles).
- `validate` (validate): same rule set as the editor's pre-run validation without executing.
- `new` / `info` / `export-flow` / `export-exe`: new flow template, flow summary/steps, save/normalize `.rpa.json` (with optional rename), export portable robot EXE folder.
- `catalog` (catalog): list/search activities and show parameters/defaults/outputs (`catalog show <type>`).
- `vars` / `elements`: file-level variable and element-library management (add/set/rename/delete/selector; variable rename rewrites `{{refs}}`; element list shows reference counts, `set` updates selector/type, `selector` prints a selector; element delete clears node references; visual picking/re-picking stays in the GUI).
- `nodes`: file-level node editing with the editor's list model — `list`, `tree` (nested step tree like the GUI list mode, including blocks and unconnected steps), `edges`, `connect`/`disconnect` (`connect` validates outlet handles and allows one edge per outlet), `add` (`--after <node>` / `--parent <container> --handle <branch> --index <n>`), `remove`, `set-config`, `rename`, `disable`/`enable` (the start node cannot be disabled), `layout`.
- `undo` / `redo` / `history` / `history clear <flow-file>`: every file-changing command (nodes / vars / elements) records the before/after state in the history sidecar next to the flow: replace the flow's trailing `.json` with `.history.json` (e.g. `demo.rpa.json` → `demo.rpa.history.json`; max 50 entries, like the GUI undo stack). Undo/redo refuse when the flow was saved by something else after the last entry; add `--force` to discard those changes. Delete the history file or run `history clear` to drop it.
- `schedule` (schedule): list/status/create/add/update/remove/enable/disable/run-now/logs/read-log/clear-logs/reveal-logs; `run` executes the task's flow headlessly with retries, auto-disable and the same run-log archive; partial results count as failures for retry/auto-disable, and `--fire-at` accepts ISO 8601 only. CLI and an open editor each keep an in-memory copy of `schedules.json`; avoid editing or running the same task from both at once (the editor may overwrite CLI changes on its next save).
- `python`: detect interpreter, list/install/uninstall packages (mirrors, upgrade, user-site, requirements resolved relative to the caller cwd; unknown `--mirror` names are rejected), modules directory (optionally open it).
- `ai`: show/save config, list models, test connection, chat, generate flow (`--out <file>`, `--current <file>`, `--no-inspect`, `--force`), repair a flow (`ai repair <flow> <problem> --out <file> [--no-inspect] [--force]`). `--out` refuses to overwrite existing files without `--force`.
- `browser` (browser): start edge/chrome/built-in Chromium (`start`), picker browser (`pick`), diagnose (`diagnose`/`status`).
- `record` (record): record global desktop input (duration or Enter to stop) and write a runnable flow file; existing targets require `--force`.
- `voice`: launch the bundled voice assistant (`voice-assistant\DictaScript 语音助手.exe`).
- `--json`: stdout is one result JSON line (run `{ok,error,outcome,failedSteps,variables,durationMs}`; partial sets `ok:false` and lists `failedSteps`; validate `{ok,error,errors,warnings,durationMs}`; other commands `{ok,error,result,durationMs}`); logs/prompts go to stderr; early argument/flow-file errors also emit an error JSON line.
- Exit codes: `0` success; `1` flow failure/timeout, validation problems, or operation failure; `2` argument or flow-file error; `3` flow completed with failed steps (partial; robot mode uses `2` for partial); `130` stopped by the user (q at a step/breakpoint prompt or Ctrl+C, same as robot mode).
- Legacy `--run-robot <file>` / `--robot <file>` flags remain supported. Canvas/list drag editing, element picking/re-picking, themes and window buttons are inherently visual GUI interactions; the CLI equivalents are file-level operations and terminal interaction.

## Automation platform

- Visual flow authoring: canvas and list editing (marquee selection on the canvas; Ctrl/⌘ multi-select and batch delete in the list), variables, conditions/loops, breakpoints and step-by-step execution, run logs, and an output panel. Run results distinguish full success from "completed with failed steps" and include a failed-step summary; scheduled tasks follow their retry settings, and the robot runner exits with code 2 for partial completion (0 success, 1 failure, 130 cancelled).
- Desktop automation: Windows UI Automation (UIA) controls, global desktop recording, window control, keyboard and mouse input.
- Browser automation: Playwright drives built-in or external Edge/Chrome, reuses login sessions, and supports in-page element picking.
- Built-in components: files, processes, Python, notifications, screenshots, email, databases, Office/PDF, scheduled tasks, and more.
- AI assistant: use OpenAI-compatible APIs to generate or repair flows and run AI components; configuration stays on the local machine.
- Export self-contained runnable robot folders (a `.rpa.json` flow file / a double-clickable EXE).
- The current desktop app is built on **Tauri 2** (`src-tauri/` + `src-python/`).

## DictaScript voice assistant

Located under `desktop-agent/`, this is the Windows desktop floating window bundled with the platform (pywebview/WebView2):

### Bundled vs. standalone desktop assistant

The platform toolbar opens the bundled version (it launches `voice-assistant\DictaScript 语音助手.exe` from the install directory). A separate standalone desktop assistant distribution is maintained in its [own repository](https://github.com/Sky01-demon/DictaScript-VoiceAssistant). Their entry points, default hotkeys, and settings are not shared:

| Which one | Where to open it | Default voice hotkey | Settings and scripts |
| --- | --- | --- | --- |
| Bundled with the platform | Platform toolbar; launches the bundled program in the install directory | `Ctrl+Alt+V` | Reuses the platform AI configuration by default; other settings and data are stored separately by the bundled assistant |
| [Standalone desktop assistant](https://github.com/Sky01-demon/DictaScript-VoiceAssistant) | Installer or portable package from the [standalone Releases](https://github.com/Sky01-demon/DictaScript-VoiceAssistant/releases) | `Ctrl+Alt+D` | Program, model settings, and script library are independent; it does not automatically use the platform's configuration or scripts |

The bundled assistant reads the platform AI configuration by default (`%APPDATA%\free-rpa\ai-config.json`); its own settings file defaults to `%APPDATA%\free-rpa\desktop-agent.json`, and data and scripts default to `%USERPROFILE%\rpa-agent-data` (overridable with environment variables). The standalone version does not automatically sync settings or scripts with the bundled version.

- Local speech recognition: defaults to offline **SenseVoiceSmall int8** (sherpa-onnx); speech ends automatically after about 0.5 seconds of silence (Silero VAD); SAPI, cloud, and local OpenAI-compatible recognition routes are also supported.
- Input: voice or typing; shortcut commands use deterministic local routing, with no screenshots or model calls.
- Floating window: draggable and collapsible with one click into a 52px single-line bar that still supports typing, sending, stopping, and mode switching.
- Three modes: **single command**, **continuous conversation** (automatically listens again; say “退出对话” (exit conversation) to exit), and **long tasks** (visible step plan, step-by-step execution and verification, step/retry/time-limit guardrails).
- Safety gate: high-risk actions require confirmation; ordinary high-risk categories can be **permanently authorized** (off by default; payment/credential are not covered by the one-click authorization and can be revoked at any time).
- Recording and scripts: record real actions to generate reusable scripts; sensitive input is not written to disk; the recorder returns immediately after recording stops, and the script is compiled in the background.

```powershell
# Development dependencies (also rely on the backend modules under src-python)
python -m pip install -r desktop-agent/requirements.txt

# Run the floating window directly
python desktop-agent/agent.py --ui

# Build the voice assistant executable (PyInstaller onedir)
python desktop-agent/build_voice_exe.py
```

More details: [`desktop-agent/README.md`](desktop-agent/README.md) (currently in Chinese).

## Privacy and security

- API keys, model configuration, user data, and logs are stored in local user data directories and are not in the repository; `.env`, private keys, local configuration, and recorded data are excluded by `.gitignore`.
- Voice, models, and browser data use local resources by default; when a cloud model is used, only the content needed for the current command is sent.
- High-risk actions pass through a local safety gate; sensitive actions such as payments and credentials are not executed silently by default.
- This software contains no telemetry or cloud data-upload logic.

## Development

### Build and run

Requirements: Windows 10/11, Node.js + npm, Python 3.11+; Tauri 2 builds also require Rust/Cargo and MinGW64 (release builds use Nuitka to harden the Python backend).

```powershell
npm install

# UI development (Vite; browser preview)
npm run dev

# Python backend tests
node scripts/tauri-test.mjs

# Tauri debug build (development mode runs Python directly from the venv)
node scripts/tauri-build.mjs

# Tauri release build (Nuitka backend + Rust release shell)
node scripts/tauri-build.mjs --release

# Build the NSIS installer (reuses existing release artifacts by default; add --full to build everything first)
node scripts/tauri-installer.mjs --skip-build
```

The build-script headers document the required toolchain paths and environment overrides (`RPA_TOOLCHAIN`, `RPA_TARGET_DIR`, `RPA_ASSETS_DIR`, etc.). Python backend dependencies are listed in `src-python/pyproject.toml`.

### Repository layout

| Path | Description |
| --- | --- |
| `src/`, `index.html`, `vite.config.ts` | React + Vite UI for the automation platform (canvas, list, component library, property panel, AI assistant, etc.) |
| `src-tauri/` | DictaScript's Tauri 2 desktop shell (Rust) |
| `src-python/` | Platform Python backend: window/UIA, browser automation, keyboard/mouse, files, email, databases, Office, scheduling, etc. |
| `src-tauri-ui/` | Tauri workbench UI for desktop elements / windows / recording / AI (`npm run tauri:workbench`) |
| `desktop-agent/` | **DictaScript voice assistant** (floating window, speech recognition, command routing, safety gate, script recording, long tasks) |
| `browser-extension/` | Browser element picker (page element location) |
| `vendor/tauri-plugin-py-runtime/` | Bundled Tauri Python runtime plugin (build dependency) |
| `scripts/` | Build, packaging, self-test, and end-to-end test scripts |

### Browser-extension signing key

`build-assets/extension-key.pem` is the private CRX3 signing key for the browser extension. It is excluded by `.gitignore` and **is not in the repository**. After a fresh clone, do not reuse someone else's key:

```powershell
node scripts/gen-extension-key.cjs
```

Write the `"key"` printed by the script back into `browser-extension/manifest.json`. **The extension signing private key and `manifest.key` must come from the same key pair**; otherwise the desktop app refuses to package it (the browser reports `Invalid key`). The extension ID is derived from the public key, so changing the key changes the extension ID. Do not commit generated `.pem` files, CRX files, or `build-assets/` to version control.

## Contributing

Issues and pull requests are welcome. Before submitting, read [`CONTRIBUTING.md`](CONTRIBUTING.md) and make sure you do not commit API keys, cookies, account screenshots, logs, local paths, or other sensitive information. English issues and pull requests are welcome; the detailed contributor guide is currently in Chinese.

## License

Released under the Apache License 2.0. See [`LICENSE`](LICENSE). Third-party components, build tools, and speech models are licensed and attributed in [`NOTICE`](NOTICE), [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md), and [`licenses/`](licenses/README.md). The installer includes the same files.
