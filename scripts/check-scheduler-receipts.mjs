// 真实 SchedulerRunner + 模拟 electronAPI.scheduler 的回执/日志回归。
// 仅在本机启动 Vite，用无头 Edge 与合成 system.log / 失败流程节点验证：
// 成功、丢回执、连续异常、显式拒绝、真实失败、解析失败、日志失败、无源跳过与排队。
// 不启动后端、真实桌面、模型或网络；运行：node scripts/check-scheduler-receipts.mjs
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);

const node = (id, activityType, config = {}) => ({
  id, type: 'base', position: { x: 400, y: 0 },
  data: { label: id, activityType, config },
});
const edge = (source, target) => ({ id: `${source}->${target}`, source, target });
const makeFlow = (nodes, edges) => ({
  nodes: [node('start', 'start'), ...nodes, node('end', 'flow.end')],
  edges: [edge('start', nodes[0].id), ...edges, edge(nodes[nodes.length - 1].id, 'end')],
  variables: [],
  elements: [],
});

const okFlow = makeFlow([node('log', 'system.log', { message: 'TICK_OK' })], []);
const failFlow = makeFlow([node('boom', 'test.boom', { failOnError: true })], []);
// test.partialFail 没有注册执行器：executeActivity 返回 success:false（不抛错），
// 默认“失败后继续”的语义会继续执行 after，并由引擎汇总成 partial。
const partialFlow = makeFlow([
  node('partialBad', 'test.partialFail', {}),
  node('after', 'system.log', { message: 'AFTER_PARTIAL' }),
], [edge('partialBad', 'after')]);
const sourceOf = (flow) => ({ workflowJson: JSON.stringify(flow) });

const server = await createServer({
  root,
  server: { host: '127.0.0.1', port: 0, hmr: false },
  logLevel: 'error',
});
let browser;
try {
  await server.listen();
  const localUrl = server.resolvedUrls?.local?.[0];
  if (!localUrl) throw new Error('Vite 未返回本地地址');
  const origin = new URL(localUrl).origin;
  const executablePath = [
    process.env.EDGE_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    chromium.executablePath(),
  ].find((p) => p && existsSync(p));
  if (!executablePath) throw new Error('未找到 Chromium/Edge；可设置 EDGE_PATH 后重试');
  browser = await chromium.launch({ executablePath, headless: true });

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(30000);
  const pageErrors = [];
  const external = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(origin)) return route.continue();
    external.push(u);
    return route.abort();
  });
  await page.addInitScript(() => {
    const T = window.__schedTest = {
      listeners: [],
      sources: {},
      gates: {},
      logBehaviors: {},
      finishBehaviors: {},
      sourcesCalled: [],
      logs: [],
      finishes: [],
      warnings: [],
      unhandled: [],
      resetCase() {
        this.sources = {};
        this.gates = {};
        this.logBehaviors = {};
        this.finishBehaviors = {};
        this.sourcesCalled = [];
        this.logs = [];
        this.finishes = [];
        this.warnings = [];
      },
      hold(runId, source) {
        this.gates[runId] = { source, resolve: null, released: false };
      },
      release(runId) {
        const g = this.gates[runId];
        if (!g) return;
        if (g.resolve) {
          const resolve = g.resolve;
          delete this.gates[runId];
          resolve(g.source);
        } else {
          g.released = true;
        }
      },
      emit(runId) {
        for (const cb of [...this.listeners]) cb({ runId });
      },
      snapshot() {
        return {
          sourcesCalled: [...this.sourcesCalled],
          logs: [...this.logs],
          finishes: [...this.finishes],
          warnings: [...this.warnings],
          unhandled: [...this.unhandled],
        };
      },
    };
    window.addEventListener('unhandledrejection', (e) => {
      const r = e.reason;
      T.unhandled.push(String(r && r.message ? r.message : r));
    });
    const originalWarn = console.warn.bind(console);
    console.warn = (...args) => {
      T.warnings.push(args.map((a) => (
        typeof a === 'string' ? a : (a && a.message ? a.message : String(a))
      )).join(' '));
      originalWarn(...args);
    };
    const behavior = (map, runId) => {
      const b = map[runId];
      if (Array.isArray(b)) return b.length ? b.shift() : undefined;
      return b;
    };
    window.electronAPI = {
      scheduler: {
        onRun(cb) {
          T.listeners.push(cb);
          return () => {
            const i = T.listeners.indexOf(cb);
            if (i >= 0) T.listeners.splice(i, 1);
          };
        },
        runSource(runId) {
          T.sourcesCalled.push(runId);
          const gate = T.gates[runId];
          if (gate) {
            if (gate.released) {
              const source = gate.source;
              delete T.gates[runId];
              return Promise.resolve(source);
            }
            return new Promise((resolve) => {
              gate.resolve = (source) => resolve(source);
            });
          }
          const src = T.sources[runId];
          if (src === undefined || src === null) return Promise.resolve(null);
          if (src && typeof src === 'object' && 'throw' in src) {
            return Promise.reject(new Error(String(src.throw)));
          }
          return Promise.resolve(src);
        },
        runLog(runId, line) {
          T.logs.push({ runId, line: String(line) });
          const b = behavior(T.logBehaviors, runId);
          if (b === 'throw') throw new Error('log transport down');
          if (b === 'reject') return Promise.reject(new Error('log transport down'));
          return Promise.resolve({ success: true });
        },
        runFinished(runId, success, message, details) {
          const record = { runId, success: !!success, message: String(message) };
          if (details !== undefined) record.details = JSON.parse(JSON.stringify(details));
          T.finishes.push(record);
          const b = behavior(T.finishBehaviors, runId);
          if (b === 'throw') throw new Error('receipt transport down');
          if (b === 'reject') return Promise.reject(new Error('receipt transport down'));
          if (b && typeof b === 'object') return Promise.resolve(b);
          return Promise.resolve({ success: true });
        },
      },
    };
  });

  await page.goto(localUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => (window.__schedTest?.listeners?.length || 0) > 0, null, { timeout: 30000 });

  const snapshot = () => page.evaluate(() => window.__schedTest.snapshot());
  async function configure({ sources = {}, gates = {}, logBehaviors = {}, finishBehaviors = {} }) {
    await page.evaluate((cfg) => {
      const T = window.__schedTest;
      T.resetCase();
      T.sources = cfg.sources;
      for (const [runId, source] of Object.entries(cfg.gates)) T.hold(runId, source);
      T.logBehaviors = cfg.logBehaviors;
      T.finishBehaviors = cfg.finishBehaviors;
    }, { sources, gates, logBehaviors, finishBehaviors });
  }
  async function emit(...runIds) {
    await page.evaluate((ids) => {
      for (const id of ids) window.__schedTest.emit(id);
    }, runIds);
  }
  async function waitFor(label, fn, arg, timeout = 15000) {
    try {
      await page.waitForFunction(fn, arg, { timeout, polling: 25 });
    } catch {
      const s = await snapshot();
      throw new Error(`${label}（当前状态 ${JSON.stringify(s)}）`);
    }
  }
  async function waitForFinishes(count, label = '收尾调用') {
    await waitFor(label, (n) => (window.__schedTest?.finishes?.length || 0) >= n, count);
    // 给可能的重复收尾、迟到 Promise 留出时间，再检查终态。
    await page.waitForTimeout(300);
  }

  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failed++;
      console.log(`  ✗ ${name} -> ${err?.message || err}`);
    }
  }

  await test('正常成功：只发一次成功回执，日志正常写入', async () => {
    await configure({ sources: { ok: sourceOf(okFlow) } });
    await emit('ok');
    await waitForFinishes(1, '成功回执');
    const s = await snapshot();
    assert.deepEqual(s.finishes, [{ runId: 'ok', success: true, message: '运行成功' }]);
    assert.ok(s.logs.some((l) => l.runId === 'ok' && l.line.includes('TICK_OK')), JSON.stringify(s.logs));
    assert.deepEqual(s.unhandled, []);
  });

  await test('完成但有失败步骤：按部分失败上报，带失败步骤摘要并触发重试口径', async () => {
    await configure({ sources: { partial: sourceOf(partialFlow) } });
    await emit('partial');
    await waitForFinishes(1, '部分失败回执');
    const s = await snapshot();
    assert.equal(s.finishes.length, 1);
    const f = s.finishes[0];
    assert.equal(f.runId, 'partial');
    assert.equal(f.success, false);
    assert.match(f.message, /完成但有 1 步失败/);
    assert.match(f.message, /partialBad/);
    assert.equal(f.details?.outcome, 'partial');
    assert.equal(f.details?.failedSteps?.length, 1);
    assert.equal(f.details.failedSteps[0].nodeId, 'partialBad');
    assert.ok(s.logs.some((l) => l.runId === 'partial' && /流程运行完成，但有 1 个步骤失败/.test(l.line)), JSON.stringify(s.logs));
    assert.ok(s.logs.some((l) => l.runId === 'partial' && l.line.includes('AFTER_PARTIAL')), JSON.stringify(s.logs));
    assert.deepEqual(s.unhandled, []);
  });

  await test('丢回执一次：用同一终态补发一次，不反转', async () => {
    await configure({
      sources: { lost: sourceOf(okFlow) },
      finishBehaviors: { lost: ['reject', { success: true }] },
    });
    await emit('lost');
    await waitForFinishes(2, '补发成功回执');
    const s = await snapshot();
    assert.deepEqual(s.finishes, [
      { runId: 'lost', success: true, message: '运行成功' },
      { runId: 'lost', success: true, message: '运行成功' },
    ]);
    assert.deepEqual(s.unhandled, []);
  });

  await test('连续异常：最多同值两次，诊断且队列继续不重复', async () => {
    await configure({
      gates: { q1: sourceOf(okFlow), q2: sourceOf(okFlow) },
      finishBehaviors: { q1: ['reject', 'throw', 'reject'] },
    });
    await emit('q1', 'q2');
    await waitFor('q1 源会话请求', () => window.__schedTest.sourcesCalled.includes('q1'));
    let s = await snapshot();
    assert.ok(!s.sourcesCalled.includes('q2'), `q1 未收尾前不应启动 q2：${JSON.stringify(s.sourcesCalled)}`);
    await page.evaluate(() => window.__schedTest.release('q1'));
    await waitFor('q1 两次收尾', () => window.__schedTest.finishes.filter((f) => f.runId === 'q1').length >= 2);
    await waitFor('q2 排队启动', () => window.__schedTest.sourcesCalled.includes('q2'));
    await page.evaluate(() => window.__schedTest.release('q2'));
    await waitFor('q2 收尾', () => window.__schedTest.finishes.some((f) => f.runId === 'q2'));
    await page.waitForTimeout(300);
    s = await snapshot();
    const q1 = s.finishes.filter((f) => f.runId === 'q1');
    const q2 = s.finishes.filter((f) => f.runId === 'q2');
    assert.deepEqual(q1, [
      { runId: 'q1', success: true, message: '运行成功' },
      { runId: 'q1', success: true, message: '运行成功' },
    ]);
    assert.deepEqual(q2, [{ runId: 'q2', success: true, message: '运行成功' }]);
    assert.deepEqual(s.sourcesCalled, ['q1', 'q2']);
    assert.ok(
      s.warnings.some((w) => w.includes('q1') && (w.includes('回执') || w.includes('收尾') || w.includes('失败'))),
      `连续异常应输出诊断：${JSON.stringify(s.warnings)}`,
    );
    assert.deepEqual(s.unhandled, []);
  });

  await test('显式拒绝 {success:false}：只发一次，不反转不补发，有诊断', async () => {
    await configure({
      sources: { explicit: sourceOf(okFlow) },
      finishBehaviors: {
        explicit: [{ success: false, error: '运行会话已按其他结果收尾，拒绝冲突回执' }],
      },
    });
    await emit('explicit');
    await waitForFinishes(1, '显式拒绝回执');
    await page.waitForTimeout(300);
    const s = await snapshot();
    assert.deepEqual(s.finishes, [{ runId: 'explicit', success: true, message: '运行成功' }]);
    assert.ok(
      s.warnings.some((w) => w.includes('explicit') && w.includes('拒绝冲突回执')),
      `显式拒绝应输出诊断：${JSON.stringify(s.warnings)}`,
    );
    assert.deepEqual(s.unhandled, []);
  });

  await test('日志传输失败不污染成功结果、不产生未处理拒绝', async () => {
    await configure({
      sources: { logok: sourceOf(okFlow) },
      logBehaviors: { logok: 'reject' },
    });
    await emit('logok');
    await waitForFinishes(1, '成功回执');
    await page.waitForTimeout(300);
    const s = await snapshot();
    assert.deepEqual(s.finishes, [{ runId: 'logok', success: true, message: '运行成功' }]);
    assert.ok(s.logs.length > 0, '应尝试写入日志');
    assert.deepEqual(s.unhandled, []);
  });

  await test('真实执行失败 + 日志失败：只发一次失败，不污染、无未处理拒绝', async () => {
    await configure({
      sources: { fail1: sourceOf(failFlow) },
      logBehaviors: { fail1: 'reject' },
      finishBehaviors: { fail1: [{ success: true }] },
    });
    await emit('fail1');
    await waitForFinishes(1, '失败回执');
    await page.waitForTimeout(300);
    const s = await snapshot();
    assert.equal(s.finishes.length, 1, JSON.stringify(s.finishes));
    assert.equal(s.finishes[0].runId, 'fail1');
    assert.equal(s.finishes[0].success, false);
    assert.match(s.finishes[0].message, /^运行失败: /);
    assert.ok(s.logs.some((l) => l.runId === 'fail1' && l.line.startsWith('[error] 运行失败: ')), JSON.stringify(s.logs));
    assert.deepEqual(s.unhandled, []);
  });

  await test('解析失败 + 日志同步异常：固定解析失败终态，一次失败回执', async () => {
    await configure({
      sources: { parse1: { workflowJson: '{not-json' } },
      logBehaviors: { parse1: 'throw' },
    });
    await emit('parse1');
    await waitForFinishes(1, '解析失败回执');
    await page.waitForTimeout(300);
    const s = await snapshot();
    assert.equal(s.finishes.length, 1, JSON.stringify(s.finishes));
    assert.equal(s.finishes[0].runId, 'parse1');
    assert.equal(s.finishes[0].success, false);
    assert.match(s.finishes[0].message, /^流程文件解析失败: /);
    assert.ok(
      s.logs.some((l) => l.runId === 'parse1' && l.line.startsWith('[error] 流程文件解析失败: ')),
      JSON.stringify(s.logs),
    );
    assert.deepEqual(s.unhandled, []);
  });

  await test('无源会话跳过，排队事件继续且各只收尾一次', async () => {
    await configure({
      sources: { none: null, after: sourceOf(okFlow) },
    });
    await emit('none', 'after');
    await waitFor('after 成功回执', () => window.__schedTest.finishes.some((f) => f.runId === 'after'));
    await page.waitForTimeout(300);
    const s = await snapshot();
    assert.deepEqual(s.sourcesCalled, ['none', 'after']);
    assert.deepEqual(s.finishes, [{ runId: 'after', success: true, message: '运行成功' }]);
    assert.deepEqual(s.unhandled, []);
  });

  assert.deepEqual(external, [], `不得访问本地 Vite 以外的地址：${external.join(', ')}`);
  assert.deepEqual(pageErrors, [], `页面异常：${pageErrors.join(' | ')}`);
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  await server.close();
}
