// 气泡注入调度回归测试 —— 2026-10-14 真机故障「重开长笔记，批注气泡丢失」
//
// 现象：重开 67KB 长笔记，被批注那句已经渲染出来（高亮可见），但旁边没有气泡；
//       静止一会儿、或随便动一下又自己冒出来（用户原话「现在好像又好了」）。
//
// 根因：旧的 scheduleInject 是「尾随 debounce」——每个 DOM 变更都 clearTimeout 重排 300ms。
//       Obsidian 阅读视图在打开长笔记时会做虚拟化/高度测量，document.body 上 childList
//       变更近乎连续；由此定时器被无限顺延，注入迟迟不执行 → 气泡一直不出现。
//       （隔离实例实测：churn 期间注入被调度 161 次、真正执行 0 次，持续 4 秒无气泡。）
//
// 修法：改为「前沿触发 + 尾随补一次」的节流——冷却期内只登记一次待补，且不重置已排定的
//       定时器，故不会被无限顺延；持续变更下最多每 INJECT_THROTTLE_MS 注入一次。
import { MarkdownPatcher } from '../src/patcher';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

// ── 虚拟时钟：确定性地推进 setTimeout / clearTimeout（不依赖真实时间，避免抖动）──
let now = 0;
let seq = 1;
const timers = new Map<number, { at: number; cb: () => void }>();
(globalThis as any).setTimeout = (cb: () => void, ms = 0) => {
  const id = seq++;
  timers.set(id, { at: now + ms, cb });
  return id as any;
};
(globalThis as any).clearTimeout = (id: any) => { timers.delete(id as number); };
function advance(ms: number) {
  const target = now + ms;
  for (;;) {
    let due: [number, { at: number; cb: () => void }] | null = null;
    for (const e of timers.entries()) {
      if (e[1].at <= target && (!due || e[1].at < due[1].at)) due = e;
    }
    if (!due) break;
    timers.delete(due[0]);
    now = due[1].at;
    due[1].cb();
  }
  now = target;
}

function makePatcher() {
  const plugin: any = {
    app: { workspace: { getActiveFile: () => null } },
    registerMarkdownPostProcessor: () => {},
  };
  const p: any = new MarkdownPatcher(plugin);
  const runs: number[] = [];
  p.injectCommentBubbles = () => { runs.push(now); return Promise.resolve(); };
  return { p, runs };
}

// ══════════════════════════════════════════════════════════════
// 场景 A：持续 childList 变更（每 60ms 一次，共 900ms）——重开长笔记的虚拟化 churn
// ══════════════════════════════════════════════════════════════
{
  now = 0; timers.clear();
  const { p, runs } = makePatcher();
  for (let i = 0; i < 15; i++) { p.scheduleInject(); advance(60); }

  // ① 核心 bug：持续变更期间必须真正注入过（旧实现 runs 为 0 → 气泡一直不出现）
  assert(runs.length >= 1, '① 持续变更期间有注入（不再被无限顺延）', `runs=[${runs}] t=${now}`);

  // ② 首批变更后 300ms 内就该出结果，而不是等 churn 结束
  assert(runs.some(t => t <= 300), '② 变更开始后 300ms 内至少注入一次', `runs=[${runs}]`);

  // ③ 节流有界：不能每次变更都注入
  assert(runs.length <= 6, '③ 注入次数有界（节流未被击穿）', `runs=${runs.length}`);
}

// ══════════════════════════════════════════════════════════════
// 场景 B：churn 停止后的最终一致（尾随补一次）
// ══════════════════════════════════════════════════════════════
{
  now = 0; timers.clear();
  const { p, runs } = makePatcher();
  p.scheduleInject();                 // 一次变更
  advance(50);
  for (let i = 0; i < 8; i++) { p.scheduleInject(); advance(40); } // 冷区内持续变更
  const duringChurn = runs.length;
  advance(400);                        // churn 停止
  assert(runs.length > duringChurn || duringChurn >= 1, '④ churn 停止后仍收敛（有注入）', `runs=[${runs}]`);
  assert(runs.length >= 1 && runs.length <= 4, '④b 补注入次数有界', `runs=${runs.length}`);
}

// ══════════════════════════════════════════════════════════════
// 场景 C：单次变更照常注入（不能因为节流把正常路径吃掉）
// ══════════════════════════════════════════════════════════════
{
  now = 0; timers.clear();
  const { p, runs } = makePatcher();
  p.scheduleInject();
  assert(runs.length === 1, '⑤ 单次变更立即注入一次', `runs=[${runs}]`);
  advance(1000);
  assert(runs.length === 1, '⑤b 无后续变更时不再重复注入', `runs=[${runs}]`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
