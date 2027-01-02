/**
 * CLI 无界面运行流程/校验流程的核心逻辑（不依赖 React，Node 测试壳可直接执行）。
 *
 * 入参来自 Rust 壳：`cli_info` 返回解析好的流程 JSON、动作（run/validate）与已按变量类型转换的
 * `--var` 覆盖值；日志逐行回传 `cli_log`，最后用 `cli_finished` 交回结果与退出码
 * （Rust 负责 stdout/stderr/退出码/JSON 包装）。
 */
import { WorkflowEngine, type EngineOptions } from '../engines/execution-engine';
import { validateFlow } from '../utils/flow-validator';
import { runSummaryMessage } from '../utils/run-summary';
import type { FailedStep, RunSummary, Variable } from '../types';

/** CLI 退出码约定：参数/流程文件错误 2；完成但有失败步骤（partial）3（区别于机器人模式的 2） */
export const CLI_USAGE_EXIT_CODE = 2;
export const CLI_PARTIAL_EXIT_CODE = 3;
export const CLI_CANCELLED_EXIT_CODE = 130;

export interface CliFlowInfo {
  /** run / validate / schedule / python / ai / browser / record / catalog */
  action?: string;
  /** 命令组剩余参数（供 action 处理器解析） */
  args?: string[];
  /** 调用者工作目录 */
  cwd?: string;
  title: string;
  file: string;
  workflowJson: string;
  /** 已按变量声明类型转换好的覆盖值（只含 --var 传入的变量） */
  variables: Record<string, any>;
  assumeYes?: boolean;
  interactive?: boolean;
  // 运行控制（GUI 从此处运行 / 仅此一步 / 禁用节点 / 断点 / 单步）
  fromNode?: string | null;
  onlyNode?: string | null;
  disableNodes?: string[];
  breakpoints?: string[];
  step?: boolean;
}

export interface CliFinishDetails {
  outcome?: 'success' | 'partial' | 'failed' | 'cancelled';
  failedSteps?: FailedStep[];
}

export interface CliApi {
  info?: () => Promise<CliFlowInfo | null>;
  log?: (level: string, message: string) => Promise<any>;
  finished?: (
    success: boolean,
    message: string,
    variables?: any,
    errors?: string[] | null,
    warnings?: string[] | null,
    exitCode?: number | null,
    details?: CliFinishDetails | null,
  ) => Promise<any>;
  /** 终端提示并读取一行（--交互 / 单步调试 / 断点 / 录制停止用） */
  prompt?: (text: string, secret?: boolean) => Promise<string>;
  /** 向终端输出一行（不加日志级别前缀） */
  print?: (text: string) => Promise<any> | void;
}

type FinishFn = (
  ok: boolean,
  message: string,
  variables: any,
  errors?: string[],
  warnings?: string[],
  exitCode?: number | null,
  details?: CliFinishDetails | null,
) => Promise<void>;

/** 运行时变量里可能有页面/元素对象或循环引用：安全转成可 JSON 序列化的普通对象 */
export function safeVariables(raw: any): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const ancestors = new WeakSet<object>();
  const clone = (value: any): any => {
    if (typeof value === 'function') return undefined;
    if (typeof value === 'bigint') return String(value);
    if (value instanceof Map) value = Object.fromEntries(value);
    if (value instanceof Set) value = Array.from(value);
    if (!value || typeof value !== 'object') return value;
    if (ancestors.has(value)) return '[循环引用]';
    ancestors.add(value);
    let out: any;
    if (Array.isArray(value)) {
      out = value.map((v) => clone(v));
    } else {
      out = {};
      for (const [k, v] of Object.entries(value)) out[k] = clone(v);
    }
    ancestors.delete(value);
    return out;
  };
  try {
    return JSON.parse(JSON.stringify(clone(raw)));
  } catch {
    return {};
  }
}

function createChannel(api: CliApi): { log: (level: string, message: string) => void; finish: FinishFn } {
  // 按调用顺序立即发出日志（bridge 侧有统一输出队列保证 Rust 收到的顺序正确，且终端提示排在
  // 之前的所有日志之后）；这里只收集 Promise，结束时等它们全部送达再发 cli_finished。
  const pending: Promise<any>[] = [];
  const log = (level: string, message: string) => {
    try {
      const p = api.log?.(level, message);
      if (p) pending.push(Promise.resolve(p).catch(() => undefined));
    } catch {
      /* 忽略日志发送失败 */
    }
  };
  const finish: FinishFn = async (ok, message, variables, errors, warnings, exitCode, details) => {
    if (pending.length) await Promise.all(pending);
    try {
      await api.finished?.(ok, message, variables, errors || null, warnings || null, exitCode, details || null);
    } catch {
      /* 输出管道已断开也不影响退出 */
    }
  };
  return { log, finish };
}

async function loadCliFlow(
  api: CliApi,
  finish: FinishFn,
): Promise<{ info: CliFlowInfo; flow: any } | null> {
  if (!api?.info) {
    await finish(false, 'CLI 模式不可用：缺少 cli.info 接口', null, undefined, undefined, 1);
    return null;
  }
  let info: CliFlowInfo | null;
  try {
    info = await api.info();
  } catch (err: any) {
    await finish(false, `读取 CLI 任务失败: ${err?.message || err}`, null, undefined, undefined, 1);
    return null;
  }
  if (!info) {
    await finish(false, '当前不是 CLI 模式', null, undefined, undefined, 1);
    return null;
  }
  let flow: any;
  try {
    flow = JSON.parse(info.workflowJson);
  } catch (err: any) {
    await finish(false, `流程文件解析失败: ${err?.message || err}`, null, undefined, undefined, CLI_USAGE_EXIT_CODE);
    return null;
  }
  if (!flow || typeof flow !== 'object' || !Array.isArray(flow.nodes)) {
    await finish(false, '流程文件无效：缺少 nodes 数组', null, undefined, undefined, CLI_USAGE_EXIT_CODE);
    return null;
  }
  return { info, flow };
}

function resolveNodeRef(nodes: any[], ref: string, what: string): string {
  const text = String(ref ?? '').trim();
  if (!text) throw new Error(`${what}不能为空`);
  if (nodes.some((n) => n?.id === text)) return text;
  const byLabel = nodes.filter((n) => String(n?.data?.label ?? '').trim() === text);
  if (byLabel.length === 1) return String(byLabel[0].id);
  if (byLabel.length > 1) throw new Error(`${what}「${text}」匹配到 ${byLabel.length} 个同名节点，请改用节点 id`);
  throw new Error(`${what}指定的节点不存在：${text}`);
}

export async function runCliFlow(api: CliApi): Promise<void> {
  const { log, finish } = createChannel(api);
  const loaded = await loadCliFlow(api, finish);
  if (!loaded) return;
  const { info, flow } = loaded;

  const declared: Variable[] = Array.isArray(flow.variables) ? flow.variables : [];
  const overrides: Record<string, any> =
    info.variables && typeof info.variables === 'object' && !Array.isArray(info.variables) ? info.variables : {};
  const known = new Set(declared.map((v) => v?.name));
  const unknown = Object.keys(overrides).filter((name) => !known.has(name));
  if (unknown.length) {
    await finish(false, `未知变量 --var ${unknown.join(', ')}：流程文件没有声明`, null, undefined, undefined, CLI_USAGE_EXIT_CODE);
    return;
  }
  const variables: Variable[] = declared.map((v) => (
    v && Object.prototype.hasOwnProperty.call(overrides, v.name) ? { ...v, defaultValue: overrides[v.name] } : v
  ));

  const engine = new WorkflowEngine();
  try {
    engine.load(
      flow.nodes,
      Array.isArray(flow.edges) ? flow.edges : [],
      variables,
      Array.isArray(flow.elements) ? flow.elements : [],
    );
  } catch (err: any) {
    await finish(false, `加载流程失败: ${err?.message || err}`, null, undefined, undefined, CLI_USAGE_EXIT_CODE);
    return;
  }

  let startNodeId: string | undefined;
  let onlyNodeId: string | undefined;
  const disabledNodeIds = new Set<string>();
  const breakpoints = new Set<string>();
  try {
    if (info.fromNode) startNodeId = resolveNodeRef(flow.nodes, info.fromNode, '--从节点');
    if (info.onlyNode) onlyNodeId = resolveNodeRef(flow.nodes, info.onlyNode, '--仅节点');
    for (const ref of info.disableNodes || []) disabledNodeIds.add(resolveNodeRef(flow.nodes, ref, '--禁用节点'));
    for (const ref of info.breakpoints || []) breakpoints.add(resolveNodeRef(flow.nodes, ref, '--breakpoint'));
    // 用“断点集合”实现单步：集合引用会被引擎的 options 克隆保留，c 清空后即可自动继续；
    // 直接改 stepMode 会被引擎克隆出的 options 对象屏蔽。
    if (info.step) {
      for (const n of flow.nodes) if (n?.id) breakpoints.add(String(n.id));
    }
  } catch (err: any) {
    await finish(false, String(err?.message || err), null, undefined, undefined, CLI_USAGE_EXIT_CODE);
    return;
  }
  const needTerminal = !!info.step || breakpoints.size > 0;
  if (needTerminal && !api.prompt) {
    await finish(false, '--step / --breakpoint requires --interactive in a terminal', null, undefined, undefined, CLI_USAGE_EXIT_CODE);
    return;
  }

  // 与 GUI 运行前一致：先做流程校验；「仅运行此步」是调试单节点，跳过校验错误/警告。
  if (!info.onlyNode) {
    const validation = validateFlow(flow.nodes, Array.isArray(flow.edges) ? flow.edges : []);
    for (const warning of validation.warnings) log('warn', `Flow validation: ${warning}`);
    if (validation.errors.length > 0) {
      for (const error of validation.errors) log('error', `Flow validation failed: ${error}`);
      await finish(false, `Flow validation failed: ${validation.errors.join('; ')}`, null);
      return;
    }
  }

  const labelOf = (nodeId: string) => {
    const node = flow.nodes.find((n: any) => n?.id === nodeId);
    return String(node?.data?.label || nodeId);
  };
  let lastErrorMessage = '';
  let lastErrorAt = 0;
  const engineOptions: EngineOptions = {
    onLog: (level, message) => log(level, message),
    onNodeStart: (nodeId) => log('info', `▶ Node: ${labelOf(nodeId)}`),
    onNodeComplete: (nodeId, result) => {
      if (engine.wasStopped()) return;
      const failed = !!(result && typeof result === 'object' && (result as any).success === false);
      if (failed) {
        const detail = (result as any).error || (result as any).message;
        log('warn', `✗ Not completed: ${labelOf(nodeId)}${detail ? ` - ${detail}` : ''}`);
      } else {
        log('success', `✓ Done: ${labelOf(nodeId)}`);
      }
    },
    onNodeError: (nodeId, error) => {
      const message = String(error?.message || error || 'Unknown error');
      const now = Date.now();
      if (message !== lastErrorMessage || now - lastErrorAt > 800) {
        log('error', `✗ Error: ${labelOf(nodeId)} - ${message}`);
        lastErrorMessage = message;
        lastErrorAt = now;
      }
    },
    startNodeId,
    onlyNodeId,
    disabledNodeIds,
  };
  if (breakpoints.size > 0) engineOptions.breakpoints = breakpoints;
  if (needTerminal && api.prompt) {
    engineOptions.onBreakpointHit = (nodeId) => {
      void (async () => {
        // 先让引擎把「断点命中/单步执行」日志入队，提示不会跑到公告前面
        await Promise.resolve();
        let cmd = 'q';
        try {
          const node = flow.nodes.find((n: any) => n?.id === nodeId);
          const label = String(node?.data?.label || nodeId);
          const kind = info.step ? 'Step' : 'Breakpoint';
          const answer = await api.prompt!(
            `${kind}: next "${label}"\nEnter=execute next | c=continue automatically | q=stop\n> `,
          );
          cmd = String(answer ?? '').trim().toLowerCase();
        } catch {
          cmd = 'q';
        }
        if (cmd === 'q') {
          log('warn', 'Stopped by q');
          engine.stop();
        } else if (cmd === 'c') {
          breakpoints.clear();
          log('info', 'Continuing the remaining steps automatically');
        }
        engine.step();
      })();
    };
  }

  let error: string | null = null;
  let summary: RunSummary | null = null;
  try {
    summary = await engine.run(engineOptions);
  } catch (err: any) {
    error = String(err?.message || err);
  }
  // 用户主动停止（断点/单步提示按 q）与上游 robot/GUI 的 cancelled 约定一致：退出码 130，不是失败也不是成功
  let cancelled = false;
  try {
    if (!error && (summary?.outcome === 'stopped' || engine.wasStopped())) cancelled = true;
  } catch {
    /* 忽略 */
  }
  // 默认 failOnError:false 下失败步骤不会抛异常：按 PR #41 的 RunSummary 语义判为 partial（ok=false）
  const failedSteps = !error && !cancelled && summary ? summary.failedSteps : [];
  const partial = failedSteps.length > 0;

  let runtimeVars: Record<string, any> = {};
  try {
    runtimeVars = engine.getRuntimeVars() || {};
  } catch {
    /* 忽略取变量失败 */
  }
  const outcome: CliFinishDetails['outcome'] = error
    ? 'failed'
    : cancelled
      ? 'cancelled'
      : partial
        ? 'partial'
        : 'success';
  const message = error
    || (cancelled ? 'Run stopped by user' : partial ? runSummaryMessage(summary!) : '运行成功');
  const exitCode = cancelled ? CLI_CANCELLED_EXIT_CODE : partial ? CLI_PARTIAL_EXIT_CODE : undefined;
  await finish(
    !error && !cancelled && !partial,
    message,
    safeVariables(runtimeVars),
    undefined,
    undefined,
    exitCode,
    { outcome, failedSteps },
  );
}

export async function validateCliFlow(api: CliApi): Promise<void> {
  const { log, finish } = createChannel(api);
  const loaded = await loadCliFlow(api, finish);
  if (!loaded) return;
  const { flow } = loaded;

  let result: { errors: string[]; warnings: string[] };
  try {
    result = validateFlow(flow.nodes, Array.isArray(flow.edges) ? flow.edges : []);
  } catch (err: any) {
    await finish(false, `流程校验失败: ${err?.message || err}`, null, [], []);
    return;
  }
  for (const warning of result.warnings) log('warn', `流程校验: ${warning}`);
  for (const error of result.errors) log('error', `流程校验失败: ${error}`);
  const ok = result.errors.length === 0;
  if (ok) {
    log(
      'success',
      result.warnings.length ? `✅ 流程校验通过（${result.warnings.length} 条警告）` : '✅ 流程校验通过',
    );
  }
  await finish(
    ok,
    ok ? '校验通过' : `流程校验失败：${result.errors.length} 个问题`,
    null,
    result.errors,
    result.warnings,
  );
}
