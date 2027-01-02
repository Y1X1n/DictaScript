// 主编辑器 UI 回归：窄窗口/宽侧栏下标题栏与页签布局、画布框选与批量删除。
// 使用 Vite 开发服务器 + 无头 Edge；只 mock Tauri native invoke，不操作真实桌面或工作流文件。
// 运行：node scripts/check-editor-ui.mjs
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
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
  const pageUrl = new URL('/', localUrl).href;
  if (!edge) throw new Error('未找到 Chromium/Edge；可设置 EDGE_PATH 后重试');
  browser = await chromium.launch({ executablePath: edge, headless: true });

  async function openApp() {
    const page = await browser.newPage({ viewport: { width: 1500, height: 940 } });
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.addInitScript(() => {
      window.__TAURI__ = {
        core: {
          invoke: async (cmd, args, opts) => {
            if (cmd === 'runner_mode') return false;
            if (cmd === 'plugin:py-runtime|invoke') {
              const pyCmd = opts?.headers?.['x-py-cmd'];
              if (pyCmd === 'scheduler.pollEvents' || pyCmd === 'browser.pollEvents') {
                return { events: [], nextSince: 0 };
              }
              return {};
            }
            return null;
          },
        },
      };
    });
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('.app-toolbar', { timeout: 30000 });
    await page.waitForTimeout(700);
    return { page, errors };
  }

  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failed++;
      console.log(`  ✗ ${name} -> ${err?.message || err}`);
    }
  };

  const menuItemDisabled = async (item) => (
    (await item.getAttribute('aria-disabled')) === 'true'
    || String(await item.getAttribute('class') || '').includes('disabled')
  );
  const visibleMenu = (page) => page.locator('.ant-dropdown:not(.ant-dropdown-hidden)');
  async function openNodeMenu(page, id) {
    await page.locator(`.react-flow__node[data-id="${id}"] .node-card`).click({ button: 'right' });
    const menu = visibleMenu(page);
    await menu.waitFor({ state: 'visible' });
    return menu;
  }
  async function openEditorMenu(page) {
    await page.locator('.editor-head .text-btn:has(.anticon-more)').click();
    const menu = visibleMenu(page);
    await menu.waitFor({ state: 'visible' });
    return menu;
  }
  const closeMenu = async (page) => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
  };
  // Antd 右键菜单在无头环境里移动鼠标到菜单项可能先触发关闭动画，直接触发已确认可见菜单项的 click 事件。
  const activateMenuItem = async (item) => {
    await item.evaluate((el) => el.click());
  };

  await test('长流程名下 1100–1500px：窗口按钮始终在视口内且主工具区不被裁切', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        wf.useWorkflowStore.getState().updateWorkflowName('微信自动回复助手机器人');
      });
      for (const width of [1500, 1481, 1480, 1401, 1400, 1366, 1300, 1280, 1200, 1100]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(180);
        const m = await page.evaluate(() => {
          const tb = document.querySelector('.app-toolbar');
          const main = document.querySelector('.app-toolbar__main');
          const controls = document.querySelector('.tb-window-controls');
          const r = controls?.getBoundingClientRect();
          return {
            controls: r ? { left: r.left, right: r.right } : null,
            mainOverflow: !!main && main.scrollWidth > main.clientWidth + 1,
            toolbarOverflow: tb.scrollWidth > tb.clientWidth + 1,
            labelsVisible: [...document.querySelectorAll('.tb-label-optional')].filter((el) => getComputedStyle(el).display !== 'none').length,
          };
        });
        assert.ok(m.controls, `宽度 ${width}：窗口按钮未渲染`);
        assert.ok(m.controls.left >= 0 && m.controls.right <= width + 1,
          `宽度 ${width}：窗口按钮被挤出视口 ${JSON.stringify(m.controls)}`);
        assert.equal(m.mainOverflow, false, `宽度 ${width}：工具栏主区域发生裁切`);
        assert.equal(m.toolbarOverflow, false, `宽度 ${width}：工具栏溢出`);
      }
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('宽侧栏挤窄编辑区：页签不竖排/不叠字，状态栏保持单行，窗口按钮仍可见', async () => {
    const { page, errors } = await openApp();
    try {
      await page.setViewportSize({ width: 1274, height: 1523 });
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        wf.useWorkflowStore.getState().updateWorkflowName('微信自动回复助手机器人');
        wf.useWorkflowStore.getState().selectNode('start');
        ui.useUIStore.setState({ rightPanelWidth: 463 });
      });
      await page.waitForTimeout(350);
      const splitter = page.locator('.side-panel .cursor-col-resize').first();
      const box = await splitter.boundingBox();
      assert.ok(box, '左面板拖拽分隔条不可见');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 122, box.y + box.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(350);

      const m = await page.evaluate(() => {
        const tabs = [...document.querySelectorAll('.rpa-tab, .rpa-seg__btn')]
          .filter((el) => el.getBoundingClientRect().width > 0)
          .map((el) => ({
            text: (el.textContent || '').trim().replace(/\s+/g, ' '),
            whiteSpace: getComputedStyle(el).whiteSpace,
            clientHeight: el.clientHeight,
            scrollHeight: el.scrollHeight,
          }));
        const controls = document.querySelector('.tb-window-controls')?.getBoundingClientRect();
        const status = document.querySelector('.app-statusbar');
        const center = document.querySelector('.app-center')?.getBoundingClientRect();
        const editor = document.querySelector('.editor-head');
        return {
          centerWidth: center?.width || 0,
          tabs,
          controls: controls ? { left: controls.left, right: controls.right } : null,
          status: status ? { whiteSpace: getComputedStyle(status).whiteSpace, clientHeight: status.clientHeight, scrollHeight: status.scrollHeight } : null,
          editorOverflowX: editor ? getComputedStyle(editor).overflowX : '',
          pageWidth: window.innerWidth,
        };
      });
      assert.ok(m.centerWidth > 0 && m.centerWidth < 520, `左右侧栏应挤窄编辑区，实际中心宽度 ${m.centerWidth}`);
      for (const tab of m.tabs) {
        assert.equal(tab.whiteSpace, 'nowrap', `页签「${tab.text}」仍允许换行`);
        assert.ok(tab.scrollHeight <= tab.clientHeight + 1, `页签「${tab.text}」发生竖排/溢出：${tab.scrollHeight} > ${tab.clientHeight}`);
      }
      assert.ok(m.controls && m.controls.left >= 0 && m.controls.right <= m.pageWidth + 1,
        `窄窗口宽侧栏时窗口按钮不可见：${JSON.stringify(m.controls)}`);
      assert.ok(m.status && m.status.whiteSpace === 'nowrap' && m.status.scrollHeight <= m.status.clientHeight + 1,
        `状态栏被压成多行：${JSON.stringify(m.status)}`);
      assert.equal(m.editorOverflowX, 'auto');
      assert.deepEqual(errors, []);
      const shot = path.join(process.env.TEMP || '.', 'check-editor-ui-narrow.png');
      await page.screenshot({ path: shot });
      console.log(`    screenshot=${shot}`);
    } finally { await page.close(); }
  });

  await test('空白处中键拖拽仍可平移画布（左键已让给框选）', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const n = (id, x, y) => ({
          id, type: 'base', position: { x, y },
          data: { label: id, activityType: 'system.log', config: { message: id } },
        });
        const start = {
          id: 'start', type: 'startEnd', position: { x: 300, y: 0 },
          data: { label: '开始', activityType: 'start', config: {} },
        };
        const st = wf.useWorkflowStore.getState();
        st.setNodes([start, n('a', 200, 150), n('b', 420, 150)]);
        st.setEdges([{ id: 'e1', source: 'start', target: 'a' }, { id: 'e2', source: 'a', target: 'b' }]);
        wf.useWorkflowStore.setState({ selectedNodeId: null });
        ui.useUIStore.getState().requestCanvas('fit');
      });
      await page.waitForTimeout(600);
      const pane = await page.locator('.react-flow__pane').boundingBox();
      assert.ok(pane, '画布 pane 不存在');
      const boxes = await page.locator('.react-flow__node').evaluateAll((els) => els.map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }));
      const sx = Math.max(pane.x + 4, Math.min(...boxes.map((b) => b.left)) - 24);
      const sy = Math.max(pane.y + 4, Math.min(...boxes.map((b) => b.top)) - 24);
      const before = await page.evaluate(() => document.querySelector('.react-flow__viewport')?.style.transform || '');
      await page.mouse.move(sx, sy);
      await page.mouse.down({ button: 'middle' });
      await page.mouse.move(sx + 70, sy + 45, { steps: 8 });
      await page.mouse.up({ button: 'middle' });
      await page.waitForTimeout(250);
      const after = await page.evaluate(() => document.querySelector('.react-flow__viewport')?.style.transform || '');
      assert.notEqual(after, before, `中键平移没有改变视口：${before}`);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('画布空白处拖拽框选多个节点，Delete 批量删除且可一次撤销恢复', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const n = (id, x, y) => ({
          id, type: 'base', position: { x, y },
          data: { label: id, activityType: 'system.log', config: { message: id } },
        });
        const start = {
          id: 'start', type: 'startEnd', position: { x: 300, y: 0 },
          data: { label: '开始', activityType: 'start', config: {} },
        };
        const st = wf.useWorkflowStore.getState();
        st.setNodes([start, n('a', 200, 150), n('b', 420, 150), n('c', 300, 310)]);
        st.setEdges([
          { id: 'e1', source: 'start', target: 'a' },
          { id: 'e2', source: 'a', target: 'b' },
          { id: 'e3', source: 'b', target: 'c' },
        ]);
        wf.useWorkflowStore.setState({ selectedNodeId: null });
        ui.useUIStore.getState().requestCanvas('fit');
      });
      await page.waitForTimeout(600);
      const pane = await page.locator('.react-flow__pane').boundingBox();
      assert.ok(pane, '画布 pane 不存在');
      const boxes = await page.locator('.react-flow__node').evaluateAll((els) => els.map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }));
      assert.equal(boxes.length, 4, `初始节点数异常：${boxes.length}`);
      const minLeft = Math.min(...boxes.map((b) => b.left));
      const minTop = Math.min(...boxes.map((b) => b.top));
      const maxRight = Math.max(...boxes.map((b) => b.right));
      const maxBottom = Math.max(...boxes.map((b) => b.bottom));
      const sx = Math.max(pane.x + 4, minLeft - 24);
      const sy = Math.max(pane.y + 4, minTop - 24);
      const ex = Math.min(pane.x + pane.width - 4, maxRight + 24);
      const ey = Math.min(pane.y + pane.height - 4, maxBottom + 24);
      const startsOnNode = boxes.some((b) => sx >= b.left && sx <= b.right && sy >= b.top && sy <= b.bottom);
      assert.equal(startsOnNode, false, '框选起点落在节点上，无法验证空白处框选');
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      await page.mouse.move(ex, ey, { steps: 12 });
      await page.mouse.up();
      await page.waitForTimeout(300);

      const before = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return { selected: s.nodes.filter((n) => n.selected).map((n) => n.id), count: s.nodes.length, selectedNodeId: s.selectedNodeId };
      });
      assert.ok(before.selected.length >= 3, `框选没有选中多个节点：${JSON.stringify(before)}`);
      assert.equal(before.selectedNodeId, null, `多选后 selectedNodeId 应为空：${JSON.stringify(before)}`);

      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      const after = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return { ids: s.nodes.map((n) => n.id), edges: s.edges.length, selectedNodeId: s.selectedNodeId };
      });
      assert.deepEqual(after.ids, ['start'], `批量删除结果异常：${JSON.stringify(after)}`);
      assert.equal(after.edges, 0);
      assert.equal(after.selectedNodeId, null);

      await page.keyboard.press('Control+z');
      await page.waitForTimeout(300);
      const undone = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return { count: s.nodes.length, edges: s.edges.length };
      });
      assert.deepEqual(undone, { count: 4, edges: 3 });
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('清单 Ctrl+单击多选、普通单击回到单选，Delete 批量删除并一次撤销恢复', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const n = (id, label, y) => ({
          id, type: 'base', position: { x: 300, y },
          data: { label, activityType: 'system.log', config: { message: label } },
        });
        const start = {
          id: 'start', type: 'startEnd', position: { x: 300, y: 0 },
          data: { label: '开始', activityType: 'start', config: {} },
        };
        const st = wf.useWorkflowStore.getState();
        st.setNodes([start, n('a', '步骤 A', 120), n('b', '步骤 B', 240), n('c', '步骤 C', 360), n('d', '步骤 D', 480)]);
        st.setEdges([
          { id: 'e1', source: 'start', target: 'a' },
          { id: 'e2', source: 'a', target: 'b' },
          { id: 'e3', source: 'b', target: 'c' },
          { id: 'e4', source: 'c', target: 'd' },
        ]);
        wf.useWorkflowStore.setState({ selectedNodeId: null, history: [], historyIndex: -1, redoStack: [] });
        ui.useUIStore.getState().setEditMode('list');
      });
      await page.waitForSelector('.fl-scroll');
      await page.waitForTimeout(300);

      const step = (id) => page.locator(`[data-step="${id}"] .fl-step`);
      const read = () => page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return {
          ids: s.nodes.map((n) => n.id),
          flags: s.nodes.filter((n) => n.selected).map((n) => n.id).sort(),
          primary: s.selectedNodeId,
          edges: s.edges.map((e) => `${e.source}->${e.target}@${e.sourceHandle || 'default'}`).sort(),
          domSelected: [...document.querySelectorAll('.fl-step.is-selected')]
            .map((el) => el.closest('[data-step]')?.getAttribute('data-step')).sort(),
          banner: (document.querySelector('.fl-selection-bar')?.textContent || '').replace(/\s+/g, ' ').trim(),
        };
      });

      // 无选中状态下，Ctrl+单击第一项：只选中它，并同步主选中。
      await step('a').click({ modifiers: ['Control'] });
      await page.waitForTimeout(120);
      let s = await read();
      assert.deepEqual(s.flags, ['a']);
      assert.equal(s.primary, 'a');
      assert.deepEqual(s.domSelected, ['a']);
      assert.equal(s.banner, '', '只有一步选中时不应显示多选提示');

      // Ctrl+单击第二项：多选，主选中清空，页面显示多选提示。
      await step('c').click({ modifiers: ['Control'] });
      await page.waitForTimeout(120);
      s = await read();
      assert.deepEqual(s.flags, ['a', 'c']);
      assert.equal(s.primary, null);
      assert.deepEqual(s.domSelected, ['a', 'c']);
      assert.ok(s.banner.includes('已选中 2 个步骤'), `多选提示缺失：${s.banner}`);
      const listShot = path.join(process.env.TEMP || '.', 'check-editor-list-multi.png');
      await page.screenshot({ path: listShot });
      console.log(`    screenshot=${listShot}`);

      // 再 Ctrl+单击已选中的 C：取消它，只剩 A 并恢复主选中。
      await step('c').click({ modifiers: ['Control'] });
      await page.waitForTimeout(120);
      s = await read();
      assert.deepEqual(s.flags, ['a']);
      assert.equal(s.primary, 'a');
      assert.deepEqual(s.domSelected, ['a']);
      assert.equal(s.banner, '');

      // 普通单击 B：回到单选，多选全部收起。
      await step('b').click();
      await page.waitForTimeout(120);
      s = await read();
      assert.deepEqual(s.flags, ['b']);
      assert.equal(s.primary, 'b');
      assert.deepEqual(s.domSelected, ['b']);

      // 单选 B 后 Ctrl+单击 A：变成 A+B 多选；再 Ctrl+单击 B 取消 B，只剩 A。
      await step('a').click({ modifiers: ['Control'] });
      await page.waitForTimeout(120);
      s = await read();
      assert.deepEqual(s.flags, ['a', 'b']);
      assert.equal(s.primary, null);
      assert.deepEqual(s.domSelected, ['a', 'b']);
      await step('b').click({ modifiers: ['Control'] });
      await page.waitForTimeout(120);
      s = await read();
      assert.deepEqual(s.flags, ['a']);
      assert.equal(s.primary, 'a');

      // 重新多选 A+C 后按 Delete：批量删除 A、C，剩余的 start→B→D 自动接好。
      await step('c').click({ modifiers: ['Control'] });
      await page.waitForTimeout(120);
      s = await read();
      assert.deepEqual(s.flags, ['a', 'c']);
      assert.equal(s.primary, null);
      assert.ok(s.banner.includes('已选中 2 个步骤'));

      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      s = await read();
      assert.deepEqual(s.ids, ['start', 'b', 'd']);
      assert.deepEqual(s.edges, ['b->d@default', 'start->b@default']);
      assert.deepEqual(s.flags, []);
      assert.equal(s.primary, null);
      assert.deepEqual(s.domSelected, []);
      assert.equal(s.banner, '');

      // 一次 Ctrl+Z 应把整批删除恢复，并恢复删除前的多选状态。
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(300);
      s = await read();
      assert.deepEqual(s.ids, ['start', 'a', 'b', 'c', 'd']);
      assert.deepEqual(s.edges, ['a->b@default', 'b->c@default', 'c->d@default', 'start->a@default']);
      assert.deepEqual(s.flags, ['a', 'c']);
      assert.equal(s.primary, null);
      assert.deepEqual(s.domSelected, ['a', 'c']);
      assert.ok(s.banner.includes('已选中 2 个步骤'));
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('清单批量删除包含块时先确认，确认后连同块内步骤一起删并可撤销', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const n = (id, label, activityType = 'system.log', config = { message: label }) => ({
          id, type: 'base', position: { x: 300, y: 100 },
          data: { label, activityType, config },
        });
        const start = {
          id: 'start', type: 'startEnd', position: { x: 300, y: 0 },
          data: { label: '开始', activityType: 'start', config: {} },
        };
        const st = wf.useWorkflowStore.getState();
        st.setNodes([
          start,
          n('cond', '条件判断', 'flow.condition', {}),
          n('t', '满足分支', 'system.log'),
          n('f', '不满足分支', 'system.log'),
          n('b', '后续步骤', 'system.log'),
        ]);
        st.setEdges([
          { id: 'e1', source: 'start', target: 'cond' },
          { id: 'e2', source: 'cond', target: 't', sourceHandle: 'true' },
          { id: 'e3', source: 'cond', target: 'f', sourceHandle: 'false' },
          { id: 'e4', source: 'cond', target: 'b', sourceHandle: 'done' },
        ]);
        wf.useWorkflowStore.setState({ selectedNodeId: null, history: [], historyIndex: -1, redoStack: [] });
        ui.useUIStore.getState().setEditMode('list');
      });
      await page.waitForSelector('.fl-scroll');
      await page.waitForTimeout(300);

      await page.locator('[data-step="cond"] > .fl-step').click({ modifiers: ['Control'] });
      await page.locator('[data-step="b"] > .fl-step').click({ modifiers: ['Control'] });
      await page.waitForTimeout(150);
      const before = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return {
          flags: s.nodes.filter((n) => n.selected).map((n) => n.id).sort(),
          banner: (document.querySelector('.fl-selection-bar')?.textContent || '').replace(/\s+/g, ' ').trim(),
        };
      });
      assert.deepEqual(before.flags, ['b', 'cond']);
      assert.ok(before.banner.includes('已选中 2 个步骤'), `多选提示缺失：${before.banner}`);

      await page.keyboard.press('Delete');
      await page.waitForSelector('.ant-modal-confirm');
      const confirmText = (await page.locator('.ant-modal-confirm').textContent()) || '';
      assert.ok(confirmText.includes('删除选中的步骤？'), `未出现批量删除确认：${confirmText}`);
      assert.ok(confirmText.includes('共 4 个步骤'), `确认信息未说明块内子步骤数量：${confirmText}`);
      await page.locator('.ant-modal-confirm-btns .ant-btn-dangerous').click();
      await page.waitForTimeout(350);

      const after = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return { ids: s.nodes.map((n) => n.id), edges: s.edges.length, primary: s.selectedNodeId };
      });
      assert.deepEqual(after, { ids: ['start'], edges: 0, primary: null });

      await page.keyboard.press('Control+z');
      await page.waitForTimeout(300);
      const undone = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return {
          ids: s.nodes.map((n) => n.id),
          edges: s.edges.length,
          flags: s.nodes.filter((n) => n.selected).map((n) => n.id).sort(),
        };
      });
      assert.deepEqual(undone, { ids: ['start', 'cond', 't', 'f', 'b'], edges: 4, flags: ['b', 'cond'] });
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('自定义开始节点（startEnd/base）与标准开始：Delete、菜单、禁用和 store 均保护且不写历史', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const startNode = (id, type, label, x, y) => ({
          id, type, position: { x, y },
          data: { label, activityType: 'start', config: {} },
        });
        const n = (id, x, y) => ({
          id, type: 'base', position: { x, y },
          data: { label: id, activityType: 'system.log', config: { message: id } },
        });
        const st = wf.useWorkflowStore.getState();
        st.setNodes([
          startNode('start', 'startEnd', '开始', 300, 0),
          startNode('entry-se', 'startEnd', '导入的开始（胶囊）', 300, 110),
          startNode('entry-base', 'base', '导入的开始（卡片）', 580, 110),
          n('a', 180, 260),
          n('b', 450, 260),
        ]);
        st.setEdges([{ id: 'e1', source: 'start', target: 'a' }, { id: 'e2', source: 'a', target: 'b' }]);
        wf.useWorkflowStore.setState({ selectedNodeId: null, history: [], historyIndex: -1, redoStack: [] });
        ui.useUIStore.getState().setEditMode('canvas');
        ui.useUIStore.getState().requestCanvas('fit');
      });
      await page.waitForTimeout(650);

      const read = () => page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return {
          ids: s.nodes.map((n) => n.id),
          selectedNodeId: s.selectedNodeId,
          historyLen: s.history.length,
          historyIndex: s.historyIndex,
          entryBaseDisabled: !!s.nodes.find((n) => n.id === 'entry-base')?.data?.disabled,
          entrySeDisabled: !!s.nodes.find((n) => n.id === 'entry-se')?.data?.disabled,
        };
      });

      // 点击查看开始节点不应受影响，并且 Delete / Backspace 不能删掉任何开始节点。
      await page.locator('.react-flow__node[data-id="entry-se"]').click();
      await page.waitForTimeout(120);
      let s = await read();
      assert.equal(s.selectedNodeId, 'entry-se', '点击自定义胶囊开始节点应能正常选中查看');
      await page.keyboard.press('Delete');
      await page.waitForTimeout(150);
      s = await read();
      assert.ok(s.ids.includes('entry-se'), `Delete 不得删除自定义开始节点：${JSON.stringify(s.ids)}`);
      assert.equal(s.historyLen, 0, '保护 Delete 不得写历史');

      await page.locator('.react-flow__node[data-id="entry-base"] .node-card').click();
      await page.waitForTimeout(120);
      s = await read();
      assert.equal(s.selectedNodeId, 'entry-base', '点击自定义卡片开始节点应能正常选中查看');
      await page.keyboard.press('Backspace');
      await page.waitForTimeout(150);
      s = await read();
      assert.ok(s.ids.includes('entry-base'), `Backspace 不得删除自定义 base 开始节点：${JSON.stringify(s.ids)}`);
      assert.equal(s.historyLen, 0, '保护 Backspace 不得写历史');

      await page.locator('.react-flow__node[data-id="start"]').click();
      await page.waitForTimeout(120);
      await page.keyboard.press('Delete');
      await page.waitForTimeout(150);
      s = await read();
      assert.ok(s.ids.includes('start'), '标准开始节点仍不得删除');
      assert.equal(s.historyLen, 0, '标准开始节点 Delete 不得写历史');

      // BaseNode 右键菜单：开始节点的复制 / 副本 / 禁用 / 删除必须禁用，查看属性仍可用。
      const nodeMenu = await openNodeMenu(page, 'entry-base');
      for (const label of ['复制节点', '创建副本', '禁用节点（运行跳过）', '删除节点']) {
        const item = nodeMenu.locator('.ant-dropdown-menu-item').filter({ hasText: label });
        await item.waitFor();
        assert.equal(await menuItemDisabled(item), true, `自定义开始节点右键菜单「${label}」应禁用`);
      }
      const propsItem = nodeMenu.locator('.ant-dropdown-menu-item').filter({ hasText: '查看属性' });
      assert.equal(await menuItemDisabled(propsItem), false, '开始节点右键「查看属性」应仍可用');
      await activateMenuItem(propsItem);
      await page.waitForTimeout(200);
      s = await read();
      assert.equal(s.selectedNodeId, 'entry-base', '右键查看属性仍应能选中开始节点');
      assert.equal(s.historyLen, 0);

      // EditorHead 编辑菜单对选中的自定义开始节点：禁用 / 删除禁用。
      const editorMenu = await openEditorMenu(page);
      const headDisable = editorMenu.locator('.ant-dropdown-menu-item').filter({ hasText: '禁用（运行时跳过）' });
      const headRemove = editorMenu.locator('.ant-dropdown-menu-item').filter({ hasText: '删除' });
      await headDisable.waitFor();
      assert.equal(await menuItemDisabled(headDisable), true, '编辑菜单的禁用对自定义开始节点应禁用');
      assert.equal(await menuItemDisabled(headRemove), true, '编辑菜单的删除对自定义开始节点应禁用');
      await closeMenu(page);

      // 混选（多个开始节点 + 普通节点）按 Delete：只删普通节点，一次历史可撤销。
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const st = wf.useWorkflowStore.getState();
        wf.useWorkflowStore.setState({
          selectedNodeId: null,
          nodes: st.nodes.map((n) => ({
            ...n,
            selected: ['entry-base', 'entry-se', 'a', 'b'].includes(n.id),
          })),
        });
      });
      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      s = await read();
      assert.deepEqual(s.ids, ['start', 'entry-se', 'entry-base'], `混选删除只能删普通节点：${JSON.stringify(s.ids)}`);
      assert.equal(s.historyLen, 1, '混选删除只应记一次历史');

      await page.keyboard.press('Control+z');
      await page.waitForTimeout(250);
      s = await read();
      assert.deepEqual(s.ids, ['start', 'entry-se', 'entry-base', 'a', 'b'], '撤销应恢复被删普通节点');
      assert.equal(s.historyLen, 1);

      // store 直接调用：受保护 / 不存在的节点都不删除、不禁用、不写历史。
      const storeResult = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const st = wf.useWorkflowStore.getState();
        const before = { historyLen: st.history.length, historyIndex: st.historyIndex };
        st.removeNode('entry-base');
        st.removeNode('entry-se');
        st.removeNode('start');
        st.removeNode('missing-node');
        const removedMixed = st.removeNodes(['entry-base', 'missing-node']);
        const removedNone = st.removeNodes(['missing-node']);
        const removedSteps = st.removeSteps(['entry-base', 'missing-node']);
        const removedStep = st.removeStep('entry-base');
        st.setNodeDisabled('entry-base', true);
        st.toggleNodeDisabled('entry-se');
        st.setNodeDisabled('missing-node', true);
        st.toggleNodeDisabled('missing-node');
        const after = wf.useWorkflowStore.getState();
        return {
          before,
          removedMixed,
          removedNone,
          removedSteps,
          removedStep,
          ids: after.nodes.map((n) => n.id),
          historyLen: after.history.length,
          historyIndex: after.historyIndex,
          entryBaseDisabled: !!after.nodes.find((n) => n.id === 'entry-base')?.data?.disabled,
          entrySeDisabled: !!after.nodes.find((n) => n.id === 'entry-se')?.data?.disabled,
        };
      });
      assert.equal(storeResult.removedMixed, 0, '只有受保护/不存在节点时 removeNodes 应返回 0');
      assert.equal(storeResult.removedNone, 0);
      assert.equal(storeResult.removedSteps, 0);
      assert.equal(storeResult.removedStep, 0);
      assert.deepEqual(storeResult.ids, ['start', 'entry-se', 'entry-base', 'a', 'b']);
      assert.equal(storeResult.entryBaseDisabled, false, '开始节点不得被禁用');
      assert.equal(storeResult.entrySeDisabled, false, '开始节点不得被切换禁用');
      assert.equal(storeResult.historyLen, storeResult.before.historyLen, '受保护/不存在操作不得写历史');
      assert.equal(storeResult.historyIndex, storeResult.before.historyIndex);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('旧 id=start 兜底保护：activityType 非 start 也不可删除/禁用，列表删除仅删普通节点', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const n = (id, x, y) => ({
          id, type: 'base', position: { x, y },
          data: { label: id, activityType: 'system.log', config: { message: id } },
        });
        const st = wf.useWorkflowStore.getState();
        st.setNodes([n('start', 300, 0), n('a', 300, 160), n('b', 300, 320)]);
        st.setEdges([{ id: 'e1', source: 'start', target: 'a' }, { id: 'e2', source: 'a', target: 'b' }]);
        wf.useWorkflowStore.setState({ selectedNodeId: null, history: [], historyIndex: -1, redoStack: [] });
        ui.useUIStore.getState().setEditMode('canvas');
        ui.useUIStore.getState().requestCanvas('fit');
      });
      await page.waitForTimeout(650);

      const read = () => page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return {
          ids: s.nodes.map((n) => n.id),
          selectedNodeId: s.selectedNodeId,
          historyLen: s.history.length,
          historyIndex: s.historyIndex,
          startDisabled: !!s.nodes.find((n) => n.id === 'start')?.data?.disabled,
        };
      });

      await page.locator('.react-flow__node[data-id="start"] .node-card').click();
      await page.waitForTimeout(120);
      let s = await read();
      assert.equal(s.selectedNodeId, 'start');
      await page.keyboard.press('Delete');
      await page.waitForTimeout(150);
      s = await read();
      assert.ok(s.ids.includes('start'), '旧 id=start 节点 Delete 不得删除');
      assert.equal(s.historyLen, 0);

      const nodeMenu = await openNodeMenu(page, 'start');
      for (const label of ['复制节点', '创建副本', '禁用节点（运行跳过）', '删除节点']) {
        const item = nodeMenu.locator('.ant-dropdown-menu-item').filter({ hasText: label });
        assert.equal(await menuItemDisabled(item), true, `旧 id=start 右键「${label}」应禁用`);
      }
      await closeMenu(page);

      const editorMenu = await openEditorMenu(page);
      assert.equal(await menuItemDisabled(
        editorMenu.locator('.ant-dropdown-menu-item').filter({ hasText: '禁用（运行时跳过）' }),
      ), true, '旧 id=start 编辑菜单禁用应禁用');
      assert.equal(await menuItemDisabled(
        editorMenu.locator('.ant-dropdown-menu-item').filter({ hasText: '删除' }),
      ), true, '旧 id=start 编辑菜单删除应禁用');
      await closeMenu(page);

      const storeResult = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const st = wf.useWorkflowStore.getState();
        const before = { historyLen: st.history.length, historyIndex: st.historyIndex };
        st.removeNode('start');
        st.removeNode('missing-node');
        const removedOnly = st.removeNodes(['start']);
        const removedMixedNone = st.removeNodes(['start', 'missing-node']);
        const removedStep = st.removeStep('start');
        const removedSteps = st.removeSteps(['start']);
        st.setNodeDisabled('start', true);
        st.toggleNodeDisabled('start');
        const afterProtected = wf.useWorkflowStore.getState();
        const protectedState = {
          ids: afterProtected.nodes.map((n) => n.id),
          disabled: !!afterProtected.nodes.find((n) => n.id === 'start')?.data?.disabled,
          historyLen: afterProtected.history.length,
          historyIndex: afterProtected.historyIndex,
        };
        const removedWithNormal = afterProtected.removeSteps(['start', 'a']);
        const afterRemove = wf.useWorkflowStore.getState();
        return {
          before,
          removedOnly,
          removedMixedNone,
          removedStep,
          removedSteps,
          protectedState,
          removedWithNormal,
          idsAfterRemove: afterRemove.nodes.map((n) => n.id),
          historyLenAfterRemove: afterRemove.history.length,
        };
      });
      assert.equal(storeResult.removedOnly, 0);
      assert.equal(storeResult.removedMixedNone, 0);
      assert.equal(storeResult.removedStep, 0, 'removeStep 对旧 id=start 应拒绝');
      assert.equal(storeResult.removedSteps, 0);
      assert.deepEqual(storeResult.protectedState, {
        ids: ['start', 'a', 'b'],
        disabled: false,
        historyLen: storeResult.before.historyLen,
        historyIndex: storeResult.before.historyIndex,
      });
      assert.equal(storeResult.removedWithNormal, 1, '列表删除混入旧 id=start 时只删普通节点');
      assert.deepEqual(storeResult.idsAfterRemove, ['start', 'b']);
      assert.equal(storeResult.historyLenAfterRemove, 1, '只删除普通节点时只记一次历史');

      await page.keyboard.press('Control+z');
      await page.waitForTimeout(250);
      s = await read();
      assert.deepEqual(s.ids, ['start', 'a', 'b'], '撤销应恢复被删普通节点且保留旧 id=start');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('普通节点右键菜单仍有效：禁用/删除正常，删除只记一次可撤销', async () => {
    const { page, errors } = await openApp();
    try {
      await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const st = wf.useWorkflowStore.getState();
        st.setNodes([
          { id: 'start', type: 'startEnd', position: { x: 300, y: 0 }, data: { label: '开始', activityType: 'start', config: {} } },
          { id: 'normal', type: 'base', position: { x: 300, y: 170 }, data: { label: '普通节点', activityType: 'system.log', config: { message: 'normal' } } },
        ]);
        st.setEdges([{ id: 'e1', source: 'start', target: 'normal' }]);
        wf.useWorkflowStore.setState({ selectedNodeId: null, history: [], historyIndex: -1, redoStack: [] });
        ui.useUIStore.getState().setEditMode('canvas');
        ui.useUIStore.getState().requestCanvas('fit');
      });
      await page.waitForTimeout(650);

      const read = () => page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const s = wf.useWorkflowStore.getState();
        return {
          ids: s.nodes.map((n) => n.id),
          disabled: !!s.nodes.find((n) => n.id === 'normal')?.data?.disabled,
          historyLen: s.history.length,
          historyIndex: s.historyIndex,
          selectedNodeId: s.selectedNodeId,
        };
      });

      let menu = await openNodeMenu(page, 'normal');
      const disableItem = menu.locator('.ant-dropdown-menu-item').filter({ hasText: '禁用节点（运行跳过）' });
      const removeItem = menu.locator('.ant-dropdown-menu-item').filter({ hasText: '删除节点' });
      assert.equal(await menuItemDisabled(disableItem), false, '普通节点右键禁用应可用');
      assert.equal(await menuItemDisabled(removeItem), false, '普通节点右键删除应可用');
      await activateMenuItem(disableItem);
      await page.waitForTimeout(200);
      let s = await read();
      assert.equal(s.disabled, true, '普通节点右键禁用应生效');
      assert.equal(s.historyLen, 1, '禁用只记一次历史');

      await page.keyboard.press('Control+z');
      await page.waitForTimeout(250);
      s = await read();
      assert.equal(s.disabled, false, '撤销禁用应恢复');
      assert.equal(s.historyLen, 1);
      assert.equal(s.historyIndex, -1);

      menu = await openNodeMenu(page, 'normal');
      await activateMenuItem(menu.locator('.ant-dropdown-menu-item').filter({ hasText: '删除节点' }));
      await page.waitForTimeout(200);
      s = await read();
      assert.deepEqual(s.ids, ['start'], '普通节点右键删除应生效');
      assert.equal(s.historyLen, 1, 'BaseNode 删除只应记一次历史（removeNode 自带历史）');

      await page.keyboard.press('Control+z');
      await page.waitForTimeout(250);
      s = await read();
      assert.deepEqual(s.ids, ['start', 'normal'], '一次撤销应恢复普通节点');
      assert.equal(s.historyLen, 1);

      // EditorHead 编辑菜单对普通节点仍可删除。
      await page.locator('.react-flow__node[data-id="normal"] .node-card').click();
      await page.waitForTimeout(150);
      const editorMenu = await openEditorMenu(page);
      const headRemove = editorMenu.locator('.ant-dropdown-menu-item').filter({ hasText: '删除' });
      assert.equal(await menuItemDisabled(headRemove), false, '普通节点编辑菜单删除应可用');
      await headRemove.click();
      await page.waitForTimeout(200);
      s = await read();
      assert.deepEqual(s.ids, ['start'], '普通节点编辑菜单删除应生效');
      assert.equal(s.historyLen, 1);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  await test('流程完成但有失败步骤：继续执行后续步骤，编辑器显示部分失败与失败步骤摘要', async () => {
    const { page, errors } = await openApp();
    try {
      const result = await page.evaluate(async () => {
        const wf = await import('/src/store/workflow-store.ts');
        const ui = await import('/src/store/ui-store.ts');
        const router = await import('/src/engines/executors/activity-router.ts');
        const runner = await import('/src/components/Runner/run-flow.ts');
        router.registerExecutor('test.partialFail', async () => ({ success: false, error: '复制源文件失败' }));
        router.registerExecutor('test.afterOk', async () => ({ success: true }));
        const node = (id, type, label) => ({
          id, type: 'base', position: { x: 200, y: 100 },
          data: { label, activityType: type, config: {} },
        });
        const start = {
          id: 'start', type: 'startEnd', position: { x: 200, y: 0 },
          data: { label: '开始', activityType: 'start', config: {} },
        };
        const st = wf.useWorkflowStore.getState();
        st.setNodes([start, node('bad', 'test.partialFail', '复制文件'), node('good', 'test.afterOk', '写日志')]);
        st.setEdges([
          { id: 'e1', source: 'start', target: 'bad' },
          { id: 'e2', source: 'bad', target: 'good' },
        ]);
        wf.useWorkflowStore.setState({ selectedNodeId: null, history: [], historyIndex: -1, redoStack: [] });
        ui.useUIStore.setState({ runStatus: 'idle', runSummary: null, runResults: [], logs: [] });
        await runner.runFlow({});
        const s = ui.useUIStore.getState();
        return {
          runStatus: s.runStatus,
          summary: s.runSummary,
          results: s.runResults.map((r) => ({ id: r.nodeId, status: r.status })),
          logs: s.logs.map((l) => l.message),
          runDone: document.querySelector('.app-bottom__head')?.innerText || '',
          statusPill: document.querySelector('.rpa-status-pill')?.innerText || '',
        };
      });
      assert.equal(result.runStatus, 'partial', `流程状态应为 partial：${JSON.stringify(result)}`);
      assert.equal(result.summary?.outcome, 'partial');
      assert.equal(result.summary?.failedSteps?.length, 1);
      const failed = result.summary.failedSteps[0];
      assert.equal(failed.nodeId, 'bad');
      assert.equal(failed.label, '复制文件');
      assert.equal(failed.error, '复制源文件失败');
      assert.equal(failed.count, 1);
      const statusById = Object.fromEntries(result.results.map((r) => [r.id, r.status]));
      assert.equal(statusById.bad, 'error');
      assert.equal(statusById.good, 'ok', '默认失败后继续：后续步骤仍应执行');
      assert.ok(result.logs.some((m) => m.includes('流程运行完成，但有 1 个步骤失败') && m.includes('复制文件')),
        `聚合日志缺少失败步骤摘要：${JSON.stringify(result.logs)}`);
      assert.ok(result.runDone.includes('完成但有 1 步失败'), `运行完成提示缺失：${result.runDone}`);
      assert.ok(result.statusPill.includes('完成但有失败'), `状态栏未显示部分失败：${result.statusPill}`);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  await server.close();
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
process.exitCode = failed ? 1 : 0;
