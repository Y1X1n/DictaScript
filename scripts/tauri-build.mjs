#!/usr/bin/env node
/**
 * DictaScript（Tauri 2 + tauri-plugin-py-runtime）构建脚本。
 *
 * 为什么需要这个脚本（而不是直接 `cargo build`）：
 *  - 本机工作区路径含中文，MinGW 的 windres / dlltool 处理中文路径会失败：
 *    脚本把 Rust/MinGW 工具链、Cargo target 与图标都放到纯 ASCII 路径，并用 TAURI_CONFIG 覆盖图标路径；
 *  - Tauri 的 [lib] 只能 crate-type = ["rlib"]（GNU ld 链接 cdylib 会报 export ordinal too large）；
 *  - release 模式要先 `tauri-runtime build` 用 Nuitka 生成加固的 Python 运行时（src-python/dist/runtime）。
 *  - macOS / Linux：使用 PATH 上的 cargo/rustc，以及 src-python/.venv/bin/python（debug）；
 *  - macOS release：产物是自包含、ad-hoc 签名的 release-tauri/DictaScript.app（见 scripts/lib/macos-bundle.mjs）；
 *  - Windows 终端 CLI 启动器 dicta.exe 只在 Windows 构建中收集。
 *
 * 用法：
 *   node scripts/tauri-build.mjs            # debug 构建（Python 以 venv 脚本运行，改后端立即生效）
 *   node scripts/tauri-build.mjs --release  # release 构建（先 Nuitka 加固，再编译壳）
 *   node scripts/tauri-build.mjs --skip-py  # 跳过 Nuitka 打包（调试壳时用）
 *   node scripts/tauri-build.mjs --no-ui    # 跳过前端构建
 *
 * 可通过环境变量覆盖路径：RPA_TOOLCHAIN / RPA_TARGET_DIR / RPA_ASSETS_DIR / RPA_TAURI_PYTHON
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleMacApp, assertRuntimeStarts, nuitkaPlatformArgs } from './lib/macos-bundle.mjs';
import { venvPython } from './lib/python-venv.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const release = args.includes('--release');
const skipPy = args.includes('--skip-py');
const noUi = args.includes('--no-ui');
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// Fresh checkouts have no author-specific D:\ paths. Set RPA_TOOLCHAIN,
// RPA_TARGET_DIR and RPA_ASSETS_DIR to ASCII-only directories (MinGW's
// windres can reject non-ASCII workspace paths).
const buildHome = process.env.RPA_BUILD_HOME || path.join(os.homedir(), '.rpa-build');
const toolchain = process.env.RPA_TOOLCHAIN || path.join(buildHome, 'toolchain');
const targetDir = process.env.RPA_TARGET_DIR || path.join(buildHome, 'target');
const assetsDir = process.env.RPA_ASSETS_DIR || path.join(buildHome, 'assets');
const cargoHome = path.join(toolchain, 'cargo');
const rustupHome = path.join(toolchain, 'rustup');
const mingwBin = path.join(toolchain, 'msys2', 'msys64', 'mingw64', 'bin');
function which(cmd) {
  const finder = isWin ? 'where' : 'which';
  const res = spawnSync(finder, [cmd], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  const line = String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return line || null;
}

function resolveCargo() {
  if (isWin) return path.join(cargoHome, 'bin', 'cargo.exe');
  return which('cargo') || path.join(os.homedir(), '.cargo', 'bin', 'cargo');
}

function resolveSitePackages() {
  if (isWin) return path.join(repo, 'src-python', '.venv', 'Lib', 'site-packages');
  // 不用 site.getsitepackages()[0]：它的顺序因平台而异，purelib 才是确定值。
  const res = spawnSync(pyVenv, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8' });
  const dir = String(res.stdout || '').trim();
  if (res.status !== 0 || !dir) fail(`无法解析 site-packages：${res.stderr || res.error || pyVenv}`);
  return dir;
}

const cargo = resolveCargo();

function fail(msg) {
  console.error('\n[tauri-build] ' + msg);
  process.exit(1);
}

function run(cmd, cmdArgs, opts = {}) {
  console.log(`\n[tauri-build] $ ${cmd} ${cmdArgs.join(' ')}`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd: opts.cwd || repo,
    env: opts.env || process.env,
    stdio: 'inherit',
    windowsHide: false,
  });
  if (res.status !== 0) {
    fail(`命令失败（exit=${res.status}）：${cmd} ${cmdArgs.join(' ')}`);
  }
}

// ---------- 0. 前置检查 ----------
if (isWin) {
  const gcc = path.join(mingwBin, 'gcc.exe');
  const gxx = path.join(mingwBin, 'g++.exe');
  for (const [label, p] of [['cargo', cargo], ['gcc', gcc], ['g++', gxx]]) {
    if (!fs.existsSync(p)) {
      fail(
        `找不到 ${label}：${p}\n` +
          `请先准备工具链（Rust GNU + MSYS2 MinGW），或设置环境变量 RPA_TOOLCHAIN 指向包含 cargo/ 与 msys2/ 的目录。\n` +
          `请准备 Rust GNU + MSYS2 MinGW 工具链，并将 RPA_TOOLCHAIN 指向包含 cargo/ 与 msys2/ 的目录。`,
      );
    }
  }
} else if (!fs.existsSync(cargo)) {
  fail(
    `找不到 cargo：${cargo}\n` +
      `请先安装 Rust（https://rustup.rs），或把 cargo 放到 PATH。`,
  );
}
const pyVenv = process.env.RPA_TAURI_PYTHON || venvPython(repo);
if (!fs.existsSync(pyVenv)) {
  const hint = isWin
    ? '请先创建：python -m venv src-python\\.venv 并安装 src-python\\pyproject.toml 中的 Python 后端依赖。'
    : '请先创建：cd src-python && uv sync --python 3.12（系统 python3 多为 3.9，后端要求 >=3.11）。';
  fail(`找不到 Python 虚拟环境：${pyVenv}\n${hint}`);
}

// ---------- 1. 图标复制到 ASCII 路径（绕过 windres 的中文路径问题） ----------
const iconDir = path.join(assetsDir, 'icons');
fs.mkdirSync(iconDir, { recursive: true });
const iconFiles = ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.ico'];
for (const name of iconFiles) {
  const src = path.join(repo, 'src-tauri', 'icons', name);
  if (!fs.existsSync(src)) fail(`缺少图标：${src}`);
  fs.copyFileSync(src, path.join(iconDir, name));
}
const tauriConfig = JSON.stringify({
  bundle: {
    icon: iconFiles.map((n) => path.join(iconDir, n).replace(/\\/g, '\\\\')),
  },
});

const pathSep = isWin ? ';' : ':';
const env = {
  ...process.env,
  CARGO_TARGET_DIR: targetDir,
  TAURI_CONFIG: tauriConfig,
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
};
if (isWin) {
  env.CARGO_HOME = cargoHome;
  env.RUSTUP_HOME = rustupHome;
  env.PATH = [path.join(cargoHome, 'bin'), mingwBin, process.env.PATH || ''].join(pathSep);
  env.CC = path.join(mingwBin, 'gcc.exe');
  env.CXX = path.join(mingwBin, 'g++.exe');
} else {
  const cargoBin = path.join(os.homedir(), '.cargo', 'bin');
  env.PATH = [cargoBin, process.env.PATH || ''].join(pathSep);
}
// ---------- 2. 前端 ----------
if (!noUi) {
  // 主编辑器（React + Vite）构建到 dist/，Tauri 壳（frontendDist=../dist）直接嵌入
  run(process.execPath, [path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], { env });
}

// ---------- 3. Python 运行时（release 才需要 Nuitka 加固产物） ----------
const runtimeDir = path.join(repo, 'src-python', 'dist', 'runtime');
const runtimeExe = path.join(runtimeDir, isWin ? 'runtime.exe' : 'runtime');
if (release && !skipPy) {
  if (!isWin && !isMac) {
    fail('Nuitka release 加固流水线目前支持 Windows（MinGW）与 macOS。Linux 请先用 debug 构建验证。');
  }
  const tr = isWin
    ? path.join(repo, 'src-python', '.venv', 'Scripts', 'tauri-runtime.exe')
    : path.join(path.dirname(pyVenv), 'tauri-runtime');
  if (!fs.existsSync(tr)) fail(`找不到 tauri-runtime：${tr}（请确认已安装 python-sdk）`);
  const pySite = resolveSitePackages();
  run(tr, ['build', '--', ...nuitkaPlatformArgs(process.platform, pySite)], { cwd: path.join(repo, 'src-python'), env });
  if (!fs.existsSync(runtimeExe)) fail(`Nuitka 打包完成但未找到 ${runtimeExe}`);
  // LGPLv3: pynput stays external to the compiled executable. Ship the exact
  // unmodified wheel sources + licence beside the runtime so users can replace
  // the library without rebuilding. recorder.py loads runtime/vendor/pynput.
  const pyVendor = path.join(runtimeDir, 'vendor');
  const pynputSrc = path.join(pySite, 'pynput');
  const pynputDst = path.join(pyVendor, 'pynput');
  if (!fs.existsSync(path.join(pynputSrc, '__init__.py'))) fail('缺少 pynput 源码，无法生成 LGPL 可替换运行时');
  fs.rmSync(pynputDst, { recursive: true, force: true });
  fs.mkdirSync(pynputDst, { recursive: true });
  fs.cpSync(pynputSrc, pynputDst, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes('__pycache__') && !src.endsWith('.pyc'),
  });
  const pynputDist = fs.readdirSync(pySite).find((n) => /^pynput-.*\.dist-info$/.test(n));
  if (!pynputDist) fail('缺少 pynput 的 dist-info 许可目录');
  const licenseDir = path.join(pySite, pynputDist, 'licenses');
  const licenseSrc = path.join(licenseDir, 'COPYING.LGPL');
  if (!fs.existsSync(licenseSrc)) fail('缺少 pynput 的 LGPLv3 许可文本');
  fs.copyFileSync(licenseSrc, path.join(pynputDst, 'COPYING.LGPL'));
  // pynput imports six. It is MIT-licensed; keep it in the same replaceable
  // vendor directory instead of adding it to the compiled runtime.
  const sixSrc = path.join(pySite, 'six.py');
  const sixDist = fs.readdirSync(pySite).find((n) => /^six-.*\.dist-info$/.test(n));
  if (!fs.existsSync(sixSrc) || !sixDist || !fs.existsSync(path.join(pySite, sixDist, 'LICENSE'))) {
    fail('缺少 pynput 依赖 six 的源码或 MIT 许可文本');
  }
  fs.copyFileSync(sixSrc, path.join(pyVendor, 'six.py'));
  fs.copyFileSync(path.join(pySite, sixDist, 'LICENSE'), path.join(pyVendor, 'LICENSE-six-MIT.txt'));
  console.log(`\n[tauri-build] pynput 以未修改源码随运行时提供：${pynputDst}`);
  if (isMac) {
    try {
      assertRuntimeStarts(runtimeExe, { env, spawn: spawnSync });
    } catch (err) {
      fail(err.message);
    }
  }
  const mb = (fs.statSync(runtimeExe).size / 1024 / 1024).toFixed(1);
  console.log(`\n[tauri-build] ✅ Python 加固运行时已生成：${runtimeExe}（${mb} MB）`);
} else if (release && skipPy) {
  if (!fs.existsSync(runtimeExe)) {
    if (isMac) fail(`--skip-py 需要已有的运行时，但没有找到 ${runtimeExe}；请先不带 --skip-py 构建一次。`);
    console.log('\n[tauri-build] ⚠️ --skip-py：复用已有 runtime（若不存在，release 运行时会找不到后端）');
  }
}

// ---------- 4. Rust / Tauri 壳 ----------
const cargoArgs = ['build'];
if (release) cargoArgs.push('--release');
run(cargo, cargoArgs, { cwd: path.join(repo, 'src-tauri'), env });

// ---------- 5. 收集产物 ----------
const profile = release ? 'release' : 'debug';
const builtName = isWin ? 'dictascript.exe' : 'dictascript';
const builtExe = path.join(targetDir, profile, builtName);
if (!fs.existsSync(builtExe)) fail(`构建结束但找不到产物：${builtExe}`);
const outDir = path.join(repo, 'release-tauri');
fs.mkdirSync(outDir, { recursive: true });
if (release && isMac) {
  // 单独的可执行文件在 .app 之外找不到 Resources/runtime，所以 macOS release 只产出 .app。
  try {
    const app = assembleMacApp({ repo, builtExe, runtimeDir, outDir, run });
    console.log(`\n[tauri-build] ✅ macOS 应用包（ad-hoc 签名，未公证）：${app}`);
  } catch (err) {
    fail(`组装 .app 失败：${err.message}`);
  }
  process.exit(0);
}
const outName = isWin
  ? (release ? 'DictaScript.exe' : 'DictaScript-debug.exe')
  : (release ? 'DictaScript' : 'DictaScript-debug');
const outExe = path.join(outDir, outName);
fs.copyFileSync(builtExe, outExe);
try { fs.chmodSync(outExe, 0o755); } catch {}
console.log(`\n[tauri-build] ✅ 壳产物：${outExe}（${(fs.statSync(outExe).size / 1024 / 1024).toFixed(1)} MB）`);

// 终端 CLI 启动器（dicta.exe）：主 exe 是 GUI 子系统程序，直接从 PowerShell/cmd 调用时提示符会先返回；
// 启动器是控制台子系统程序，拉起主 exe 的命令并等待结束、转发输出与退出码。
// CLI 启动器目前仅随 Windows 构建收集；macOS/Linux 仍可直接调用 DictaScript 可执行文件，不产出 dicta。
if (isWin) {
  const cliName = release ? 'dicta.exe' : 'dicta-debug.exe';
  const builtCli = path.join(targetDir, profile, 'dicta.exe');
  if (!fs.existsSync(builtCli)) fail(`构建结束但找不到 CLI 启动器：${builtCli}`);
  const outCli = path.join(outDir, cliName);
  fs.copyFileSync(builtCli, outCli);
  console.log(`[tauri-build] ✅ CLI 启动器：${outCli}（${(fs.statSync(outCli).size / 1024).toFixed(0)} KB）`);
} else {
  console.log('[tauri-build] 跳过 CLI 启动器收集（dicta 启动器目前仅支持 Windows 构建）');
}

// Rust GNU 工具链下 webview2-com 以动态库方式加载 WebView2Loader.dll（MSVC 才是静态链接）；
// cargo 会把该 DLL 放到 target/<profile>/，收集产物时必须一起带走，否则 release exe 启动会报
// 「由于找不到 WebView2Loader.dll，无法继续执行代码」。
if (isWin) {
const wvLoader = path.join(targetDir, profile, 'WebView2Loader.dll');
if (fs.existsSync(wvLoader)) {
  try {
    fs.copyFileSync(wvLoader, path.join(outDir, 'WebView2Loader.dll'));
    console.log(`[tauri-build] 📦 已复制 WebView2Loader.dll（Rust GNU 工具链需要随 exe 分发）`);
  } catch (err) {
    if (err && err.code === 'EBUSY') {
      fail('WebView2Loader.dll 正被正在运行的 DictaScript 占用：请先关闭已启动的 release/debug 应用，再重新执行构建脚本（或加 --skip-py 只重收产物）');
    }
    throw err;
  }
} else {
  console.log(`[tauri-build] ⚠️ 未找到 ${wvLoader}（如启动报 WebView2Loader.dll 缺失请检查）`);
}
}

if (release) {
  // 未走 Tauri 安装包时，插件从 exe 同级 resources 或 resource_dir 找 runtime；
  // 这里把 Nuitka 产物放到 release-tauri/runtime，便于直接运行 release exe 做验证。
  const runtimeSrc = path.join(repo, 'src-python', 'dist', 'runtime');
  const runtimeDst = path.join(outDir, 'runtime');
  if (fs.existsSync(runtimeSrc)) {
    try {
      fs.rmSync(runtimeDst, { recursive: true, force: true });
      fs.cpSync(runtimeSrc, runtimeDst, { recursive: true });
      console.log(`[tauri-build] 📦 已复制加固运行时到 ${runtimeDst}`);
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
        fail('runtime 目录被正在运行的 DictaScript 占用：请先关闭已启动的 release 应用，再重新执行构建脚本');
      }
      throw err;
    }
  } else {
    console.log(`[tauri-build] ⚠️ 未找到 ${runtimeSrc}，release exe 需要把 runtime 放到它旁边才能启动 Python 后端`);
  }
    if (!isWin) {
    console.log('[tauri-build] 跳过 Windows 语音助手 release 复制（非 win32）');
  } else {
// 独立 PyInstaller 语音助手（release-voice 构建产物）。放进便携 release 的
  // voice-assistant/ 供 AI 助手面板入口和安装包 resources 共用。
  const voiceSrc = path.join(repo, 'release-voice', 'DictaScript-Voice');
  const voiceDst = path.join(outDir, 'voice-assistant');
  const voiceExe = 'DictaScript 语音助手.exe';
  if (fs.existsSync(path.join(voiceSrc, voiceExe))) {
    try {
      fs.rmSync(voiceDst, { recursive: true, force: true });
      fs.cpSync(voiceSrc, voiceDst, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, '启动语音助手.cmd'),
        `@echo off\r\nchcp 65001 >nul\r\nstart "" "%~dp0voice-assistant\\${voiceExe}" --ui %*\r\n`,
        'utf-8',
      );
      console.log(`[tauri-build] 📦 已复制语音助手到 ${voiceDst}`);
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
        fail('voice-assistant 目录被正在运行的语音助手占用：请先关闭它再重新执行构建脚本');
      }
      throw err;
    }
  } else {
    fail(`未找到 ${voiceSrc} 下的 ${voiceExe}。请先运行 desktop-agent/build_voice_exe.py，避免发布旧版语音程序。`);
  }
  }
}
console.log(`[tauri-build] 完成。debug 模式直接运行产物即可（依赖 src-python/.venv）；release 模式使用 Nuitka 加固运行时。`);
