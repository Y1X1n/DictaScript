// 机器人运行器回归：流程完成但有失败步骤时，FlowRunner 应上报部分完成并展示失败步骤摘要。
// 只在本机启动 Vite，用模拟 Tauri 宿主；不启动真实机器人进程、不读写桌面。
// 运行：node scripts/check-robot-outcome.mjs
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);

const edge = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  chromium.executablePath(),
].find((p) => p && existsSync(p));

const partialFlow = {
  nodes: [
    {
      id: 'start', type: 'startEnd', position: { x: 200, y: 0 },
      data: { label: '开始', activityType: 'start', config: {} },
    },
    {
      id: 'copy', type: 'base', position: { x: 200, y: 120 },
      data: { label: '复制文件', activityType: 'test.robotPartialFail', config: {} },
    },
  ],
  edges: [{ id: 'e1', source: 'start', target: 'copy' }],
  variables: [],
  elements: [],
};

const runnerInfo = {
  mode: 'robot',
  file: 'mock-robot.json',
  title: '测试机器人',
  workflowJson: JSON.stringify(partialFlow),
  autoClose: true,
  exeDir: 'C:\\mock\\robot',
  appVersion: '0.9.2-test',
};

const server = await createServer({
  root,
  server: { host: '127.0.0.1', port: 0, hmr: false },
  logLevel: 'error',
});
let browser;
let passed = 0;
let failed = 0;

try {
  await server.listen();
  const localUrl = server.resolvedUrls?.local?.[0];
  if (!localUrl) throw new Error('Vite 未返回本地地址');
  if (!edge) throw new Error('未找到 Chromium/Edge；可设置 EDGE_PATH 后重试');
  browser = await chromium.launch({ executablePath: edge, headless: true });

  await (async () => {
    const name = '机器人完成但有失败步骤：上报部分完成、记录日志并展示失败摘要';
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    try {
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(String(e)));
      await page.addInitScript(({ info }) => {
        const calls = [];
        window.__robotCalls = calls;
        const clone = (v) => JSON.parse(JSON.stringify(v));
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              if (cmd === 'runner_mode') return true;
              if (cmd === 'runner_info') return clone(info);
              if (cmd === 'robot_log') {
                calls.push({ cmd, args: clone(args) });
                return null;
              }
              if (cmd === 'robot_finished') {
                calls.push({ cmd, args: clone(args) });
                return null;
              }
              if (cmd === 'plugin:py-runtime|invoke') return {};
              return null;
            },
          },
        };
      }, { info: runnerInfo });
      // 通过 Tauri 桥接层走真实 FlowRunner + runner.finished 路径。
      await page.goto(`${localUrl}?autorun=1`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForFunction(() => (window.__robotCalls || []).some((c) => c.cmd === 'robot_finished'), null, { timeout: 30000 });
      await page.waitForTimeout(300);
      const result = await page.evaluate(() => ({
        calls: window.__robotCalls,
        body: document.body.innerText,
        status: document.querySelector('.text-xs.px-2.rounded')?.textContent || '',
      }));
      const finishes = result.calls.filter((c) => c.cmd === 'robot_finished');
      assert.equal(finishes.length, 1, `应只上报一次终态：${JSON.stringify(finishes)}`);
      const opts = finishes[0].args?.opts || {};
      assert.equal(opts.success, false, '部分完成不能上报为完全成功');
      assert.equal(opts.cancelled, false);
      assert.equal(opts.partial, true, '应明确标记 partial');
      assert.match(opts.message, /完成但有 1 步失败/, `message 缺少失败摘要：${opts.message}`);
      assert.match(opts.message, /复制文件/, `message 缺少失败步骤名称：${opts.message}`);
      const logs = result.calls.filter((c) => c.cmd === 'robot_log').map((c) => String(c.args?.opts?.line || ''));
      assert.ok(logs.some((l) => l.includes('流程运行完成，但有 1 个步骤失败') && l.includes('复制文件')),
        `robot.log 缺少失败摘要：${JSON.stringify(logs)}`);
      assert.ok(result.status.includes('完成但有失败'), `UI 状态应为完成但有失败：${result.status}`);
      assert.ok(result.body.includes('完成但有 1 步失败'), `UI 未展示失败摘要：${result.body}`);
      assert.ok(result.body.includes('复制文件'), `UI 未展示失败步骤：${result.body}`);
      assert.deepEqual(pageErrors, []);
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failed++;
      console.log(`  ✗ ${name} -> ${err?.message || err}`);
    } finally {
      await page.close();
    }
  })();
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  await server.close();
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exitCode = failed ? 1 : 0;
