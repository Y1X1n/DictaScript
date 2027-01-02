import type { FailedStep, RunSummary } from '../types';

const cleanText = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

/** 单个失败步骤的一行摘要；错误信息过长时截断，避免把日志或状态栏撑爆。 */
export function formatFailedStep(step: FailedStep, maxError = 120): string {
  const count = step.count > 1 ? ` ×${step.count}` : '';
  const raw = cleanText(step.error);
  const error = raw ? `：${raw.length > maxError ? `${raw.slice(0, maxError - 1)}…` : raw}` : '';
  return `${cleanText(step.label) || step.nodeId || '未命名步骤'}${count}${error}`;
}

/** 失败步骤的短摘要：默认最多列 5 步，其余合并为“另有 N 步失败”。 */
export function formatFailedSteps(steps: FailedStep[], max = 5, maxError = 120): string {
  if (steps.length === 0) return '';
  const shown = steps.slice(0, max).map((step) => formatFailedStep(step, maxError));
  const rest = steps.length - shown.length;
  return shown.join('；') + (rest > 0 ? `；另有 ${rest} 步失败` : '');
}

/** 调度/机器人回执里的统一消息：成功返回“运行成功”，部分失败返回带步骤摘要的说明。 */
export function runSummaryMessage(summary: Pick<RunSummary, 'failedSteps'>, max = 5): string {
  const count = summary.failedSteps.length;
  if (count === 0) return '运行成功';
  return `完成但有 ${count} 步失败：${formatFailedSteps(summary.failedSteps, max)}`;
}

/** 用于 Tooltip / 摘要面板的多行明细（不截断步骤数量）。 */
export function formatFailedStepsDetail(steps: FailedStep[], maxError = 240): string {
  return steps.map((step) => `• ${formatFailedStep(step, maxError)}`).join('\n');
}
