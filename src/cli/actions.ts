/**
 * CLI 命令组动作处理器（定时任务 / Python 环境 / AI / 浏览器 / 录制 / 组件库）。
 *
 * 在隐藏窗口里执行：复用 GUI 同一套 bridge（electronAPI / rpaNext）与后端能力，
 * 通过 `cli.info().args` 接收 Rust 透传的剩余参数，`cli.finished` 回传结果与退出码。
 * 中文子命令与选项为主，英文别名同样可用。
 */
import { allActivities, categories, getActivityByType, isNextAvailableActivity } from '../activities';
import type { ActivityDefinition, FailedStep, RunSummary } from '../types';
import { WorkflowEngine } from '../engines/execution-engine';
import { generateWorkflowFromDesktopSteps, type DesktopRecordedStep } from '../engines/desktop-recorder';
import { normalizeAiFlow } from '../utils/ai-flow';
import { parsePackageSpecs, resolveMirrorUrl, PYTHON_MIRRORS } from '../engines/executors/python-executor';
import {
  anchorBefore, buildFlowTree, freeSpotNear, insertStep, isProtectedStartNode, locateStep, makeEdge, outletsOf, removeStep,
} from '../utils/flow-tree';
import { layoutFlow } from '../utils/flow-layout';
import { createNodeFromActivity } from '../utils/node-factory';
import { runSummaryMessage } from '../utils/run-summary';
import type { CliApi, CliFlowInfo } from './runner';

type FlagAliases = Record<string, string[]>;

/** 命令行用法/参数错误：退出码 2（与 README 的约定一致） */
export class CliUsageError extends Error {}

interface ParsedTokens {
  positionals: string[];
  values: Record<string, string[]>;
  flags: Record<string, boolean>;
  last: (key: string) => string | undefined;
  flag: (key: string) => boolean;
}

function parseTokens(rest: string[], valueAliases: FlagAliases = {}, boolAliases: FlagAliases = {}): ParsedTokens {
  const valueMap = new Map<string, string>();
  const boolMap = new Map<string, string>();
  const register = (map: Map<string, string>, aliases: FlagAliases) => {
    for (const [canon, names] of Object.entries(aliases)) {
      for (const name of [canon, ...names]) map.set(String(name).toLowerCase(), canon);
    }
  };
  register(valueMap, valueAliases);
  register(boolMap, boolAliases);
  const positionals: string[] = [];
  const values: Record<string, string[]> = {};
  const flags: Record<string, boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = String(rest[i] ?? '');
    if (tok === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (tok.startsWith('-') && tok !== '-') {
      const eq = tok.startsWith('--') ? tok.indexOf('=') : -1;
      const namePart = (eq > 0 ? tok.slice(0, eq) : tok).replace(/^-+/, '');
      const key = namePart.toLowerCase();
      const inline = eq > 0 ? tok.slice(eq + 1) : undefined;
      const boolCanon = boolMap.get(key);
      if (boolCanon) {
        if (inline !== undefined) throw new CliUsageError(`选项 --${namePart} 不接受取值`);
        flags[boolCanon] = true;
        continue;
      }
      const valueCanon = valueMap.get(key);
      if (!valueCanon) throw new CliUsageError(`未知选项：${tok}`);
      let value: string;
      if (inline !== undefined) {
        value = inline;
      } else {
        i += 1;
        if (i >= rest.length) throw new CliUsageError(`选项 ${tok} 缺少取值`);
        value = String(rest[i] ?? '');
      }
      (values[valueCanon] ||= []).push(value);
    } else {
      positionals.push(tok);
    }
  }
  return {
    positionals,
    values,
    flags,
    last: (key: string) => {
      const list = values[key];
      return list && list.length ? list[list.length - 1] : undefined;
    },
    flag: (key: string) => !!flags[key],
  };
}

/** 按调用者工作目录解析相对路径；保留 Windows 盘符/UNC 与 POSIX 绝对路径，分隔符跟随 cwd 风格 */
export function resolvePath(cwd: string, p: string): string {
  const text = String(p ?? '').trim();
  if (!text) return text;
  if (/^[a-zA-Z]:[\\/]/.test(text) || text.startsWith('\\\\') || text.startsWith('/')) return text;
  const base = String(cwd || '').replace(/[\\/]+$/, '');
  if (!base) return text;
  const winStyle = /^[a-zA-Z]:/.test(base) || base.startsWith('\\\\') || (base.includes('\\') && !base.includes('/'));
  return `${base}${winStyle ? '\\' : '/'}${text}`;
}


function fileStem(path: string): string {
  const base = String(path || '').split(/[\\/]/).pop() || '';
  const lower = base.toLowerCase();
  let stem = base;
  if (lower.endsWith('.rpa.json')) stem = base.slice(0, -9);
  else if (lower.endsWith('.json')) stem = base.slice(0, -5);
  const text = stem.trim();
  return text || '新建流程';
}

function nowIso(): string {
  return new Date().toISOString();
}

function genId(prefix = 'wf'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function splitPkgList(tokens: string[]): string[] {
  const out: string[] = [];
  for (const tok of tokens) {
    for (const part of String(tok).split(/[,，\s]+/)) {
      const p = part.trim();
      if (p) out.push(p);
    }
  }
  return out;
}

export interface ActionOutcome {
  ok?: boolean;
  message?: string;
  result?: any;
  /** 显式退出码（如 partial=3）；不传由 Rust 按 ok 推导 0/1 */
  exitCode?: number;
}

interface ActionCtx {
  api: CliApi;
  electron: any;
  next: any;
  cwd: string;
  out: (text: string) => Promise<void>;
  log: (level: string, message: string) => void;
}

export async function runCliAction(api: CliApi, info: CliFlowInfo): Promise<void> {
  const electron = (window as any).electronAPI;
  const next = (window as any).rpaNext;
  const action = String(info.action || '');
  const rest = Array.isArray(info.args) ? info.args : [];
  const cwd = String(info.cwd || '');
  const out = async (text: string) => {
    try {
      await Promise.resolve(api.print?.(text));
    } catch { /* 忽略输出失败 */ }
  };
  const log = (level: string, message: string) => {
    try {
      void api.log?.(level, message);
    } catch { /* 忽略日志失败 */ }
  };
  const ctx: ActionCtx = { api, electron, next, cwd, out, log };
  try {
    let res: ActionOutcome;
    switch (action) {
      case 'catalog':
        res = await runCatalog(rest, ctx);
        break;
      case 'schedule':
        res = await runSchedule(rest, ctx);
        break;
      case 'python':
        res = await runPython(rest, ctx);
        break;
      case 'ai':
        res = await runAi(rest, ctx);
        break;
      case 'browser':
        res = await runBrowser(rest, ctx);
        break;
      case 'record':
        res = await runRecord(rest, ctx);
        break;
      case 'vars':
        res = await runVars(rest, ctx);
        break;
      case 'elements':
        res = await runElements(rest, ctx);
        break;
      case 'nodes':
        res = await runNodes(rest, ctx);
        break;
      case 'history':
        res = await runHistory(rest, ctx);
        break;
      default:
        throw new Error(`未知命令：${action}`);
    }
    const ok = res.ok !== false;
    await api.finished?.(
      ok,
      res.message || (ok ? '完成' : '操作失败'),
      res.result ?? null,
      undefined,
      undefined,
      res.exitCode ?? null,
    );
  } catch (err: any) {
    const code = err instanceof CliUsageError ? 2 : undefined;
    await api.finished?.(false, String(err?.message || err), null, undefined, undefined, code);
  }
}

// ==================== 组件库 ====================

function catalogEntry(a: ActivityDefinition) {
  return {
    type: a.type,
    label: a.label,
    category: a.category,
    description: a.description || '',
    properties: (a.properties || []).map((p) => ({
      name: p.name,
      label: p.label || '',
      type: p.type,
      required: !!p.required,
      defaultValue: p.defaultValue,
      placeholder: p.placeholder,
      description: p.description,
      group: p.group,
      options: p.options ? p.options.map((o) => ({ label: o.label, value: o.value })) : undefined,
    })),
    outputs: (a.outputs || []).map((o) => ({ name: o.name, label: o.label || '', type: o.type })),
  };
}

async function runCatalog(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const p = parseTokens(
    rest,
    { category: ['分类', 'category', 'cat'], search: ['搜索', 'search', 'kw'] },
    {},
  );
  const sub = String(p.positionals.shift() || '列表').toLowerCase();
  if (['列表', 'list', 'ls'].includes(sub)) {
    const cat = String(p.last('category') || '').trim().toLowerCase();
    const kw = String(p.last('search') || '').trim().toLowerCase();
    let acts = allActivities.slice();
    if (cat) {
      const catKeys = new Set(
        categories
          .filter((c) => c.key.toLowerCase() === cat || c.label.toLowerCase().includes(cat) || c.key.toLowerCase().includes(cat))
          .map((c) => c.key),
      );
      acts = acts.filter((a) => a.category.toLowerCase() === cat || catKeys.has(a.category));
    }
    if (kw) {
      acts = acts.filter((a) =>
        `${a.type} ${a.label} ${a.description || ''}`.toLowerCase().includes(kw),
      );
    }
    if (!acts.length) {
      await ctx.out('没有匹配的组件');
      return { ok: true, message: '0 个组件', result: { total: 0, categories: [], activities: [] } };
    }
    const groups = categories
      .map((c) => {
        const list = acts.filter((a) => a.category === c.key);
        return { category: c.key, label: c.label, count: list.length, activities: list };
      })
      .filter((g) => g.count > 0);
    for (const g of groups) {
      await ctx.out(`${g.label}（${g.count}）`);
      for (const a of g.activities) {
        await ctx.out(`  ${a.type}  ${a.label} — ${String(a.description || '').replace(/\s+/g, ' ').slice(0, 80)}`);
      }
    }
    return {
      ok: true,
      message: `${acts.length} 个组件`,
      result: {
        total: acts.length,
        categories: groups.map((g) => ({ category: g.category, label: g.label, count: g.count })),
        activities: acts.map(catalogEntry),
      },
    };
  }
  if (['说明', '详情', 'show', 'help'].includes(sub)) {
    const type = String(p.positionals[0] || '').trim();
    if (!type) throw new CliUsageError('缺少组件类型，例如：组件 说明 browser.open');
    const act =
      getActivityByType(type) || allActivities.find((a) => a.type.toLowerCase() === type.toLowerCase());
    if (!act) throw new CliUsageError(`未找到组件：${type}（可用「组件 列表」查看）`);
    await ctx.out(`${act.type}  ${act.label}  [${act.category}]`);
    if (act.description) await ctx.out(`说明：${act.description}`);
    if (act.properties?.length) {
      await ctx.out('参数：');
      for (const pr of act.properties) {
        const req = pr.required ? ' *' : '';
        const def = pr.defaultValue !== undefined && pr.defaultValue !== ''
          ? ` 默认=${typeof pr.defaultValue === 'string' ? pr.defaultValue : JSON.stringify(pr.defaultValue)}`
          : '';
        const opts = pr.options?.length ? ` 选项=${pr.options.map((o) => o.value).join('/')}` : '';
        await ctx.out(`  ${pr.name}${req} (${pr.type}) ${pr.label || ''}${def}${opts}`);
      }
    }
    if (act.outputs?.length) {
      await ctx.out('输出：');
      for (const o of act.outputs) await ctx.out(`  ${o.name} (${o.type}) ${o.label || ''}`);
    }
    return { ok: true, message: act.type, result: catalogEntry(act) };
  }
  throw new CliUsageError(`未知子命令：${sub}（可用：列表、说明）`);
}

// ==================== 定时任务 ====================

const WEEK_LABELS: Record<string, number> = {
  '0': 0, '7': 0, '日': 0, '周日': 0, '星期天': 0, '星期日': 0,
  '1': 1, '一': 1, '周一': 1, '星期一': 1,
  '2': 2, '二': 2, '周二': 2, '星期二': 2,
  '3': 3, '三': 3, '周三': 3, '星期三': 3,
  '4': 4, '四': 4, '周四': 4, '星期四': 4,
  '5': 5, '五': 5, '周五': 5, '星期五': 5,
  '6': 6, '六': 6, '周六': 6, '星期六': 6,
};

function isValidCronExpression(expr: string): boolean {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const re = /^(?:[0-9*/,?LW#-]|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)+$/i;
  if (!fields.every((f) => re.test(f))) return false;
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  for (let i = 0; i < 5; i++) {
    for (const token of fields[i].split(',')) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(token);
      if (!m) continue;
      const lo = Number(m[1]);
      const hi = m[2] === undefined ? lo : Number(m[2]);
      if (lo < ranges[i][0] || hi > ranges[i][1] || lo > hi) return false;
    }
  }
  return true;
}

/** 一次性任务的触发时间必须是 Python 调度器 fromisoformat 能解析的 ISO 时间（不接受 2027/01/01 09:00） */
export function isValidIsoFireAt(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(String(text || '').trim());
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? 0);
  const minute = Number(m[5] ?? 0);
  const second = Number(m[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

function describeSchedule(t: any): string {
  switch (t.type) {
    case 'daily': return `每天 ${t.time || '09:00'}`;
    case 'weekly': return `每周${['日', '一', '二', '三', '四', '五', '六'][Number(t.weekday) || 0] || '一'} ${t.time || '09:00'}`;
    case 'interval': return `每 ${t.minutes || 30} 分钟`;
    case 'once': return `仅一次 @ ${t.fireAt || '-'}`;
    case 'cron': return `Cron: ${t.cron || ''}`;
    default: return '-';
  }
}

const SCHEDULE_VALUE_FLAGS: FlagAliases = {
  name: ['名称', 'name'],
  workflow: ['流程', '流程文件', 'workflow', 'workflow-path'],
  type: ['类型', 'type'],
  time: ['时间', 'time'],
  weekday: ['星期', '周几', 'weekday'],
  minutes: ['间隔', '间隔分钟', 'minutes'],
  cron: ['cron', 'cron表达式'],
  fireAt: ['触发时间', 'fire-at', 'fireat', 'fire_at'],
  retryTimes: ['重试', '重试次数', 'retry-times', 'retrytimes', 'retry_times'],
  retryInterval: ['重试间隔', '重试间隔秒', 'retry-interval', 'retryinterval'],
  disableAfter: ['失败停用', '连续失败停用', 'disable-after', 'disableafter'],
};
const SCHEDULE_BOOL_FLAGS: FlagAliases = {
  disabled: ['停用', 'disabled', 'disable'],
  enabled: ['启用', 'enabled', 'enable'],
};

function schedulePayload(p: ParsedTokens, cwd: string, requireCore: boolean): Record<string, any> {
  const payload: Record<string, any> = {};
  const name = p.last('name');
  const workflow = p.last('workflow');
  if (requireCore) {
    if (!name || !String(name).trim()) throw new CliUsageError('缺少任务名称：--名称 <名称>');
    if (!workflow || !String(workflow).trim()) throw new CliUsageError('缺少流程文件：--流程 <流程.rpa.json>');
  }
  if (name !== undefined) payload.name = String(name).trim();
  if (workflow !== undefined) {
    const wf = resolvePath(cwd, workflow);
    payload.workflowPath = wf;
  }
  const type = p.last('type');
  if (type !== undefined) {
    const t = String(type).trim().toLowerCase();
    if (!['daily', 'weekly', 'interval', 'once', 'cron'].includes(t)) {
      throw new CliUsageError(`--类型 不支持：${type}（可用 daily / weekly / interval / once / cron）`);
    }
    payload.type = t;
  }
  const time = p.last('time');
  if (time !== undefined) {
    const text = String(time).trim();
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(text)) {
      throw new CliUsageError(`--时间 需要 HH:MM 格式，收到：${time}`);
    }
    payload.time = text;
  }
  const weekday = p.last('weekday');
  if (weekday !== undefined) {
    const w = WEEK_LABELS[String(weekday).trim()];
    if (w === undefined) throw new CliUsageError(`--星期 不支持：${weekday}（可用 0-7 或 周日/周一…/周六）`);
    payload.weekday = w;
  }
  const minutes = p.last('minutes');
  if (minutes !== undefined) {
    const n = Number(minutes);
    if (!Number.isFinite(n) || n < 1) throw new CliUsageError(`--间隔 需要 ≥1 的分钟数，收到：${minutes}`);
    payload.minutes = Math.round(n);
  }
  const cron = p.last('cron');
  if (cron !== undefined) {
    const text = String(cron).trim();
    if (!text) throw new CliUsageError('--cron 不能为空');
    if (!isValidCronExpression(text)) throw new CliUsageError(`Cron 表达式格式不对：需 5 段「分 时 日 月 周」，例如 0 9 * * 1-5，收到：${cron}`);
    payload.cron = text;
  }
  const fireAt = p.last('fireAt');
  if (fireAt !== undefined) {
    const text = String(fireAt).trim();
    if (!text || !isValidIsoFireAt(text)) {
      throw new CliUsageError(`--触发时间 需要 ISO 时间（如 2027-01-01T09:00 或 2027-01-01 09:00），收到：${fireAt}`);
    }
    payload.fireAt = text;
  }
  const retryTimes = p.last('retryTimes');
  if (retryTimes !== undefined) {
    const n = Number(retryTimes);
    if (!Number.isFinite(n) || n < 0) throw new CliUsageError(`--重试 需要 ≥0 的整数，收到：${retryTimes}`);
    payload.retryTimes = Math.round(n);
  }
  const retryInterval = p.last('retryInterval');
  if (retryInterval !== undefined) {
    const n = Number(retryInterval);
    if (!Number.isFinite(n) || n < 0) throw new CliUsageError(`--重试间隔 需要 ≥0 的秒数，收到：${retryInterval}`);
    payload.retryIntervalSeconds = Math.round(n);
  }
  const disableAfter = p.last('disableAfter');
  if (disableAfter !== undefined) {
    const n = Number(disableAfter);
    if (!Number.isFinite(n) || n < 0) throw new CliUsageError(`--失败停用 需要 ≥0 的整数，收到：${disableAfter}`);
    payload.disableAfterFailures = Math.round(n);
  }
  if (p.flag('disabled')) payload.enabled = false;
  if (p.flag('enabled')) payload.enabled = true;
  return payload;
}

function validateSchedulePayload(payload: Record<string, any>): void {
  const type = payload.type || 'daily';
  if ((type === 'daily' || type === 'weekly') && !payload.time) throw new CliUsageError('请填写触发时间：--时间 HH:MM');
  if (type === 'interval' && (!payload.minutes || payload.minutes < 1)) throw new CliUsageError('请填写间隔分钟数（≥1）：--间隔 <分钟>');
  if (type === 'once' && !payload.fireAt) throw new CliUsageError('请填写触发时间：--触发时间 <ISO 时间>');
  if (type === 'cron') {
    if (!payload.cron) throw new CliUsageError('请填写 Cron 表达式：--cron "0 9 * * 1-5"');
    if (!isValidCronExpression(payload.cron)) throw new CliUsageError('Cron 表达式格式不对：需 5 段「分 时 日 月 周」');
  }
}

function printTaskLine(ctx: ActionCtx, t: any): Promise<void> {
  return ctx.out(
    `${t.id}  [${t.enabled ? '启用' : '停用'}]  ${t.name}  ${describeSchedule(t)}  流程=${t.workflowPath || ''}`,
  );
}

async function runSchedule(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const sched = ctx.electron?.scheduler;
  if (!sched) throw new Error('定时任务需要桌面版后端');
  const p = parseTokens(rest, SCHEDULE_VALUE_FLAGS, SCHEDULE_BOOL_FLAGS);
  const sub = String(p.positionals.shift() || '列表').toLowerCase();

  if (['列表', 'list', 'ls'].includes(sub)) {
    const tasks: any[] = (await sched.list()) || [];
    if (!tasks.length) await ctx.out('暂无定时任务');
    for (const t of tasks) await printTaskLine(ctx, t);
    return { ok: true, message: `${tasks.length} 个定时任务`, result: tasks };
  }
  if (['状态', 'status'].includes(sub)) {
    const st = await sched.status();
    await ctx.out(JSON.stringify(st, null, 2));
    return { ok: true, message: '定时任务状态', result: st };
  }
  if (['新建', 'create', 'add', 'new'].includes(sub)) {
    const payload = schedulePayload(p, ctx.cwd, true);
    payload.type ||= 'daily';
    // 与 GUI 新建任务弹窗的默认值保持一致
    if (payload.type === 'daily' || payload.type === 'weekly') payload.time ??= '09:00';
    if (payload.type === 'weekly') payload.weekday ??= 1;
    if (payload.type === 'interval') payload.minutes ??= 30;
    payload.enabled = payload.enabled !== false;
    payload.retryTimes ??= 0;
    payload.retryIntervalSeconds ??= 30;
    payload.disableAfterFailures ??= 0;
    validateSchedulePayload(payload);
    const task = await sched.create(payload);
    await ctx.out(`已创建定时任务：${task.id}  ${task.name}  ${describeSchedule(task)}`);
    return { ok: true, message: '定时任务已创建', result: task };
  }
  if (['修改', 'update', 'edit'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    if (!id) throw new CliUsageError('缺少任务 ID：定时 修改 <任务ID> [选项]');
    const patch = schedulePayload(p, ctx.cwd, false);
    if (Object.keys(patch).length === 0) throw new CliUsageError('没有要修改的字段');
    if (patch.type && ['daily', 'weekly', 'interval', 'once', 'cron'].includes(patch.type)) {
      // 只校验本次提供的触发参数；缺的字段以原任务为准
      const tasks: any[] = (await sched.list()) || [];
      const old = tasks.find((t) => String(t.id) === id);
      if (!old) throw new CliUsageError(`任务不存在：${id}`);
      validateSchedulePayload({ ...old, ...patch });
    }
    const task = await sched.update(id, patch);
    if (!task) throw new CliUsageError(`任务不存在：${id}`);
    await ctx.out(`已更新定时任务：${task.id}  ${task.name}  ${describeSchedule(task)}`);
    return { ok: true, message: '定时任务已更新', result: task };
  }
  if (['删除', 'remove', 'delete', 'rm'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    if (!id) throw new CliUsageError('缺少任务 ID：定时 删除 <任务ID>');
    const res = await sched.remove(id);
    if (res && res.success === false) throw new Error(res.error || res.message || `删除失败：${id}`);
    await ctx.out(`已删除定时任务：${id}（含运行日志）`);
    return { ok: true, message: '定时任务已删除', result: res };
  }
  if (['启用', 'enable'].includes(sub) || ['停用', 'disable'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    if (!id) throw new CliUsageError(`缺少任务 ID：定时 ${sub} <任务ID>`);
    const enabled = ['启用', 'enable'].includes(sub);
    const task = await sched.toggle(id, enabled);
    if (!task) throw new CliUsageError(`任务不存在：${id}`);
    await ctx.out(`已${enabled ? '启用' : '停用'}定时任务：${task.id}  ${task.name}`);
    return { ok: true, message: `定时任务已${enabled ? '启用' : '停用'}`, result: task };
  }
  if (['立即运行', '运行', 'run', 'run-now'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    if (!id) throw new CliUsageError('缺少任务 ID：定时 立即运行 <任务ID>');
    const tasks: any[] = (await sched.list()) || [];
    const task = tasks.find((t) => String(t.id) === id);
    if (!task) throw new CliUsageError(`任务不存在：${id}`);
    const retryTimes = Math.max(0, Number(task.retryTimes) || 0);
    const wasEnabled = task.enabled !== false;
    let attempt = 1;
    let last: {
      runId: string;
      ok: boolean;
      outcome: 'success' | 'partial' | 'failed' | 'cancelled';
      message: string;
      error: string | null;
      failedSteps: FailedStep[];
      attempt: number;
      totalAttempts: number;
    } | null = null;
    const finishReceipt = async (
      runId: string,
      success: boolean,
      message: string,
      details?: { outcome?: string; failedSteps?: FailedStep[] },
    ) => {
      for (let i = 0; i < 2; i++) {
        try {
          const receipt = details
            ? await sched.runFinished(runId, success, message, details)
            : await sched.runFinished(runId, success, message);
          if (receipt && receipt.success === false) {
            ctx.log('warn', `运行回执被后端拒绝：${receipt.error ?? receipt.message ?? '未知原因'}`);
          }
          return;
        } catch (err: any) {
          if (i === 0) continue;
          ctx.log('warn', `运行回执发送失败：${String(err?.message || err)}`);
        }
      }
    };
    for (;;) {
      let r: any;
      try {
        r = await sched.runNow(id, attempt);
      } catch (err: any) {
        r = { success: false, message: String(err?.message || err) };
      }
      const total = Number(r?.totalAttempts) || retryTimes + 1;
      if (!r?.success) {
        // 首次触发失败（如流程文件缺失）后端已按 attempt 记录失败；与运行失败一样参与重试/自动停用判断
        const msg = String(r?.message || '触发失败');
        await ctx.out(`运行定时任务「${task.name}」（第 ${attempt}/${total} 次尝试）失败：${msg}`);
        last = { runId: '', ok: false, outcome: 'failed', message: msg, error: msg, failedSteps: [], attempt, totalAttempts: total };
        if (msg.includes('已在运行中') || msg.includes('任务不存在')) break;
      } else {
        const runId = String(r.runId || '');
        if (!runId) {
          const msg = '调度器没有返回运行会话 ID';
          await ctx.out(`运行定时任务「${task.name}」（第 ${attempt}/${total} 次尝试）失败：${msg}`);
          last = { runId: '', ok: false, outcome: 'failed', message: msg, error: msg, failedSteps: [], attempt, totalAttempts: total };
        } else {
          let src: any = null;
          try {
            src = await sched.runSource(runId);
          } catch { src = null; }
          if (!src) {
            const msg = '读取运行会话失败';
            await finishReceipt(runId, false, msg);
            last = { runId, ok: false, outcome: 'failed', message: msg, error: msg, failedSteps: [], attempt, totalAttempts: total };
          } else {
            await ctx.out(`运行定时任务「${task.name}」（第 ${attempt}/${total} 次尝试）`);
            let flow: any = null;
            let parseError: string | null = null;
            try {
              flow = JSON.parse(String(src.workflowJson || ''));
            } catch (e: any) {
              parseError = `流程文件解析失败: ${e?.message || e}`;
            }
            if (parseError) {
              await Promise.resolve(sched.runLog(runId, `[error] ${parseError}`)).catch(() => undefined);
              await finishReceipt(runId, false, parseError);
              last = { runId, ok: false, outcome: 'failed', message: parseError, error: parseError, failedSteps: [], attempt, totalAttempts: total };
            } else {
              let error: string | null = null;
              let summary: RunSummary | null = null;
              let engine: WorkflowEngine | null = null;
              const pending: Promise<any>[] = [];
              const recordLog = (level: string, message: string) => {
                ctx.log(level, message);
                pending.push(Promise.resolve(sched.runLog(runId, `[${level}] ${message}`)).catch(() => undefined));
              };
              try {
                engine = new WorkflowEngine();
                engine.load(flow.nodes || [], flow.edges || [], flow.variables || [], flow.elements || []);
                summary = await engine.run({ onLog: recordLog });
              } catch (err: any) {
                error = String(err?.message || err);
              }
              if (pending.length) await Promise.all(pending);
              let outcome: 'success' | 'partial' | 'failed' | 'cancelled' = 'failed';
              let message = '';
              let failedSteps: FailedStep[] = [];
              if (error) {
                outcome = 'failed';
                message = error;
              } else if (engine?.wasStopped() || summary?.outcome === 'stopped') {
                outcome = 'cancelled';
                message = '用户主动停止';
              } else if (summary && summary.failedSteps.length > 0) {
                // 与 GUI SchedulerRunner 对齐：完成但有失败步骤 → partial（按失败参与重试/自动停用）
                outcome = 'partial';
                failedSteps = summary.failedSteps;
                message = runSummaryMessage(summary);
              } else {
                outcome = 'success';
                message = '运行成功';
              }
              if (outcome === 'partial') {
                await finishReceipt(runId, false, message, { outcome: 'partial', failedSteps });
              } else {
                await finishReceipt(runId, outcome === 'success', message);
              }
              last = {
                runId, ok: outcome === 'success', outcome, message,
                error: outcome === 'success' ? null : (error || message),
                failedSteps, attempt, totalAttempts: total,
              };
            }
          }
        }
      }
      if (last.ok) break;
      if (attempt >= (last.totalAttempts || retryTimes + 1)) break;
      // 连续失败达到阈值被自动停用时不再重试（与 GUI 调度器一致）
      if (wasEnabled) {
        try {
          const fresh: any[] = (await sched.list()) || [];
          const cur = fresh.find((t) => String(t.id) === id);
          if (cur && cur.enabled === false) {
            await ctx.out('任务连续失败已自动停用，不再重试');
            break;
          }
        } catch { /* 忽略 */ }
      }
      const rawInterval = Number(task.retryIntervalSeconds);
      const delaySec = Number.isFinite(rawInterval) ? Math.max(0, rawInterval) : 30;
      await ctx.out(`第 ${attempt} 次失败（${last.message}），${delaySec} 秒后自动重试…`);
      if (delaySec > 0) await new Promise((resolve) => setTimeout(resolve, delaySec * 1000));
      attempt += 1;
    }
    const finalOk = !!last?.ok;
    const res = {
      taskId: id,
      taskName: task.name,
      runId: last?.runId || '',
      ok: finalOk,
      outcome: last?.outcome || 'failed',
      message: last?.message || '',
      error: last?.error ?? null,
      failedSteps: last?.failedSteps || [],
      attempt: last?.attempt || 1,
      totalAttempts: last?.totalAttempts || retryTimes + 1,
    };
    return {
      ok: finalOk,
      message: finalOk ? '运行成功' : (last?.message || '运行失败'),
      result: res,
      exitCode: last?.outcome === 'partial' ? 3 : undefined,
    };
  }
  if (['日志', 'logs'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    if (!id) throw new CliUsageError('缺少任务 ID：定时 日志 <任务ID>');
    const tasks: any[] = (await sched.list()) || [];
    if (!tasks.some((t) => String(t.id) === id)) throw new CliUsageError(`任务不存在：${id}`);
    const res = await sched.logs(id);
    const runs: any[] = Array.isArray(res?.runs) ? res.runs : [];
    if (!runs.length) await ctx.out('暂无运行日志');
    else {
      await ctx.out(`日志目录：${res?.dir || ''}`);
      for (const r of runs) {
        await ctx.out(`${r.file}  ${r.success === undefined ? '进行中' : (r.success ? '成功' : '失败')}  ${r.startedAt || ''}  ${r.message || ''}`);
      }
    }
    return { ok: true, message: `${runs.length} 份运行日志`, result: res };
  }
  if (['查看日志', 'read-log', 'log'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    const file = String(p.positionals.shift() || '').trim();
    if (!id || !file) throw new CliUsageError('用法：定时 查看日志 <任务ID> <日志文件名>');
    const tasks: any[] = (await sched.list()) || [];
    if (!tasks.some((t) => String(t.id) === id)) throw new CliUsageError(`任务不存在：${id}`);
    const info = await sched.logs(id);
    const dir = String(info?.dir || '');
    const target = /[\\/]/.test(file) || /^[a-zA-Z]:/.test(file) ? file : `${dir}/${file}`;
    const res = await sched.readLog(target);
    if (!res?.ok) throw new Error(res?.error || '读取日志失败');
    await ctx.out(String(res.content || ''));
    return { ok: true, message: '读取日志完成', result: res };
  }
  if (['清空日志', 'clear-logs'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    if (!id) throw new CliUsageError('缺少任务 ID：定时 清空日志 <任务ID>');
    const tasks: any[] = (await sched.list()) || [];
    if (!tasks.some((t) => String(t.id) === id)) throw new CliUsageError(`任务不存在：${id}`);
    const res = await sched.clearLogs(id);
    if (!res?.ok) throw new Error(res?.error || '清空日志失败');
    await ctx.out(`已清空 ${Number(res.removed) || 0} 份日志`);
    return { ok: true, message: '日志已清空', result: res };
  }
  if (['打开日志目录', 'reveal-logs'].includes(sub)) {
    const id = String(p.positionals.shift() || '').trim();
    if (!id) throw new CliUsageError('缺少任务 ID：定时 打开日志目录 <任务ID>');
    const tasks: any[] = (await sched.list()) || [];
    if (!tasks.some((t) => String(t.id) === id)) throw new CliUsageError(`任务不存在：${id}`);
    const ok = await sched.revealLogs(id);
    await ctx.out(ok ? '已打开日志目录' : '未能打开日志目录');
    return { ok: !!ok, message: ok ? '已打开日志目录' : '打开日志目录失败', result: { id, ok } };
  }
  throw new CliUsageError(`未知子命令：${sub}（可用：列表/状态/新建/修改/删除/启用/停用/立即运行/日志/查看日志/清空日志/打开日志目录）`);
}

// ==================== Python 环境 ====================

const PY_VALUE_FLAGS: FlagAliases = {
  interpreter: ['解释器', 'interpreter'],
  interpreterPath: ['路径', '解释器路径', 'interpreter-path', 'interpreterpath', 'python'],
  mirror: ['镜像', 'mirror', '源'],
  mirrorUrl: ['镜像地址', 'mirror-url', 'mirrorurl'],
  requirements: ['需求', 'requirements', '需求文件'],
  timeout: ['超时', 'timeout', 'timeout-sec'],
};
const PY_BOOL_FLAGS: FlagAliases = {
  refresh: ['刷新', 'refresh'],
  upgrade: ['升级', 'upgrade'],
  user: ['用户', '用户安装', 'user', 'user-site'],
  open: ['打开', 'open'],
};

function pythonInterpreterOpts(p: ParsedTokens): { interpreter: string; interpreterPath: string } {
  let interpreter = String(p.last('interpreter') || 'auto').trim();
  let interpreterPath = String(p.last('interpreterPath') || '').trim();
  // 传完整路径/以 python.exe 结尾时自动按自定义解释器处理
  if (/[\\/]/.test(interpreter) || /\.exe$/i.test(interpreter)) {
    interpreterPath = interpreterPath || interpreter;
    interpreter = 'custom';
  } else if (interpreterPath) {
    interpreter = 'custom';
  }
  return { interpreter, interpreterPath };
}

async function runPython(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const py = ctx.electron?.python;
  if (!py) throw new Error('Python 环境管理需要桌面版后端');
  const p = parseTokens(rest, PY_VALUE_FLAGS, PY_BOOL_FLAGS);
  const sub = String(p.positionals.shift() || '检测').toLowerCase();
  const iopts = pythonInterpreterOpts(p);

  if (['检测', 'detect'].includes(sub)) {
    const res = await py.detect({ ...iopts, refresh: !!p.flag('refresh') });
    if (res?.ok) {
      await ctx.out(`Python 解释器：${res.version || ''}  ${res.exePath || ''}`);
      if (res.realPath && res.realPath !== res.exePath) await ctx.out(`真实路径：${res.realPath}`);
      if (res.label) await ctx.out(`来源：${res.label}`);
      return { ok: true, message: '检测完成', result: res };
    }
    await ctx.out(`未找到可用的 Python：${res?.error || ''}`);
    return { ok: false, message: res?.error || '未找到 Python 解释器', result: res };
  }
  if (['包', '包列表', 'list', 'packages'].includes(sub)) {
    const res = await py.listPackages(iopts);
    const pkgs: any[] = Array.isArray(res?.packages) ? res.packages : [];
    for (const pkg of pkgs) {
      if (typeof pkg === 'string') await ctx.out(pkg);
      else await ctx.out(`${pkg.name || pkg.Name || ''}${pkg.version || pkg.Version ? `==${pkg.version || pkg.Version}` : ''}`);
    }
    if (!pkgs.length) await ctx.out(res?.error || '没有已安装的包');
    // 空环境（0 个包）也是正常成功：以 pip 是否执行成功为准，不按包数量判失败
    const ok = res?.ok !== undefined ? !!res.ok : !res?.error;
    return { ok, message: ok ? `${pkgs.length} 个包` : (res?.error || '读取包列表失败'), result: res };
  }
  if (['安装', 'install', 'add'].includes(sub)) {
    const rawSpecs = [...p.positionals];
    const specs = parsePackageSpecs(rawSpecs.join(' '));
    const requirementsRaw = p.last('requirements');
    const requirements = requirementsRaw
      ? resolvePath(ctx.cwd, requirementsRaw)
      : (specs.requirements ? resolvePath(ctx.cwd, specs.requirements) : '');
    if (!specs.packages.length && !requirements) {
      throw new CliUsageError('缺少要安装的包名，例如：python 安装 requests pandas --镜像 tsinghua（或 --需求 requirements.txt）');
    }
    const mirror = String(p.last('mirror') || '').trim();
    const mirrorUrlRaw = String(p.last('mirrorUrl') || '').trim();
    const mirrorKey = mirror.toLowerCase();
    const allowedMirrors = Object.keys(PYTHON_MIRRORS);
    if (mirrorKey && !allowedMirrors.includes(mirrorKey) && !/^https?:\/\//i.test(mirrorKey)) {
      throw new CliUsageError(`--镜像 不支持：${mirror}（可用 ${allowedMirrors.join(' / ')} 或 http(s) URL）`);
    }
    if (mirrorUrlRaw && !/^https?:\/\//i.test(mirrorUrlRaw)) {
      throw new CliUsageError(`--镜像地址 需要 http(s) URL，收到：${mirrorUrlRaw}`);
    }
    if (mirrorKey === 'custom' && !mirrorUrlRaw) {
      throw new CliUsageError('--镜像 custom 需要同时提供 --镜像地址 <URL>');
    }
    const resolvedMirror = resolveMirrorUrl(
      /^https?:\/\//i.test(mirror) ? mirror : (mirrorKey || (mirrorUrlRaw ? 'custom' : '')),
      mirrorUrlRaw,
    );
    const timeoutSec = Number(p.last('timeout')) || 600;
    const res = await py.pipInstall({
      interpreter: iopts.interpreter,
      interpreterPath: iopts.interpreterPath,
      packages: specs.packages,
      requirements: requirements || '',
      mirrorUrl: resolvedMirror,
      upgrade: p.flag('upgrade'),
      userSite: p.flag('user'),
      timeoutSec,
    });
    if (res?.output) await ctx.out(String(res.output));
    const ok = !!(res?.ok || res?.success);
    const installed: string[] = Array.isArray(res?.installed) ? res.installed : [];
    return {
      ok,
      message: ok ? (installed.length ? `安装完成：${installed.join(', ')}` : 'pip 执行完成') : `安装失败：${String(res?.error || '').slice(0, 200)}`,
      result: res,
    };
  }
  if (['卸载', 'uninstall', 'remove'].includes(sub)) {
    const packages = splitPkgList(p.positionals);
    if (!packages.length) throw new CliUsageError('缺少要卸载的包名，例如：python 卸载 requests');
    const res = await py.pipUninstall({
      interpreter: iopts.interpreter,
      interpreterPath: iopts.interpreterPath,
      packages,
      requirements: '',
      timeoutSec: Number(p.last('timeout')) || 300,
    });
    if (res?.output) await ctx.out(String(res.output));
    const ok = !!(res?.ok || res?.success);
    return {
      ok,
      message: ok ? `已卸载：${(res?.removed || packages).join(', ')}` : `卸载失败：${String(res?.error || '').slice(0, 200)}`,
      result: res,
    };
  }
  if (['模块目录', 'modules-dir', 'modules'].includes(sub)) {
    let dir = '';
    let res: any = null;
    if (p.flag('open')) {
      res = await py.openModulesDir();
      dir = String(res?.dir || '');
    } else {
      const out = await py.modulesDir();
      dir = typeof out === 'string' ? out : String(out?.dir || '');
      res = out;
    }
    await ctx.out(dir);
    return { ok: true, message: dir || '模块目录', result: res };
  }
  if (['打开模块目录', 'open-modules-dir', 'open'].includes(sub)) {
    const res = await py.openModulesDir();
    await ctx.out(String(res?.dir || ''));
    return { ok: res?.ok !== false, message: res?.ok === false ? `打开目录失败：${res?.error || ''}` : '已打开模块目录', result: res };
  }
  throw new CliUsageError(`未知子命令：${sub}（可用：检测/包/安装/卸载/模块目录/打开模块目录）`);
}

// ==================== AI 助手 ====================

const AI_VALUE_FLAGS: FlagAliases = {
  baseUrl: ['地址', 'base-url', 'baseurl', '接口地址'],
  model: ['模型', 'model'],
  apiKey: ['密钥', 'api-key', 'apikey', 'key'],
  temperature: ['温度', 'temperature'],
  timeout: ['超时', 'timeout', 'timeoutsec', 'timeout-sec'],
  system: ['系统', 'system', '系统提示'],
  maxTokens: ['最大输出', 'max-tokens', 'maxtokens', 'max_tokens'],
  out: ['输出', 'out', 'output', '输出文件'],
  current: ['当前流程', 'current', 'current-flow', '当前流程文件'],
  history: ['历史', 'history', '对话历史'],
};
const AI_BOOL_FLAGS: FlagAliases = {
  noInspect: ['不检查页面', 'no-inspect', 'no-inspect-page', 'noinspect'],
  force: ['force', '覆盖', '强制'],
};

function aiCatalog(): any[] {
  return allActivities
    .filter(isNextAvailableActivity)
    .filter((a) => typeof (a as any).type === 'string')
    .map((a) => ({
      type: a.type,
      label: a.label,
      category: a.category,
      description: a.description,
      properties: (a.properties || []).map((pr) => ({
        name: pr.name,
        label: pr.label,
        type: pr.type,
        required: !!pr.required,
        defaultValue: pr.defaultValue,
        placeholder: pr.placeholder,
        description: pr.description,
        group: pr.group,
        options: pr.options ? pr.options.map((o) => ({ label: o.label, value: o.value })) : undefined,
      })),
      outputs: (a.outputs || []).map((o) => ({ name: o.name, label: o.label, type: o.type })),
    }));
}

function printAiConfig(ctx: ActionCtx, c: any): Promise<void> {
  return ctx.out(
    `AI 配置：\n  Base URL：${c?.baseUrl || ''}\n  模型：${c?.model || ''}\n  温度：${c?.temperature ?? ''}\n  超时：${c?.timeoutSec ?? ''} 秒\n  API Key：${c?.hasKey ? `已配置（${c?.apiKeyMasked || '******'}）` : '未配置'}\n  配置文件：${c?.configPath || ''}`,
  );
}

async function fileExists(ctx: ActionCtx, abs: string): Promise<boolean> {
  try {
    if (ctx.electron?.fsExists) {
      const st = await ctx.electron.fsExists(abs);
      return !!st?.exists;
    }
    await ctx.electron.readFile(abs, 'utf-8');
    return true;
  } catch {
    return false;
  }
}

async function aiGenerateFlow(
  ctx: ActionCtx,
  ai: any,
  opts: { instruction: string; currentWorkflow?: any; inspectPage: boolean; outArg?: string; force?: boolean },
): Promise<ActionOutcome> {
  const res = await ai.generateWorkflow({
    instruction: opts.instruction,
    activities: aiCatalog(),
    inspectPage: opts.inspectPage,
    currentWorkflow: opts.currentWorkflow,
  });
  const normalized = normalizeAiFlow(res?.flow);
  const warnings: string[] = normalized?.warnings || [];
  for (const w of warnings) ctx.log('warn', `流程预检: ${w}`);
  if (opts.outArg !== undefined) {
    const outAbs = resolvePath(ctx.cwd, String(opts.outArg || ''));
    if (!outAbs) throw new CliUsageError('--输出 不能为空');
    if (!opts.force && await fileExists(ctx, outAbs)) {
      throw new CliUsageError(`目标文件已存在：${outAbs}（使用 --force 覆盖）`);
    }
    const workflow = normalized.workflow as any;
    const payload = {
      ...workflow,
      nodes: workflow.nodes || [],
      edges: workflow.edges || [],
      variables: workflow.variables || [],
      elements: workflow.elements || [],
      updatedAt: nowIso(),
    };
    await ctx.electron.writeFile(outAbs, JSON.stringify(payload, null, 2) + '\n', { mode: 'overwrite', encoding: 'utf-8' });
    await ctx.out(`已生成流程并写入：${outAbs}（${(payload.nodes || []).length} 个节点）`);
    return {
      ok: true,
      message: '流程已生成',
      result: {
        outPath: outAbs,
        name: payload.name || '',
        nodeCount: (payload.nodes || []).length,
        warnings,
        model: res?.model || '',
        usage: res?.usage || {},
      },
    };
  }
  await ctx.out(JSON.stringify(normalized.workflow, null, 2));
  return {
    ok: true,
    message: '流程已生成',
    result: { workflow: normalized.workflow, warnings, model: res?.model || '', usage: res?.usage || {} },
  };
}

function aiCatalogText(catalog: any[]): string {
  return catalog.map((a) => {
    const props = (a.properties || []).map((p: any) => {
      let s = `${p.name}${p.required ? '*' : ''}「${String(p.label || '').slice(0, 30)}」:${p.type}`;
      if (p.options?.length) s += `[${p.options.map((o: any) => o.value).join('/')}]`;
      if (p.defaultValue !== undefined && p.defaultValue !== '') {
        const dv = typeof p.defaultValue === 'string' ? p.defaultValue : JSON.stringify(p.defaultValue);
        s += ` 默认=${String(dv).slice(0, 24)}`;
      }
      if (p.description) s += ` 说明=${String(p.description).replace(/\s+/g, ' ').slice(0, 50)}`;
      return s;
    }).join('; ');
    const outs = (a.outputs || []).map((o: any) => `${o.name}(${o.label || ''})`).join(',');
    return `- ${a.type} | ${a.label} | ${String(a.description || '').replace(/\s+/g, ' ').slice(0, 70)} | 参数: ${props} | 输出: ${outs}`;
  }).join('\n');
}

function aiFlowSummary(flow: any): string {
  try {
    if (!flow || !Array.isArray(flow.nodes) || flow.nodes.length <= 1) return '';
    const data = {
      name: flow.name || '',
      nodes: flow.nodes.map((n: any) => ({ id: n.id, type: n.data?.activityType, label: n.data?.label })),
      edges: (flow.edges || []).map((e: any) => ({ source: e.source, target: e.target, sourceHandle: e.sourceHandle })),
    };
    return JSON.stringify(data).slice(0, 3500);
  } catch {
    return '';
  }
}

function buildChatSystem(system: string, catalog: any[], flow: any): string {
  const defaultSystem = 'You are the DictaScript automation assistant. Be concise and executable; only use activityType and parameter names from the provided real component catalog, and never invent components or fields. When a flow is involved, list each step in order with its activityType and key parameters, covering every step needed to complete the task (open/input/wait/extract/output).';
  const parts = [String(system || '').trim() || defaultSystem];
  parts.push('【当前 DictaScript 真实可用组件清单（回答里推荐组件/写配置时只能使用清单中的 type 与参数名；不要编造不存在的组件或字段）】\n' + aiCatalogText(catalog));
  const summary = aiFlowSummary(flow);
  if (summary) parts.push('【当前画布流程摘要】' + summary);
  parts.push('【回答要求】用户问「最少需要哪些组件/步骤」时，必须按顺序列出完成整个任务的每一步（不能只给打开和打日志而漏掉提取/输入/等待等步骤）；流程 JSON 必须用 WorkflowData 节点结构：节点是 {"id","type":"base"|"startEnd","position","data":{"label","activityType","config"}}，连线是 {"id","source","target","sourceHandle"}；主流程节点用 type:"base"，开始/结束用 type:"startEnd"。不确定页面结构时说明需要用网页快照或先拾取，不要假设旧版选择器。');
  return parts.filter(Boolean).join('\n\n');
}

async function runAi(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const ai = ctx.next?.ai;
  if (!ai) throw new Error('AI 助手需要桌面版后端');
  const p = parseTokens(rest, AI_VALUE_FLAGS, AI_BOOL_FLAGS);
  const sub = String(p.positionals.shift() || '配置').toLowerCase();

  if (['配置', 'config', 'show'].includes(sub)) {
    const c = await ai.getConfig();
    await printAiConfig(ctx, c);
    return { ok: true, message: 'AI 配置', result: c };
  }
  if (['设置', 'set', 'save'].includes(sub)) {
    const patch: Record<string, any> = {};
    const baseUrl = p.last('baseUrl');
    const model = p.last('model');
    const apiKey = p.last('apiKey');
    const temperature = p.last('temperature');
    const timeout = p.last('timeout');
    if (baseUrl !== undefined) patch.baseUrl = baseUrl.trim();
    if (model !== undefined) patch.model = model.trim();
    if (apiKey !== undefined) patch.apiKey = apiKey;
    if (temperature !== undefined) {
      const n = Number(temperature);
      if (!Number.isFinite(n)) throw new CliUsageError(`--温度 需要数字，收到：${temperature}`);
      patch.temperature = n;
    }
    if (timeout !== undefined) {
      const n = Number(timeout);
      if (!Number.isFinite(n)) throw new CliUsageError(`--超时 需要数字，收到：${timeout}`);
      patch.timeoutSec = n;
    }
    if (Object.keys(patch).length === 0) {
      throw new CliUsageError('没有要修改的配置，例如：ai 设置 --地址 https://api.deepseek.com/v1 --模型 deepseek-chat --密钥 sk-xxx');
    }
    const c = await ai.setConfig(patch);
    await printAiConfig(ctx, c);
    return { ok: true, message: 'AI 配置已保存', result: c };
  }
  if (['模型列表', '模型', 'models', 'list-models'].includes(sub)) {
    const res = await ai.listModels({
      baseUrl: String(p.last('baseUrl') || ''),
      apiKey: String(p.last('apiKey') || ''),
    });
    const models: string[] = Array.isArray(res?.models) ? res.models : [];
    await ctx.out(models.length ? models.join('\n') : '未返回模型');
    return { ok: true, message: `${models.length} 个模型`, result: res };
  }
  if (['测试连接', '测试', 'test'].includes(sub)) {
    const res = await ai.testConnection();
    if (res?.ok) await ctx.out(`连接成功：模型 ${res.model || ''}，回复「${res.reply || ''}」，耗时 ${res.elapsedMs ?? 0}ms`);
    else await ctx.out(`连接失败：${res?.error || ''}`);
    return { ok: !!res?.ok, message: res?.ok ? '连接成功' : (res?.error || '连接失败'), result: res };
  }
  if (['对话', 'chat', 'ask'].includes(sub)) {
    const prompt = p.positionals.join(' ').trim();
    if (!prompt) throw new CliUsageError('缺少提示词，例如：ai 对话 "介绍一下 DictaScript"');
    let history: any[] = [];
    const historyRaw = p.last('history');
    if (historyRaw !== undefined) {
      try {
        const parsed = JSON.parse(historyRaw);
        if (!Array.isArray(parsed)) throw new Error('不是数组');
        history = parsed.filter((m) => m && ['user', 'assistant', 'system'].includes(m.role) && m.content != null)
          .map((m) => ({ role: m.role, content: String(m.content) }));
      } catch (e: any) {
        throw new CliUsageError(`--历史 需要 JSON 数组（[{"role":"user","content":"..."}]）：${e?.message || e}`);
      }
    }
    let flow: any = undefined;
    const currentRaw = p.last('current');
    if (currentRaw) flow = (await loadFlowFile(ctx, currentRaw)).flow;
    const res = await ai.chat({
      prompt,
      system: buildChatSystem(String(p.last('system') || ''), aiCatalog(), flow),
      history,
      temperature: p.last('temperature') !== undefined ? Number(p.last('temperature')) : undefined,
      timeoutSec: p.last('timeout') !== undefined ? Number(p.last('timeout')) : undefined,
      maxTokens: p.last('maxTokens') !== undefined ? Number(p.last('maxTokens')) : undefined,
    });
    await ctx.out(String(res?.content ?? ''));
    return { ok: true, message: '对话完成', result: res };
  }
  if (['生成流程', '生成', 'generate', 'gen'].includes(sub)) {
    const instruction = p.positionals.join(' ').trim();
    if (!instruction) throw new CliUsageError('缺少流程需求描述，例如：ai 生成流程 "打开百度搜索天气" --输出 weather.rpa.json');
    let currentWorkflow: any = undefined;
    const currentRaw = p.last('current');
    if (currentRaw) {
      const abs = resolvePath(ctx.cwd, currentRaw);
      let text: any;
      try {
        text = await ctx.electron.readFile(abs, 'utf-8');
      } catch (e: any) {
        throw new CliUsageError(`读取当前流程文件失败（${abs}）：${e?.message || e}`);
      }
      try {
        currentWorkflow = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
      } catch (e: any) {
        throw new CliUsageError(`当前流程文件解析失败（${abs}）：${e?.message || e}`);
      }
    }
    return aiGenerateFlow(ctx, ai, {
      instruction,
      currentWorkflow,
      inspectPage: !p.flag('noInspect'),
      outArg: p.last('out'),
      force: p.flag('force'),
    });
  }
  if (['修复', 'repair', 'fix'].includes(sub)) {
    const flowArg = String(p.positionals.shift() || '').trim();
    const problem = p.positionals.join(' ').trim();
    if (!flowArg) throw new CliUsageError('用法：ai 修复 <流程文件> <问题描述> [--输出 <文件>]');
    if (!problem) throw new CliUsageError('缺少问题描述，例如：ai 修复 flow.rpa.json "第2步点击超时" --输出 fixed.rpa.json');
    const abs = resolvePath(ctx.cwd, flowArg);
    let text: any;
    try {
      text = await ctx.electron.readFile(abs, 'utf-8');
    } catch (e: any) {
      throw new CliUsageError(`读取流程文件失败（${abs}）：${e?.message || e}`);
    }
    let currentWorkflow: any;
    try {
      currentWorkflow = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
    } catch (e: any) {
      throw new CliUsageError(`流程文件解析失败（${abs}）：${e?.message || e}`);
    }
    const instruction = `请修复以下流程在运行中失败的步骤：${problem}。尽量只修改有问题的节点，保持其余结构、组件类型和配置不变。`;
    return aiGenerateFlow(ctx, ai, {
      instruction,
      currentWorkflow,
      inspectPage: !p.flag('noInspect'),
      outArg: p.last('out'),
      force: p.flag('force'),
    });
  }
  throw new CliUsageError(`未知子命令：${sub}（可用：配置/设置/模型列表/测试连接/对话/生成流程/修复）`);
}

// ==================== 浏览器 ====================

async function runBrowser(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const electron = ctx.electron;
  const p = parseTokens(rest, {}, {});
  const sub = String(p.positionals.shift() || '检测').toLowerCase();

  if (['检测', 'diagnose', 'status', '状态'].includes(sub)) {
    if (!electron?.diagnoseBrowserExtension) throw new Error('浏览器检测需要桌面版后端');
    const res = await electron.diagnoseBrowserExtension();
    await ctx.out(res?.success ? '外部浏览器已就绪（无需安装插件）' : '外部浏览器检查未通过');
    for (const s of res?.steps || []) {
      await ctx.out(`  ${s.ok ? '✓' : '✗'} ${s.name}${s.detail ? `：${s.detail}` : ''}`);
    }
    return { ok: res?.success !== false, message: res?.success ? '浏览器检测通过' : '浏览器检测未通过', result: res };
  }
  if (['启动', 'start', 'launch'].includes(sub) || ['拾取', 'pick'].includes(sub)) {
    if (!electron?.launchBrowserWithExtension) throw new Error('启动浏览器需要桌面版后端');
    let kind = '';
    if (['拾取', 'pick'].includes(sub)) {
      try {
        const st: any = await electron.browser?.externalStatus?.();
        kind = st?.browsers?.edge ? 'edge' : (st?.browsers?.chrome ? 'chrome' : 'chromium');
      } catch {
        kind = 'chromium';
      }
    } else {
      const raw = String(p.positionals.shift() || '').trim().toLowerCase();
      if (['edge', '外部edge'].includes(raw)) kind = 'edge';
      else if (['chrome', '外部chrome'].includes(raw)) kind = 'chrome';
      else if (['chromium', '内置', '内置chromium', 'internal'].includes(raw)) kind = 'chromium';
      else throw new CliUsageError('请指定浏览器：edge / chrome / 内置（例如：浏览器 启动 edge）');
    }
    const res = await electron.launchBrowserWithExtension(kind);
    const label = kind === 'edge' ? 'Edge' : kind === 'chrome' ? 'Chrome' : '内置 Chromium';
    await ctx.out(res?.success ? `${label} 已就绪` : `启动 ${label} 失败`);
    for (const s of res?.steps || []) {
      await ctx.out(`  ${s.ok ? '✓' : '✗'} ${s.name}${s.detail ? `：${s.detail}` : ''}`);
    }
    return { ok: res?.success !== false, message: res?.success ? `${label} 已就绪` : `启动 ${label} 失败`, result: { kind, ...res } };
  }
  throw new CliUsageError(`未知子命令：${sub}（可用：检测、状态、启动 <edge|chrome|内置>、拾取）`);
}

// ==================== 录制 ====================

const REC_VALUE_FLAGS: FlagAliases = {
  duration: ['时长', 'duration', 'seconds', '秒'],
  out: ['输出', 'out', 'output', '输出文件'],
};
const REC_BOOL_FLAGS: FlagAliases = {
  noMouse: ['不含鼠标', 'no-mouse', 'nomouse'],
  noKeyboard: ['不含键盘', 'no-keyboard', 'nokeyboard'],
  noScroll: ['不含滚轮', 'no-scroll', 'noscroll'],
  force: ['force', '覆盖', '强制'],
};

async function runRecord(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const rec = ctx.next?.recorder;
  if (!rec) throw new Error('录制需要桌面版后端');
  const p = parseTokens(rest, REC_VALUE_FLAGS, REC_BOOL_FLAGS);
  const outArg = String(p.last('out') ?? p.positionals[0] ?? '').trim();
  if (!outArg) throw new CliUsageError('缺少输出流程文件路径，例如：录制 out.rpa.json --时长 5（或录制 out.rpa.json 后在终端按回车停止）');
  const outAbs = resolvePath(ctx.cwd, outArg);
  if (!p.flag('force') && await fileExists(ctx, outAbs)) {
    throw new CliUsageError(`目标文件已存在：${outAbs}（使用 --force 覆盖）`);
  }
  const durationRaw = p.last('duration');
  let durationSec = 0;
  if (durationRaw !== undefined) {
    const n = Number(durationRaw);
    if (!Number.isFinite(n) || n <= 0) throw new CliUsageError(`--时长 需要正数秒数，收到：${durationRaw}`);
    durationSec = n;
  }
  await rec.start({
    includeMouse: !p.flag('noMouse'),
    includeKeyboard: !p.flag('noKeyboard'),
    includeScroll: !p.flag('noScroll'),
  });
  await ctx.out(durationSec
    ? `开始录制桌面操作，持续 ${durationSec} 秒…`
    : '开始录制桌面操作… 回到终端按回车停止（或按 Ctrl+C 取消）');
  let prompted = false;
  try {
    if (durationSec) {
      await new Promise((resolve) => setTimeout(resolve, durationSec * 1000));
    } else {
      prompted = true;
      try {
        await ctx.api.prompt?.('');
      } catch { /* stdin 结束也按停止处理 */ }
    }
  } catch (err) {
    try { await rec.stop(); } catch { /* ignore */ }
    throw err;
  }
  const stopped = await rec.stop();
  let steps: DesktopRecordedStep[] = Array.isArray(stopped?.steps) ? stopped.steps.slice() : [];
  if (prompted && steps.length > 0) {
    // 按回车停止录制时，这次 Enter 本身也会被录进去：去掉末尾的空 Enter 按键步
    const last = steps[steps.length - 1] as any;
    const key = String(last?.key || '').toLowerCase();
    const mods = Array.isArray(last?.mods) ? last.mods.filter(Boolean) : [];
    if (last?.kind === 'key' && mods.length === 0 && ['enter', 'return'].includes(key)) {
      steps = steps.slice(0, -1);
    }
  }
  const generated = generateWorkflowFromDesktopSteps(steps);
  if (!generated.nodes.length) {
    throw new Error(`没有录到可转换的操作（事件 ${Number(stopped?.eventCount) || 0} 个）；请确认录制期间在目标窗口里做了操作`);
  }
  const name = fileStem(outAbs);
  const now = nowIso();
  const workflow = {
    id: genId('wf'),
    name,
    description: '桌面录制生成',
    nodes: generated.nodes,
    edges: generated.edges,
    variables: [],
    elements: [],
    createdAt: now,
    updatedAt: now,
  };
  await ctx.electron.writeFile(outAbs, JSON.stringify(workflow, null, 2) + '\n', { mode: 'overwrite', encoding: 'utf-8' });
  await ctx.out(`已生成流程：${outAbs}（捕获 ${Number(stopped?.eventCount) || 0} 个事件，归并 ${generated.stepCount ?? steps.length} 步，${generated.nodes.length} 个节点）`);
  return {
    ok: true,
    message: '录制完成',
    result: {
      outPath: outAbs,
      name,
      eventCount: Number(stopped?.eventCount) || 0,
      stepCount: generated.stepCount ?? steps.length,
      nodeCount: generated.nodes.length,
      droppedOwnAppClicks: generated.droppedOwnAppClicks || 0,
    },
  };
}


// ==================== 流程变量管理（变量面板） ====================

const VAR_VALUE_FLAGS: FlagAliases = {
  name: ['名称', 'name', '变量名'],
  type: ['类型', 'type'],
  defaultValue: ['默认值', 'default', 'default-value', 'defaultvalue', '值', 'value'],
  desc: ['说明', '描述', 'description', 'desc'],
};
const VAR_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'page', 'element'];

async function loadFlowFile(ctx: ActionCtx, fileArg: string): Promise<{ abs: string; flow: any; original: any }> {
  const abs = resolvePath(ctx.cwd, fileArg);
  if (!abs) throw new CliUsageError('缺少流程文件路径');
  let text = '';
  try {
    text = await ctx.electron.readFile(abs, 'utf-8');
  } catch (e: any) {
    throw new CliUsageError(`读取流程文件失败（${abs}）：${e?.message || e}`);
  }
  let flow: any;
  try {
    flow = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
  } catch (e: any) {
    throw new CliUsageError(`流程文件解析失败（${abs}）：${e?.message || e}`);
  }
  if (!flow || typeof flow !== 'object' || !Array.isArray(flow.nodes)) {
    throw new CliUsageError(`流程文件无效（缺少 nodes 数组）：${abs}`);
  }
  if (!Array.isArray(flow.variables)) flow.variables = [];
  if (!Array.isArray(flow.elements)) flow.elements = [];
  // original = 磁盘上的原样内容（不做规范化），用于记录撤销历史和判断文件是否被别处改过
  return { abs, flow, original: JSON.parse(text) };
}

async function saveFlowFile(
  ctx: ActionCtx,
  abs: string,
  flow: any,
  history?: { original: any; label: string },
): Promise<void> {
  if (flow && typeof flow === 'object') flow.updatedAt = nowIso();
  if (history) {
    const snapshot = JSON.parse(JSON.stringify(flow));
    await ctx.electron.writeFile(abs, JSON.stringify(flow, null, 2) + '\n', { mode: 'overwrite', encoding: 'utf-8' });
    try {
      await pushHistory(ctx, abs, history.original, snapshot, history.label);
    } catch (e: any) {
      ctx.log('warn', `History not recorded (undo unavailable for this change): ${e?.message || e}`);
    }
    return;
  }
  await ctx.electron.writeFile(abs, JSON.stringify(flow, null, 2) + '\n', { mode: 'overwrite', encoding: 'utf-8' });
}

// ==================== 撤销 / 重做（GUI 撤销栈的文件级实现） ====================

/** 与 GUI 撤销栈上限一致 */
const HISTORY_LIMIT = 50;

interface HistoryEntry {
  at: string;
  /** initial = 第一次 CLI 修改前的文件；external = 两次 CLI 操作之间被别处保存过；edit = 一次 CLI 修改之后 */
  kind: 'initial' | 'external' | 'edit';
  /** 产生这一状态的 CLI 操作（如 `nodes add browser.open`） */
  label: string;
  /** 文件内容指纹，用来发现流程在历史之外被改过 */
  hash: string;
  flow: any;
}

interface HistoryFile {
  version: 1;
  entries: HistoryEntry[];
  /** 当前磁盘文件对应的条目；-1 = 还没有历史 */
  index: number;
}

/** 历史侧车文件：`flow.rpa.json` → `flow.rpa.history.json`，跟流程文件放在一起 */
export function historyPathOf(abs: string): string {
  return /\.json$/i.test(abs) ? abs.replace(/\.json$/i, '.history.json') : `${abs}.history.json`;
}

export function flowHash(flow: any): string {
  let text: string;
  try { text = JSON.stringify(flow) ?? ''; } catch { return ''; }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ ((c + i) & 0xff), 16777619) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

async function readHistory(ctx: ActionCtx, abs: string): Promise<{ file: string; data: HistoryFile } | null> {
  const file = historyPathOf(abs);
  let text = '';
  try {
    text = await ctx.electron.readFile(file, 'utf-8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
    if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) {
      const index = Number.isInteger(parsed.index) ? parsed.index : -1;
      return { file, data: { version: 1, entries: parsed.entries, index } };
    }
  } catch { /* 损坏的历史文件当作没有历史 */ }
  return null;
}

async function writeHistory(ctx: ActionCtx, file: string, data: HistoryFile): Promise<void> {
  await ctx.electron.writeFile(file, JSON.stringify(data, null, 2) + '\n', { mode: 'overwrite', encoding: 'utf-8' });
}

/**
 * 一次会改文件的 CLI 操作写完新流程后调用。entries[index] 永远等于磁盘上的文件：
 *  - 没有历史，或磁盘内容和 entries[index] 对不上（GUI/别的工具保存过）→ 先把改前状态如实记一条，
 *    撤销不会跨过那次外部修改；改之前的状态也会被记下，第一次 undo 能回到第一步之前。
 *  - 丢弃 index 之后的条目（撤销后再修改就没有可重做的了，与 GUI 一致）。
 */
async function pushHistory(ctx: ActionCtx, abs: string, original: any, flow: any, label: string): Promise<void> {
  let entries: HistoryEntry[] = [];
  let index = -1;
  const existing = await readHistory(ctx, abs);
  if (existing) { entries = existing.data.entries; index = existing.data.index; }
  if (index < -1 || index >= entries.length) { entries = []; index = -1; }
  const now = nowIso();
  const originalHash = flowHash(original);
  const current = index >= 0 ? entries[index] : null;
  if (!current || current.hash !== originalHash) {
    entries = entries.slice(0, index + 1);
    entries.push({
      at: now, kind: current ? 'external' : 'initial',
      label: current ? label : '', hash: originalHash, flow: original,
    });
    index = entries.length - 1;
  }
  entries = entries.slice(0, index + 1);
  entries.push({ at: now, kind: 'edit', label, hash: flowHash(flow), flow });
  index = entries.length - 1;
  while (entries.length > HISTORY_LIMIT) { entries.shift(); index -= 1; }
  await writeHistory(ctx, historyPathOf(abs), { version: 1, entries, index });
}

function describeEntry(entry: HistoryEntry): string {
  if (entry.kind === 'initial') return 'initial state (before any CLI edit)';
  if (entry.kind === 'external') return `state saved outside the CLI (before "${entry.label}")`;
  return `state after "${entry.label}"`;
}

const HISTORY_BOOL_FLAGS: FlagAliases = { force: ['force', '强制'] };

/** `dicta history <flow-file>` / `dicta undo <flow-file>` / `dicta redo <flow-file>`（Rust 把 undo/redo 转成 history 子命令） */
async function runHistory(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const p = parseTokens(rest, {}, HISTORY_BOOL_FLAGS);
  // `history <flow-file>` 等价于 `history list <flow-file>`：第一个位置参数不是子命令时就当文件
  const HISTORY_SUBS = new Set(['list', 'ls', 'log', 'undo', 'redo', 'clear', 'reset', '清空']);
  let sub = String(p.positionals[0] || 'list').toLowerCase();
  if (HISTORY_SUBS.has(sub)) p.positionals.shift();
  else sub = 'list';
  const fileArg = String(p.positionals.shift() || '').trim();
  if (!fileArg) throw new CliUsageError('Missing flow file, e.g. undo flow.rpa.json');
  const abs = resolvePath(ctx.cwd, fileArg);
  const historyFile = historyPathOf(abs);
  const hist = await readHistory(ctx, abs);

  if (['list', 'ls', 'log'].includes(sub)) {
    if (!hist || hist.data.entries.length === 0) {
      await ctx.out('No history (nothing to undo)');
      return { ok: true, message: 'No history', result: { file: abs, historyFile, index: -1, entries: [] } };
    }
    await ctx.out(`History: ${hist.data.entries.length} entries (${hist.file})`);
    for (let i = hist.data.entries.length - 1; i >= 0; i--) {
      const e = hist.data.entries[i];
      const mark = i === hist.data.index ? '*' : ' ';
      const redoable = i > hist.data.index ? '  (redoable)' : '';
      await ctx.out(`${mark} ${i}. ${e.at}  ${describeEntry(e)}${redoable}`);
    }
    return {
      ok: true,
      message: `${hist.data.entries.length} entries`,
      result: {
        file: abs, historyFile: hist.file, index: hist.data.index,
        entries: hist.data.entries.map((e) => ({ at: e.at, kind: e.kind, label: e.label })),
      },
    };
  }
  if (['clear', 'reset', '清空'].includes(sub)) {
    await writeHistory(ctx, historyFile, { version: 1, entries: [], index: -1 });
    await ctx.out('History cleared');
    return { ok: true, message: 'History cleared', result: { file: abs, historyFile } };
  }
  if (!['undo', 'redo'].includes(sub)) {
    throw new CliUsageError(`Unknown subcommand: ${sub} (available: list/undo/redo/clear)`);
  }

  // 磁盘文件的指纹要用原样内容算（loadFlowFile 会补 variables/elements 数组，规范化后的对象指纹会变）
  const { abs: flowAbs, original } = await loadFlowFile(ctx, fileArg);
  const diskHash = flowHash(original);
  const index = hist?.data.index ?? -1;
  const targetIndex = index + (sub === 'undo' ? -1 : 1);
  const nothing = { file: flowAbs, historyFile, index };
  if (!hist || targetIndex < 0 || targetIndex >= hist.data.entries.length) {
    return { ok: false, message: sub === 'undo' ? 'Nothing to undo' : 'Nothing to redo', result: nothing };
  }
  const current = hist.data.entries[index];
  if (current && current.hash !== diskHash && !p.flag('force')) {
    return {
      ok: false,
      message: `Flow file was saved outside the CLI after "${current.label || 'the last history entry'}"; `
        + `undoing would discard those changes. Re-run with --force to ${sub} anyway.`,
      result: { ...nothing, lastEntry: describeEntry(current) },
    };
  }
  const target = hist.data.entries[targetIndex];
  await ctx.electron.writeFile(flowAbs, JSON.stringify(target.flow, null, 2) + '\n', { mode: 'overwrite', encoding: 'utf-8' });
  await writeHistory(ctx, hist.file, { version: 1, entries: hist.data.entries, index: targetIndex });
  const action = sub === 'undo' ? 'Undone' : 'Redone';
  const changed = sub === 'undo' ? current.label : target.label;
  await ctx.out(`${action}: ${changed}`);
  await ctx.out(`Now at: ${describeEntry(target)}`);
  return {
    ok: true,
    message: `${action}: ${changed}`,
    result: {
      file: flowAbs, historyFile: hist.file, index: targetIndex,
      canUndo: targetIndex > 0,
      canRedo: targetIndex < hist.data.entries.length - 1,
      nodes: Array.isArray(target.flow?.nodes) ? target.flow.nodes.length : 0,
    },
  };
}

function coerceVarDefaultByType(type: string, raw: string): any {
  const t = String(type || 'string');
  if (t === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new CliUsageError(`变量类型 number 的默认值需要数字，收到：${raw}`);
    return n;
  }
  if (t === 'boolean') {
    const s = raw.trim().toLowerCase();
    if (['true', '是', '1', 'yes', 'y'].includes(s)) return true;
    if (['false', '否', '0', 'no', 'n'].includes(s)) return false;
    throw new CliUsageError(`变量类型 boolean 的默认值需要 true/false，收到：${raw}`);
  }
  if (t === 'object' || t === 'array') {
    let v: any;
    try { v = JSON.parse(raw); } catch (e: any) { throw new CliUsageError(`变量类型 ${t} 的默认值需要 JSON：${e?.message || e}`); }
    if (t === 'object' && (!v || typeof v !== 'object' || Array.isArray(v))) throw new CliUsageError(`变量类型 object 需要 JSON 对象，收到：${raw}`);
    if (t === 'array' && !Array.isArray(v)) throw new CliUsageError(`变量类型 array 需要 JSON 数组，收到：${raw}`);
    return v;
  }
  return raw;
}

function renameVariableRefs(value: any, oldName: string, newName: string): any {
  if (typeof value === 'string') {
    if (!value.includes('{{')) return value;
    const esc = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const token = new RegExp(`(^|[^.\\p{L}\\p{N}_])${esc}(?=$|[^\\p{L}\\p{N}_])`, 'gu');
    return value.replace(/\{\{([^{}]+)\}\}/g, (_whole, expr: string) =>
      `{{${expr.replace(token, (_m: string, pre: string) => pre + newName)}}}`);
  }
  if (Array.isArray(value)) return value.map((v) => renameVariableRefs(v, oldName, newName));
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    let changed = false;
    for (const [k, v] of Object.entries(value)) {
      const next = renameVariableRefs(v, oldName, newName);
      out[k] = next;
      if (next !== v) changed = true;
    }
    return changed ? out : value;
  }
  return value;
}

async function runVars(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const p = parseTokens(rest, VAR_VALUE_FLAGS, {});
  const sub = String(p.positionals.shift() || '列表').toLowerCase();
  const fileArg = String(p.positionals.shift() || '').trim();
  if (!fileArg) throw new CliUsageError('缺少流程文件路径，例如：变量 列表 flow.rpa.json');
  const { abs, flow, original } = await loadFlowFile(ctx, fileArg);
  const vars: any[] = flow.variables;

  if (['列表', 'list', 'ls'].includes(sub)) {
    if (!vars.length) await ctx.out('暂无变量');
    for (const v of vars) {
      await ctx.out(`${v.name}\t${v.type || 'string'}\t默认值=${v.defaultValue === undefined ? '' : JSON.stringify(v.defaultValue)}${v.description ? `\t${v.description}` : ''}`);
    }
    return { ok: true, message: `${vars.length} 个变量`, result: vars };
  }
  if (['新增', 'add', 'new'].includes(sub)) {
    const name = String(p.last('name') || p.positionals.shift() || '').trim();
    if (!name) throw new CliUsageError('缺少变量名：--名称 <变量名>');
    const existing = vars.find((v) => v.name === name);
    // upsert 已有变量时，未提供的 --类型 / --默认值 / --说明 保留原值，避免无意清空或把类型改回 string
    const typeRaw = p.last('type') !== undefined
      ? String(p.last('type')).trim().toLowerCase()
      : String(existing?.type || 'string').trim().toLowerCase();
    if (!VAR_TYPES.includes(typeRaw)) throw new CliUsageError(`变量类型不支持：${typeRaw}（可用 ${VAR_TYPES.join(' / ')}）`);
    const rawDefault = p.last('defaultValue');
    const defaultValue = rawDefault === undefined
      ? (existing ? existing.defaultValue : '')
      : coerceVarDefaultByType(typeRaw, rawDefault);
    const desc = p.last('desc');
    if (existing) {
      // 与 GUI addVariable 一致：同名更新而不是重复添加
      flow.variables = vars.map((v) => v.name === name ? {
        ...v, type: typeRaw, defaultValue,
        ...(desc !== undefined ? { description: desc } : {}),
      } : v);
    } else {
      flow.variables = [...vars, {
        name, type: typeRaw, defaultValue,
        ...(desc !== undefined ? { description: desc } : {}),
      }];
    }
    const exists = !!existing;
    await saveFlowFile(ctx, abs, flow, { original, label: `vars add ${name}` });
    await ctx.out(`${exists ? '已更新' : '已新增'}变量：${name}（${typeRaw}${rawDefault === undefined ? '' : ` = ${JSON.stringify(defaultValue)}`}）`);
    return { ok: true, message: `${exists ? '变量已更新' : '变量已新增'}`, result: { file: abs, variable: flow.variables.find((v: any) => v.name === name) } };
  }
  if (['设置', 'set', 'update', 'edit'].includes(sub)) {
    const name = String(p.positionals.shift() || '').trim();
    if (!name) throw new CliUsageError('缺少变量名：变量 设置 <流程> <变量名> [--默认值 ...] [--类型 ...]');
    const idx = vars.findIndex((v) => v.name === name);
    if (idx < 0) throw new CliUsageError(`变量不存在：${name}`);
    const cur = vars[idx];
    const type = p.last('type') !== undefined ? String(p.last('type')).trim().toLowerCase() : String(cur.type || 'string');
    if (!VAR_TYPES.includes(type)) throw new CliUsageError(`变量类型不支持：${type}（可用 ${VAR_TYPES.join(' / ')}）`);
    const rawDefault = p.last('defaultValue');
    const desc = p.last('desc');
    if (rawDefault === undefined && desc === undefined && p.last('type') === undefined) throw new CliUsageError('没有要修改的内容（可用 --默认值 / --类型 / --说明）');
    const next = { ...cur, type };
    if (rawDefault !== undefined) next.defaultValue = coerceVarDefaultByType(type, rawDefault);
    if (desc !== undefined) next.description = desc;
    flow.variables = vars.map((v, i) => (i === idx ? next : v));
    await saveFlowFile(ctx, abs, flow, { original, label: `vars set ${name}` });
    await ctx.out(`已更新变量：${name}`);
    return { ok: true, message: '变量已更新', result: { file: abs, variable: next } };
  }
  if (['重命名', 'rename'].includes(sub)) {
    const oldName = String(p.positionals.shift() || '').trim();
    const newName = String(p.positionals.shift() || '').trim();
    if (!oldName || !newName) throw new CliUsageError('用法：变量 重命名 <流程> <旧名> <新名>');
    if (!vars.some((v) => v.name === oldName)) throw new CliUsageError(`变量不存在：${oldName}`);
    if (oldName !== newName && vars.some((v) => v.name === newName)) throw new CliUsageError(`变量已存在：${newName}`);
    flow.variables = vars.map((v) => (v.name === oldName ? { ...v, name: newName } : v));
    flow.nodes = (flow.nodes || []).map((n: any) => ({ ...n, data: renameVariableRefs(n.data, oldName, newName) }));
    await saveFlowFile(ctx, abs, flow, { original, label: `vars rename ${oldName} -> ${newName}` });
    await ctx.out(`已重命名变量：${oldName} → ${newName}（同步改写节点配置里的 {{${oldName}}} 引用）`);
    return { ok: true, message: '变量已重命名', result: { file: abs, oldName, newName } };
  }
  if (['删除', 'remove', 'delete', 'rm'].includes(sub)) {
    const name = String(p.positionals.shift() || '').trim();
    if (!name) throw new CliUsageError('缺少变量名：变量 删除 <流程> <变量名>');
    if (!vars.some((v) => v.name === name)) throw new CliUsageError(`变量不存在：${name}`);
    flow.variables = vars.filter((v) => v.name !== name);
    await saveFlowFile(ctx, abs, flow, { original, label: `vars delete ${name}` });
    await ctx.out(`已删除变量：${name}`);
    return { ok: true, message: '变量已删除', result: { file: abs, name, count: flow.variables.length } };
  }
  throw new CliUsageError(`未知子命令：${sub}（可用：列表/新增/设置/重命名/删除）`);
}

// ==================== 元素库管理 ====================

const ELEM_VALUE_FLAGS: FlagAliases = {
  name: ['名称', 'name'],
  selector: ['选择器', 'selector'],
  type: ['类型', 'type', 'selector-type', 'selectortype'],
  desc: ['说明', '描述', 'description', 'desc'],
};

function countElementRefs(value: any, id: string): number {
  if (Array.isArray(value)) return value.reduce((n, v) => n + countElementRefs(v, id), 0);
  if (value && typeof value === 'object') {
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (['elementId', 'sourceSelectorId', 'targetSelectorId'].includes(k) && String(v) === id) count += 1;
      else count += countElementRefs(v, id);
    }
    return count;
  }
  return 0;
}

function clearElementRefs(value: any, id: string): any {
  if (Array.isArray(value)) return value.map((v) => clearElementRefs(v, id));
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (['elementId', 'sourceSelectorId', 'targetSelectorId'].includes(k) && String(v) === id) continue;
      out[k] = clearElementRefs(v, id);
    }
    return out;
  }
  return value;
}

async function runElements(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const p = parseTokens(rest, ELEM_VALUE_FLAGS, {});
  const sub = String(p.positionals.shift() || '列表').toLowerCase();
  const fileArg = String(p.positionals.shift() || '').trim();
  if (!fileArg) throw new CliUsageError('缺少流程文件路径，例如：元素 列表 flow.rpa.json');
  const { abs, flow, original } = await loadFlowFile(ctx, fileArg);
  const elements: any[] = flow.elements;

  const findElement = (ref: string): any => {
    const r = String(ref || '').trim();
    const byId = elements.find((e) => String(e.id) === r);
    if (byId) return byId;
    const byName = elements.filter((e) => String(e.name || '').trim() === r);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) throw new CliUsageError(`元素名称「${r}」不唯一，请改用元素 id`);
    throw new CliUsageError(`元素不存在：${r}`);
  };

  if (['列表', 'list', 'ls'].includes(sub)) {
    if (!elements.length) await ctx.out('元素库为空');
    const withUsage = elements.map((e) => ({ ...e, usageCount: countElementRefs(flow.nodes, String(e.id)) }));
    for (const e of withUsage) {
      await ctx.out(`${e.id}\t${e.name}\t${e.selectorType}\t${e.selector}\t引用=${e.usageCount}${e.description ? `\t${e.description}` : ''}`);
    }
    return { ok: true, message: `${elements.length} 个元素`, result: withUsage };
  }
  if (['新增', 'add', 'new'].includes(sub)) {
    const name = String(p.last('name') || p.positionals.shift() || '').trim();
    const selector = String(p.last('selector') || p.positionals.shift() || '').trim();
    if (!name) throw new CliUsageError('缺少元素名称：--名称 <名称>');
    if (!selector) throw new CliUsageError('缺少选择器：--选择器 <选择器>');
    const typeRaw = String(p.last('type') || 'css').trim().toLowerCase();
    if (!['css', 'xpath', 'text'].includes(typeRaw)) throw new CliUsageError(`选择器类型不支持：${typeRaw}（可用 css / xpath / text）`);
    if (elements.some((e) => String(e.name || '').trim() === name)) throw new CliUsageError(`元素名称已存在：${name}`);
    const desc = p.last('desc');
    const element: any = {
      id: genId('el'),
      name,
      selector,
      selectorType: typeRaw,
      candidates: typeRaw === 'text' ? [] : [{ selector, type: typeRaw }],
      ...(desc !== undefined ? { description: desc } : {}),
    };
    flow.elements = [...elements, element];
    await saveFlowFile(ctx, abs, flow, { original, label: `elements add ${name}` });
    await ctx.out(`已新增元素：${name}（${typeRaw}: ${selector}）`);
    return { ok: true, message: '元素已新增', result: { file: abs, element } };
  }
  if (['选择器', 'selector'].includes(sub)) {
    const ref = String(p.positionals.shift() || '').trim();
    if (!ref) throw new CliUsageError('缺少元素 ID 或名称：元素 选择器 <流程> <元素ID或名称>');
    const el = findElement(ref);
    await ctx.out(String(el.selector || ''));
    return {
      ok: true,
      message: '元素选择器',
      result: { id: el.id, name: el.name, selector: el.selector, selectorType: el.selectorType, candidates: el.candidates || [] },
    };
  }
  if (['设置', 'set', 'update', 'edit'].includes(sub)) {
    const ref = String(p.positionals.shift() || '').trim();
    if (!ref) throw new CliUsageError('缺少元素 ID 或名称：元素 设置 <流程> <元素ID或名称> [--选择器 ...] [--类型 ...] [--名称 ...] [--说明 ...]');
    const el = findElement(ref);
    const selector = p.last('selector');
    const typeRaw = p.last('type');
    const name = p.last('name');
    const desc = p.last('desc');
    if (selector === undefined && typeRaw === undefined && name === undefined && desc === undefined) {
      throw new CliUsageError('没有要修改的内容（可用 --选择器 / --类型 / --名称 / --说明）');
    }
    const next: any = { ...el };
    if (name !== undefined) {
      const newName = String(name).trim();
      if (!newName) throw new CliUsageError('--名称 不能为空');
      if (elements.some((e) => e.id !== el.id && String(e.name || '').trim() === newName)) {
        throw new CliUsageError(`元素名称已存在：${newName}`);
      }
      next.name = newName;
    }
    if (desc !== undefined) next.description = desc;
    if (selector !== undefined || typeRaw !== undefined) {
      const newType = typeRaw !== undefined ? String(typeRaw).trim().toLowerCase() : String(el.selectorType || 'css');
      if (!['css', 'xpath', 'text'].includes(newType)) throw new CliUsageError(`选择器类型不支持：${newType}（可用 css / xpath / text）`);
      const newSelector = selector !== undefined ? String(selector).trim() : String(el.selector || '');
      if (!newSelector) throw new CliUsageError('--选择器 不能为空');
      next.selector = newSelector;
      next.selectorType = newType;
      next.candidates = newType === 'text' ? [] : [{ selector: newSelector, type: newType }];
    }
    flow.elements = elements.map((e) => (e.id === el.id ? next : e));
    await saveFlowFile(ctx, abs, flow, { original, label: `elements set ${next.name}` });
    await ctx.out(`已更新元素：${next.name}（${next.selectorType}: ${next.selector}）`);
    return { ok: true, message: '元素已更新', result: { file: abs, element: next } };
  }
  if (['改名', '重命名', 'rename'].includes(sub)) {
    const ref = String(p.positionals.shift() || p.last('name') || '').trim();
    const newName = String(p.positionals.shift() || '').trim();
    if (!ref || !newName) throw new CliUsageError('用法：元素 改名 <流程> <元素ID或名称> <新名称>');
    const el = findElement(ref);
    if (elements.some((e) => e.id !== el.id && String(e.name || '').trim() === newName)) throw new CliUsageError(`元素名称已存在：${newName}`);
    flow.elements = elements.map((e) => (e.id === el.id ? { ...e, name: newName } : e));
    await saveFlowFile(ctx, abs, flow, { original, label: `elements rename ${el.name} -> ${newName}` });
    await ctx.out(`已重命名元素：${el.name} → ${newName}`);
    return { ok: true, message: '元素已改名', result: { file: abs, id: el.id, oldName: el.name, newName } };
  }
  if (['删除', 'remove', 'delete', 'rm'].includes(sub)) {
    const ref = String(p.positionals.shift() || '').trim();
    if (!ref) throw new CliUsageError('缺少元素 ID 或名称：元素 删除 <流程> <元素ID或名称>');
    const el = findElement(ref);
    const before = flow.nodes.length;
    flow.elements = elements.filter((e) => e.id !== el.id);
    flow.nodes = (flow.nodes || []).map((n: any) => ({ ...n, data: clearElementRefs(n.data, el.id) }));
    await saveFlowFile(ctx, abs, flow, { original, label: `elements delete ${el.name}` });
    await ctx.out(`已删除元素：${el.name}（引用它的节点已清除元素引用；节点数 ${before}）`);
    return { ok: true, message: '元素已删除', result: { file: abs, id: el.id, name: el.name } };
  }
  throw new CliUsageError(`未知子命令：${sub}（可用：列表/新增/设置/选择器/改名/删除；元素拾取/重拾需要界面鼠标点选）`);
}


// ==================== Flow node management ====================

const NODE_VALUE_FLAGS: FlagAliases = {
  type: ['type', 'activity-type', 'activity', '组件类型'],
  label: ['label', '名称', '标签'],
  config: ['config', '配置', 'json'],
  after: ['after', '之后', '插入到之后'],
  parent: ['parent', '容器', '父节点'],
  handle: ['handle', '出口'],
  index: ['index', '位置'],
  baseX: ['base-x', '起点x', 'start-x'],
  baseY: ['base-y', '起点y', 'start-y'],
  from: ['from', '源节点', 'source'],
  to: ['to', '目标节点', 'target'],
  edge: ['edge', '连线', 'edge-id'],
};

function findNode(nodes: any[], ref: string): any {
  const r = String(ref || '').trim();
  const byId = nodes.find((n) => String(n?.id) === r);
  if (byId) return byId;
  const byLabel = nodes.filter((n) => String(n?.data?.label ?? '').trim() === r);
  if (byLabel.length === 1) return byLabel[0];
  if (byLabel.length > 1) throw new CliUsageError(`Node label "${r}" is ambiguous; use the node id`);
  throw new CliUsageError(`Node not found: ${r}`);
}

function newNodeFromActivity(type: string, label: string | undefined, configRaw: string | undefined): any {
  const def = getActivityByType(String(type || '').trim());
  if (!def) throw new CliUsageError(`Unknown activity type: ${type} (use "dicta catalog list")`);
  // 复用 GUI 组件库/拖拽添加节点的同一个工厂，保证节点结构与默认值一致
  const node: any = createNodeFromActivity(def, { x: 400, y: 160 });
  if (def.type === 'start') node.type = 'startEnd';
  if (label) node.data.label = String(label);
  if (configRaw !== undefined) {
    let parsed: any;
    try {
      parsed = JSON.parse(configRaw);
    } catch (e: any) {
      throw new CliUsageError(`--config must be a JSON object: ${e?.message || e}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliUsageError('--config must be a JSON object');
    }
    Object.assign(node.data.config, parsed);
  }
  return node;
}

// ==================== 清单模式步骤树（nodes tree） ====================

/** 嵌套块的英文标题，按容器类型 + 出口区分（重试的 catch 是「仍失败时」，异常处理的是「出错时」） */
const TREE_BLOCK_TITLES: Record<string, Record<string, string>> = {
  'flow.condition': { true: 'if true', false: 'if false' },
  'flow.for': { loop: 'loop body' },
  'flow.forEach': { loop: 'loop body' },
  'flow.while': { loop: 'loop body' },
  'flow.retry': { try: 'try', catch: 'still failing' },
  'flow.try': { try: 'normal path', catch: 'on error', finally: 'finally' },
};

export interface TreeStepView {
  number: string;
  id: string;
  label: string;
  type: string;
  disabled: boolean;
  /** 这一步的「下一步」接到外层块后面的某一步 */
  jumpTo: { id: string; step: number | null } | null;
  blocks: TreeBlockView[];
}

export interface TreeBlockView {
  handle: string | null;
  title: string;
  jumpTo: { id: string; step: number | null } | null;
  steps: TreeStepView[];
}

/** 与清单模式同一棵树、同一套编号（根 1,2,3…；嵌套块 2.1、2.2…）的纯数据版本，终端文本和 JSON 都从这里出 */
export function flowTreeView(nodes: any[], edges: any[]): { startId: string | null; steps: TreeStepView[]; orphans: TreeBlockView[]; count: number } {
  const tree = buildFlowTree(nodes as any, edges as any);
  const jump = (id: string | undefined | null) => (id ? { id, step: tree.order.get(id) ?? null } : null);
  const blockView = (parentType: string, block: any, prefix: string, offset: number): TreeBlockView => ({
    handle: block?.handle ?? null,
    title: (block?.handle && TREE_BLOCK_TITLES[parentType]?.[block.handle]) || String(block?.label || block?.handle || ''),
    jumpTo: jump(block?.jumpTo),
    steps: (block?.steps || []).map((s: any, i: number) => stepView(s, prefix ? `${prefix}.${offset + i + 1}` : '')),
  });
  const stepView = (step: any, number: string): TreeStepView => {
    const data = step?.node?.data || {};
    const type = String(data.activityType || '');
    return {
      number,
      id: String(step?.id ?? ''),
      label: String(data.label || step?.id || ''),
      type,
      disabled: data.disabled === true,
      jumpTo: jump(step?.jumpTo),
      blocks: (step?.blocks || []).map((b: any, i: number) => blockView(type, b, number, i)),
    };
  };
  return {
    // 开始节点和清单模式一样不占编号（固定行），只报 id，方便 nodes add --after start
    startId: tree.startId,
    steps: tree.root.steps.map((s: any, i: number) => stepView(s, String(i + 1))),
    orphans: tree.orphans.map((b: any) => blockView('', b, '', 0)),
    count: tree.order.size,
  };
}

export function renderFlowTree(view: { steps: TreeStepView[]; orphans: TreeBlockView[] }): string {
  const labels = new Map<string, string>();
  const collect = (steps: TreeStepView[]) => steps.forEach((s) => {
    labels.set(s.id, s.label);
    s.blocks.forEach((b) => collect(b.steps));
  });
  collect(view.steps);
  view.orphans.forEach((b) => collect(b.steps));
  const jumpText = (j: { id: string; step: number | null } | null) =>
    (j ? `step ${j.step ?? '?'} "${labels.get(j.id) || j.id}"` : '');

  const lines: string[] = [];
  const stepLine = (s: TreeStepView, indent: string) => {
    lines.push(`${indent}${s.number ? `${s.number}. ` : '• '}${s.label} [${s.type}] (${s.id})${s.disabled ? ' [disabled]' : ''}`);
    if (s.jumpTo) lines.push(`${indent}   -> continues at ${jumpText(s.jumpTo)}`);
    s.blocks.forEach((b, i) => {
      const last = i === s.blocks.length - 1;
      const rail = last ? '   ' : '│  ';
      lines.push(`${indent}${last ? '└─' : '├─'} ${b.title}${b.steps.length === 0 ? '  (empty)' : ''}`);
      if (b.jumpTo) lines.push(`${indent}${rail}   -> this branch continues at ${jumpText(b.jumpTo)}`);
      b.steps.forEach((child) => stepLine(child, `${indent}${rail}  `));
    });
  };
  view.steps.forEach((s) => stepLine(s, ''));
  if (view.orphans.length > 0) {
    lines.push('Not connected to the flow (will not run):');
    view.orphans.forEach((b) => b.steps.forEach((s) => stepLine(s, '  ')));
  }
  return lines.join('\n');
}

async function runNodes(rest: string[], ctx: ActionCtx): Promise<ActionOutcome> {
  const p = parseTokens(rest, NODE_VALUE_FLAGS, {});
  const sub = String(p.positionals.shift() || 'list').toLowerCase();
  const fileArg = String(p.positionals.shift() || '').trim();
  if (!fileArg) throw new CliUsageError('Missing flow file, e.g. nodes list flow.rpa.json');
  const { abs, flow, original } = await loadFlowFile(ctx, fileArg);
  const nodes: any[] = flow.nodes || [];
  const edges: any[] = flow.edges || [];
  const save = (label: string) => saveFlowFile(ctx, abs, flow, { original, label });

  if (['list', 'ls'].includes(sub)) {
    for (const n of nodes) {
      const disabled = n?.data?.disabled === true;
      await ctx.out(`${n.id}\t${n?.data?.activityType || ''}\t${n?.data?.label || ''}${disabled ? '\t[disabled]' : ''}`);
    }
    return {
      ok: true,
      message: `${nodes.length} nodes`,
      result: nodes.map((n) => ({ id: n.id, type: n?.data?.activityType, label: n?.data?.label, disabled: n?.data?.disabled === true })),
    };
  }
  if (['tree', 'outline', 'structure', '清单'].includes(sub)) {
    const view = flowTreeView(nodes, edges);
    await ctx.out(`Flow: ${String(flow.name || fileStem(abs))} (start: ${view.startId || '-'}, ${view.count} step${view.count === 1 ? '' : 's'})`);
    const text = renderFlowTree(view);
    if (text) await ctx.out(text);
    return { ok: true, message: `${view.count} steps`, result: { file: abs, name: flow.name, ...view } };
  }
  if (['edges', 'links', 'list-edges'].includes(sub)) {
    for (const e of edges) {
      await ctx.out(`${e.id}\t${e.source}\t${e.target}\t${e.sourceHandle || 'default'}`);
    }
    return { ok: true, message: `${edges.length} edges`, result: edges };
  }
  if (['connect', 'link'].includes(sub)) {
    const fromRef = String(p.last('from') || '').trim();
    const toRef = String(p.last('to') || '').trim();
    if (!fromRef || !toRef) throw new CliUsageError('Missing --from <node> and --to <node>');
    const from = findNode(nodes, fromRef);
    const to = findNode(nodes, toRef);
    if (from.id === to.id) throw new CliUsageError('Cannot connect a node to itself');
    const fromType = String(from?.data?.activityType || '');
    if (fromType === 'flow.end') throw new CliUsageError('Cannot connect from a flow.end node (it has no outlets)');
    const outlets = outletsOf(fromType);
    let handle = String(p.last('handle') || '').trim();
    if (outlets.length > 0) {
      const allowed = outlets.map((o) => o.handle);
      if (!handle) handle = 'default';
      if (!allowed.includes(handle)) {
        throw new CliUsageError(`Invalid outlet "${handle}" for ${from.id} (${fromType}); available: ${allowed.join(', ')}`);
      }
    } else {
      if (handle && handle !== 'default') {
        throw new CliUsageError(`Invalid outlet "${handle}" for ${from.id} (${fromType}); available: default`);
      }
      handle = 'default';
    }
    if (edges.some((e) => e.source === from.id && e.target === to.id && (e.sourceHandle || 'default') === handle)) {
      throw new CliUsageError(`Edge already exists: ${from.id} -> ${to.id} (${handle})`);
    }
    const existingOutlet = edges.find((e) => e.source === from.id && (e.sourceHandle || 'default') === handle);
    if (existingOutlet) {
      throw new CliUsageError(`Outlet ${from.id} (${handle}) is already connected to ${existingOutlet.target}; disconnect it first`);
    }
    const edge = makeEdge(from.id, to.id, handle);
    flow.edges = [...edges, edge];
    await save(`nodes connect ${from.id} -> ${to.id} (${handle})`);
    await ctx.out(`Connected ${from.id} -> ${to.id} (${handle}) as ${edge.id}`);
    return { ok: true, message: 'Edge connected', result: { file: abs, edge } };
  }
  if (['disconnect', 'unlink'].includes(sub)) {
    const edgeId = String(p.last('edge') || '').trim();
    const fromRef = String(p.last('from') || '').trim();
    const toRef = String(p.last('to') || '').trim();
    const handle = p.last('handle');
    if (!edgeId && (!fromRef || !toRef)) {
      throw new CliUsageError('Use --edge <edge-id>, or --from <node> --to <node> [--handle <handle>]');
    }
    const from = fromRef ? findNode(nodes, fromRef) : null;
    const to = toRef ? findNode(nodes, toRef) : null;
    const matched = edges.filter((e) => {
      if (edgeId && e.id !== edgeId) return false;
      if (from && e.source !== from.id) return false;
      if (to && e.target !== to.id) return false;
      if (handle !== undefined && (e.sourceHandle || 'default') !== handle) return false;
      return true;
    });
    if (!matched.length) throw new CliUsageError('No matching edge found');
    const ids = new Set(matched.map((e) => e.id));
    flow.edges = edges.filter((e) => !ids.has(e.id));
    await save(`nodes disconnect ${matched.map((e) => `${e.source} -> ${e.target}`).join(', ')}`);
    await ctx.out(`Disconnected ${matched.length} edge(s)`);
    return { ok: true, message: 'Edge disconnected', result: { file: abs, removed: matched } };
  }
  if (['add', 'new', 'insert'].includes(sub)) {
    const type = p.last('type');
    if (!type) throw new CliUsageError('Missing --type <activity-type>');
    const newNode = newNodeFromActivity(type, p.last('label'), p.last('config'));
    const after = p.last('after');
    const parent = p.last('parent');
    let target: any;
    if (after) {
      const anchor = findNode(nodes, after);
      if (anchor?.data?.activityType === 'start') {
        // 开始节点不在清单树里（固定行）：插到根块第 0 步，insertStep 会把 开始→新节点→原第一步 接好
        target = { parentId: null, handle: null, index: 0 };
      } else {
        const tree = buildFlowTree(nodes, edges);
        const loc = locateStep(tree, anchor.id);
        // 未接入流程的步骤也排在树里（orphans），但往它后面插等于插到根块，不是用户要的
        const inRoot = (block: any, root: any): boolean =>
          block === root || root.steps.some((s: any) => s.blocks.some((b: any) => inRoot(block, b)));
        if (!loc || !inRoot(loc.block, tree.root)) throw new CliUsageError(`Cannot insert after node "${after}": it is not connected to the flow`);
        target = { parentId: loc.block.parentId, handle: loc.block.handle, index: loc.index + 1 };
      }
      // 与清单模式一致：新节点挨着它逻辑上的「上一步」放，不压到别的节点
      newNode.position = freeSpotNear(nodes, anchorBefore(nodes, edges, target));
    } else if (parent) {
      target = { parentId: findNode(nodes, parent).id, handle: p.last('handle') || null, index: Number(p.last('index') ?? -1) };
    } else {
      target = { parentId: null, handle: null, index: -1 };
    }
    if (target.parentId === null && !nodes.some((n) => String(n?.data?.activityType || '') === 'start' || n?.id === 'start')) {
      throw new CliUsageError('Flow has no start node; cannot insert a step into the root flow');
    }
    const edit = insertStep(nodes, edges, newNode, target);
    if (!edit.ok) throw new CliUsageError(edit.reason || 'Failed to insert node');
    flow.nodes = edit.nodes;
    flow.edges = edit.edges;
    await save(`nodes add ${newNode.data.activityType} (${newNode.id})`);
    await ctx.out(`Added node ${newNode.id}: ${newNode.data.label} (${newNode.data.activityType})`);
    return { ok: true, message: 'Node added', result: { file: abs, node: { id: newNode.id, type: newNode.data.activityType, label: newNode.data.label } } };
  }
  if (['remove', 'delete', 'rm'].includes(sub)) {
    const ref = String(p.positionals.shift() || '').trim();
    if (!ref) throw new CliUsageError('Missing node id or label: nodes remove <flow-file> <node>');
    const node = findNode(nodes, ref);
    const edit = removeStep(nodes, edges, node.id);
    if (!edit.ok) throw new CliUsageError('Cannot remove this node (start nodes cannot be removed)');
    flow.nodes = edit.nodes;
    flow.edges = edit.edges;
    await save(`nodes remove ${node.id}`);
    await ctx.out(`Removed node ${node.id} (${node?.data?.label || ''}) and ${Math.max(0, edit.removed - 1)} nested node(s)`);
    return { ok: true, message: 'Node removed', result: { file: abs, id: node.id, removed: edit.removed } };
  }
  if (['set-config', 'config', 'update'].includes(sub)) {
    const ref = String(p.positionals.shift() || '').trim();
    if (!ref) throw new CliUsageError('Missing node id or label: nodes set-config <flow-file> <node> --config <json>');
    const node = findNode(nodes, ref);
    const raw = p.last('config');
    if (raw === undefined) throw new CliUsageError('Missing --config <json>');
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch (e: any) { throw new CliUsageError(`--config must be a JSON object: ${e?.message || e}`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CliUsageError('--config must be a JSON object');
    flow.nodes = nodes.map((n) => n.id === node.id ? { ...n, data: { ...n.data, config: { ...(n.data?.config || {}), ...parsed } } } : n);
    await save(`nodes set-config ${node.id}`);
    await ctx.out(`Updated config of node ${node.id}`);
    return { ok: true, message: 'Node config updated', result: { file: abs, id: node.id, config: { ...(node.data?.config || {}), ...parsed } } };
  }
  if (['rename', 'label'].includes(sub)) {
    const ref = String(p.positionals.shift() || '').trim();
    const label = String(p.positionals.shift() || p.last('label') || '').trim();
    if (!ref || !label) throw new CliUsageError('Usage: nodes rename <flow-file> <node> <new-label>');
    const node = findNode(nodes, ref);
    flow.nodes = nodes.map((n) => n.id === node.id ? { ...n, data: { ...n.data, label } } : n);
    await save(`nodes rename ${node.id} -> "${label}"`);
    await ctx.out(`Renamed node ${node.id} to "${label}"`);
    return { ok: true, message: 'Node renamed', result: { file: abs, id: node.id, label } };
  }
  if (['layout', 'tidy', 'arrange', '排版'].includes(sub)) {
    const before = new Map(nodes.map((n) => [n.id, { x: n.position?.x, y: n.position?.y }]));
    const baseX = p.last('baseX') !== undefined ? Number(p.last('baseX')) : undefined;
    const baseY = p.last('baseY') !== undefined ? Number(p.last('baseY')) : undefined;
    if (baseX !== undefined && !Number.isFinite(baseX)) throw new CliUsageError('--base-x must be a number');
    if (baseY !== undefined && !Number.isFinite(baseY)) throw new CliUsageError('--base-y must be a number');
    flow.nodes = layoutFlow(nodes, edges, { baseX, baseY });
    let moved = 0;
    for (const n of flow.nodes) {
      const old = before.get(n.id);
      if (!old || old.x !== n.position?.x || old.y !== n.position?.y) moved++;
    }
    await save('nodes layout');
    await ctx.out(`Auto-layout applied: ${moved} node(s) moved, ${flow.nodes.length} total`);
    return { ok: true, message: 'Auto-layout applied', result: { file: abs, moved, total: flow.nodes.length } };
  }
  if (['disable', 'enable'].includes(sub)) {
    const ref = String(p.positionals.shift() || '').trim();
    if (!ref) throw new CliUsageError(`Missing node id or label: nodes ${sub} <flow-file> <node>`);
    const node = findNode(nodes, ref);
    const disabled = sub === 'disable';
    if (disabled && isProtectedStartNode(node)) {
      throw new CliUsageError('Cannot disable the start node');
    }
    flow.nodes = nodes.map((n) => n.id === node.id ? { ...n, data: { ...n.data, disabled } } : n);
    await save(`nodes ${sub} ${node.id}`);
    await ctx.out(`${disabled ? 'Disabled' : 'Enabled'} node ${node.id} (${node?.data?.label || ''})`);
    return { ok: true, message: disabled ? 'Node disabled' : 'Node enabled', result: { file: abs, id: node.id, disabled } };
  }
  throw new CliUsageError(`Unknown subcommand: ${sub} (available: list/tree/edges/connect/disconnect/add/remove/set-config/rename/disable/enable/layout)`);
}
