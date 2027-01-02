/**
 * 运行流程：编辑器里唯一的运行入口。
 * 工具栏的「运行」、清单里某一行的「从此处运行 / 仅运行此步」都走这里，
 * 这样暂停 / 停止 / 单步控制的是同一个引擎实例，不会出现「点了停止却停不下来」。
 */
import { message } from 'antd';
import { WorkflowEngine } from '../../engines/execution-engine';
import { allActivities } from '../../activities';
import { validateFlow } from '../../utils/flow-validator';
import { useWorkflowStore } from '../../store/workflow-store';
import { useUIStore } from '../../store/ui-store';

/**
 * 运行流程。startNodeId / onlyNodeId 为空 = 从头整条跑。
 * 「仅运行此步」不往下游扩散，避免误触发发邮件这类不可撤销的动作。
 */
export async function runFlow(opts: { startNodeId?: string; onlyNodeId?: string } = {}): Promise<void> {
  const ui = useUIStore.getState();
  if (ui.runStatus === 'running' || ui.runStatus === 'paused') return;

  ui.setBottomPanelTab('log');

  const preState = useWorkflowStore.getState();
  const validation = validateFlow(preState.nodes, preState.edges);
  // 「仅运行此步」是调试单个组件：别因为别处没连好线就拦着
  for (const w of opts.onlyNodeId ? [] : validation.warnings) {
    ui.addLog({ level: 'warn', message: `⚠️ 流程校验: ${w}` });
  }
  if (!opts.onlyNodeId && validation.errors.length > 0) {
    for (const e of validation.errors) {
      ui.addLog({ level: 'error', message: `❌ 流程校验失败: ${e}` });
    }
    message.error(`流程校验失败，共 ${validation.errors.length} 个问题，请查看日志`);
    ui.setRunStatus('idle');
    return;
  }

  ui.setRunStatus('running');
  ui.setCurrentRunningNodeId(null);
  ui.resetRunResults();
  ui.setRunSummary(null);

  const freshState = useWorkflowStore.getState();
  const freshNodes = freshState.nodes;
  const freshEdges = freshState.edges;
  const freshVars = freshState.variables;
  const addVariable = freshState.addVariable;
  const rawUpdateVariable = freshState.updateVariable;
  const breakpoints = ui.breakpoints;
  const stepMode = ui.stepMode;
  const setStepMode = ui.setStepMode;
  const addLog = ui.addLog;

  /**
   * 引擎自动输出变量的完整名单（`<组件类型>_<输出名>`）：节点一执行就会 setVariable 上报，
   * 用名单判断而不是猜名字，避免把用户真叫这个名字的变量误伤。
   */
  const autoVarNames = new Set<string>(
    allActivities.flatMap(a => a.outputs.map(o => `${a.type.replace(/\./g, '_')}_${o.name}`))
  );
  /** While/For 循环里高频变化的临时变量：循环体一遍可能上报几百次，未登记过就不进面板 */
  const loopOnlyVars = new Set(['i', 'j', 'k', 'idx', 'index', 'item', 'counter', '_error', '_screenshot', '_ocrText', '_pageHtml', 'pageId', 'pageTitle', 'pageUrl']);

  // 运行时同一变量每步都在变（尤其循环里）。全部直写会让整个面板一帧重渲染几十次，
  // 这里按变量名 300ms 防抖合并，循环里只留最后值；运行结束统一冲刷一次。
  const varUpdateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const varUpdateValues = new Map<string, { type?: any; lastValue: any }>();
  const flushVarUpdates = () => {
    varUpdateTimers.forEach((t) => clearTimeout(t));
    varUpdateTimers.clear();
    // 只有仍是当前运行时才把残留值写进面板；旧运行的收尾只清理自己的定时器与缓存
    if (current === engine) {
      varUpdateValues.forEach((upd, n) => rawUpdateVariable(n, upd));
    }
    varUpdateValues.clear();
  };
  const updateVariable = (name: string, updates: { type?: any; lastValue: any }) => {
    if (current !== engine) return;
    varUpdateValues.set(name, { ...varUpdateValues.get(name), ...updates });
    const oldTimer = varUpdateTimers.get(name);
    if (oldTimer) clearTimeout(oldTimer);
    varUpdateTimers.set(name, setTimeout(() => {
      varUpdateTimers.delete(name);
      if (current !== engine) { varUpdateValues.delete(name); return; }
      const upd = varUpdateValues.get(name);
      if (upd) { rawUpdateVariable(name, upd); varUpdateValues.delete(name); }
    }, 300));
  };

  const inferType = (v: any): 'number' | 'boolean' | 'object' | 'array' | 'page' | 'element' | 'string' =>
    typeof v === 'number' ? 'number'
      : typeof v === 'boolean' ? 'boolean'
        : Array.isArray(v) ? 'array'
          : (v && typeof v === 'object' && typeof v.pageId === 'string') ? 'page'
            : (v && typeof v === 'object' && typeof v.selector === 'string') ? 'element'
              : (v && typeof v === 'object') ? 'object'
                : 'string';

  const engine = new WorkflowEngine();
  current = engine;
  engine.load(freshNodes, freshEdges, freshVars, freshState.elements);

  const labelOf = (nodeId: string) => {
    const node = freshNodes.find(n => n.id === nodeId);
    return (node?.data as any)?.label || nodeId;
  };
  const nodeStarts = new Map<string, number>();
  const disabledSet = new Set(
    freshNodes.filter(n => (n.data as any)?.disabled === true).map(n => n.id),
  );

  try {
    const summary = await engine.run({
      startNodeId: opts.startNodeId,
      onlyNodeId: opts.onlyNodeId,
      disabledNodeIds: disabledSet,
      onNodeStart: (nodeId) => {
        if (current !== engine) return;
        nodeStarts.set(nodeId, Date.now());
        useUIStore.getState().setCurrentRunningNodeId(nodeId);
        addLog({ level: 'info', message: `▶️ 执行: ${labelOf(nodeId)}`, nodeId });
      },
      onNodeComplete: (nodeId, result) => {
        // 用户中途停止时，正在等待/被 abort 的节点不应再被记成「成功完成」
        if (engine.wasStopped() || current !== engine) return;
        const failed = !!(result && typeof result === 'object' && (result as any).success === false);
        addLog(failed
          ? { level: 'warn', message: `⚠️ 未成功: ${labelOf(nodeId)}${(result as any)?.error ? ' - ' + (result as any).error : ''}`, nodeId }
          : { level: 'success', message: `✅ 完成: ${labelOf(nodeId)}`, nodeId });
        // 把节点输出写进「输出结果」页签：以前组件明明返回了值，界面上却看不到
        const node = freshNodes.find(n => n.id === nodeId);
        const activityType = (node?.data as any)?.activityType || '';
        const output = result && typeof result === 'object' ? { ...result } : (result !== undefined ? { value: result } : undefined);
        const vars: Record<string, any> = {};
        if (output) {
          for (const [k, v] of Object.entries(output)) {
            vars[`${activityType.replace(/\./g, '_')}_${k}`] = v;
          }
        }
        useUIStore.getState().recordNodeResult({
          nodeId,
          label: labelOf(nodeId),
          activityType,
          status: failed ? 'error' : 'ok',
          output,
          variables: vars,
          startedAt: nodeStarts.get(nodeId) || Date.now(),
          durationMs: Date.now() - (nodeStarts.get(nodeId) || Date.now()),
        });
      },
      onNodeError: (nodeId, error) => {
        if (current !== engine) return;
        const node = freshNodes.find(n => n.id === nodeId);
        // 引擎向上抛出时会沿着调用栈对每个祖先节点回调 onNodeError（同一个根因会重复 5~6 次）；
        // 800ms 内相同错误文案只写一条日志，避免刷屏/掩盖真正出错的那个节点。
        const msg = String(error?.message || error || '未知错误');
        const now = Date.now();
        const marker = (globalThis as any).__freeRpaLastNodeError || ((globalThis as any).__freeRpaLastNodeError = { msg: '', at: 0 });
        if (marker.msg !== msg || now - marker.at > 800) {
          addLog({ level: 'error', message: `❌ 错误: ${labelOf(nodeId)} - ${msg}`, nodeId });
          marker.msg = msg;
          marker.at = now;
        }
        useUIStore.getState().recordNodeResult({
          nodeId,
          label: labelOf(nodeId),
          activityType: (node?.data as any)?.activityType || '',
          status: 'error',
          error: msg,
          startedAt: nodeStarts.get(nodeId) || Date.now(),
          durationMs: Date.now() - (nodeStarts.get(nodeId) || Date.now()),
        });
      },
      onLog: (level, message, nodeId) => {
        if (current !== engine) return;
        addLog({ level, message, nodeId });
      },
      onVariableChange: (name, value) => {
        if (current !== engine) return;
        // Sync runtime variables back to the store
        // 每个节点执行完，引擎会把所有输出自动存成 `<组件类型>_<输出名>` 变量（如 browser_getPage_page）。
        // 这些是引擎内部变量，不该灌进用户变量面板 —— 之前全量回写，跑一次流程面板里多出几十条噪声变量。
        if (autoVarNames.has(name)) return;
        // 循环计数器（i/idx/item 这类每步都在变）也只更新已有变量，不新建，避免面板被循环刷爆
        const currentVars = useWorkflowStore.getState().variables;
        const exists = currentVars.find(v => v.name === name);
        if (!exists && loopOnlyVars.has(name)) return;
        const inferred = inferType(value);
        if (exists) {
          // 运行值写到 lastValue，绝不动 defaultValue：defaultValue 是设计期初值，
          // 下一次运行必须从同一个初值开始（否则 While 计数器等会被上一次结果污染）。
          updateVariable(name, { lastValue: value, ...(exists.type === 'string' && inferred !== 'string' ? { type: inferred } : {}) });
        } else {
          addVariable({ name, type: inferred, defaultValue: '', lastValue: value, description: '运行时创建' });
        }
      },
      onBreakpointHit: () => {
        const live = useUIStore.getState();
        live.setIsPaused(true);
        // 断点/单步等待时状态栏应明确显示已暂停，而不是「运行中」。
        if (live.runStatus === 'running') live.setRunStatus('paused');
      },
      breakpoints: stepMode ? undefined : breakpoints,
      stepMode,
      stepDelay: 500,
    });

    flushVarUpdates(); // 把防抖窗口里最后一轮变量值落到面板
    // 已被新一次运行取代的旧运行收尾，不能改写当前状态栏或新引擎引用
    if (current !== engine) return;
    // engine.run() 内部会接住 STOP_REQUESTED 后正常 resolve。不能在这里无条件
    // 设成 completed，否则用户刚点停止，状态先变「已完成」再变「就绪」。
    if (engine.wasStopped() || summary.outcome === 'stopped') {
      useUIStore.getState().setRunSummary(null);
      useUIStore.getState().setRunStatus('stopped');
    } else if (summary.failedSteps.length > 0) {
      useUIStore.getState().setRunSummary(summary);
      useUIStore.getState().setRunStatus('partial');
      setTimeout(() => { if (!current) useUIStore.getState().setCurrentRunningNodeId(null); }, 500);
    } else {
      useUIStore.getState().setRunSummary(summary);
      useUIStore.getState().setRunStatus('completed');
      setTimeout(() => { if (!current) useUIStore.getState().setCurrentRunningNodeId(null); }, 500);
    }
  } catch (err: any) {
    flushVarUpdates(); // 异常停止同样要落盘，面板不缺最后一截
    const live = useUIStore.getState();
    if (err.message !== 'STOP_REQUESTED' && err.message !== 'PAUSE_REQUESTED') {
      if (current !== engine) return;
      live.addLog({ level: 'error', message: `❌ 运行失败: ${err.message}` });
      live.setRunSummary(null);
      if (live.runStatus === 'running' || live.runStatus === 'paused') live.setRunStatus('error');
    }
  } finally {
    if (current === engine) {
      current = null;
      useUIStore.getState().setIsPaused(false);
      // 单步模式跑完就退出，否则下一次点「运行」会莫名其妙停在第一个节点
      if (stepMode) setStepMode(false);
    }
  }
}

/** 正在跑的那个引擎；没在跑 = null */
let current: WorkflowEngine | null = null;
export const runningEngine = () => current;

export function stopRunningFlow() {
  current?.stop();
  const ui = useUIStore.getState();
  ui.setRunStatus('stopped');
  ui.setCurrentRunningNodeId(null);
  ui.setIsPaused(false);
}

/** 暂停 / 继续：正在跑就暂停，已暂停就继续 */
export function togglePauseFlow() {
  const ui = useUIStore.getState();
  if (ui.runStatus === 'running') {
    // 真暂停：下一个节点开始前停住，直到继续
    current?.pause();
    ui.setRunStatus('paused');
    ui.setIsPaused(true);
  } else if (ui.runStatus === 'paused') {
    current?.resume();
    ui.setRunStatus('running');
    ui.setIsPaused(false);
  }
}

/** 单步执行：没在跑 = 从头以单步模式启动；正在跑 = 前进一步 */
export function stepFlow() {
  const ui = useUIStore.getState();
  if (ui.runStatus !== 'running' && ui.runStatus !== 'paused') {
    ui.setStepMode(true);
    setTimeout(() => runFlow({}), 50);
  } else if (current) {
    current.step();
    ui.setRunStatus('running');
    ui.setIsPaused(false);
  }
}
