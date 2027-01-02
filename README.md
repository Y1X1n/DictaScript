# DictaScript

[![License: Apache-2.0](https://img.shields.io/github/license/Sky01-demon/DictaScript?style=flat-square)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/Sky01-demon/DictaScript?style=flat-square)](https://github.com/Sky01-demon/DictaScript/releases)
[![Platform: Windows 10/11](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4?style=flat-square)](#快速开始)

[English](README.en.md) | 简体中文

DictaScript 是一个本地优先的 Windows 自动化流程（RPA）平台，安装包同时附带桌面语音助手。

本仓库只包含两个产品：**DictaScript 自动化流程平台** 与 **DictaScript 语音助手**。随包版与独立桌面助手的入口、默认热键和设置边界见[下方对照](#平台随包版与独立桌面助手)。

![DictaScript 流程画布：打开示例订单后台、提取今日订单、按订单数分支并推送通知或记录日志](docs/assets/canvas-example.png)

*流程画布示例（合成数据）：打开示例订单后台 → 提取今日订单 → 按订单数分支 → 推送通知 / 记录日志。*

## 快速开始

### 下载安装

- 安装包在 [Releases](https://github.com/Sky01-demon/DictaScript/releases) 发布；当前最新版本为 `v0.9.2`，下载 `DictaScript-Setup-0.9.2.exe`。
- 系统要求：Windows 10/11 x64。安装包包含 DictaScript 主平台、语音助手、语音模型及许可材料；Tauri 版的外部浏览器拾取无需安装浏览器扩展，`browser-extension/` 仍随源码提供。
- 当前安装包未做正式 Authenticode 代码签名，Windows 可能显示未知发布者提示；校验值见对应 Release。

### 跑通第一条流程

1. 启动 DictaScript，画布会从「开始」节点起步。
2. 从左侧组件库拖入一个组件，它会自动接在流程末尾。第一次试跑可以用 **数据处理 → 设置变量** 或 **系统交互 → 输出日志**。
3. 选中节点后填写参数，然后点击工具栏的 **运行**。结果会显示在底部的 **运行日志 / 变量 / 输出结果** 标签页。
4. 需要桌面、浏览器或文件自动化时，从组件库添加对应组件，配置目标元素或路径后再点 **运行** 调试。
5. 点击工具栏的 **语音助手** 可打开随包助手；默认语音热键为 `Ctrl+Alt+V`。

### 命令行运行（CLI）

安装目录里的 `dicta.exe` 是 Windows 终端的 CLI 入口：等待结束并返回退出码；直接运行不带参数会显示帮助。安装包不会自动把 `dicta` 加入 PATH，请在安装目录运行（如 `& "C:\Program Files\DictaScript\dicta.exe" run ...`）或自行把安装目录加入 PATH。打开图形界面仍用 `DictaScript.exe`（无参数）。直接调用 `DictaScript.exe ...` 也支持 CLI（适合管道/重定向、Git Bash 与脚本；cmd / PowerShell 交互建议用 `dicta.exe`）。CLI 启动器目前仅随 Windows 构建产出。

命令与选项统一使用英文（面向 AI/脚本；同时兼容旧中文别名），详见 `dicta help`：

| GUI 功能 | CLI 命令（英文别名） | 说明 |
| --- | --- | --- |
| 运行整条流程 | `run <flow-file>`（run） | 无界面执行；`--var`、`--json`、`--cwd`、`--log-file`、`--timeout`、`--yes`、`--interactive` |
| 从此处运行 / 仅运行这一步 | `run --from-node <id-or-label>` / `--only-node <id-or-label>` | --from-node / --only-node |
| 禁用节点 / 断点 / 单步调试 | `--disable <list>` / `--breakpoint <list>` / `--step` | 断点与单步需配合 `--interactive`，终端提示：回车=下一步、c=自动继续、q=停止（F9 暂停/继续等价于单步提示停在当前步）；Ctrl+C = 停止运行 |
| 流程校验 | `validate <flow-file>`（validate） | 与编辑器运行前同一套规则，不执行 |
| 新建流程 / 重命名 | `new <file> [--name] [--force]`；`export-flow <file> --name <new-name>` | 重命名即导出为新名称的 .rpa.json |
| 打开 / 查看流程 | `info <flow-file>`（info） | 列出流程名、节点/连线/变量/元素与步骤清单 |
| 保存 / 导出流程文件(.rpa.json) | `export-flow <file> [--out <file>] [--name <name>]`（export-flow） | 规整 .rpa.json；也支持 robot.json |
| 导出为可运行 EXE | `export-exe <file> [--name] [--out]`（export-robot） | 等同编辑器导出便携机器人目录 |
| 组件库 | `catalog list [--category] [--search]` / `catalog show <type>`（catalog） | 127 个组件的参数、默认值、输出 |
| 变量面板 | `vars list/add/set/rename/delete <flow-file> ...`（vars） | 文件级编辑；重命名同步改写 `{{old-name}}` 引用 |
| 元素库 | `elements list/add/set/selector/rename/delete <flow-file> ...`（elements） | 列表显示引用次数；`set` 可手动更新选择器/类型；`selector` 等价复制选择器；删除时清理节点引用（拾取/重拾需界面鼠标点选） |
| 节点编辑（清单） | `nodes list/tree/edges/connect/disconnect/add/remove/set-config/rename/disable/enable/layout <flow-file> ...`（nodes） | 文件级节点增删改、连接/断开、重命名、持久化禁用/启用、自动排版；沿用编辑器清单插入/删除/排版规则，保留分支与循环结构；`nodes tree` 以清单模式同一棵树打印嵌套步骤（含未接入流程的步骤）；`connect` 校验出口句柄且每个出口只允许一条出边，`disable` 保护开始节点；`add` 支持 `--after` / `--parent` / `--handle` / `--index` |
| 撤销 / 重做 | `undo <flow-file>` / `redo <flow-file>` / `history <flow-file>` / `history clear <flow-file>` | 每条会改文件的命令（nodes / vars / elements）都把改前、改后状态记到流程旁的历史侧车文件（把流程名末尾的 `.json` 换成 `.history.json`，如 `demo.rpa.history.json`；最多 50 条，与编辑器撤销栈一致）；流程在 CLI 之外被保存过时 undo/redo 会拒绝，加 `--force` 才继续 |
| 定时任务 | `schedule list/status/create/add/update/delete/enable/disable/run/logs/read-log/clear-logs/reveal-logs` | 完整 CRUD；`run` 支持失败重试与自动停用、写入同款运行日志；partial 结果按失败参与重试/自动停用；CLI 与编辑器各自持有 `schedules.json` 内存副本，避免同时从两边修改/运行同一任务（编辑器下次保存可能覆盖 CLI 改动） |
| Python 环境 | `python detect/packages/install/uninstall/modules-dir/open-modules-dir`（py） | 解释器选择、镜像（tsinghua/aliyun/tencent/ustc/official）、--upgrade/--user |
| AI 助手 | `ai config/set/models/test/chat/generate/repair` | `generate`/`repair` 支持 `--out` 写文件（目标已存在需加 `--force`）、`--current`、`--no-inspect` |
| 浏览器与插件 | `browser start <edge|chrome|internal>` / `browser diagnose` / `browser status` / `browser pick`（browser） | 与工具栏「拾取浏览器」「浏览器」菜单对应 |
| 录制 | `record <output-flow-file> [--duration <seconds>] [--no-mouse] [--no-keyboard] [--no-scroll] [--force]`（record） | 终端按回车或到时长停止，生成可运行流程文件；目标已存在需加 `--force` |
| 语音助手 | `voice`（voice） | 启动随包语音助手浮窗 |

示例：

```powershell
dicta run .\我的流程.rpa.json
dicta run .\我的流程.rpa.json --var city=北京 --var count=3 --json
dicta run .\我的流程.rpa.json --from-node 设置B --interactive
dicta run .\我的流程.rpa.json --breakpoint v2 --interactive
dicta run .\我的流程.rpa.json --step --interactive
dicta validate .\我的流程.rpa.json --json
dicta new .\demo.rpa.json --name 演示流程
dicta info .\demo.rpa.json
dicta nodes tree .\demo.rpa.json
dicta vars add .\demo.rpa.json --name city --type string --default-value 北京
dicta undo .\demo.rpa.json
dicta history .\demo.rpa.json
dicta export-exe .\demo.rpa.json --name 我的机器人 --out D:\Robots
dicta schedule list
dicta schedule create --name 早报 --workflow .\demo.rpa.json --type daily --time 09:00
dicta schedule run <任务ID>
dicta python detect
dicta ai config
dicta browser diagnose
dicta catalog list --category 浏览器
dicta record .\recorded.rpa.json --duration 5
dicta voice
dicta help
```

说明：

- `--var <name>=<value>` 按变量声明类型转换（number / boolean / object / array，其余文本）；未声明变量报错；可重复。
- `--json`：stdout 只打一行结果 JSON（运行 `{ok,error,outcome,failedSteps,variables,durationMs}`，partial 时 `ok:false` 且 `failedSteps` 列出失败步骤；校验 `{ok,error,errors,warnings,durationMs}`；其它命令 `{ok,error,result,durationMs}`），日志/提示/终端交互一律走 stderr；参数/流程文件等早期错误也会输出同风格错误 JSON。
- `--cwd <dir>` 同时作用于 Python 后端相对路径；`--log-file <file>` 追加写日志；`--timeout <seconds>` 超时强制终止。
- 交互类组件（输入/确认/选择/表单/文件路径）：默认无界面按「取消/跳过」并告警；`--interactive` 时全部在终端 stdin 提示（不弹窗口，支持管道喂输入，密码在真实控制台关闭回显且提示不显示默认值）；`--yes` 自动确认确认框。
- 退出码：`0` 成功；`1` 运行失败/超时/校验有问题/操作失败；`2` 命令行参数或流程文件错误；`3` 流程跑完但存在失败步骤（partial，与机器人模式的 2 区分）；`130` 用户主动停止（断点/单步提示按 `q` 或 Ctrl+C，与机器人模式一致）。
- `schedule run` 的 partial 回执带 `{outcome:'partial', failedSteps}` 并按任务配置继续重试/自动停用；`--fire-at` 只接受 ISO 时间（如 `2027-01-01T09:00` 或 `2027-01-01 09:00`）。CLI 与已打开的编辑器各自持有 `schedules.json` 内存副本，避免同时修改/运行同一任务（编辑器下次保存可能覆盖 CLI 改动）。
- 画布/清单拖拽、组件拾取/重拾、主题与窗口按钮属于纯界面交互；CLI 对应的是文件级操作（新建/查看/导出/变量/元素/节点）与终端交互。
- 撤销历史保存在流程文件旁：把流程文件名末尾的 `.json` 换成 `.history.json`（如 `demo.rpa.json` → `demo.rpa.history.json`），删掉它或 `history clear` 即清空；不需要历史时可直接删除该文件。
- 旧参数 `--run-robot <file>` / `--robot <file>` 保持兼容。

## 自动化流程平台

- 可视化流程编排：画布与清单编辑（画布框选、清单 Ctrl/⌘ 多选后批量删除）、变量、条件/循环、断点单步、运行日志与输出面板；运行结果区分全部成功与“完成但有失败步骤”并给出失败步骤摘要，定时任务按重试配置处理，机器人部分完成退出码为 2（成功 0、失败 1、取消 130）。
- 桌面自动化：Windows UIA 控件操作、全局桌面录制、窗口控制、键鼠输入。
- 浏览器自动化：Playwright 驱动内置/外部 Edge、Chrome，复用登录态，支持页内元素拾取。
- 丰富的内置组件：文件、进程、Python、通知、截图、邮件、数据库、Office/PDF、定时任务等。
- AI 助手：使用 OpenAI 兼容接口生成/修复流程与执行 AI 组件；配置只保存在本机。
- 可导出独立的可运行机器人目录（`.rpa.json` 流程文件 / 双击即运行的 EXE）。
- 当前桌面版基于 **Tauri 2**（`src-tauri/` + `src-python/`）。

## DictaScript 语音助手

位于 `desktop-agent/`，是平台随包的 Windows 桌面浮窗（pywebview/WebView2）：

### 平台随包版与独立桌面助手

平台工具栏打开的是随包版（启动安装目录中的 `voice-assistant\DictaScript 语音助手.exe`）。另有一个维护在[单独仓库](https://github.com/Sky01-demon/DictaScript-VoiceAssistant)的独立桌面助手发行版。两者入口、默认热键和设置均不互通：

| 想使用哪一份 | 从哪里打开 | 默认语音热键 | 设置与脚本 |
| --- | --- | --- | --- |
| 平台随包语音助手 | 平台工具栏，启动安装目录中的随包程序 | `Ctrl+Alt+V` | 默认复用平台 AI 配置；其他设置与数据由随包助手单独保存 |
| [独立桌面助手](https://github.com/Sky01-demon/DictaScript-VoiceAssistant) | [独立版 Releases](https://github.com/Sky01-demon/DictaScript-VoiceAssistant/releases) 的安装包或便携包 | `Ctrl+Alt+D` | 程序、模型设置和脚本库均独立，不会自动沿用平台的配置或脚本 |

随包助手默认读取平台 AI 配置（`%APPDATA%\free-rpa\ai-config.json`）；它自己的设置文件默认是 `%APPDATA%\free-rpa\desktop-agent.json`，数据与脚本默认在 `%USERPROFILE%\rpa-agent-data`（可用环境变量覆盖）。独立版的设置和脚本不会与随包版自动同步。

- 本地语音识别：默认离线 **SenseVoiceSmall int8**（sherpa-onnx）；说完约 0.5 秒静音自动结束（Silero VAD）；也支持 SAPI / 云端 / 本地 OpenAI 兼容识别路线。
- 输入方式：语音或直接打字；快捷指令走本机确定性路由，不截图、不调用模型。
- 浮窗：可拖动、可一键收成 52px 单行条，单行仍可输入、发送、停止、切换模式。
- 三种模式：**单次指令**、**持续对话**（自动再听，说「退出对话」退出）、**长任务**（可见步骤计划、逐步执行与验证、步数/重试/时限护栏）。
- 安全门：高风险动作先确认；可对普通高风险类别**永久授权**（默认关闭；payment/credential 不纳入一键授权，可随时撤销）。
- 录制与脚本：录制真实操作生成可复用脚本，敏感输入不落盘；结束录制后立即返回，脚本后台编译。

```powershell
# 开发环境依赖（也依赖仓库内 src-python 的后端模块）
python -m pip install -r desktop-agent/requirements.txt

# 直接运行浮窗
python desktop-agent/agent.py --ui

# 构建语音助手可执行文件（PyInstaller onedir）
python desktop-agent/build_voice_exe.py
```

更多细节见 [`desktop-agent/README.md`](desktop-agent/README.md)。

## 隐私与安全

- API Key、模型配置、用户数据与日志存放在本机用户数据目录，不在仓库中；`.env`、私钥、本地配置、录制数据均被 `.gitignore` 排除。
- 语音、模型与浏览器数据默认仅使用本机资源；使用云端模型时，仅发送完成当前指令所需的内容。
- 高风险动作经过本机安全门确认；默认不会静默执行支付、凭据等敏感操作。
- 本软件不包含遥测与云端数据上报逻辑。

## 开发

### 构建与运行

环境：Windows 10/11、Node.js + npm、Python 3.11+；Tauri 2 构建还需要 Rust/Cargo 与 MinGW64（release 构建使用 Nuitka 加固 Python 后端）。

```powershell
npm install

# 界面开发（Vite；浏览器预览）
npm run dev

# Python 后端测试
node scripts/tauri-test.mjs

# Tauri debug 构建（开发时直接运行 venv 里的 Python）
node scripts/tauri-build.mjs

# Tauri release 构建（Nuitka 后端 + Rust 发布壳）
node scripts/tauri-build.mjs --release

# 生成 NSIS 安装包（默认复用已有 release 产物；加 --full 先完整构建）
node scripts/tauri-installer.mjs --skip-build
```

构建脚本头部说明了所需的工具链路径与环境变量覆盖方式（`RPA_TOOLCHAIN`、`RPA_TARGET_DIR`、`RPA_ASSETS_DIR` 等）。Python 后端依赖见 `src-python/pyproject.toml`。

### 仓库结构

| 路径 | 说明 |
| --- | --- |
| `src/`、`index.html`、`vite.config.ts` | 自动化流程平台的 React + Vite 界面（画布、清单、组件库、属性面板、AI 助手等） |
| `src-tauri/` | DictaScript 的 Tauri 2 桌面壳（Rust） |
| `src-python/` | 平台 Python 后端：窗口/UIA、浏览器自动化、键鼠、文件、邮件、数据库、Office、调度等 |
| `src-tauri-ui/` | 桌面元素 / 窗口 / 录制 / AI 的 Tauri 工作台界面（`npm run tauri:workbench`） |
| `desktop-agent/` | **DictaScript 语音助手**（独立浮窗、语音识别、指令路由、安全门、脚本录制、长任务） |
| `browser-extension/` | 浏览器元素拾取器（页面元素定位） |
| `vendor/tauri-plugin-py-runtime/` | 随仓库提供的 Tauri Python 运行时插件（构建依赖） |
| `scripts/` | 构建、打包、自测与端到端测试脚本 |

### macOS 运行说明（源码构建 / 开发预览版）

本分支的 macOS 支持定位为 **源码构建 / 开发预览版 macOS 支持**：在 Apple Silicon（arm64）上，用 `src-python/.venv` 里的 Python 3.12 做 Tauri 2 构建并运行。以下内容留到下一阶段单独确认：

- 正式安装包：`node scripts/tauri-build.mjs --release` 会生成自包含的 `release-tauri/DictaScript.app`（内含 Nuitka 加固运行时，不依赖 `src-python/.venv`），但没有 DMG / PKG。
- 代码签名与公证（signing / notarization）：`.app` 只有 ad-hoc 签名、未公证；从网络下载后会被 Gatekeeper 拦截，且每次重新构建后都需要重新授予辅助功能与屏幕录制权限。
- Intel（x86_64）Mac：尚未验证。

当前桌面端基于 **Tauri 2**（`src-tauri/` + `src-python/`）。Windows 原有逻辑不受影响。

环境：Node.js + npm、**Python 3.12**（系统自带的 `/usr/bin/python3` 多为 3.9，不满足 `requires-python >= 3.11`）、Rust/Cargo（`rustup`）。

```bash
npm install

# Python 后端虚拟环境（插件会优先使用 src-python/.venv/bin/python）
cd src-python
uv sync --python 3.12
cd ..

# 运行 macOS / 跨平台 Python 后端测试（请用 3.12；会移动鼠标、输入按键、读写剪贴板）
cd src-python && .venv/bin/python -m unittest discover -s tests -v && cd ..

# 前端引擎检查
node scripts/run-findtext-check.mjs
node scripts/run-flowtree-check.mjs

# Tauri debug 构建（会构建前端 + cargo build，产物在 release-tauri/DictaScript-debug）
node scripts/tauri-build.mjs

# 启动 Tauri debug 壳
./release-tauri/DictaScript-debug

# Tauri release 构建：Nuitka 后端 + 自包含的 release-tauri/DictaScript.app
node scripts/tauri-build.mjs --release

# 不碰真实桌面的测试（外部命令与系统接口全部 mock，任意平台可跑）
node --test scripts/tests/macos-bundle.test.mjs scripts/tests/tauri-test.test.mjs
python3.12 -m unittest discover -s src-python/tests -p test_macos_headless.py
```

- **已适配的 macOS 原生能力**：`AXUIElement` + `Quartz CGEvent` 原生桌面元素拾取与操作、macOS Office / PDF（`python-docx` / `textutil` / Quartz CoreText）、Vision OCR（含 `image.findText` 的 Retina 逻辑坐标换算）、系统信息（`sysctl`）、剪贴板（`pbcopy`/`pbpaste`）、系统通知（`osascript`）、进程管理（`ps`/`pgrep`/`open`）、原生文件/消息对话框、窗口枚举与激活、废纸篓删除、全屏截图（`screencapture`）、Dock 重开恢复、Chrome/Edge/Chromium 与 Python 3 路径探测。

#### macOS 权限要求

macOS 的隐私权限（TCC）按“发起进程”记录。debug 构建从终端启动时，系统通常把权限记在**启动它的终端应用**（如 Terminal、iTerm、Ghostty）上；若以后改为 `.app` 包启动，则需要给 DictaScript 本身授权。授权后如果仍提示无权限，请完全退出并重新打开对应应用。

| 权限 | 用途 | 授权位置 |
| --- | --- | --- |
| 辅助功能（Accessibility） | `AXUIElement` 读取/操作桌面元素树、`CGEvent` 注入鼠标键盘、通过 System Events 激活窗口 | 系统设置 → 隐私与安全性 → 辅助功能 |
| 屏幕录制（Screen Recording） | `screencapture` 截取其他应用窗口内容，以及基于截图的 Vision OCR / `image.findText` | 系统设置 → 隐私与安全性 → 屏幕录制 |
| 自动化（Automation / AppleEvents） | `osascript` 控制 System Events、Finder（移到废纸篓）、Microsoft Word（转 PDF）等目标应用；首次调用时系统弹窗询问 | 系统设置 → 隐私与安全性 → 自动化 |

后端提供 `uia.accessibilityStatus` 查询辅助功能授权状态，以及 `uia.openAccessibilitySettings` 直接打开辅助功能设置页。未授权时，相关命令返回带授权指引的结构化错误，而不是静默失败。

#### 已知限制

- 仅在 Apple Silicon arm64 上验证过构建；Intel Mac、安装包、正式签名与公证均未验证（见上文范围说明）。
- release `.app` 不含 Windows 语音助手，也不支持「导出便携机器人」（该功能依赖 Windows 的目录布局）。
- CI 在 `windows-latest` 上运行 TypeScript 类型检查、FlowTree 检查和 Python 语法编译，并在 Windows 与 macOS 上运行构建脚本、键盘输入、剪贴板的 mock 测试，无法覆盖真实的 AX/Quartz、权限弹窗和系统集成；macOS 行为以本机实机记录为准。
- debug 模式直接运行 `src-python/.venv` 里的 Python，因此运行机器必须保留该虚拟环境；PATH 上的 `python3` 若为 3.9，后端无法启动。
- Word 转 PDF 依次尝试 LibreOffice（如已安装）、Microsoft Word（AppleScript，如已安装）和 `textutil` + CoreText 回退；回退路径生成的是按文本重新排版的 PDF，不保证与 Word 原排版一致。
- Windows 专属组件（COM UI Automation、Win32 专用能力等）在 macOS 上返回 `unsupported_platform` 结构化错误。
- 依赖系统权限的能力（元素操作、键鼠注入、截图/OCR、AppleScript 控制其他应用）在权限未授予时不可用。

#### 实机验证记录（macOS arm64）

验证环境：MacBook（Apple M5 Pro，arm64），macOS 27.0（Build 26A425），Python 3.12.16（`src-python/.venv`），Node.js 26.15.0，Rust/Cargo（`~/.cargo/bin`）。验证时本机已授予辅助功能与屏幕录制权限（`AXIsProcessTrusted()` 与 `CGPreflightScreenCaptureAccess()` 均返回 true）。

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| macOS 兼容性测试 | `cd src-python && .venv/bin/python -m unittest discover -s tests -p 'test_macos_compat.py' -v` | 15 / 15 通过 |
| 调度运行模式测试 | `cd src-python && .venv/bin/python -m unittest discover -s tests -p 'test_scheduler_runtime_mode.py'` | 3 / 3 通过 |
| Python 后端全量测试 | `cd src-python && .venv/bin/python -m unittest discover -s tests -v` | 运行到 `test_backend.RecorderTests.test_recorder_captures_mouse_keyboard_hotkey` 时进程以 SIGTRAP 退出（HIToolbox `TSMGetInputSourceProperty` 在非主线程调用触发 `dispatch_assert_queue`）；此前 5 个失败均为 Windows 专用用例（`ping.exe`/`cmd.exe`、反斜杠路径、`platform == "Windows"` 等）。跳过该用例后继续运行其余 11 个用例：调度 6 个与剪贴板、桌面操作通过，其余失败/错误同样来自 Windows 专用夹具（`charmap.exe`）与断言。相同结果在拆分前的 `3fbd4fe` 上也可复现，与本次拆分无关 |
| Windows 输入/一致性测试 | `test_desktop_input_r26.py`、`test_backend_consistency_r51.py` | 分别 26 失败 + 1 错误、2 错误，均为 Win32（`ctypes.windll`、`SendInput` 等）专用用例；`3fbd4fe` 上结果相同 |
| TypeScript 类型检查 | `npx tsc --noEmit` | 通过 |
| findText 检查 | `node scripts/run-findtext-check.mjs` | 7 / 7 通过 |
| FlowTree 检查 | `node scripts/run-flowtree-check.mjs` | 96 / 96 通过 |
| Tauri debug 构建 | `node scripts/tauri-build.mjs` | Vite 前端（3279 modules）+ `cargo build`（`dictascript v0.9.0`）成功，产物 `release-tauri/DictaScript-debug`（32.5 MB） |
| 启动冒烟 | `./release-tauri/DictaScript-debug` | 应用进程启动，并拉起子进程 `src-python/.venv/bin/python src-python/main.py`，日志无报错；窗口枚举返回 8 个带标题窗口 |

### 浏览器插件签名私钥

`build-assets/extension-key.pem` 是浏览器插件的 CRX3 私有签名密钥，已被 `.gitignore` 排除、**不在仓库里**。全新克隆后不要复用别人的密钥：

```powershell
node scripts/gen-extension-key.cjs
```

把脚本打印的 `"key"` 写回 `browser-extension/manifest.json`；**插件签名私钥与 `manifest.key` 必须同源**，否则桌面版会拒绝打包（浏览器报 `Invalid key`）。扩展 ID 由公钥派生，更换密钥会改变扩展 ID。不要把生成的 `.pem`、CRX 或 `build-assets/` 提交到版本库。

## 参与贡献

欢迎通过 Issue 和 Pull Request 改进 DictaScript。提交前请阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md)，并确保不提交 API Key、Cookie、账号截图、日志或本机路径等敏感信息。

## 许可证

项目以 Apache License 2.0 发布，详见 [`LICENSE`](LICENSE)。第三方组件、构建工具与语音模型的许可和声明见 [`NOTICE`](NOTICE)、[`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) 以及 [`licenses/`](licenses/README.md)。安装包内同样包含这些文件。
