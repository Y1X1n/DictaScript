/**
 * CLI 无界面运行逻辑检查（src/cli/run-flow.ts）：变量覆盖、日志顺序、成功/失败结果与退出契约。
 * 运行：node scripts/run-cli-check.mjs
 */
import { runCliFlow, validateCliFlow, safeVariables, type CliApi, type CliFlowInfo } from '../src/cli/runner';
import {
  terminalConfirm, terminalInput, terminalSelect, terminalForm, terminalMessage, terminalPath,
  type TerminalIo,
} from '../src/cli/dialogs';
import { registerExecutor } from '../src/engines/executors/activity-router';
import { runCliAction, historyPathOf, resolvePath, isValidIsoFireAt } from '../src/cli/actions';
import type { Node, Edge } from '@xyflow/react';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name} ${detail}`); }
}

const node = (id: string, activityType: string, config: Record<string, any> = {}): Node =>
  ({ id, type: 'base', position: { x: 0, y: 0 }, data: { label: id, activityType, config } } as Node);
const edge = (source: string, target: string): Edge =>
  ({ id: `${source}->${target}`, source, target, sourceHandle: 'default' } as Edge);

function makeInfo(workflow: any, overrides: Record<string, any> = {}): CliFlowInfo {
  return {
    title: workflow.name || '测试流程',
    file: 'C:\\flows\\test.rpa.json',
    workflowJson: JSON.stringify(workflow),
    variables: overrides,
  };
}

interface Recorded {
  ok: boolean;
  message: string;
  variables: any;
  errors: string[];
  warnings: string[];
  logs: string[];
  logCount: number;
  finishedCalls: number;
  /** 传给 cli_finished 的显式退出码（未传 = undefined，由 Rust 按 ok 推导 0/1） */
  code: number | null | undefined;
  outcome?: string;
  failedSteps: any[];
}

async function runWith(fn: (api: CliApi) => Promise<void>, api: Partial<CliApi>): Promise<Recorded> {
  const rec: Recorded = {
    ok: false, message: '', variables: null, errors: [], warnings: [], logs: [], logCount: 0, finishedCalls: 0, code: undefined,
    failedSteps: [],
  };
  const full: CliApi = {
    info: api.info,
    prompt: api.prompt,
    print: api.print,
    log: api.log || (async (level, message) => { rec.logCount++; rec.logs.push(`[${level}] ${message}`); }),
    finished: api.finished || (async (ok, message, variables, errors, warnings, code, details) => {
      rec.finishedCalls++;
      rec.ok = ok;
      rec.message = message;
      rec.variables = variables;
      rec.errors = errors || [];
      rec.warnings = warnings || [];
      rec.code = code;
      rec.outcome = details?.outcome;
      rec.failedSteps = details?.failedSteps || [];
    }),
  };
  await fn(full);
  return rec;
}

const run = (api: Partial<CliApi>) => runWith(runCliFlow, api);
const validate = (api: Partial<CliApi>) => runWith(validateCliFlow, api);

async function main() {
  // 测试专用执行器：验证失败节点与自定义日志
  registerExecutor('test.fail', async (ctx) => {
    ctx.log('error', '❌ 模拟失败节点');
    return { success: false, error: 'boom' };
  });
  registerExecutor('test.echo', async (ctx) => {
    ctx.log('info', `echo:${JSON.stringify(ctx.config.value)}`);
    ctx.setVariable('echoed', ctx.config.value);
    return { value: ctx.config.value };
  });

  console.log('\n[1] 成功流程：--var 覆盖 + 变量求值 + 日志回传');
  {
    const workflow = {
      name: '变量测试',
      variables: [
        { name: 'name', type: 'string', defaultValue: '默认' },
        { name: 'count', type: 'number', defaultValue: 1 },
      ],
      nodes: [
        node('start', 'start'),
        node('setGreeting', 'data.setVariable', { name: 'greeting', value: 'name', varType: 'auto' }),
        node('setTotal', 'data.setVariable', { name: 'total', value: 'count + 2', varType: 'auto' }),
        node('end', 'flow.end'),
      ],
      edges: [edge('start', 'setGreeting'), edge('setGreeting', 'setTotal'), edge('setTotal', 'end')],
    };
    const rec = await run({ info: async () => makeInfo(workflow, { name: '世界', count: 3 }) });
    check('运行成功', rec.ok === true, JSON.stringify({ ok: rec.ok, message: rec.message }));
    check('--var 字符串覆盖生效', rec.variables?.greeting === '世界', String(rec.variables?.greeting));
    check('--var 数字覆盖按类型参与求值', rec.variables?.total === 5, String(rec.variables?.total));
    check('覆盖值进入变量表', rec.variables?.name === '世界' && rec.variables?.count === 3, JSON.stringify({ n: rec.variables?.name, c: rec.variables?.count }));
    check('日志已回传', rec.logCount > 0 && rec.logs.some(l => l.includes('流程运行完成')), `logs=${rec.logCount}`);
    check('只结束一次', rec.finishedCalls === 1, String(rec.finishedCalls));
  }

  console.log('\n[2] 未传 --var 时沿用流程默认值');
  {
    const workflow = {
      variables: [{ name: 'name', type: 'string', defaultValue: '默认' }],
      nodes: [node('start', 'start'), node('echo', 'test.echo', { value: '{{name}}' }), node('end', 'flow.end')],
      edges: [edge('start', 'echo'), edge('echo', 'end')],
    };
    const rec = await run({ info: async () => makeInfo(workflow) });
    check('默认值生效', rec.ok === true && rec.variables?.echoed === '默认', JSON.stringify({ ok: rec.ok, echoed: rec.variables?.echoed }));
  }

  console.log('\n[3] 节点失败（failOnError）：返回 ok=false 与错误信息');
  {
    const workflow = {
      nodes: [node('start', 'start'), node('bad', 'test.fail', { failOnError: true }), node('end', 'flow.end')],
      edges: [edge('start', 'bad'), edge('bad', 'end')],
    };
    const rec = await run({ info: async () => makeInfo(workflow) });
    check('报告失败', rec.ok === false && rec.message.includes('步骤失败'), rec.message);
    check('失败前日志已回传', rec.logs.some(l => l.includes('模拟失败节点')), JSON.stringify(rec.logs));
    check('失败只结束一次', rec.finishedCalls === 1, String(rec.finishedCalls));
  }

  console.log('\n[3b] 默认继续执行下的失败步骤（partial）：ok=false、退出码 3、JSON 带失败步骤');
  {
    const workflow = {
      nodes: [node('start', 'start'), node('bad', 'test.fail', {}), node('echo', 'test.echo', { value: 'ok' }), node('end', 'flow.end')],
      edges: [edge('start', 'bad'), edge('bad', 'echo'), edge('echo', 'end')],
    };
    const rec = await run({ info: async () => makeInfo(workflow) });
    check('partial 报告失败并带步骤摘要', rec.ok === false && rec.message.includes('完成但有 1 步失败') && rec.message.includes('bad') && rec.message.includes('boom'), rec.message);
    check('partial 退出码 3 且 outcome/failedSteps 传回', rec.code === 3 && rec.outcome === 'partial' && rec.failedSteps.length === 1 && rec.failedSteps[0].nodeId === 'bad', JSON.stringify({ code: rec.code, outcome: rec.outcome, failed: rec.failedSteps }));
    check('失败节点不再打 ✓ Done', !rec.logs.some(l => l.includes('✓ Done: bad')) && rec.logs.some(l => l.includes('Not completed: bad')), rec.logs.join(' | '));
    check('后续步骤仍继续执行', rec.variables?.echoed === 'ok', JSON.stringify(rec.variables));
  }

  console.log('\n[4] 未声明变量 / 坏流程文件 / 缺少接口');
  {
    const workflow = { variables: [], nodes: [node('start', 'start')], edges: [] };
    const rec = await run({ info: async () => makeInfo(workflow, { nope: 1 }) });
    check('未知变量报错', rec.ok === false && rec.message.includes('未知变量') && rec.message.includes('nope'), rec.message);
    check('未知变量退出码 2', rec.code === 2, String(rec.code));

    const recBadJson = await run({ info: async () => ({ title: '', file: '', workflowJson: '{bad', variables: {} }) });
    check('坏 JSON 报错', recBadJson.ok === false && recBadJson.message.includes('解析失败'), recBadJson.message);
    check('坏流程文件退出码 2', recBadJson.code === 2, String(recBadJson.code));

    const recBadNode = await run({
      info: async () => ({ ...makeInfo({ nodes: [node('start', 'start')], edges: [] }), fromNode: 'missing-node' }),
    });
    check('--from-node 节点不存在退出码 2', recBadNode.ok === false && recBadNode.code === 2 && recBadNode.message.includes('missing-node'), JSON.stringify({ code: recBadNode.code, m: recBadNode.message }));

    const recNoNodes = await run({ info: async () => ({ title: '', file: '', workflowJson: JSON.stringify({ edges: [] }), variables: {} }) });
    check('缺少 nodes 报错', recNoNodes.ok === false && recNoNodes.message.includes('缺少 nodes'), recNoNodes.message);

    const recNoInfo = await run({});
    check('缺少 cli.info 接口报错', recNoInfo.ok === false && recNoInfo.finishedCalls === 1, recNoInfo.message);

    const recNullInfo = await run({ info: async () => null });
    check('非 CLI 模式报错', recNullInfo.ok === false && recNullInfo.message.includes('不是 CLI'), recNullInfo.message);
  }

  console.log('\n[5] 日志与结束通知严格按顺序发出');
  {
    const events: string[] = [];
    const workflow = {
      nodes: [node('start', 'start'), node('echo', 'test.echo', { value: 'x' }), node('end', 'flow.end')],
      edges: [edge('start', 'echo'), edge('echo', 'end')],
    };
    const rec = await run({
      info: async () => makeInfo(workflow),
      log: async (level, message) => {
        // 故意让日志异步晚于 finished：串行链必须保证日志全部先送达
        await new Promise(r => setTimeout(r, 5));
        events.push(`log:${level}:${message}`);
      },
      finished: async (ok) => { events.push(`finished:${ok}`); },
    });
    const lastLog = events.map(e => e.startsWith('log:')).lastIndexOf(true);
    const firstFinished = events.findIndex(e => e.startsWith('finished:'));
    check('finished 在全部日志之后', events[firstFinished] === 'finished:true' && firstFinished > 0 && lastLog === firstFinished - 1, events.join(' | '));
  }

  console.log('\n[6] safeVariables 清理运行时变量');
  {
    const circular: any = { a: 1 };
    circular.self = circular;
    const safe = safeVariables(circular);
    check('循环引用不抛异常且被标记', safe.a === 1 && safe.self === '[循环引用]', JSON.stringify(safe));
    check('非对象输入返回空对象', JSON.stringify(safeVariables(null)) === '{}' && JSON.stringify(safeVariables([1])) === '{}');
    const shared = { v: 1 };
    const withShared = safeVariables({ a: shared, b: shared });
    check('共享引用不误判为循环引用', withShared.a?.v === 1 && withShared.b?.v === 1, JSON.stringify(withShared));
  }

  console.log('\n[7] validateCliFlow：校验流程文件（不执行）');
  {
    const validFlow = {
      name: '校验测试',
      nodes: [
        node('start', 'start'),
        node('v', 'data.setVariable', { name: 'x', value: '1' }),
        node('orphan', 'data.setVariable', { name: 'y', value: '2' }),
      ],
      edges: [edge('start', 'v')],
    };
    const rec = await validate({ info: async () => ({ ...makeInfo(validFlow), action: 'validate' }) });
    check('有问题警告但校验通过', rec.ok === true && rec.errors.length === 0 && rec.warnings.length === 1, JSON.stringify({ ok: rec.ok, e: rec.errors, w: rec.warnings }));
    check('警告日志已回传', rec.logs.some(l => l.includes('[warn]') && l.includes('未连接到流程')), JSON.stringify(rec.logs));
    check('结果携带 warnings', rec.message === '校验通过' && rec.warnings[0].includes('未连接到流程'), rec.message);

    const noStart = { nodes: [node('v', 'data.setVariable', { name: 'x', value: '1' })], edges: [] };
    const recBad = await validate({ info: async () => ({ ...makeInfo(noStart), action: 'validate' }) });
    check('缺少开始节点校验失败', recBad.ok === false && recBad.errors.some(e => e.includes('开始')), JSON.stringify(recBad.errors));
    check('错误日志已回传且带 errors', recBad.logs.some(l => l.includes('[error]')) && recBad.errors.length >= 1, JSON.stringify(recBad.logs));

    const missingReq = {
      nodes: [node('start', 'start'), node('v', 'data.setVariable', { name: '', value: '' })],
      edges: [edge('start', 'v')],
    };
    const recReq = await validate({ info: async () => ({ ...makeInfo(missingReq), action: 'validate' }) });
    check('必填参数为空校验失败', recReq.ok === false && recReq.errors.filter(e => e.includes('必填参数')).length === 2, JSON.stringify(recReq.errors));

    const recJson = await validate({ info: async () => ({ title: '', file: '', workflowJson: '{bad', variables: {} }) });
    check('校验遇到坏 JSON 报错', recJson.ok === false && recJson.message.includes('解析失败'), recJson.message);

    const recNull = await validate({ info: async () => null });
    check('校验非 CLI 模式报错', recNull.ok === false && recNull.message.includes('不是 CLI'), recNull.message);
  }

  console.log('\n[8] 终端内交互对话框（--交互）');
  {
    const makeIo = (lines: string[]) => {
      const prompts: string[] = [];
      const prints: string[] = [];
      const secrets: boolean[] = [];
      let i = 0;
      const io: TerminalIo = {
        prompt: async (text, opts) => {
          prompts.push(text);
          secrets.push(!!opts?.secret);
          if (i >= lines.length) throw new Error('EOF');
          return lines[i++];
        },
        print: (text) => { prints.push(text); },
      };
      return { io, prompts, prints, secrets };
    };

    // 确认框
    {
      const y = makeIo(['y']);
      const r1 = await terminalConfirm(y.io, { title: '继续？', message: '要执行吗' });
      check('confirm y → 确认', r1.confirmed === true && r1.canceled === false, JSON.stringify(r1));
      check('confirm 提示包含标题与说明', y.prompts[0].includes('继续？') && y.prompts[0].includes('要执行吗'), y.prompts[0]);

      const n = makeIo(['N']);
      const r2 = await terminalConfirm(n.io, { title: '确认' });
      check('confirm n → 取消', r2.confirmed === false && r2.canceled === false, JSON.stringify(r2));

      const enter = makeIo(['']);
      const r3 = await terminalConfirm(enter.io, { title: '确认' });
      check('confirm 直接回车 → 默认否', r3.confirmed === false && r3.canceled === false);

      const retry = makeIo(['maybe', 'yes']);
      const r4 = await terminalConfirm(retry.io, { title: '确认' });
      check('confirm 非法输入重问', r4.confirmed === true && retry.prompts.length === 2 && retry.prints.some(p => p.includes('y 或 n')), JSON.stringify({ p: retry.prompts.length, prints: retry.prints }));

      const eof = makeIo([]);
      const r5 = await terminalConfirm(eof.io, { title: '确认' });
      check('confirm EOF → 取消', r5.confirmed === false && r5.canceled === true);
    }

    // 输入框
    {
      const a = makeIo(['Alice']);
      const r1 = await terminalInput(a.io, { title: '请输入姓名', message: '用于测试', required: true });
      check('input 读取一行', r1.ok === true && r1.value === 'Alice' && r1.canceled === false, JSON.stringify(r1));

      const b = makeIo(['']);
      const r2 = await terminalInput(b.io, { title: '城市', defaultValue: '北京' });
      check('input 空行用默认值', r2.ok === true && r2.value === '北京', JSON.stringify(r2));

      const c = makeIo(['', 'Bob']);
      const r3 = await terminalInput(c.io, { title: '姓名', required: true });
      check('input 必填为空重问', r3.ok === true && r3.value === 'Bob' && c.prompts.length === 2 && c.prints.some(p => p.includes('必填')), JSON.stringify({ v: r3.value, p: c.prompts.length }));

      const d = makeIo(['secret123']);
      await terminalInput(d.io, { title: '密码', inputType: 'password' });
      check('input 密码带 secret 标记', d.secrets[0] === true);

      const pwdDefault = makeIo(['']);
      const rPwd = await terminalInput(pwdDefault.io, { title: '密码', inputType: 'password', defaultValue: 'hunter2' });
      check('input 密码提示不显示默认值', rPwd.ok === true && rPwd.value === 'hunter2' && !pwdDefault.prompts[0].includes('hunter2'), pwdDefault.prompts[0]);

      const e = makeIo([]);
      const r4 = await terminalInput(e.io, { title: '姓名' });
      check('input EOF → 取消', r4.ok === false && r4.canceled === true);
    }

    // 选择框
    {
      const opts = ['苹果', '香蕉', '橙子'];
      const a = makeIo(['2']);
      const r1 = await terminalSelect(a.io, { title: '选水果', options: opts });
      check('select 序号选值', r1.ok === true && r1.value === '香蕉', JSON.stringify(r1));
      check('select 提示列出全部选项', opts.every(o => a.prompts[0].includes(o)), a.prompts[0]);

      const b = makeIo(['9', '3']);
      const r2 = await terminalSelect(b.io, { title: '选水果', options: opts });
      check('select 非法序号重问', r2.ok === true && r2.value === '橙子' && b.prompts.length === 2, JSON.stringify({ v: r2.value, p: b.prompts.length }));

      const c = makeIo(['3,1,3']);
      const r3 = await terminalSelect(c.io, { title: '多选', options: opts, multiple: true });
      check('select 多选去重保序', r3.ok === true && JSON.stringify(r3.value) === JSON.stringify(['橙子', '苹果']), JSON.stringify(r3.value));

      const d = makeIo(['']);
      const r4 = await terminalSelect(d.io, { title: '选水果', options: opts });
      check('select 空行取消', r4.ok === false && r4.canceled === true && r4.value === '');
    }

    // 自定义表单
    {
      const fields = [
        { label: '姓名', type: 'text' as const, defaultValue: '', options: [], required: true },
        { label: '年龄', type: 'number' as const, defaultValue: '', options: [], required: false },
        { label: '同意', type: 'checkbox' as const, defaultValue: '是', options: [], required: false },
        { label: '颜色', type: 'select' as const, defaultValue: '红', options: ['红', '绿', '蓝'], required: false },
      ];
      const a = makeIo(['张三', 'abc', '30', 'y', '2']);
      const r1 = await terminalForm(a.io, { title: '登记', fields });
      check('form 收集并按类型转换', r1.ok === true && JSON.stringify(r1.values) === JSON.stringify({ 姓名: '张三', 年龄: 30, 同意: true, 颜色: '绿' }), JSON.stringify(r1));
      check('form 数字非法重问', a.prompts.length >= 5 && a.prints.some(p => p.includes('数字')), JSON.stringify({ p: a.prompts.length, prints: a.prints }));

      const b = makeIo(['李四', '', '', '']);
      const r2 = await terminalForm(b.io, { title: '登记', fields });
      check('form 默认值生效', r2.ok === true && r2.values.年龄 === null && r2.values.同意 === true && r2.values.颜色 === '红', JSON.stringify(r2.values));

      const c = makeIo([]);
      const r3 = await terminalForm(c.io, { title: '登记', fields });
      check('form EOF → 取消', r3.ok === false && r3.values === null && r3.canceled === true);

      const pwFields = [
        { label: '密码', type: 'password' as const, defaultValue: 'hunter2', options: [], required: false },
      ];
      const pw = makeIo(['']);
      const rPw = await terminalForm(pw.io, { title: '登录', fields: pwFields });
      check('form 密码提示不显示默认值', rPw.ok === true && rPw.values?.密码 === 'hunter2' && !pw.prompts[0].includes('hunter2'), pw.prompts[0]);
    }

    // 消息与文件路径
    {
      const a = makeIo(['/tmp/a.txt']);
      await terminalMessage(a.io, { title: '提示', message: '处理完成' });
      check('message 输出标题与内容', a.prints.some(p => p.includes('[提示]') && p.includes('处理完成')), JSON.stringify(a.prints));

      const p1 = makeIo(['D:\\a\\b.txt']);
      const r1 = await terminalPath(p1.io, { title: '打开文件', mode: 'openFile' });
      check('path 单文件', r1.canceled === false && r1.path === 'D:\\a\\b.txt' && r1.paths.length === 1, JSON.stringify(r1));

      const p2 = makeIo(['a.txt; b.txt']);
      const r2 = await terminalPath(p2.io, { title: '打开多个', mode: 'openFiles' });
      check('path 多文件分号分隔', r2.canceled === false && JSON.stringify(r2.paths) === JSON.stringify(['a.txt', 'b.txt']), JSON.stringify(r2));

      const p3 = makeIo(['']);
      const r3 = await terminalPath(p3.io, { title: '保存文件', mode: 'saveFile', defaultPath: 'C:\\out.txt' });
      check('path 空行默认值', r3.canceled === false && r3.path === 'C:\\out.txt', JSON.stringify(r3));

      const p4 = makeIo([]);
      const r4 = await terminalPath(p4.io, { title: '打开文件' });
      check('path EOF → 取消', r4.canceled === true && r4.paths.length === 0);
    }
  }

  console.log('\n[9] 命令组动作：nodes tree（清单树）与 undo/redo/history（内存文件系统）');
  {
    const files = new Map<string, string>();
    (globalThis as any).window = {
      electronAPI: {
        readFile: async (p: string) => { if (!files.has(p)) throw new Error(`ENOENT ${p}`); return files.get(p); },
        writeFile: async (p: string, content: string) => { files.set(p, content); },
      },
      rpaNext: {},
    };
    const flowPath = 'C:\\flows\\tree.rpa.json';
    const histPath = historyPathOf(flowPath);
    const mk = (id: string, activityType: string, label: string) => ({
      id, type: activityType === 'start' ? 'startEnd' : 'base', position: { x: 0, y: 0 },
      data: { label, activityType, config: {} },
    });
    const seed = {
      name: '树测试', variables: [], elements: [],
      nodes: [mk('start', 'start', '开始'), mk('c', 'flow.condition', '条件'), mk('k1', 'browser.click', '点击'), mk('e', 'flow.end', '结束'), mk('o1', 'data.setVariable', '游离步骤')],
      edges: [
        { id: 'e1', source: 'start', target: 'c', sourceHandle: 'default' },
        { id: 'e2', source: 'c', target: 'k1', sourceHandle: 'true' },
        { id: 'e3', source: 'c', target: 'e', sourceHandle: 'done' },
      ],
    };
    files.set(flowPath, JSON.stringify(seed, null, 2));
    const disk = () => JSON.parse(files.get(flowPath) || '{}');
    const hist = () => JSON.parse(files.get(histPath) || '{"entries":[],"index":-1}');
    const runAction = async (action: string, args: string[]) => {
      const rec = { ok: false, message: '', result: null as any, code: undefined as number | undefined, prints: [] as string[] };
      await runCliAction(
        {
          print: async (t: string) => { rec.prints.push(t); },
          log: async () => {},
          finished: async (ok: boolean, message: string, result: any, _e?: any, _w?: any, code?: number | null) => {
            rec.ok = ok; rec.message = message; rec.result = result; rec.code = code ?? undefined;
          },
        } as any,
        { action, args, cwd: 'C:\\flows' } as any,
      );
      return rec;
    };

    check('历史侧车文件名', histPath === 'C:\\flows\\tree.rpa.history.json', histPath);
    const tree = await runAction('nodes', ['tree', 'tree.rpa.json']);
    const text = tree.prints.join('\n');
    check('tree 成功并带流程名与开始节点', tree.ok === true && tree.prints[0].includes('树测试') && tree.prints[0].includes('start: start'), tree.prints.join(' | '));
    check('tree 根步骤编号 1/2（开始是固定行不编号）', ['1. 条件', '2. 结束'].every(s => text.includes(s)), text);
    check('tree 嵌套块标题与编号', text.includes('├─ if true') && text.includes('1.1. 点击') && text.includes('└─ if false  (empty)'), text);
    check('tree 标出未接入流程的步骤', text.includes('Not connected to the flow (will not run):') && text.includes('• 游离步骤'), text);
    check('tree --json 结构', tree.result?.startId === 'start' && tree.result?.steps?.length === 2 && tree.result?.steps?.[0]?.blocks?.[0]?.title === 'if true'
      && tree.result?.steps?.[0]?.blocks?.[0]?.steps?.[0]?.number === '1.1' && tree.result?.orphans?.length === 1, JSON.stringify(tree.result));

    const added = await runAction('nodes', ['add', 'tree.rpa.json', '--type', 'data.setVariable', '--label', 'X', '--after', 'start']);
    check('nodes add --after start 插到开始之后并接好线', added.ok === true && disk().nodes.some((n: any) => n.data.label === 'X')
      && disk().edges.some((e: any) => e.source === 'start' && e.target === disk().nodes.find((n: any) => n.data.label === 'X')?.id), added.message);
    const tree2 = await runAction('nodes', ['tree', 'tree.rpa.json']);
    const text2 = tree2.prints.join('\n');
    check('插入后 tree 顺序为 X → 条件', text2.includes('1. X ') && text2.includes('\n2. 条件'), text2);
    const orphanAdd = await runAction('nodes', ['add', 'tree.rpa.json', '--type', 'data.setVariable', '--label', 'Z', '--after', 'o1']);
    check('--after 未接入流程的节点 → 用法错误', orphanAdd.ok === false && orphanAdd.code === 2 && orphanAdd.message.includes('not connected'), orphanAdd.message);
    check('第一次修改记录 initial + edit', hist().entries.length === 2 && hist().index === 1 && hist().entries[0].kind === 'initial' && hist().entries[1].label.startsWith('nodes add'), JSON.stringify(hist().entries.map((e: any) => e.kind)));
    check('历史里的 initial 就是改前文件', JSON.stringify(hist().entries[0].flow) === JSON.stringify(seed));

    const renamed = await runAction('nodes', ['rename', 'tree.rpa.json', 'X', 'Y']);
    check('nodes rename 成功', renamed.ok === true && disk().nodes.some((n: any) => n.data.label === 'Y'), renamed.message);
    const listed = await runAction('history', ['list', 'tree.rpa.json']);
    check('history list 标出当前条目', listed.ok === true && listed.result?.index === 2 && listed.prints.some((l: string) => l.startsWith('* 2.')) && listed.prints.some((l: string) => l.includes('initial state')), listed.prints.join(' | '));
    const listedShort = await runAction('history', ['tree.rpa.json']);
    check('history <flow-file> 等价于 history list', listedShort.ok === true && listedShort.result?.index === 2 && listedShort.prints[0].startsWith('History:'), listedShort.message);

    const u1 = await runAction('history', ['undo', 'tree.rpa.json']);
    check('undo 撤销 rename', u1.ok === true && disk().nodes.some((n: any) => n.data.label === 'X') && u1.result?.index === 1 && u1.message.startsWith('Undone: nodes rename'), JSON.stringify({ m: u1.message, idx: u1.result?.index }));
    const u2 = await runAction('history', ['undo', 'tree.rpa.json']);
    check('undo 回到修改前', u2.ok === true && JSON.stringify(disk()) === JSON.stringify(hist().entries[0].flow) && disk().nodes.length === seed.nodes.length, JSON.stringify({ m: u2.message, n: disk().nodes.length }));
    const u3 = await runAction('history', ['undo', 'tree.rpa.json']);
    check('没有可撤销的 → 失败', u3.ok === false && u3.message === 'Nothing to undo', u3.message);
    const r1 = await runAction('history', ['redo', 'tree.rpa.json']);
    check('redo 重做 add', r1.ok === true && disk().nodes.some((n: any) => n.data.label === 'X') && r1.result?.index === 1, r1.message);

    const disabled = await runAction('nodes', ['disable', 'tree.rpa.json', 'X']);
    check('nodes disable 成功', disabled.ok === true && disk().nodes.find((n: any) => n.data.label === 'X')?.data?.disabled === true, disabled.message);
    check('撤销后再修改会丢弃可重做分支', hist().entries.length === 3 && hist().index === 2, JSON.stringify({ n: hist().entries.length, i: hist().index }));
    const r2 = await runAction('history', ['redo', 'tree.rpa.json']);
    check('没有可重做的 → 失败', r2.ok === false && r2.message === 'Nothing to redo', r2.message);

    // 模拟 GUI 在 CLI 之外保存了流程：撤销必须拒绝，--force 才继续
    const external = disk(); external.name = 'GUI 改过'; files.set(flowPath, JSON.stringify(external, null, 2));
    const u4 = await runAction('history', ['undo', 'tree.rpa.json']);
    check('外部修改后 undo 拒绝并提示 --force', u4.ok === false && u4.message.includes('--force') && disk().name === 'GUI 改过', u4.message);
    const u5 = await runAction('history', ['undo', 'tree.rpa.json', '--force']);
    check('--force 强制撤销', u5.ok === true && disk().name === '树测试' && disk().nodes.find((n: any) => n.data.label === 'X')?.data?.disabled !== true, u5.message);

    const cleared = await runAction('history', ['clear', 'tree.rpa.json']);
    check('history clear 清空', cleared.ok === true && hist().entries.length === 0 && hist().index === -1, JSON.stringify(hist()));
    const u6 = await runAction('history', ['undo', 'tree.rpa.json']);
    check('清空后无可撤销', u6.ok === false && u6.message === 'Nothing to undo', u6.message);

    const v = await runAction('vars', ['add', 'tree.rpa.json', '--name', 'city', '--type', 'string', '--default-value', '北京']);
    check('vars add 也记入历史', v.ok === true && hist().entries.length === 2 && hist().entries[1].label === 'vars add city', JSON.stringify(hist().entries.map((e: any) => e.label)));
    const u7 = await runAction('history', ['undo', 'tree.rpa.json']);
    check('undo 撤销 vars add', u7.ok === true && disk().variables.length === 0, u7.message);

    const badTree = await runAction('nodes', ['tree', 'nope.rpa.json']);
    check('tree 文件不存在 → 用法错误退出码 2', badTree.ok === false && badTree.code === 2, badTree.message);
  }

  console.log('\n[10] 用户在断点提示按 q 停止 → cancelled，退出码 130（与上游 robot/GUI 约定一致）');
  {
    const workflow = {
      name: '停止测试',
      nodes: [node('start', 'start'), node('n1', 'test.echo', { value: 'a' }), node('n2', 'test.echo', { value: 'b' }), node('end', 'flow.end')],
      edges: [edge('start', 'n1'), edge('n1', 'n2'), edge('n2', 'end')],
    };
    const prompts: string[] = [];
    const rec = await runWith(runCliFlow, {
      info: async () => ({ ...makeInfo(workflow), breakpoints: ['n2'] }),
      prompt: async (text: string) => { prompts.push(text); return 'q'; },
    });
    check('断点处提示一次并停止', prompts.length === 1 && prompts[0].startsWith('Breakpoint: next "n2"'), JSON.stringify(prompts));
    check('停止 = cancelled 而非普通失败', rec.ok === false && rec.message === 'Run stopped by user' && rec.code === 130 && rec.finishedCalls === 1, JSON.stringify({ ok: rec.ok, m: rec.message, code: rec.code }));
    check('停止前已执行的步骤不报错', !rec.logs.some(l => l.includes('[error]')), rec.logs.join(' | '));
    check('停住的那一步不再执行（n1 已跑、n2 未跑）', rec.variables?.echoed === 'a', JSON.stringify(rec.variables));

    const recRun = await runWith(runCliFlow, { info: async () => makeInfo(workflow) });
    check('正常跑完不传显式退出码（Rust 推导 0）', recRun.ok === true && recRun.code === undefined, JSON.stringify({ ok: recRun.ok, code: recRun.code }));
  }

  console.log('\n[11] 路径/ISO 校验、schedule run partial/重试/自动停用');
  {
    check('resolvePath Windows', resolvePath('C:\\flows', 'a.rpa.json') === 'C:\\flows\\a.rpa.json');
    check('resolvePath POSIX', resolvePath('/Users/a/work', 'flow.rpa.json') === '/Users/a/work/flow.rpa.json');
    check(
      'fire-at 只接受 ISO 时间',
      isValidIsoFireAt('2027-01-01T09:00')
        && isValidIsoFireAt('2027-01-01 09:00')
        && isValidIsoFireAt('2027-01-01T09:00:00+08:00')
        && !isValidIsoFireAt('2027/01/01 09:00')
        && !isValidIsoFireAt('2027-02-30T09:00'),
    );

    const partialFlow = {
      name: 'partial-schedule',
      nodes: [node('start', 'start'), node('bad', 'test.fail', {}), node('end', 'flow.end')],
      edges: [edge('start', 'bad'), edge('bad', 'end')],
    };
    interface FakeOpts { retryTimes?: number; disableAfterFailures?: number; failFirstRunNow?: boolean; parseFailFirst?: boolean; }
    const makeFakeScheduler = (opts: FakeOpts = {}) => {
      const tasks: any[] = [{
        id: 't1', name: 'partial-task', workflowPath: 'C:\\flows\\x.rpa.json', enabled: true,
        retryTimes: opts.retryTimes ?? 1, retryIntervalSeconds: 0,
        disableAfterFailures: opts.disableAfterFailures ?? 0, consecutiveFailures: 0,
      }];
      const sessions = new Map<string, any>();
      const receipts: any[] = [];
      let seq = 0;
      const sched: any = {
        list: async () => JSON.parse(JSON.stringify(tasks)),
        create: async (payload: any) => ({ id: 'new-task', ...payload }),
        runNow: async (id: string, attempt: number) => {
          const task = tasks.find((t) => t.id === id);
          if (!task) return { success: false, message: '任务不存在' };
          const total = Math.max(1, Number(task.retryTimes) || 0) + 1;
          if (opts.failFirstRunNow && seq === 0) {
            seq += 1;
            return { success: false, message: '读取流程文件失败: ENOENT' };
          }
          const runId = `run-${++seq}`;
          const workflowJson = opts.parseFailFirst && seq === 1 ? '{bad-json' : JSON.stringify(partialFlow);
          sessions.set(runId, { workflowJson, attempt, total });
          return { success: true, runId, attempt, totalAttempts: total };
        },
        runSource: async (runId: string) => sessions.get(runId) || null,
        runLog: async () => true,
        runFinished: async (runId: string, success: boolean, message: string, details?: any) => {
          receipts.push({ runId, success, message, details });
          const task = tasks[0];
          if (!success) {
            task.consecutiveFailures = (Number(task.consecutiveFailures) || 0) + 1;
            const disableAfter = Number(task.disableAfterFailures) || 0;
            if (disableAfter > 0 && task.consecutiveFailures >= disableAfter) task.enabled = false;
          } else {
            task.consecutiveFailures = 0;
          }
          return { success: true };
        },
      };
      return { tasks, sched, receipts };
    };
    const runSched = async (sched: any, args: string[]) => {
      const rec = { ok: false, message: '', result: null as any, code: undefined as number | undefined, prints: [] as string[], logs: [] as string[] };
      const prevWindow = (globalThis as any).window;
      (globalThis as any).window = { electronAPI: { scheduler: sched }, rpaNext: {} };
      try {
        await runCliAction(
          {
            print: async (t: string) => { rec.prints.push(t); },
            log: async (level: string, message: string) => { rec.logs.push(`[${level}] ${message}`); },
            finished: async (ok: boolean, message: string, result: any, _e?: any, _w?: any, code?: number | null) => {
              rec.ok = ok; rec.message = message; rec.result = result; rec.code = code ?? undefined;
            },
          } as any,
          { action: 'schedule', args, cwd: 'C:\\flows' } as any,
        );
      } finally {
        (globalThis as any).window = prevWindow;
      }
      return rec;
    };

    {
      const fx = makeFakeScheduler({ retryTimes: 1 });
      const rec = await runSched(fx.sched, ['run', 't1']);
      check(
        'schedule run partial 按 retryTimes 重试',
        fx.receipts.length === 2 && rec.result?.attempt === 2 && rec.result?.totalAttempts === 2,
        JSON.stringify({ receipts: fx.receipts.length, result: rec.result }),
      );
      check(
        'schedule run partial 回执带 outcome/failedSteps',
        fx.receipts.every((r) => r.success === false && r.details?.outcome === 'partial' && r.details?.failedSteps?.length === 1),
        JSON.stringify(fx.receipts),
      );
      check(
        'schedule run partial ok=false 退出码 3 且含失败步骤摘要',
        rec.ok === false && rec.code === 3 && rec.result?.outcome === 'partial'
          && rec.result?.failedSteps?.length === 1 && String(rec.result?.error || '').includes('完成但有 1 步失败'),
        JSON.stringify({ ok: rec.ok, code: rec.code, result: rec.result }),
      );
    }
    {
      const fx = makeFakeScheduler({ retryTimes: 3, disableAfterFailures: 1 });
      const rec = await runSched(fx.sched, ['run', 't1']);
      check(
        '连续失败达到阈值自动停用后不再重试',
        fx.receipts.length === 1 && fx.tasks[0].enabled === false && rec.prints.some((p) => p.includes('自动停用')),
        JSON.stringify({ receipts: fx.receipts.length, enabled: fx.tasks[0].enabled, prints: rec.prints }),
      );
      check(
        '自动停用仍按 partial 退出码 3',
        rec.ok === false && rec.code === 3 && rec.result?.attempt === 1,
        JSON.stringify({ code: rec.code, result: rec.result }),
      );
    }
    {
      const fx = makeFakeScheduler({ retryTimes: 1, failFirstRunNow: true });
      const rec = await runSched(fx.sched, ['run', 't1']);
      check(
        'runNow 首次失败也参与重试',
        fx.receipts.length === 1 && rec.result?.attempt === 2 && rec.prints.some((p) => p.includes('第 1/2 次尝试）失败')),
        JSON.stringify({ receipts: fx.receipts.length, result: rec.result, prints: rec.prints }),
      );
      check(
        '首次失败重试后仍为 partial 退出码 3',
        rec.ok === false && rec.code === 3 && rec.result?.outcome === 'partial',
        JSON.stringify({ code: rec.code, result: rec.result }),
      );
    }
    {
      const fx = makeFakeScheduler({ retryTimes: 1, parseFailFirst: true });
      const rec = await runSched(fx.sched, ['run', 't1']);
      check(
        '运行会话解析失败也参与重试',
        fx.receipts.length === 2 && fx.receipts[0].success === false && String(fx.receipts[0].message).includes('解析失败')
          && rec.result?.attempt === 2 && rec.result?.outcome === 'partial',
        JSON.stringify({ receipts: fx.receipts, result: rec.result }),
      );
      check('解析失败重试后按 partial 退出码 3', rec.ok === false && rec.code === 3, JSON.stringify({ code: rec.code, m: rec.message }));
    }
    {
      let createCalled = false;
      const fx = makeFakeScheduler();
      fx.sched.create = async (payload: any) => { createCalled = true; return { id: 'x', ...payload }; };
      const bad = await runSched(fx.sched, ['create', '--name', 'once', '--workflow', 'x.rpa.json', '--type', 'once', '--fire-at', '2027/01/01 09:00']);
      check('schedule --fire-at 非 ISO 被拒绝且不创建任务', bad.ok === false && bad.code === 2 && bad.message.includes('ISO') && !createCalled, bad.message);
      const good = await runSched(fx.sched, ['create', '--name', 'once', '--workflow', 'x.rpa.json', '--type', 'once', '--fire-at', '2027-01-01T09:00']);
      check('schedule --fire-at ISO 通过', good.ok === true && createCalled, good.message);
    }
  }

  console.log('\n[12] 节点编辑边界 / 变量 upsert 保留 / 输出覆盖保护 / python 参数');
  {
    const files = new Map<string, string>();
    const prevWindow = (globalThis as any).window;
    let aiOpts: any = null;
    const aiFlow = {
      name: 'ai',
      nodes: [{ id: 'start', type: 'startEnd', position: { x: 0, y: 0 }, data: { label: '开始', activityType: 'start', config: {} } }],
      edges: [], variables: [], elements: [],
    };
    (globalThis as any).window = {
      electronAPI: {
        readFile: async (p: string) => { if (!files.has(p)) throw new Error(`ENOENT ${p}`); return files.get(p); },
        writeFile: async (p: string, content: string) => { files.set(p, content); },
        fsExists: async (p: string) => ({ exists: files.has(p) }),
        python: {
          detect: async () => ({ ok: true, version: '3.12', exePath: 'python.exe' }),
          listPackages: async () => ({ ok: true, packages: [] }),
          pipInstall: async (opts: any) => { aiOpts = opts; return { ok: true, installed: [] }; },
        },
      },
      rpaNext: {
        recorder: {
          start: async () => ({}),
          stop: async () => ({ steps: [{ kind: 'text', ts: 1, text: 'hi', window: { title: 'Notepad' } }], eventCount: 1 }),
        },
        ai: {
          generateWorkflow: async (opts: any) => { aiOpts = opts; return { flow: aiFlow, model: 'm', usage: {} }; },
        },
      },
    };
    const runAction = async (action: string, args: string[], cwd = 'C:\\flows') => {
      const rec = { ok: false, message: '', result: null as any, code: undefined as number | undefined, prints: [] as string[] };
      await runCliAction(
        {
          print: async (t: string) => { rec.prints.push(t); },
          log: async () => {},
          finished: async (ok: boolean, message: string, result: any, _e?: any, _w?: any, code?: number | null) => {
            rec.ok = ok; rec.message = message; rec.result = result; rec.code = code ?? undefined;
          },
        } as any,
        { action, args, cwd } as any,
      );
      return rec;
    };
    const mk = (id: string, activityType: string, label: string) => ({
      id, type: activityType === 'start' ? 'startEnd' : 'base', position: { x: 0, y: 0 },
      data: { label, activityType, config: {} },
    });

    try {
      const edgePath = 'C:\\flows\\edge.rpa.json';
      const edgeSeed = {
        name: '边界', variables: [], elements: [],
        nodes: [
          mk('start', 'start', '开始'), mk('c', 'flow.condition', '条件'),
          mk('k1', 'data.setVariable', 'A'), mk('o1', 'data.setVariable', 'B'), mk('e', 'flow.end', '结束'),
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'c', sourceHandle: 'default' },
          { id: 'e2', source: 'c', target: 'k1', sourceHandle: 'true' },
          { id: 'e3', source: 'c', target: 'e', sourceHandle: 'done' },
        ],
      };
      files.set(edgePath, JSON.stringify(edgeSeed, null, 2));
      const edgeDisk = () => JSON.parse(files.get(edgePath) || '{}');
      const badHandle = await runAction('nodes', ['connect', 'edge.rpa.json', '--from', 'c', '--to', 'o1', '--handle', 'default']);
      check('条件节点 default 出口被拒绝', badHandle.ok === false && badHandle.code === 2 && badHandle.message.includes('Invalid outlet'), badHandle.message);
      const dupOutlet = await runAction('nodes', ['connect', 'edge.rpa.json', '--from', 'c', '--to', 'o1', '--handle', 'true']);
      check('同一出口第二条出边被拒绝', dupOutlet.ok === false && dupOutlet.code === 2 && dupOutlet.message.includes('already connected'), dupOutlet.message);
      const badParent = await runAction('nodes', ['add', 'edge.rpa.json', '--type', 'data.setVariable', '--label', 'X', '--parent', 'c', '--handle', 'nope']);
      check('nodes add 插入失败退出码 2', badParent.ok === false && badParent.code === 2, badParent.message);
      const disableStart = await runAction('nodes', ['disable', 'edge.rpa.json', 'start']);
      check('开始节点不可禁用', disableStart.ok === false && disableStart.code === 2 && edgeDisk().nodes.find((n: any) => n.id === 'start')?.data?.disabled !== true, disableStart.message);

      const noStartPath = 'C:\\flows\\nostart.rpa.json';
      files.set(noStartPath, JSON.stringify({ name: '无开始', variables: [], elements: [], nodes: [mk('a', 'data.setVariable', 'A')], edges: [] }, null, 2));
      const noStart = await runAction('nodes', ['add', 'nostart.rpa.json', '--type', 'data.setVariable', '--label', 'B']);
      const noStartDisk = JSON.parse(files.get(noStartPath) || '{}');
      check('无开始节点 add 被拒绝且不生成悬空边', noStart.ok === false && noStart.code === 2 && noStart.message.includes('start node') && !noStartDisk.edges.some((e: any) => e.source === ''), noStart.message);

      const varsPath = 'C:\\flows\\vars.rpa.json';
      files.set(varsPath, JSON.stringify({
        name: '变量', variables: [{ name: 'count', type: 'number', defaultValue: 5, description: 'n' }],
        elements: [], nodes: [mk('start', 'start', '开始')], edges: [],
      }, null, 2));
      const upsert = await runAction('vars', ['add', 'vars.rpa.json', '--name', 'count']);
      const upsertVars = JSON.parse(files.get(varsPath) || '{}').variables;
      check('vars add upsert 缺省类型/默认值时保留原值', upsert.ok === true && upsertVars[0].type === 'number' && upsertVars[0].defaultValue === 5 && upsertVars[0].description === 'n', JSON.stringify(upsertVars));
      const upsert2 = await runAction('vars', ['add', 'vars.rpa.json', '--name', 'count', '--default-value', '7']);
      const upsertVars2 = JSON.parse(files.get(varsPath) || '{}').variables;
      check('vars add upsert 只改提供的默认值', upsert2.ok === true && upsertVars2[0].type === 'number' && upsertVars2[0].defaultValue === 7, JSON.stringify(upsertVars2));

      const outPath = 'C:\\flows\\out.rpa.json';
      files.set(outPath, 'ORIGINAL');
      const recordBlocked = await runAction('record', ['out.rpa.json', '--duration', '0.01']);
      check('record 目标已存在需 --force', recordBlocked.ok === false && recordBlocked.code === 2 && files.get(outPath) === 'ORIGINAL', recordBlocked.message);
      const recordOk = await runAction('record', ['out.rpa.json', '--duration', '0.01', '--force']);
      check('record --force 覆盖目标', recordOk.ok === true && files.get(outPath) !== 'ORIGINAL' && JSON.parse(files.get(outPath) || '{}').nodes?.length > 0, recordOk.message);

      const aiPath = 'C:\\flows\\ai.rpa.json';
      files.set(aiPath, 'ORIGINAL_AI');
      const aiBlocked = await runAction('ai', ['generate', 'demo', '--out', 'ai.rpa.json']);
      check('ai generate --out 目标已存在需 --force', aiBlocked.ok === false && aiBlocked.code === 2 && files.get(aiPath) === 'ORIGINAL_AI', aiBlocked.message);
      const aiOk = await runAction('ai', ['generate', 'demo', '--out', 'ai.rpa.json', '--force']);
      check('ai generate --force 覆盖目标', aiOk.ok === true && files.get(aiPath) !== 'ORIGINAL_AI', aiOk.message);
      aiOpts = null;
      const aiRepair = await runAction('ai', ['repair', 'ai.rpa.json', 'boom', '--no-inspect', '--force']);
      check('ai repair 支持 --no-inspect', aiRepair.ok === true && aiOpts?.inspectPage === false, JSON.stringify({ ok: aiRepair.ok, inspect: aiOpts?.inspectPage }));

      const pyReq = await runAction('python', ['install', 'requirements.txt'], '/Users/a/work');
      check('python install 位置参数 requirements 按 cwd 解析', pyReq.ok === true && aiOpts?.requirements === '/Users/a/work/requirements.txt', JSON.stringify(aiOpts));
      const pyMirror = await runAction('python', ['install', 'requests', '--mirror', 'tsinghau']);
      check('python --mirror 拼错被拒绝', pyMirror.ok === false && pyMirror.code === 2 && pyMirror.message.includes('--镜像'), pyMirror.message);
      const pyEmpty = await runAction('python', ['packages']);
      check('python packages 空环境成功', pyEmpty.ok === true && pyEmpty.message === '0 个包', JSON.stringify({ ok: pyEmpty.ok, m: pyEmpty.message }));
    } finally {
      (globalThis as any).window = prevWindow;
    }
  }

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
