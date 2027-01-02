/**
 * 定时任务后台运行器：常驻主编辑器窗口，轮询后端调度事件并执行到点的流程。
 *
 * 为什么放主窗口而不是单独窗口：Next 的工作流引擎在渲染进程里（127 个组件的执行逻辑只有这一份），
 * 这里直接复用 WorkflowEngine，日志/结果回写 Python 调度器（schedule-logs 归档、重试、自动停用、通知）。
 * 与旧版一致，定时任务要求 DictaScript 保持运行；同一时刻只跑一个任务（其余排队），避免多个流程同时抢键鼠/弹窗。
 */
import React, { useEffect, useRef } from 'react';
import { WorkflowEngine } from '../../engines/execution-engine';
import type { FailedStep, SchedulerRunOutcome } from '../../types';
import { runSummaryMessage } from '../../utils/run-summary';

interface RunEvent {
  runId: string;
  taskId: string;
  attempt: number;
  totalAttempts: number;
  trigger: string;
  title: string;
}

interface RunOutcome {
  success: boolean;
  message: string;
  outcome: SchedulerRunOutcome;
  failedSteps?: FailedStep[];
}

const errorMessage = (err: any): string => (
  err && typeof err.message === 'string' ? err.message : String(err)
);

const SchedulerRunner: React.FC = () => {
  const queueRef = useRef<RunEvent[]>([]);
  const busyRef = useRef(false);

  useEffect(() => {
    const api = (window as any).electronAPI?.scheduler;
    if (!api?.onRun || !api?.runSource) return;
    let disposed = false;

    // 日志是旁路：同步抛错或异步拒绝都不能影响执行结论，也不能留下未处理拒绝。
    const writeLog = (runId: string, line: string) => {
      if (typeof api.runLog !== 'function') return;
      try {
        Promise.resolve(api.runLog(runId, line)).catch(() => { /* 忽略日志写入失败 */ });
      } catch { /* 忽略日志写入失败 */ }
    };

    // 收尾与执行分离：只接收固定的终态结果，传输异常最多同值补发一次；
    // 后端明确返回 {success:false} 时只做诊断，绝不反转成功/失败或换值重发。
    const deliverReceipt = async (runId: string, outcome: RunOutcome) => {
      if (typeof api.runFinished !== 'function') return;
      const resultText = outcome.outcome === 'partial' ? '完成但有失败'
        : outcome.outcome === 'cancelled' ? '已取消'
          : outcome.success ? '成功' : '失败';
      for (let attempt = 0; attempt < 2; attempt++) {
        let receipt: any;
        try {
          receipt = outcome.outcome === 'partial'
            ? await api.runFinished(runId, outcome.success, outcome.message, {
              outcome: 'partial', failedSteps: outcome.failedSteps || [],
            })
            : await api.runFinished(runId, outcome.success, outcome.message);
        } catch (err: any) {
          if (attempt === 0) continue; // 同值补发一次
          console.warn(
            `[SchedulerRunner] 运行 ${runId} 收尾回执发送失败（已同值重试一次，`
            + `结果=${resultText}）: ${errorMessage(err)}`,
          );
          return;
        }
        if (receipt && receipt.success === false) {
          const detail = receipt.error ?? receipt.message ?? '未知原因';
          console.warn(
            `[SchedulerRunner] 运行 ${runId} 收尾回执被后端明确拒绝（`
            + `结果=${resultText}）: ${String(detail)}`,
          );
        }
        return;
      }
    };

    // 只负责执行并给出唯一终态；无法执行（会话已结束）时返回 null。
    const executeRun = async (ev: RunEvent): Promise<RunOutcome | null> => {
      let source: any;
      try {
        source = await api.runSource(ev.runId);
      } catch (err: any) {
        return { success: false, message: `运行器异常: ${errorMessage(err)}`, outcome: 'failed' };
      }
      if (!source) return null; // 会话已结束（例如被强制超时收尾），不再重复收尾

      let flow: any;
      try {
        flow = JSON.parse(source.workflowJson);
      } catch (err: any) {
        const message = `流程文件解析失败: ${errorMessage(err)}`;
        writeLog(ev.runId, `[error] ${message}`);
        return { success: false, message, outcome: 'failed' };
      }

      const engine = new WorkflowEngine();
      try {
        engine.load(flow.nodes || [], flow.edges || [], flow.variables || [], flow.elements || []);
      } catch (err: any) {
        return { success: false, message: `运行器异常: ${errorMessage(err)}`, outcome: 'failed' };
      }
      try {
        const summary = await engine.run({
          onLog: (level, message) => {
            writeLog(ev.runId, `[${level}] ${message}`);
          },
        });
        if (engine.wasStopped() || summary.outcome === 'stopped') {
          return { success: false, message: '用户主动停止', outcome: 'cancelled' };
        }
        if (summary.failedSteps.length > 0) {
          return {
            success: false,
            message: runSummaryMessage(summary),
            outcome: 'partial',
            failedSteps: summary.failedSteps,
          };
        }
        return { success: true, message: '运行成功', outcome: 'success' };
      } catch (err: any) {
        const message = `运行失败: ${errorMessage(err)}`;
        writeLog(ev.runId, `[error] ${message}`);
        return { success: false, message, outcome: 'failed' };
      }
    };

    const runOne = async (ev: RunEvent) => {
      if (busyRef.current) {
        queueRef.current.push(ev);
        return;
      }
      busyRef.current = true;
      try {
        const outcome = await executeRun(ev);
        if (outcome) await deliverReceipt(ev.runId, outcome);
      } catch (err: any) {
        // 执行与收尾内部均已兜底；这里只防止意外异常逃逸成未处理拒绝。
        console.warn(`[SchedulerRunner] 运行 ${ev.runId} 出现未预期异常: ${errorMessage(err)}`);
      } finally {
        busyRef.current = false;
        const next = queueRef.current.shift();
        if (next && !disposed) void runOne(next);
      }
    };

    const off = api.onRun((ev: RunEvent) => {
      if (ev?.runId) void runOne(ev);
    });
    return () => {
      disposed = true;
      try { off?.(); } catch { /* 忽略 */ }
    };
  }, []);

  return null;
};

export default SchedulerRunner;
