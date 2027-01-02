/**
 * 清单模式结构模型 + 引擎新语义的针对性检查。
 * 运行：node scripts/run-flowtree-check.mjs
 */
import { WorkflowEngine } from '../src/engines/execution-engine';
import { registerExecutor } from '../src/engines/executors/activity-router';
import { validateFlow } from '../src/utils/flow-validator';
import {
  anchorBefore, buildFlowTree, canonicalizeEdges, findBlock, insertStep, moveStep, removeStep, pasteStep, duplicateStep,
  removeSteps, freeSpotNear, subtreeIdsOf, type StepTarget,
} from '../src/utils/flow-tree';
import { layoutFlow } from '../src/utils/flow-layout';
import type { Node, Edge } from '@xyflow/react';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ ${name} ${detail}`); }
}
const node = (id: string, activityType: string, config: Record<string, any> = {}, disabled = false): Node =>
  ({ id, type: 'base', position: { x: 400, y: 0 }, data: { label: id, activityType, config, ...(disabled ? { disabled: true } : {}) } } as Node);
const edge = (source: string, target: string, sourceHandle?: string): Edge =>
  ({ id: `${source}->${target}:${sourceHandle || ''}`, source, target, sourceHandle } as Edge);
const ROOT: StepTarget = { parentId: null, handle: null, index: -1 };
/** "a->b" / "a->b@loop" 这样的简写，方便断言连线 */
const wires = (edges: Edge[]) =>
  edges.map(e => `${e.source}->${e.target}@${e.sourceHandle || 'default'}`).sort().join(' | ');
const ids = (block: any): string[] => block.steps.map((s: any) => s.id).join(',');
const has = (edges: Edge[], s: string, t: string, h = 'default') =>
  edges.some(e => e.source === s && e.target === t && (e.sourceHandle || 'default') === h);

async function runOrder(nodes: Node[], edges: Edge[], opts: any = {}) {
  const engine = new WorkflowEngine();
  engine.load(nodes, edges, [], []);
  const order: string[] = [];
  let error: any = null;
  let summary: any = null;
  try {
    summary = await engine.run({ onNodeStart: (id) => order.push(id), ...opts });
  } catch (e: any) { error = e; }
  return { order, error, logs: [] as string[], summary };
}

async function main() {
  // ───────────────────────── 建树 ─────────────────────────
  console.log('\n[1] 建树');
  {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('b', 'noop.b')];
    const tree = buildFlowTree(nodes, [edge('start', 'a'), edge('a', 'b')]);
    check('主流程按连线顺序排出来', ids(tree.root) === 'a,b', ids(tree.root));
    check('序号从 1 起', tree.order.get('a') === 1 && tree.order.get('b') === 2);
    check('开始节点不在步骤里', !tree.order.has('start') && tree.startId === 'start');
  }
  {
    const nodes = [node('start', 'start'), node('loop', 'flow.for'), node('x', 'noop.x'), node('y', 'noop.y'), node('z', 'noop.z')];
    const edges = [edge('start', 'loop'), edge('loop', 'x', 'loop'), edge('x', 'y'), edge('loop', 'z', 'done')];
    const tree = buildFlowTree(nodes, edges);
    const loop = tree.root.steps[0];
    check('循环体进到内嵌块', loop.id === 'loop' && loop.blocks.length === 1 && loop.blocks[0].label === '循环体' && ids(loop.blocks[0]) === 'x,y');
    check('循环完成后回到主流程', tree.root.steps[1]?.id === 'z');
    check('块能用 (容器, 出口) 定位', findBlock(tree, { parentId: 'loop', handle: 'loop' }) === loop.blocks[0]);
    check('子树 = 容器 + 块里的全部步骤', [...subtreeIdsOf(tree, 'loop')].sort().join() === 'loop,x,y');
    check('叶子步骤的子树只有自己', [...subtreeIdsOf(tree, 'z')].join() === 'z');
  }
  {
    const nodes = [node('start', 'start'), node('c', 'flow.condition'), node('t', 'noop.t'), node('f', 'noop.f'), node('n', 'noop.n')];
    const edges = [edge('start', 'c'), edge('c', 't', 'true'), edge('c', 'f', 'false'), edge('c', 'n', 'done')];
    const tree = buildFlowTree(nodes, edges);
    const c = tree.root.steps[0];
    check('条件判断有两个块', c.blocks.map(b => `${b.handle}:${b.label}:${ids(b)}`).join(' ') === 'true:满足:t false:不满足:f');
    check('「继续」出口接到块后面', tree.root.steps[1]?.id === 'n' && !c.jumpTo);
  }
  {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('lost1', 'noop.l1'), node('lost2', 'noop.l2')];
    const edges = [edge('start', 'a'), edge('lost1', 'lost2')];
    const tree = buildFlowTree(nodes, edges);
    check('没接进流程的节点按链归到「未接入」', tree.orphans.length === 1 && ids(tree.orphans[0]) === 'lost1,lost2', JSON.stringify(tree.orphans.map(b => [b.key, ids(b)])) + ' root=' + ids(tree.root));
    const noStart = buildFlowTree([node('a', 'noop.a')], []);
    check('没有开始节点时全部算未接入', noStart.orphans.length === 1 && noStart.startId === null);
  }

  // ───────────────── 画布形状 → 清单形状 ─────────────────
  console.log('\n[2] 画布上的菱形条件');
  {
    const nodes = [node('start', 'start'), node('c', 'flow.condition', { condition: '{{x}} > 0' }), node('t', 'noop.t'), node('f', 'noop.f'), node('j', 'noop.j')];
    const diamond = [edge('start', 'c'), edge('c', 't', 'true'), edge('c', 'f', 'false'), edge('t', 'j'), edge('f', 'j')];
    const { edges, changed } = canonicalizeEdges(nodes, diamond);
    check('认出菱形并捋顺', changed && has(edges, 'c', 'j', 'done') && !has(edges, 't', 'j') && !has(edges, 'f', 'j'), wires(edges));
    const tree = buildFlowTree(nodes, diamond);
    const c = tree.root.steps[0];
    check('清单里显示成：两支 + 块后面的汇合点', ids(c.blocks[0]) === 't' && ids(c.blocks[1]) === 'f' && tree.root.steps[1]?.id === 'j');
    // 执行顺序不变（条件走变量：直接给引擎塞变量）
    for (const [label, x] of [['真', 1], ['假', -1]] as const) {
      const e1 = new WorkflowEngine(); e1.load(nodes, diamond, [{ name: 'x', type: 'number', defaultValue: x }], []);
      const o1: string[] = []; try { await e1.run({ onNodeStart: id => o1.push(id) }); } catch { /* ignore */ }
      const e2 = new WorkflowEngine(); e2.load(nodes, edges, [{ name: 'x', type: 'number', defaultValue: x }], []);
      const o2: string[] = []; try { await e2.run({ onNodeStart: id => o2.push(id) }); } catch { /* ignore */ }
      check(`分支为${label}：捋顺前后执行顺序一样`, o1.join() === o2.join() && o2.includes('j'), `${o1.join()} vs ${o2.join()}`);
    }
  }
  {
    const nodes = [node('start', 'start'), node('c', 'flow.condition'), node('t', 'noop.t'), node('j', 'noop.j')];
    const oneSide = [edge('start', 'c'), edge('c', 't', 'true'), edge('t', 'j')];
    const { edges, changed } = canonicalizeEdges(nodes, oneSide);
    check('只有一支有内容时不改（空分支原本是到此为止）', !changed && edges === oneSide);
  }
  {
    // 异常处理：最后执行连着汇合点 → 不改
    const nodes = [node('start', 'start'), node('ty', 'flow.try'), node('a', 'noop.a'), node('b', 'noop.b'), node('fi', 'noop.fi'), node('j', 'noop.j')];
    const es = [edge('start', 'ty'), edge('ty', 'a', 'try'), edge('ty', 'b', 'catch'), edge('ty', 'fi', 'finally'), edge('a', 'j'), edge('b', 'j'), edge('fi', 'j')];
    check('「最后执行」不空时不动它', !canonicalizeEdges(nodes, es).changed);
    const es2 = [edge('start', 'ty'), edge('ty', 'a', 'try'), edge('ty', 'b', 'catch'), edge('a', 'j'), edge('b', 'j')];
    const r2 = canonicalizeEdges(nodes, es2);
    check('异常处理两支汇合也会捋顺', r2.changed && has(r2.edges, 'ty', 'j', 'done') && !has(r2.edges, 'a', 'j'), wires(r2.edges));
  }
  {
    // 只往「正常流程」里放了一步（清单里最常见的样子）：不是汇合，不能动
    const nodes = [node('start', 'start'), node('ty', 'flow.try'), node('js', 'noop.js')];
    const es = [edge('start', 'ty'), edge('ty', 'js', 'try')];
    const r = canonicalizeEdges(nodes, es);
    check('只有「正常流程」有内容的异常处理不被当成汇合', !r.changed, wires(r.edges));
    const tree = buildFlowTree(nodes, es);
    check('这一步显示在「正常流程」块里', ids(tree.root) === 'ty' && tree.root.steps[0].blocks.map(b => `${b.handle}:${ids(b)}`).join(' ') === 'try:js catch: finally:');
    check('拖进空块：连线接到容器的「正常流程」出口', insertStep([node('start', 'start'), node('ty', 'flow.try')], [edge('start', 'ty')], node('js', 'noop.js'), { parentId: 'ty', handle: 'try', index: -1 }).edges.some(e => e.source === 'ty' && e.target === 'js' && e.sourceHandle === 'try'));
  }
  {
    // 嵌套菱形：由内向外
    const nodes = [node('start', 'start'), node('c1', 'flow.condition'), node('c2', 'flow.condition'), node('a', 'noop.a'), node('b', 'noop.b'), node('j2', 'noop.j2'), node('x', 'noop.x'), node('j1', 'noop.j1')];
    const es = [edge('start', 'c1'), edge('c1', 'c2', 'true'), edge('c2', 'a', 'true'), edge('c2', 'b', 'false'), edge('a', 'j2'), edge('b', 'j2'), edge('c1', 'x', 'false'), edge('x', 'j1'), edge('j2', 'j1')];
    const r = canonicalizeEdges(nodes, es);
    check('嵌套的菱形内外都捋顺', has(r.edges, 'c2', 'j2', 'done') && has(r.edges, 'c1', 'j1', 'done') && !has(r.edges, 'j2', 'j1') && !has(r.edges, 'x', 'j1'), wires(r.edges));
    const tree = buildFlowTree(nodes, es);
    const c1 = tree.root.steps[0];
    check('嵌套清单：外层的「不满足」里是 x，汇合点排在块后', ids(c1.blocks[1]) === 'x' && tree.root.steps[1]?.id === 'j1');
    check('嵌套清单：里层条件在外层的「满足」支里', c1.blocks[0].steps[0]?.id === 'c2' && ids(c1.blocks[0].steps[0].blocks[0]) === 'a');
  }

  // ───────────────────────── 插入 ─────────────────────────
  console.log('\n[3] 插入');
  const linear = () => {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('b', 'noop.b'), node('c', 'noop.c')];
    const edges = [edge('start', 'a'), edge('a', 'b'), edge('b', 'c')];
    return { nodes, edges };
  };
  {
    const { nodes, edges } = linear();
    const r = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: null, handle: null, index: 1 });
    check('插到两步之间：上下游自动接好', r.ok && wires(r.edges) === 'a->n@default | b->c@default | n->b@default | start->a@default', wires(r.edges));
  }
  {
    const { nodes, edges } = linear();
    const r = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: null, handle: null, index: 0 });
    check('插到最前面：接在开始节点后面', r.ok && has(r.edges, 'start', 'n') && has(r.edges, 'n', 'a') && !has(r.edges, 'start', 'a'), wires(r.edges));
  }
  {
    const { nodes, edges } = linear();
    const r = insertStep(nodes, edges, node('n', 'noop.n'), ROOT);
    check('追加到末尾', r.ok && has(r.edges, 'c', 'n') && r.nodes.length === 5, wires(r.edges));
  }
  {
    const { nodes, edges } = linear();
    check('空流程第一步', insertStep([node('start', 'start')], [], node('n', 'noop.n'), ROOT).ok);
  }
  {
    const nodes = [node('start', 'start'), node('loop', 'flow.for'), node('x', 'noop.x'), node('y', 'noop.y'), node('z', 'noop.z')];
    const edges = [edge('start', 'loop'), edge('loop', 'x', 'loop'), edge('x', 'y'), edge('loop', 'z', 'done')];
    const first = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: 'loop', handle: 'loop', index: 0 });
    check('插到循环体最前面：容器的「循环体」出口指向它', first.ok && has(first.edges, 'loop', 'n', 'loop') && has(first.edges, 'n', 'x') && !has(first.edges, 'loop', 'x', 'loop'), wires(first.edges));
    const last = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: 'loop', handle: 'loop', index: -1 });
    check('插到循环体末尾：接在体里最后一步后面，不影响「循环完成」', last.ok && has(last.edges, 'y', 'n') && has(last.edges, 'loop', 'z', 'done') && !has(last.edges, 'n', 'z'), wires(last.edges));
    const after = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: null, handle: null, index: 1 });
    check('插到循环后面：接到「循环完成」和下一步之间', after.ok && has(after.edges, 'loop', 'n', 'done') && has(after.edges, 'n', 'z') && !has(after.edges, 'loop', 'z', 'done'), wires(after.edges));
    const emptyLoop = [node('start', 'start'), node('loop', 'flow.for')];
    const es = [edge('start', 'loop')];
    const tree0 = buildFlowTree(emptyLoop, es);
    check('空的循环体在清单里是个空块', tree0.root.steps[0]?.blocks[0]?.steps.length === 0);
    const intoEmpty = insertStep(emptyLoop, es, node('n', 'noop.n'), { parentId: 'loop', handle: 'loop', index: -1 });
    check('拖进空循环体', intoEmpty.ok && has(intoEmpty.edges, 'loop', 'n', 'loop'), wires(intoEmpty.edges));
  }
  {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('end', 'flow.end'), node('b', 'noop.b')];
    const edges = [edge('start', 'a'), edge('a', 'end'), edge('end', 'b')];
    const tree = buildFlowTree(nodes, edges);
    check('「流程结束」后面的步骤不算在流程里（引擎也走不到它）', ids(tree.root) === 'a,end' && tree.orphans.map(ids).join(';') === 'b', ids(tree.root) + ' / ' + tree.orphans.map(ids).join(';'));
    const after = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: null, handle: null, index: -1 });
    check('「加到末尾」会落在「流程结束」前面', after.ok && has(after.edges, 'a', 'n') && has(after.edges, 'n', 'end'), wires(after.edges));
    const afterEnd = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: null, handle: null, index: 9 });
    check('落点写得很靠后也不会跑到「流程结束」后面', afterEnd.ok && !has(afterEnd.edges, 'end', 'n') && has(afterEnd.edges, 'n', 'end'), wires(afterEnd.edges));
    const before = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: null, handle: null, index: 1 });
    check('「流程结束」前面可以插', before.ok && has(before.edges, 'a', 'n') && has(before.edges, 'n', 'end'), wires(before.edges));
    // 流程以「流程结束」收尾（录制生成的流程、画布上手连的流程都是这样）
    const endFirst = [edge('start', 'a'), edge('a', 'end')];
    const addEnd = insertStep(nodes, endFirst, node('n', 'noop.n'), ROOT);
    check('流程以「流程结束」收尾时，「加到末尾」落在它前面', addEnd.ok && has(addEnd.edges, 'a', 'n') && has(addEnd.edges, 'n', 'end') && !has(addEnd.edges, 'end', 'n'), wires(addEnd.edges));
    check('新节点在画布上挨着「结束」前面的那一步', anchorBefore(nodes, endFirst, ROOT) === 'a', String(anchorBefore(nodes, endFirst, ROOT)));
    const away = moveStep(nodes, edges, 'b', { parentId: null, handle: null, index: 1 });
    check('把排在它后面的步骤挪到它前面，就接进流程了', away.ok && has(away.edges, 'a', 'b') && has(away.edges, 'b', 'end') && !has(away.edges, 'end', 'b'), wires(away.edges));
  }

  // ───────────────────────── 移动 ─────────────────────────
  console.log('\n[4] 移动');
  {
    const nodes = [node('start', 'start'), node('loop', 'flow.for'), node('x', 'noop.x'), node('y', 'noop.y'), node('z', 'noop.z')];
    const edges = [edge('start', 'loop'), edge('loop', 'x', 'loop'), edge('x', 'y'), edge('loop', 'z', 'done')];
    const into = moveStep(nodes, edges, 'z', { parentId: 'loop', handle: 'loop', index: -1 });
    check('把循环后面的步骤拖进循环体', into.ok && has(into.edges, 'y', 'z') && !into.edges.some(e => e.source === 'loop' && e.sourceHandle === 'done'), wires(into.edges));
    check('拖进去之后清单：主流程只剩循环，体里 x,y,z', (() => { const t = buildFlowTree(nodes, into.edges); return t.root.steps.length === 1 && ids(t.root.steps[0].blocks[0]) === 'x,y,z'; })());
    const out = moveStep(nodes, edges, 'x', { parentId: null, handle: null, index: 0 });
    check('把循环体第一步拖到主流程最前面', out.ok && has(out.edges, 'start', 'x') && has(out.edges, 'x', 'loop') && has(out.edges, 'loop', 'y', 'loop') && !has(out.edges, 'loop', 'x', 'loop'), wires(out.edges));
    check('拖出来之后：x 在最前面，体里只剩 y', (() => { const t = buildFlowTree(nodes, out.edges); return ids(t.root) === 'x,loop,z' && ids(t.root.steps[1].blocks[0]) === 'y'; })());
    const selfDrop = moveStep(nodes, edges, 'loop', { parentId: 'loop', handle: 'loop', index: 0 });
    check('不能把循环拖进它自己里面', !selfDrop.ok && !!selfDrop.reason, JSON.stringify(selfDrop.reason));
    const noop1 = moveStep(nodes, edges, 'x', { parentId: 'loop', handle: 'loop', index: 0 });
    const noop2 = moveStep(nodes, edges, 'x', { parentId: 'loop', handle: 'loop', index: 1 });
    check('拖到自己前面 / 后面 = 没动（连线对象都不变）', noop1.ok && noop2.ok && noop1.edges === edges && noop2.edges === edges);
    const swap = moveStep(nodes, edges, 'y', { parentId: 'loop', handle: 'loop', index: 0 });
    check('同块里换位置：y 排到 x 前面', swap.ok && has(swap.edges, 'loop', 'y', 'loop') && has(swap.edges, 'y', 'x'), wires(swap.edges));
  }
  {
    const { nodes, edges } = linear();
    const up = moveStep(nodes, edges, 'c', { parentId: null, handle: null, index: 1 });
    check('主流程里把 c 挪到 b 前面', up.ok && wires(up.edges) === 'a->c@default | c->b@default | start->a@default', wires(up.edges));
  }
  {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('lost', 'noop.lost')];
    const edges = [edge('start', 'a'), edge('lost', 'a')];
    const r = moveStep(nodes, edges, 'lost', ROOT);
    check('把「未接入」的步骤拖到流程末尾', r.ok && has(r.edges, 'a', 'lost') && !has(r.edges, 'lost', 'a'), wires(r.edges));
    check('拖回流程后不再算未接入', buildFlowTree(nodes, r.edges).orphans.length === 0);
  }
  {
    // 带着内嵌块一起挪
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('loop', 'flow.for'), node('x', 'noop.x'), node('b', 'noop.b')];
    const edges = [edge('start', 'a'), edge('a', 'loop'), edge('loop', 'x', 'loop'), edge('loop', 'b', 'done')];
    const r = moveStep(nodes, edges, 'loop', { parentId: null, handle: null, index: 0 });
    check('挪动容器：整块一起走，循环体的连线还在', r.ok && has(r.edges, 'loop', 'x', 'loop') && has(r.edges, 'start', 'loop') && has(r.edges, 'loop', 'a', 'done') && has(r.edges, 'a', 'b'), wires(r.edges));
  }

  // ───────────────────────── 删除 ─────────────────────────
  console.log('\n[5] 删除');
  {
    const { nodes, edges } = linear();
    const r = removeStep(nodes, edges, 'b');
    check('删中间一步：上下游接上', r.ok && r.removed === 1 && wires(r.edges) === 'a->c@default | start->a@default' && r.nodes.length === 3, wires(r.edges));
    const first = removeStep(nodes, edges, 'a');
    check('删第一步：开始节点接到下一步', first.ok && has(first.edges, 'start', 'b'));
    const last = removeStep(nodes, edges, 'c');
    check('删最后一步：不再有连到它的线', last.ok && last.removed === 1 && !last.edges.some(e => e.source === 'c' || e.target === 'c') && has(last.edges, 'a', 'b'), wires(last.edges));
    const start = removeStep(nodes, edges, 'start');
    check('开始节点不能删', !start.ok && start.removed === 0);
  }
  {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('loop', 'flow.for'), node('x', 'noop.x'), node('y', 'noop.y'), node('b', 'noop.b')];
    const edges = [edge('start', 'a'), edge('a', 'loop'), edge('loop', 'x', 'loop'), edge('x', 'y'), edge('loop', 'b', 'done')];
    const r = removeStep(nodes, edges, 'loop');
    check('删容器 = 连它里面的步骤一起删，并接上上下游', r.ok && r.removed === 3 && r.nodes.map(n => n.id).join() === 'start,a,b' && wires(r.edges) === 'a->b@default | start->a@default', `${r.removed} ${wires(r.edges)}`);
    const body = removeStep(nodes, edges, 'x');
    check('删循环体里的第一步：容器出口改指下一步', body.ok && body.removed === 1 && has(body.edges, 'loop', 'y', 'loop'), wires(body.edges));
  }
  {
    const { nodes, edges } = linear();
    const r = removeSteps(nodes, edges, ['a', 'c']);
    check('批量删不相邻的两步：剩余步骤自动接上', r.ok && r.removed === 2 && r.nodes.map(n => n.id).join() === 'start,b' && wires(r.edges) === 'start->b@default', `${r.removed} ${wires(r.edges)}`);
    const adjacent = removeSteps(nodes, edges, ['b', 'c']);
    check('批量删相邻的两步：只保留未选中的步骤', adjacent.ok && adjacent.removed === 2 && adjacent.nodes.map(n => n.id).join() === 'start,a' && wires(adjacent.edges) === 'start->a@default', `${adjacent.removed} ${wires(adjacent.edges)}`);
    const start = removeSteps(nodes, edges, ['start', 'b']);
    check('批量删时忽略开始节点，仍能删其他步骤', start.ok && start.removed === 1 && start.nodes.some(n => n.id === 'start') && !start.nodes.some(n => n.id === 'b'), `${start.removed} ${start.nodes.map(n => n.id).join()}`);
    const none = removeSteps(nodes, edges, []);
    check('空选择不产生改动', !none.ok && none.removed === 0 && none.nodes === nodes && none.edges === edges);
  }
  {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('loop', 'flow.for'), node('x', 'noop.x'), node('y', 'noop.y'), node('b', 'noop.b')];
    const edges = [edge('start', 'a'), edge('a', 'loop'), edge('loop', 'x', 'loop'), edge('x', 'y'), edge('loop', 'b', 'done')];
    const r = removeSteps(nodes, edges, ['loop', 'a']);
    check('批量删容器和其他步骤：块内子步骤一起删、不重复计数并接好上下游', r.ok && r.removed === 4 && r.nodes.map(n => n.id).join() === 'start,b' && wires(r.edges) === 'start->b@default', `${r.removed} ${r.nodes.map(n => n.id).join()} ${wires(r.edges)}`);
    const nested = removeSteps(nodes, edges, ['loop', 'x']);
    check('同时选中容器和块内步骤：只按容器删一次', nested.ok && nested.removed === 3 && nested.nodes.map(n => n.id).join() === 'start,a,b' && wires(nested.edges) === 'a->b@default | start->a@default', `${nested.removed} ${wires(nested.edges)}`);
  }

  // ─────────────── 复制 / 粘贴 / 副本 ───────────────
  console.log('\n[6] 复制 / 粘贴 / 副本');
  {
    const { nodes, edges } = linear();
    const clip = { nodes: [{ ...nodes[2] }], edges: [] as Edge[] };
    const r = pasteStep(nodes, edges, clip, { parentId: null, handle: null, index: 2 });
    const n = r.ids[0];
    check('粘贴到 b 后面：新 id，接在 b 和 c 之间', r.ok && r.ids.length === 1 && n !== 'b' && has(r.edges, 'b', n) && has(r.edges, n, 'c'), wires(r.edges));
    const end = pasteStep(nodes, edges, clip, ROOT);
    check('粘贴到末尾', end.ok && has(end.edges, 'c', end.ids[0]));
    const dup = duplicateStep(nodes, edges, 'b');
    check('创建副本：紧跟在原步骤后面', dup.ok && !!dup.id && dup.id !== 'b' && has(dup.edges, 'b', dup.id!) && has(dup.edges, dup.id!, 'c') && dup.nodes.length === 5, wires(dup.edges));
    check('副本内容一致', dup.ok && dup.nodes[4].data?.activityType === 'noop.b');
    const multi = { nodes: [{ ...nodes[1] }, { ...nodes[2] }], edges: [] as Edge[] };
    const m = pasteStep(nodes, edges, multi, { parentId: null, handle: null, index: 1 });
    const [m1, m2] = m.ids;
    check('一次粘两个互不相连的步骤：依次接在同一个块里', m.ok && m.ids.length === 2 && has(m.edges, 'a', m1) && has(m.edges, m1, m2) && has(m.edges, m2, 'b'), wires(m.edges));
    const empty = pasteStep(nodes, edges, null, ROOT);
    check('剪贴板是空的：什么都不做', !empty.ok && empty.edges === edges);
  }
  {
    // 复制一个带循环体的容器
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('loop', 'flow.for'), node('x', 'noop.x'), node('b', 'noop.b')];
    const edges = [edge('start', 'a'), edge('a', 'loop'), edge('loop', 'x', 'loop'), edge('loop', 'b', 'done')];
    const tree = buildFlowTree(nodes, edges);
    const sub = subtreeIdsOf(tree, 'loop');
    const clip = { nodes: nodes.filter(n => sub.has(n.id)), edges: edges.filter(e => sub.has(e.source) && sub.has(e.target)) };
    const r = pasteStep(nodes, edges, clip, ROOT);
    const newLoop = r.ids.find(id => r.nodes.find(n => n.id === id)?.data?.activityType === 'flow.for')!;
    check('粘贴带循环体的容器：体里的步骤和连线一起复制', r.ok && r.ids.length === 2 && has(r.edges, 'b', newLoop) && r.edges.some(e => e.source === newLoop && e.sourceHandle === 'loop' && r.ids.includes(e.target)), wires(r.edges));
    check('画布坐标：挨着上一步找空位，不压到别人', (() => {
      const p = freeSpotNear(r.nodes, 'b');
      const b = r.nodes.find(n => n.id === 'b')!;
      return p.x !== b.position.x || Math.abs(p.y - b.position.y) >= 120;
    })());
  }

  // ───────────────────────── 重试 ─────────────────────────
  console.log('\n[7] 重试块');
  {
    const nodes = [node('start', 'start'), node('r', 'flow.retry'), node('body', 'noop.body'), node('c1', 'noop.c1'), node('next', 'noop.next')];
    const edges = [edge('start', 'r'), edge('r', 'body', 'try'), edge('r', 'c1', 'catch'), edge('r', 'next', 'done')];
    const tree = buildFlowTree(nodes, edges);
    const r = tree.root.steps[0];
    check('重试有两个块：「要执行的流程」「仍失败时」', r.blocks.map(b => `${b.label}:${ids(b)}`).join(' ') === '要执行的流程:body 仍失败时:c1');
    check('块后面还是下一步（「仍失败时」不会把后面吞进去）', tree.root.steps[1]?.id === 'next');
    const ins = insertStep(nodes, edges, node('n', 'noop.n'), { parentId: null, handle: null, index: 1 });
    check('在重试后面插一步：「仍失败时」的最后一步也接到它（失败了也往下走）', ins.ok && has(ins.edges, 'r', 'n', 'done') && has(ins.edges, 'n', 'next') && has(ins.edges, 'c1', 'n'), wires(ins.edges));
    const joined = [...edges, edge('c1', 'next')];
    const ins2 = insertStep(nodes, joined, node('n', 'noop.n'), { parentId: null, handle: null, index: 1 });
    check('原本就汇到下一步的，改接 到新插的这一步', ins2.ok && has(ins2.edges, 'c1', 'n') && !has(ins2.edges, 'c1', 'next'), wires(ins2.edges));
    const tree2 = buildFlowTree(nodes, joined);
    check('「仍失败时」接着下一步时清单仍把它算在块外', ids(tree2.root.steps[0].blocks[1]) === 'c1' && tree2.root.steps[1]?.id === 'next');
    const rm = removeStep(nodes, edges, 'next');
    check('删掉重试后面的步骤：「仍失败时」那根线一起去掉', rm.ok && !rm.edges.some(e => e.target === 'next' || e.source === 'next'), wires(rm.edges));
  }

  // ───────────────────────── 引擎 ─────────────────────────
  console.log('\n[8] 引擎');
  {
    const nodes = [node('start', 'start'), node('c', 'flow.condition', { condition: '1 > 0' }), node('t', 'noop.t'), node('f', 'noop.f'), node('n', 'noop.n')];
    const withDone = [edge('start', 'c'), edge('c', 't', 'true'), edge('c', 'f', 'false'), edge('c', 'n', 'done')];
    check('条件判断：分支走完后接着执行块后面的步骤', (await runOrder(nodes, withDone)).order.join() === 'start,c,t,n');
    const falseCase = nodes.map(n => n.id === 'c' ? node('c', 'flow.condition', { condition: '1 > 2' }) : n);
    check('走另一支也一样会往下走', (await runOrder(falseCase, withDone)).order.join() === 'start,c,f,n');
    const noDone = withDone.filter(e => e.sourceHandle !== 'done');
    check('老流程没有「继续」出口：行为和以前一样（到此为止）', (await runOrder(nodes, noDone)).order.join() === 'start,c,t');
    const endInBranch = [edge('start', 'c'), edge('c', 't', 'true'), edge('c', 'end', 'false'), edge('c', 'n', 'done')];
    const ended = falseCase.map(n => n.id === 'f' ? node('end', 'flow.end') : n);
    const er = await runOrder(ended, endInBranch);
    check('分支里放了「流程结束」：真的结束，不再往下走', er.order.join() === 'start,c,end', er.order.join());
  }
  {
    const nodes = [node('start', 'start'), node('c', 'flow.condition', { condition: '{{i}} === 1' }), node('end', 'flow.end'), node('loop', 'flow.for', { count: '3' }), node('after', 'noop.after')];
    const edges = [edge('start', 'loop'), edge('loop', 'c', 'loop'), edge('c', 'end', 'true'), edge('loop', 'after', 'done')];
    const r = await runOrder(nodes, edges, {});
    check('「流程结束」在循环体里：只结束本轮（原有行为不变）', r.order.join() === 'start,loop,c,c,end,c,after' && r.order.filter(x => x === 'c').length === 3, r.order.join());
    check('「流程结束」不算出错', !r.error);
    registerExecutor('test.boom', async () => { throw new Error('测试爆炸'); });
    // 和全量自测里的 E2E-2 同一个形状：每个分支最后都连到同一个「流程结束」
    const fin = [node('start', 'start'), node('try', 'flow.try'), node('boom', 'test.boom'), node('cat', 'noop.cat'), node('end', 'flow.end'), node('fin', 'noop.fin'), node('n', 'noop.n')];
    const fe = [edge('start', 'try'), edge('try', 'boom', 'try'), edge('try', 'cat', 'catch'), edge('cat', 'end'), edge('try', 'fin', 'finally'), edge('try', 'n', 'done')];
    const fr = await runOrder(fin, fe, {});
    check('「出错时」里放了「流程结束」：「最后执行」照常执行，之后不再往下接', fr.order.join() === 'start,try,boom,cat,end,fin', fr.order.join());
    const ty = [node('start', 'start'), node('try', 'flow.try'), node('boom', 'test.boom'), node('end', 'flow.end'), node('cat', 'noop.cat'), node('n', 'noop.n')];
    const te = [edge('start', 'try'), edge('try', 'boom', 'try'), edge('try', 'end', 'catch'), edge('try', 'n', 'done')];
    const tr = await runOrder(ty, te, {});
    check('异常处理：出错走到「出错时」；「出错时」里放了「流程结束」就到此为止', tr.order.join() === 'start,try,boom,end', tr.order.join());
    const te3 = [edge('start', 'try'), edge('try', 'boom', 'try'), edge('try', 'cat', 'catch'), edge('try', 'n', 'done')];
    const tr3 = await runOrder(ty, te3, {});
    check('「出错时」走完后接着往下走', tr3.order.join() === 'start,try,boom,cat,n', tr3.order.join());
    const te4 = [edge('start', 'try'), edge('try', 'a', 'try'), edge('try', 'cat', 'catch'), edge('try', 'n', 'done')];
    const tr4 = await runOrder([...ty, node('a', 'noop.a')], te4, {});
    check('没出错时不走「出错时」，直接往下', tr4.order.join() === 'start,try,a,n', tr4.order.join());
    check('被捕获的错误不算流程失败', !tr.error);
    const te2 = [edge('start', 'try'), edge('try', 'a', 'try'), edge('try', 'cat', 'catch'), edge('a', 'end'), edge('try', 'n', 'done')];
    const tr2 = await runOrder([...ty, node('a', 'noop.a')], te2, {});
    check('正常流程里放「流程结束」：不会被「出错时」吞掉，也不往下走', tr2.order.join() === 'start,try,a,end', tr2.order.join());
  }
  {
    const nodes = [node('start', 'start'), node('loop', 'flow.for', { count: '3' }), node('body', 'noop.body'), node('after', 'noop.after')];
    const edges = [edge('start', 'loop'), edge('loop', 'body', 'loop'), edge('loop', 'after', 'done')];
    const r = await runOrder(nodes, edges, { disabledNodeIds: new Set(['loop']) });
    check('禁用循环 = 整个循环不跑，直接到循环后面', r.order.join() === 'start,after', r.order.join());
  }
  {
    // 节点自身保存的禁用标记：调度、机器人、子流程和手动运行都只调 engine.run()，
    // 不能要求每个调用方自己再传一次 disabledNodeIds。
    const nodes = [
      node('start', 'start'),
      node('a', 'noop.a', {}, true),
      node('b', 'noop.b'),
      node('c', 'noop.c'),
    ];
    const edges = [edge('start', 'a'), edge('a', 'b'), edge('b', 'c')];
    const savedOnly = await runOrder(nodes, edges);
    check('节点保存 disabled=true：只传日志回调也会跳过它', savedOnly.order.join() === 'start,b,c', savedOnly.order.join());
    const merged = await runOrder(nodes, edges, { disabledNodeIds: new Set(['b']) });
    check('保存的禁用标记与调用方临时禁用集合取并集', merged.order.join() === 'start,c', merged.order.join());
    const startFlagged = [node('start', 'start', {}, true), node('a', 'noop.a')];
    const startRun = await runOrder(startFlagged, [edge('start', 'a')]);
    check('开始节点例外仍保留：即使带 disabled 标记也照常作为入口运行', startRun.order.join() === 'start,a', startRun.order.join());
  }
  {
    const nodes = [
      node('start', 'start'),
      node('c', 'flow.condition', { condition: '1 > 0' }, true),
      node('t', 'noop.t'),
      node('f', 'noop.f'),
      node('n', 'noop.n'),
    ];
    const edges = [edge('start', 'c'), edge('c', 't', 'true'), edge('c', 'f', 'false'), edge('c', 'n', 'done')];
    const r = await runOrder(nodes, edges);
    check('保存的禁用条件节点：整块跳过并走 done 出口', r.order.join() === 'start,n', r.order.join());
    const loopNodes = [
      node('start', 'start'),
      node('loop', 'flow.for', { count: '3' }, true),
      node('body', 'noop.body'),
      node('after', 'noop.after'),
    ];
    const loopEdges = [edge('start', 'loop'), edge('loop', 'body', 'loop'), edge('loop', 'after', 'done')];
    const lr = await runOrder(loopNodes, loopEdges);
    check('保存的禁用循环节点：走 done 出口，不进入循环体', lr.order.join() === 'start,after', lr.order.join());
  }

  // 删除最后一个主体步骤后，剩余出口仍只负责自己的阶段。
  for (const type of ['flow.try', 'flow.retry']) {
    const block = node('block', type, { times: 1, interval: 0 });
    const cases: [string[], string[]][] = [
      [['done'], ['done']],
      [['catch'], []],
      [['catch', 'done'], ['done']],
      [['done', 'catch'], ['done']],
      [['done', 'default'], ['default', 'done']],
      [['default', 'try', 'done'], ['try', 'done']],
    ];
    if (type === 'flow.try') {
      cases.push([['finally', 'done'], ['finally', 'done']],
        [['catch', 'finally', 'done'], ['finally', 'done']]);
    }
    for (const [ports, expected] of cases) {
      const nodes = [node('start', 'start'), block,
        ...ports.map(port => node(port, 'system.log', { message: port }))];
      const edges = [edge('start', 'block'), ...ports.map(port => edge('block', port, port))];
      const r = await runOrder(nodes, edges);
      check(`${type} 出口 ${ports.join('/')} 按角色执行`,
        !r.error && r.order.join() === ['start', 'block', ...expected].join(),
        r.error?.message || r.order.join());
    }
    const failure = await runOrder([
      node('start', 'start'), block, node('boom', 'flow.throw', { message: 'synthetic' }),
      node('handler', 'system.log', { message: 'handled' }),
    ], [edge('start', 'block'), edge('block', 'handler', 'catch'), edge('block', 'boom', 'try')]);
    const attempts = type === 'flow.retry' ? 'boom,boom' : 'boom';
    check(`${type} 有主体时仍按原规则处理异常`,
      !failure.error && failure.order.join() === `start,block,${attempts},handler`,
      failure.error?.message || failure.order.join());
  }

  // ───────────────────── 禁用容器出口语义 ─────────────────────
  console.log('\n[8a] 禁用容器出口语义（六类容器）');
  {
    // 独立容器回归助手：必须捕获异常并读取真实日志，避免执行异常后空顺序造成假绿。
    async function runContainerTrace(nodes: Node[], edges: Edge[], opts: any = {}) {
      const engine = new WorkflowEngine();
      engine.load(nodes, edges, [], []);
      const order: string[] = [];
      const logs: string[] = [];
      let error: any = null;
      try {
        await engine.run({ ...opts, onNodeStart: (id) => order.push(id), onLog: (_level, message) => logs.push(String(message)) });
      } catch (e: any) { error = e; }
      return { order, logs, error };
    }
    const skipLogged = (logs: string[], label: string) => logs.some(m => m.includes('已跳过') && m.includes(label));
    const containerCases = [
      {
        name: '条件判断', type: 'flow.condition', config: { condition: '1 > 0' },
        branches: [{ target: 'b_true', handle: 'true' }, { target: 'b_false', handle: 'false' }],
      },
      {
        name: 'For 循环', type: 'flow.for', config: { count: '2' },
        branches: [{ target: 'b_loop', handle: 'loop' }],
      },
      {
        name: '遍历', type: 'flow.forEach', config: { list: 'a,b' },
        branches: [{ target: 'b_loop', handle: 'loop' }],
      },
      {
        name: 'While 循环', type: 'flow.while', config: { condition: 'true' },
        branches: [{ target: 'b_loop', handle: 'loop' }],
      },
      {
        name: '异常处理', type: 'flow.try',
        branches: [
          { target: 'b_try', handle: 'try' }, { target: 'b_catch', handle: 'catch' }, { target: 'b_fin', handle: 'finally' },
        ],
      },
      {
        name: '重试', type: 'flow.retry', config: { times: '2' },
        branches: [{ target: 'b_try', handle: 'try' }, { target: 'b_catch', handle: 'catch' }],
      },
    ] as const;

    for (const spec of containerCases) {
      const label = `[${spec.name}]`;
      const branchNodes = spec.branches.map(b => node(b.target, `noop.${b.target}`));
      const makeNodes = (disabled: boolean) => [
        node('start', 'start'), node('c', spec.type, { ...(('config' in spec && spec.config) || {}) }, disabled),
        ...branchNodes, node('after', 'noop.after'),
      ];
      const branchEdges = (branches: ReadonlyArray<{ target: string; handle: string }>) =>
        branches.map(b => edge('c', b.target, b.handle));

      // 无 done：保存禁用（并覆盖出边两种顺序）与本次临时禁用；都不能用 outs[0] 进入分支
      const branchOrders = spec.branches.length > 1 ? [spec.branches, [...spec.branches].reverse()] : [spec.branches];
      for (const branches of branchOrders) {
        const orderName = branches.map(b => b.handle).join('/');
        const edges = [edge('start', 'c'), ...branchEdges(branches)];
        const r = await runContainerTrace(makeNodes(true), edges);
        check(`${label} 禁用且无 done（出边顺序 ${orderName}）：不沿第一条分支执行，本段结束`,
          !r.error && r.order.join() === 'start' && skipLogged(r.logs, 'c'),
          `error=${r.error?.message || 'none'} order=${r.order.join()} logs=${r.logs.join(' | ')}`);
      }
      {
        const edges = [edge('start', 'c'), ...branchEdges(spec.branches)];
        const r = await runContainerTrace(makeNodes(false), edges, { disabledNodeIds: new Set(['c']) });
        check(`${label} 本次临时禁用且无 done：同样不进入任何分支`,
          !r.error && r.order.join() === 'start' && skipLogged(r.logs, 'c'),
          `error=${r.error?.message || 'none'} order=${r.order.join()} logs=${r.logs.join(' | ')}`);
      }

      // 有 done：保存禁用（done 在最后 / done 在最前且分支反序）与临时禁用，都只走 done
      const doneOrderCases = [
        { tag: 'done 在最后', branches: spec.branches, doneFirst: false, saved: true },
        { tag: 'done 在最前且分支反序', branches: [...spec.branches].reverse(), doneFirst: true, saved: true },
        { tag: '本次临时禁用', branches: spec.branches, doneFirst: false, saved: false },
      ];
      for (const dc of doneOrderCases) {
        const edges = [
          edge('start', 'c'),
          ...(dc.doneFirst ? [edge('c', 'after', 'done')] : []),
          ...branchEdges(dc.branches),
          ...(!dc.doneFirst ? [edge('c', 'after', 'done')] : []),
        ];
        const r = await runContainerTrace(makeNodes(dc.saved), edges, dc.saved ? {} : { disabledNodeIds: new Set(['c']) });
        check(`${label} 禁用且 ${dc.tag}：仍只走 done 到 after，不进入任何分支`,
          !r.error && r.order.join() === 'start,after' && skipLogged(r.logs, 'c'),
          `error=${r.error?.message || 'none'} order=${r.order.join()} logs=${r.logs.join(' | ')}`);
      }

      // 嵌套：外层正常条件块包含一个禁用的内层容器（内层无 done），内层段结束后外层继续走自己的 done
      {
        const nestedNodes = [
          node('start', 'start'),
          node('outer', 'flow.condition', { condition: '1 > 0' }),
          node('inner', spec.type, { ...(('config' in spec && spec.config) || {}) }, true),
          ...spec.branches.map(b => node(b.target, `noop.${b.target}`)),
          node('after', 'noop.after'),
        ];
        const nestedEdges = [
          edge('start', 'outer'), edge('outer', 'inner', 'true'),
          ...spec.branches.map(b => edge('inner', b.target, b.handle)),
          edge('outer', 'after', 'done'),
        ];
        const r = await runContainerTrace(nestedNodes, nestedEdges);
        check(`${label} 嵌套：内层禁用无 done 不执行其分支，外层仍继续到 after`,
          !r.error && r.order.join() === 'start,outer,after' && skipLogged(r.logs, 'inner'),
          `error=${r.error?.message || 'none'} order=${r.order.join()} logs=${r.logs.join(' | ')}`);
      }
    }

    // 普通节点原有跳过逻辑不变：沿默认出边继续；没有默认出边时仍 fallback 第一条出边
    {
      const edgeCases = [
        { name: '默认出边', edges: [edge('start', 'a'), edge('a', 'b')] },
        { name: '无默认出边 fallback', edges: [edge('start', 'a'), edge('a', 'b', 'custom')] },
      ];
      for (const ec of edgeCases) {
        const nodes = [node('start', 'start'), node('a', 'noop.a', {}, true), node('b', 'noop.b')];
        const r = await runContainerTrace(nodes, ec.edges);
        check(`普通节点禁用（${ec.name}）：原有跳过逻辑仍继续到下一步`,
          !r.error && r.order.join() === 'start,b' && skipLogged(r.logs, 'a'),
          `error=${r.error?.message || 'none'} order=${r.order.join()} logs=${r.logs.join(' | ')}`);
      }
    }
  }

  // ───────────────────── 禁用节点校验 ─────────────────────
  console.log('\n[9] 禁用节点校验');
  {
    const edges = [edge('start', 'log'), edge('log', 'end')];
    const makeNodes = (disabled: boolean) => [
      node('start', 'start'),
      node('log', 'system.log', { message: '' }, disabled),
      node('end', 'flow.end'),
    ];
    const disabledResult = validateFlow(makeNodes(true), edges);
    check('禁用的节点必填项为空时不拦截运行', disabledResult.errors.length === 0, disabledResult.errors.join('; '));
    const enabledResult = validateFlow(makeNodes(false), edges);
    check('重新启用后必填校验恢复', enabledResult.errors.some(e => e.includes('日志内容')), enabledResult.errors.join('; '));
    const structural = validateFlow(makeNodes(true), [edge('start', 'log'), edge('log', 'missing')]);
    check('禁用节点仍参与连线结构校验', structural.errors.some(e => e.includes('终点节点不存在')), structural.errors.join('; '));
  }

  // ───────────────────────── 排版 ─────────────────────────
  console.log('\n[10] 自动排版');
  {
    const nodes = [node('start', 'start'), node('a', 'noop.a'), node('loop', 'flow.for'), node('x', 'noop.x'), node('b', 'noop.b')];
    const edges = [edge('start', 'a'), edge('a', 'loop'), edge('loop', 'x', 'loop'), edge('loop', 'b', 'done')];
    const laid = layoutFlow(nodes as any, edges) as any[];
    const pos = Object.fromEntries(laid.map((n: any) => [n.id, n.position]));
    check('主流程一条竖线', pos.start.x === pos.a.x && pos.a.x === pos.loop.x && pos.loop.x === pos.b.x && pos.start.y < pos.a.y && pos.a.y < pos.loop.y);
    check('循环体缩进到右边、紧跟在循环下面', pos.x.x === pos.loop.x + 300 && pos.x.y === pos.loop.y + 120, JSON.stringify(pos));
    check('块后面的步骤排在整块的下面，不重叠', pos.b.y > pos.x.y && pos.b.y >= pos.x.y + 120, JSON.stringify(pos));
  }

  // ─────────────────── 执行计划构建索引 ───────────────────
  console.log('\n[11] 执行计划构建索引');
  {
    const nodes = [
      node('start', 'start'),
      node('c', 'flow.condition', { condition: '1 > 0' }),
      node('t', 'noop.t'),
      node('f', 'noop.f'),
      node('tail', 'noop.tail'),
      node('isolated', 'noop.isolated'),
    ];
    const rawEdges: Edge[] = [
      edge('start', 'c'),
      { ...edge('c', 't', 'true'), id: 'dup-true-1' } as Edge,
      { ...edge('c', 't', 'true'), id: 'dup-true-2' } as Edge,
      edge('c', 'f', 'false'),
      edge('c', 'tail', 'done'),
      edge('t', 'tail'),
      edge('f', 'tail'),
    ];
    let sourceReads = 0;
    const edges = rawEdges.map((e) => new Proxy(e, {
      get(target, prop, receiver) {
        if (prop === 'source') sourceReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }));
    const engine = new WorkflowEngine();
    // 只统计 buildPlan 建索引阶段的扫描；拓扑排序另有既有实现，不计入本次改造。
    (engine as any).topologicalSort = () => [];
    const plan = (engine as any).buildPlan(nodes, edges);
    const cEdges = plan.edgesBySource.get('c') as Edge[];
    check('出边索引保留输入顺序和重复连线',
      cEdges.map((e) => e.id).join(',') === 'dup-true-1,dup-true-2,c->f:false,c->tail:done',
      cEdges.map((e) => e.id).join(','));
    check('条件节点出度、句柄与邻接表保持原语义',
      plan.nodes.get('c').outDegree === 4
        && plan.nodes.get('c').sourceHandles.join(',') === 'true,false,done'
        && (plan.adjacency.get('c') as string[]).join(',') === 't,t,f,tail',
      JSON.stringify({
        outDegree: plan.nodes.get('c').outDegree,
        handles: plan.nodes.get('c').sourceHandles,
        adjacency: plan.adjacency.get('c'),
      }));
    check('无出边节点仍保留空数组',
      Array.isArray(plan.edgesBySource.get('tail')) && plan.edgesBySource.get('tail').length === 0
        && Array.isArray(plan.edgesBySource.get('isolated')) && plan.edgesBySource.get('isolated').length === 0,
      JSON.stringify([...plan.edgesBySource.keys()]));
    check('构建出边索引时每条连线只读取一次 source（O(V+E)）',
      sourceReads === edges.length,
      `sourceReads=${sourceReads}, edges=${edges.length}, nodes=${nodes.length}`);

    // 执行用例去掉两条普通回边，避免「分支内已经走到 tail，条件 done 又走到 tail」
    // 的既有重复路径掩盖本次索引改动；这里只验证重复连线、分支与无出边节点。
    const execEdges = rawEdges.filter((e) => !((e.source === 't' || e.source === 'f') && e.target === 'tail'));
    const run = await runOrder(nodes, execEdges);
    check('重复连线、多分支与无出边节点下执行顺序不变',
      !run.error && run.order.join(',') === 'start,c,t,tail',
      `error=${run.error?.message || 'none'} order=${run.order.join(',')}`);
  }

  // ─────────────────── 单节点运行契约（onlyNodeId） ───────────────────
  console.log('\n[12] 单节点运行契约（onlyNodeId）');
  {
    // 复用 runOrder；节点用已注册且无外部副作用的 system.log，MARK_ 日志用于核对实际执行面。
    const logNode = (id: string, disabled = false) => node(id, 'system.log', { message: `MARK_${id}` }, disabled);
    const runLog = async (nodes: Node[], edges: Edge[], opts: any = {}) => {
      const logs: string[] = [];
      const r = await runOrder(nodes, edges, {
        ...opts,
        onLog: (_level: string, message: string) => logs.push(String(message)),
      });
      return { ...r, logs };
    };
    const marks = (logs: string[]) => logs.filter(m => m.startsWith('MARK_'));
    const skipLogged = (logs: string[], label: string) =>
      logs.some(m => m.includes('已跳过') && m.includes(label));
    const baseNodes = () => [node('start', 'start'), logNode('a'), logNode('b'), logNode('c'), logNode('d')];
    const baseEdges = () => [edge('start', 'a'), edge('a', 'b'), edge('b', 'c'), edge('c', 'd')];

    const normal = await runLog(baseNodes(), baseEdges());
    check('普通运行对照：完整执行 start,a,b,c,d',
      !normal.error && normal.order.join(',') === 'start,a,b,c,d'
        && marks(normal.logs).join(',') === 'MARK_a,MARK_b,MARK_c,MARK_d',
      `error=${normal.error?.message || 'none'} order=${normal.order.join(',')} marks=${marks(normal.logs).join(',')}`);

    const undefinedOnly = await runLog(baseNodes(), baseEdges(), { onlyNodeId: undefined });
    check('onlyNodeId 为 undefined 时仍按普通运行完整执行',
      !undefinedOnly.error && undefinedOnly.order.join(',') === 'start,a,b,c,d'
        && marks(undefinedOnly.logs).join(',') === 'MARK_a,MARK_b,MARK_c,MARK_d',
      `error=${undefinedOnly.error?.message || 'none'} order=${undefinedOnly.order.join(',')} marks=${marks(undefinedOnly.logs).join(',')}`);

    const fromB = await runLog(baseNodes(), baseEdges(), { startNodeId: 'b' });
    check('从此处运行对照：从 b 开始并继续下游 c,d',
      !fromB.error && fromB.order.join(',') === 'b,c,d'
        && marks(fromB.logs).join(',') === 'MARK_b,MARK_c,MARK_d',
      `error=${fromB.error?.message || 'none'} order=${fromB.order.join(',')} marks=${marks(fromB.logs).join(',')}`);

    const onlyB = await runLog(baseNodes(), baseEdges(), { onlyNodeId: 'b' });
    check('只传 onlyNodeId（清单/画布菜单真实参数）：只执行 b，隔离上下游',
      !onlyB.error && onlyB.order.join(',') === 'b'
        && marks(onlyB.logs).join(',') === 'MARK_b'
        && !onlyB.order.includes('start') && !onlyB.order.includes('a')
        && !onlyB.order.includes('c') && !onlyB.order.includes('d'),
      `error=${onlyB.error?.message || 'none'} order=${onlyB.order.join(',')} marks=${marks(onlyB.logs).join(',')}`);

    const both = await runLog(baseNodes(), baseEdges(), { startNodeId: 'a', onlyNodeId: 'b' });
    check('同时传入时 onlyNodeId 优先于 startNodeId',
      !both.error && both.order.join(',') === 'b' && marks(both.logs).join(',') === 'MARK_b',
      `error=${both.error?.message || 'none'} order=${both.order.join(',')} marks=${marks(both.logs).join(',')}`);

    const missingStart = await runLog(baseNodes(), baseEdges(), { startNodeId: 'ghost-start', onlyNodeId: 'b' });
    check('onlyNodeId 独立入口不因被忽略的 startNodeId 缺失而报错',
      !missingStart.error && missingStart.order.join(',') === 'b' && marks(missingStart.logs).join(',') === 'MARK_b',
      `error=${missingStart.error?.message || 'none'} order=${missingStart.order.join(',')} marks=${marks(missingStart.logs).join(',')}`);

    const missingTarget = await runLog(baseNodes(), baseEdges(), { onlyNodeId: 'ghost-node' });
    check('onlyNodeId 目标不存在时明确报错且不运行任何节点',
      !!missingTarget.error && /指定的单节点不存在/.test(String(missingTarget.error.message))
        && missingTarget.order.length === 0 && marks(missingTarget.logs).length === 0,
      `error=${missingTarget.error?.message || 'none'} order=${missingTarget.order.join(',')} marks=${marks(missingTarget.logs).join(',')}`);

    const emptyTarget = await runLog(baseNodes(), baseEdges(), { onlyNodeId: '' });
    check('显式传入空字符串 onlyNodeId：与不存在目标同样拒绝且不运行任何节点',
      !!emptyTarget.error && /指定的单节点不存在/.test(String(emptyTarget.error.message))
        && emptyTarget.order.length === 0 && marks(emptyTarget.logs).length === 0,
      `error=${emptyTarget.error?.message || 'none'} order=${emptyTarget.order.join(',')} marks=${marks(emptyTarget.logs).join(',')}`);

    const disconnectedNodes = [node('start', 'start'), logNode('a'), logNode('orphan1'), logNode('orphan2')];
    const disconnectedEdges = [edge('start', 'a'), edge('orphan1', 'orphan2')];
    const orphan = await runLog(disconnectedNodes, disconnectedEdges, { onlyNodeId: 'orphan1' });
    check('断开但存在的目标只执行自身，不沿上游开始或下游扩散',
      !orphan.error && orphan.order.join(',') === 'orphan1' && marks(orphan.logs).join(',') === 'MARK_orphan1',
      `error=${orphan.error?.message || 'none'} order=${orphan.order.join(',')} marks=${marks(orphan.logs).join(',')}`);

    const disabledSavedNodes = [node('start', 'start'), logNode('a'), logNode('b', true), logNode('c')];
    const disabledSavedEdges = [edge('start', 'a'), edge('a', 'b'), edge('b', 'c')];
    const savedSkip = await runLog(disabledSavedNodes, disabledSavedEdges, { onlyNodeId: 'b' });
    check('onlyNodeId 指向已保存禁用的目标：只提示跳过，不向下游扩散',
      !savedSkip.error && savedSkip.order.length === 0 && marks(savedSkip.logs).length === 0
        && skipLogged(savedSkip.logs, 'b'),
      `error=${savedSkip.error?.message || 'none'} order=${savedSkip.order.join(',')} marks=${marks(savedSkip.logs).join(',')} logs=${savedSkip.logs.join(' | ')}`);

    const tempSkip = await runLog(baseNodes(), baseEdges(), {
      onlyNodeId: 'b', disabledNodeIds: new Set(['b']),
    });
    check('onlyNodeId 指向本次临时禁用的目标：只提示跳过，不执行其他节点',
      !tempSkip.error && tempSkip.order.length === 0 && marks(tempSkip.logs).length === 0
        && skipLogged(tempSkip.logs, 'b'),
      `error=${tempSkip.error?.message || 'none'} order=${tempSkip.order.join(',')} marks=${marks(tempSkip.logs).join(',')} logs=${tempSkip.logs.join(' | ')}`);

    const loopNodes = [
      node('start', 'start'), node('loop', 'flow.for', { count: '2' }, true),
      logNode('body'), logNode('after'),
    ];
    const loopEdges = [edge('start', 'loop'), edge('loop', 'body', 'loop'), edge('loop', 'after', 'done')];
    const loopSkip = await runLog(loopNodes, loopEdges, { onlyNodeId: 'loop' });
    check('onlyNodeId 指向禁用的容器目标：不执行块内或 done 后续节点',
      !loopSkip.error && loopSkip.order.length === 0 && marks(loopSkip.logs).length === 0
        && skipLogged(loopSkip.logs, 'loop'),
      `error=${loopSkip.error?.message || 'none'} order=${loopSkip.order.join(',')} marks=${marks(loopSkip.logs).join(',')} logs=${loopSkip.logs.join(' | ')}`);
  }

  // ─────────────────── 运行摘要：完成但有失败步骤 ───────────────────
  console.log('\n[13] 运行摘要（失败步骤）');
  {
    registerExecutor('test.summaryQuickFail', async () => ({ success: false, error: '复制源文件失败' }));
    registerExecutor('test.summaryOk', async () => ({ success: true, ok: true }));

    const failNodes = [node('start', 'start'), node('bad', 'test.summaryQuickFail'), node('good', 'test.summaryOk')];
    const failEdges = [edge('start', 'bad'), edge('bad', 'good')];
    const r = await runOrder(failNodes, failEdges);
    const failed = r.summary?.failedSteps?.[0];
    check('默认继续执行：success:false 后仍跑后续步骤，并产出 partial 摘要',
      !r.error && r.order.join() === 'start,bad,good' && r.summary?.outcome === 'partial'
        && r.summary?.failedSteps?.length === 1 && failed?.nodeId === 'bad'
        && failed?.error === '复制源文件失败' && failed?.count === 1,
      JSON.stringify({ order: r.order, summary: r.summary, error: r.error?.message }));

    const allOk = await runOrder([node('start', 'start'), node('good', 'test.summaryOk')], [edge('start', 'good')]);
    check('全部成功：摘要 outcome=success 且无失败步骤',
      !allOk.error && allOk.summary?.outcome === 'success' && allOk.summary?.failedSteps?.length === 0,
      JSON.stringify(allOk.summary));

    const handled = await runOrder([
      node('start', 'start'), node('try', 'flow.try'),
      node('boom', 'test.boom', { failOnError: true }), node('catch', 'test.summaryOk'), node('after', 'test.summaryOk'),
    ], [edge('start', 'try'), edge('try', 'boom', 'try'), edge('try', 'catch', 'catch'), edge('try', 'after', 'done')]);
    check('被异常分支处理的 failOnError 错误只留诊断，不算 partial',
      !handled.error && handled.order.includes('boom') && handled.order.includes('catch')
        && handled.summary?.outcome === 'success' && handled.summary?.failedSteps?.length === 0,
      JSON.stringify({ order: handled.order, summary: handled.summary, error: handled.error?.message }));

    let attempts = 0;
    registerExecutor('test.summaryFlaky', async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('第一次失败');
      return { success: true };
    });
    const retried = await runOrder([
      node('start', 'start'), node('retry', 'flow.retry', { times: 1, interval: 0 }),
      node('flaky', 'test.summaryFlaky'), node('after', 'test.summaryOk'),
    ], [edge('start', 'retry'), edge('retry', 'flaky', 'try'), edge('retry', 'after', 'done')]);
    check('重试后成功：不进入失败摘要',
      !retried.error && retried.order.join() === 'start,retry,flaky,flaky,after' && attempts === 2
        && retried.summary?.outcome === 'success' && retried.summary?.failedSteps?.length === 0,
      JSON.stringify({ order: retried.order, attempts, summary: retried.summary, error: retried.error?.message }));

    let loopCalls = 0;
    registerExecutor('test.summaryLoopFail', async () => {
      loopCalls += 1;
      return { success: false, error: `第 ${loopCalls} 次失败` };
    });
    const loopFail = await runOrder([
      node('start', 'start'), node('loop', 'flow.for', { count: '2' }),
      node('body', 'test.summaryLoopFail'), node('after', 'test.summaryOk'),
    ], [edge('start', 'loop'), edge('loop', 'body', 'loop'), edge('loop', 'after', 'done')]);
    check('同一步在循环里失败多次：合并为一条并计数',
      !loopFail.error && loopFail.summary?.outcome === 'partial'
        && loopFail.summary?.failedSteps?.length === 1
        && loopFail.summary.failedSteps[0].nodeId === 'body' && loopFail.summary.failedSteps[0].count === 2,
      JSON.stringify(loopFail.summary));
  }
}

main().then(() => {
  console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILED'}：${passed} 过 / ${failed} 挂`);
  process.exit(failed ? 1 : 0);
}).catch(e => { console.error(e); process.exit(1); });
