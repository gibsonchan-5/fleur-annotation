// 分段高亮的解包回归测试 —— 2026-10-12 真机故障第二症状「删除后高亮还在」
//
// 旧删除端把正文切成若干 ==段==，只把各段文本拼起来与标注文本比较；创建端跨 ** 边界时
// 会把 **“** 这类标记留在段与段之间，拼接结果对不上标注文本 → 解包失败 → == 留在正文里。
// 新实现与创建端同源：先把正文剥成纯文本视图（同一套标记配对规则），用标注文本在视图里
// 定位原始区域，再吃掉区域里成对的 == 定界符。
import { unwrapSegmentedHighlight, findAndReplace, wrapSegmented } from '../src/editor';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

const clip = '**问：**示例纪要提出坚持**“**先试点、再推广、勤复盘、稳推进**”**，是否可视为示例原则？应如何理解？';
const v2 = '**问：**==示例纪要提出坚持==**“**==先试点、再推广、勤复盘、稳推进==**”**，是否可视为示例原则？应如何理解？';

// ① 段间夹着 **“** 的分段形态：整窗解包，还原为原始加粗剪藏文本
assert(unwrapSegmentedHighlight(v2, '示例纪要提出坚持“先试点、再推广、勤复盘、稳推进”', 0) === clip,
  '① 分段形态整窗解包并保留段间 ** 标记');

// ② 跨段落分段形态（每段各一对 ==）仍可解包
const para = '==甲段文字==\n\n==乙段文字==';
assert(unwrapSegmentedHighlight(para, '甲段文字乙段文字', 0) === '甲段文字\n\n乙段文字',
  '② 跨段落分段解包');

// ③ 单段形态同样能还原（与创建端同源，不再区分单段/多段）
assert(unwrapSegmentedHighlight('前==甲==后', '甲', 0) === '前甲后', '③ 单段形态直接解包');

// ③b 定界符不配对（会留下半截 ==）时不动，交给上层如实提示
assert(unwrapSegmentedHighlight('==甲乙==', '甲', 0) === null, '③b 只有单侧定界符时拒绝处理');

// ④ occurrence：同文本两处窗口
const twice = '==甲==乙==丙==，==甲==乙==丙==';
assert(unwrapSegmentedHighlight(twice, '甲乙丙', 0) === '甲乙丙，==甲==乙==丙==', '④a occurrence=0 命中第一个窗口');
assert(unwrapSegmentedHighlight(twice, '甲乙丙', 1) === '==甲==乙==丙==，甲乙丙', '④b occurrence=1 命中第二个窗口');

// ⑤ V1 畸形形态（== 被写进加粗跨度内部）也要能删干净，还原为剪藏原文
const v1 = '**问：**示例纪要提出坚持**==“**先试点、再推广、勤复盘、稳推进**”==**，是否可视为示例原则？应如何理解？';
assert(unwrapSegmentedHighlight(v1, '“先试点、再推广、勤复盘、稳推进”', 0) === clip,
  '⑤ V1 畸形形态解包还原');

// ⑥ 文本里带零宽空格时（剪藏常态）仍能对上
const zwsp = '前\u200B==中段\u200B文字==后';
assert(unwrapSegmentedHighlight(zwsp, '中段\u200B文字', 0) === '前\u200B中段\u200B文字后', '⑥ 零宽空格容忍');

// ⑦ 往返：创建端写出的形态必须能被删除端还原回剪藏原文（真机「加了再删」路径）
const created = findAndReplace(clip, '示例纪要提出坚持“先试点、再推广、勤复盘、稳推进”',
  (m) => wrapSegmented(m, seg => `==${seg}==`))!;
assert(created === '**问：**==示例纪要提出坚持**“**先试点、再推广、勤复盘、稳推进**”**==，是否可视为示例原则？应如何理解？',
  '⑦a 创建端落点正确', String(created));
assert(unwrapSegmentedHighlight(created, '示例纪要提出坚持“先试点、再推广、勤复盘、稳推进”', 0) === clip,
  '⑦b 新建形态往返还原');

// ⑦c 引号选区的往返（真机截图 1 那一次操作）
const created2 = findAndReplace(clip, '“先试点、再推广、勤复盘、稳推进”',
  (m) => wrapSegmented(m, seg => `==${seg}==`))!;
assert(unwrapSegmentedHighlight(created2, '“先试点、再推广、勤复盘、稳推进”', 0) === clip,
  '⑦d 引号选区往返还原');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
