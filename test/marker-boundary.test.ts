// 高亮标记落点回归测试 —— 2026-10-12 真机故障（微信剪藏的 **“** 断裂加粗）
//
// 现象：阅读模式给「“先试点、再推广、勤复盘、稳推进”」加高亮后，正文里的 ==
//       变成字面量（还被加粗染成主题强调色），没有荧光笔底色；删除后标记又留在文件里。
//
// 根因：选区的起止落在 ** 加粗跨度的内部。Obsidian 内核的 strong 分词器（obsidian.asar
//       模块 5702）配对规则是「** 与向后找到的第一个可闭合 ** 成对」，mark 分词器排在
//       text 之前但排在 strong 之后，于是 **==“** 被解析成 <strong>==“</strong>，
//       == 被当作加粗正文吞掉，永远进不了 mark 分词器。
//
// 判定标准（不变量）：同一对 == 的两个定界符必须落在同一个加粗跨度内（**==X==** 合法）
//       或都落在所有跨度之外（==**X**== 合法）；分属不同跨度即畸形。
import { findAndReplace, wrapSegmented } from '../src/editor';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

/** 复刻内核 strong 的 ** 配对：open 与向后第一个「后面不接第三个 *」的 ** 成对，内容需非空白 */
function boldSpans(s: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf('**', i);
    if (open === -1) break;
    let close = s.indexOf('**', open + 2);
    while (close !== -1 && s.charAt(close + 2) === '*') close = s.indexOf('**', close + 2);
    if (close === -1) break;
    if (s.slice(open + 2, close).trim()) spans.push([open, close + 2]);
    i = close + 2;
  }
  return spans;
}

/** 不重叠扫描所有 == 定界符起始位置 */
function eqRuns(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < s.length; i++) {
    if (s.charAt(i) === '=' && s.charAt(i + 1) === '=') { out.push(i); i++; }
  }
  return out;
}

/** 是否存在一对 ==，两个定界符分属不同加粗跨度（内核会渲染成字面 ==，即本次故障） */
function hasSplitMark(s: string): boolean {
  const spans = boldSpans(s);
  const spanOf = (p: number): number => {
    for (let k = spans.length - 1; k >= 0; k--) if (p > spans[k][0] && p < spans[k][1]) return k;
    return -1;
  };
  const runs = eqRuns(s);
  for (let k = 0; k + 1 < runs.length; k += 2) {
    if (spanOf(runs[k]) !== spanOf(runs[k + 1])) return true;
  }
  return false;
}

const wrap = (m: string) => wrapSegmented(m, seg => `==${seg}==`);
const clip = '**问：**示例纪要提出坚持**“**先试点、再推广、勤复盘、稳推进**”**，是否可视为示例原则？应如何理解？';

// 故障形态自检：确认这套判定能识别真机上出问题的两个历史版本（Obsidian 文件恢复里取到的）
assert(hasSplitMark('**问：**示例纪要提出坚持**==“**先试点、再推广、勤复盘、稳推进**”==**，是否'), '判定器能识别 V1 畸形（== 落在加粗跨度内）');
assert(!hasSplitMark('**问：**==示例纪要提出坚持**“**先试点、再推广、勤复盘、稳推进**”**==，是否'), '判定器认可 == 包住 ** 的形态');
assert(!hasSplitMark('**判断：**==示例片段。==**去年**'), '判定器认可 **==X==** 同跨度形态');

// ① 整句选区跨越断裂加粗：== 必须吸附到加粗跨度之外
const r1 = findAndReplace(clip, '示例纪要提出坚持“先试点、再推广、勤复盘、稳推进”', wrap);
assert(r1 === '**问：**==示例纪要提出坚持**“**先试点、再推广、勤复盘、稳推进**”**==，是否可视为示例原则？应如何理解？',
  '① 整句选区：标记吸附到 ** 之外', String(r1));
assert(r1 !== null && !hasSplitMark(r1), '① 结果不含被切断的 ==');

// ② 只选带引号那段（真机上复现截图 1 的那一次操作）
const r2 = findAndReplace(clip, '“先试点、再推广、勤复盘、稳推进”', wrap);
assert(r2 === '**问：**示例纪要提出坚持==**“**先试点、再推广、勤复盘、稳推进**”**==，是否可视为示例原则？应如何理解？',
  '② 引号选区：标记吸附到 ** 之外', String(r2));
assert(r2 !== null && !hasSplitMark(r2), '② 结果不含被切断的 ==');

// ③ 两个定界符本就在同一加粗跨度内：合法，不得改动（吸附会带进可见字符）
const r3 = findAndReplace('判断：**abcdef**结束', 'bcd', wrap);
assert(r3 === '判断：**a==bcd==ef**结束', '③ 同跨度内保持原落点', String(r3));
assert(r3 !== null && !hasSplitMark(r3), '③ 结果可渲染');

// ④ 无标记的普通选区行为不变
const r4 = findAndReplace('前文，目标句子，后文', '目标句子', wrap);
assert(r4 === '前文，==目标句子==，后文', '④ 普通选区行为不变', String(r4));

// ⑤ 加粗对之外的普通文字不变（**问：** 后紧跟选区）
const r5 = findAndReplace('**问：**示例负责人提出示例举措**已有**3**年**。', '示例负责人提出示例举措', wrap);
assert(r5 === '**问：**==示例负责人提出示例举措==**已有**3**年**。', '⑤ 紧邻加粗对之外直接包裹', String(r5));
assert(r5 !== null && !hasSplitMark(r5), '⑤ 结果可渲染');

// ⑥ 历史遗留的分段形态解包见 test/unwrap-segmented.test.ts

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
