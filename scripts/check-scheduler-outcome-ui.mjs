// 定时任务弹窗回归：部分失败任务的“完成但有失败步骤”摘要应在任务行和运行日志里可见。
// 只在本机启动 Vite + 模拟 electronAPI.scheduler，不启动后端/真实桌面/网络。
// 运行：node scripts/check-scheduler-outcome-ui.mjs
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

const message = '完成但有 2 步失败：复制文件：权限不足；写入日志：磁盘已满';
const failedSteps = [
  { nodeId: 'copy', label: '复制文件', activityType: 'file.copy', error: '权限不足', count: 1 },
  { nodeId: 'log', label: '写入日志', activityType: 'system.log', error: '磁盘已满', count: 1 },
];
const task = {
  id: 't1', name: '每日备份', workflowPath: 'C:\\mock\\flows\\demo.rpa.json',
  type: 'daily', time: '09:00', weekday: 1, enabled: true,
  retryTimes: 1, retryIntervalSeconds: 30, disableAfterFailures: 0, consecutiveFailures: 1,
  lastRun: {
    at: '2027-01-01T00:00:00.000Z', success: false, outcome: 'partial', message, failedSteps,
    attempt: 1, totalAttempts: 2, durationMs: 1200, logFile: 'run1.log',
  },
  createdAt: '2027-01-01T00:00:00.000Z',
};
const runs = [{
  file: 'run1.log', startedAt: '2027-01-01T00:00:00.000Z', endedAt: '2027-01-01T00:00:01.200Z',
  success: false, outcome: 'partial', message, attempt: 1, totalAttempts: 2,
}];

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

  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  try {
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.addInitScript(({ tasks, runs, message }) => {
      const clone = (v) => JSON.parse(JSON.stringify(v));
      window.electronAPI = {
        onLog: () => () => {},
        openFile: async () => ({ filePaths: [] }),
        scheduler: {
          list: async () => clone(tasks),
          create: async () => null,
          update: async () => null,
          toggle: async () => null,
          remove: async () => ({ success: false, error: '任务不存在' }),
          runNow: async () => ({ success: true }),
          logs: async () => ({ runs: clone(runs), dir: 'C:\\mock\\logs' }),
          readLog: async () => ({ ok: true, content: `结果: 完成但有失败步骤 | ${message}\n` }),
          clearLogs: async () => ({ ok: true, removed: 0 }),
          revealLogs: async () => null,
          onUpdated: () => () => {},
        },
      };
    }, { tasks: [task], runs, message });
    await page.goto(localUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('.app-toolbar', { timeout: 30000 });
    await page.locator('.app-toolbar').getByRole('button', { name: '定时任务' }).click();
    const modal = page.locator('.ant-modal-content').filter({ hasText: '定时任务' });
    await modal.waitFor({ state: 'visible' });
    await page.waitForFunction((name) => document.body.innerText.includes(name), '每日备份');

    const taskRow = modal.locator('div.flex.items-center.gap-3.p-2').filter({ hasText: '每日备份' }).first();
    const rowText = (await taskRow.innerText()).replace(/\s+/g, ' ');
    assert.ok(rowText.includes('完成但有 2 步失败：复制文件：权限不足'), `任务行缺少部分失败摘要：${rowText}`);
    const partialSpan = taskRow.locator('span').filter({ hasText: '完成但有 2 步失败' }).last();
    const partialColor = await partialSpan.evaluate((el) => getComputedStyle(el).color);
    assert.equal(partialColor, 'rgb(250, 173, 20)', `部分失败状态颜色应为橙色：${partialColor}`);

    await taskRow.locator('button:has(.anticon-file-text)').click();
    const logsModal = page.locator('.ant-modal-content').filter({ hasText: '运行日志' });
    await logsModal.waitFor({ state: 'visible' });
    const logsText = (await logsModal.innerText()).replace(/\s+/g, ' ');
    assert.ok(logsText.includes('完成但有 2 步失败：复制文件：权限不足'), `运行日志列表缺少失败摘要：${logsText}`);
    assert.ok(logsText.includes('第 1/2 次'), `运行日志应保留重试尝试信息：${logsText}`);
    assert.deepEqual(errors, []);
    passed++;
    console.log('  ✓ 定时任务弹窗：部分失败任务行/运行日志展示失败步骤摘要与橙色状态');
  } catch (err) {
    failed++;
    console.log(`  ✗ 定时任务弹窗部分失败展示 -> ${err?.message || err}`);
  } finally {
    await page.close();
  }
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  await server.close();
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exitCode = failed ? 1 : 0;
