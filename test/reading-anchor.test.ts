// 阅读模式「同文本多处」定位回归测试
// 回归场景：笔记导语段与结尾段几乎相同（仅结尾多一个收束句），
// 用户滚到底部选中结尾段里的示例词加高亮，结果 == 写进了开头那段
// —— 阅读模式按已渲染 DOM 的文本流推 occurrence，懒渲染丢掉前面的段落，计数从 0 起。
// 修法：用选区所在渲染块的完整文本做锚点，回到原文里认出是哪一段，再数 occurrence。
import { occurrenceFromReadingAnchor, findAndReplace, isOccurrenceHighlighted, unwrapHighlightAtOccurrence } from '../src/editor';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string) {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}`); }
}

// 以下全部为虚构占位文本，不含任何真实内容
const SEL = '示例甲、示例乙';

// 导语段是结尾段去掉末尾收束句后的严格前缀（用于复现同文本多处）
const PARA_A = '这是一段用于测试阅读模式锚点的示例导语，其中包含示例甲、示例乙等占位词，并在结尾重复出现';
const PARA_B = PARA_A + '而不懈收束。';
const NOTE = [
  '---',
  'title: 示例标题',
  'description: ' + PARA_A + '而不懈收束',
  '---',
  '',
  PARA_A,
  '',
  '中间段落用于占位说明，正文还包含一小段文字。',
  '',
  PARA_B,
  '',
].join('\n');

const at = (block: string, needle = SEL) => block.indexOf(needle);

// ① 核心案例：结尾段锚点 → occurrence=1（开头那段才是第 0 处）
const r1 = occurrenceFromReadingAnchor(NOTE, { block: PARA_B, offset: at(PARA_B) }, SEL);
assert(r1 === 1, '① 结尾段锚点定位到第 2 处（occurrence=1）');

// ② 用这个 occurrence 落笔，== 包在结尾段而不是开头段
const wrapped = r1 === null ? null : findAndReplace(NOTE, SEL, (m) => `==${m}==`, r1);
const [head, tail] = (wrapped || '').split('中间段落用于占位说明');
assert(wrapped !== null && !head.includes('=='), '② 开头导语段保持原样');
assert(wrapped !== null && tail.includes(`==${SEL}==`), '② == 落在结尾段');
assert(wrapped !== null && (wrapped.split('==').length - 1) === 2, '② 全文只有一对 ==');

// ③ 属性面板（frontmatter description）里的同文本不算正文段落：返回 null，交回旧逻辑
const r3 = occurrenceFromReadingAnchor(NOTE, { block: PARA_A + '而不懈收束', offset: 0 }, SEL);
assert(r3 === null, '③ frontmatter 描述文本不作正文锚点');

// ④ 段落文本对不上（选中的是块外内容）→ null
assert(occurrenceFromReadingAnchor(NOTE, { block: '完全无关的另一段文字', offset: 0 }, SEL) === null, '④ 锚点不在正文 → null');

// ⑤ 空/缺失锚点 → null（调用方保留旧行为）
assert(occurrenceFromReadingAnchor(NOTE, null, SEL) === null, '⑤ 空锚点 → null');
assert(occurrenceFromReadingAnchor(NOTE, { block: '', offset: 0 }, SEL) === null, '⑤ 空块文本 → null');

// ⑥ 块文本不含选区（换了选区但锚点是上一次的）→ null
assert(occurrenceFromReadingAnchor(NOTE, { block: PARA_B, offset: 0 }, '毫不相干的词') === null, '⑥ 选区不在块内 → null');

// ⑦ %% 注释里的同文本不可见：不参与计数
const COMMENTED = `甲段落%% 这里提到${SEL} 但读者看不见 %%结尾。`;
const N7 = ['---', 'title: t', '---', '', COMMENTED, '', PARA_B].join('\n');
const r7 = occurrenceFromReadingAnchor(N7, { block: PARA_B, offset: at(PARA_B) }, SEL);
assert(r7 === 0, '⑦ 注释内的同文本不计入 occurrence');

// ⑧ 源码里的 <u> 标记不影响锚点比对（DOM 块文本没有标签）
const N8 = ['---', 'title: t', '---', '', PARA_A.replace(SEL, `<u>${SEL}</u>`), '', PARA_B].join('\n');
const r8 = occurrenceFromReadingAnchor(N8, { block: PARA_B, offset: at(PARA_B) }, SEL);
assert(r8 === 1, '⑧ <u> 划线标记可被忽略，仍定位到第 2 处');

// ⑨ 已带 == 高亮的段落（修复后的笔记形态）也能认出
const P3 = `前面的话，==${SEL}==，后面的话。`;
const N9 = ['---', 'title: t', '---', '', PARA_A, '', P3].join('\n');
const r9 = occurrenceFromReadingAnchor(N9, { block: `前面的话，${SEL}，后面的话。`, offset: 5 }, SEL);
assert(r9 === 1, '⑨ 已高亮段落（==…==）可定位');

// ⑩ 段落内同词出现两次：按块内偏移选后一处
const P10 = '甲乙在前，后面又出现甲乙两个字。';
const N10 = ['---', 'title: t', '---', '', P10].join('\n');
const r10 = occurrenceFromReadingAnchor(N10, { block: P10, offset: P10.indexOf('甲乙', 1) }, '甲乙');
assert(r10 === 1, '⑩ 块内偏移决定同段落内的第几处');

// ⑪ 偏移=0 命中第一处；偏移落在非选区位置 → null
const r11 = occurrenceFromReadingAnchor(N10, { block: P10, offset: 0 }, '甲乙');
const r11b = occurrenceFromReadingAnchor(N10, { block: P10, offset: P10.indexOf('两个字') }, '甲乙');
assert(r11 === 0, '⑪ 偏移=0 时命中第一处');
assert(r11b === null, '⑪ 偏移落在非选区位置 → null');

// ⑫ 源码软换行（单个 \n）与 DOM 空白差异不影响段落匹配
const P12 = '第一行软换行\n第二行继续写，目标甲乙。';
const N12 = ['---', 'title: t', '---', '', P12].join('\n');
const r12 = occurrenceFromReadingAnchor(
  N12,
  { block: '第一行软换行 第二行继续写，目标甲乙。', offset: '第一行软换行 第二行继续写，目标'.length },
  '甲乙',
);
assert(r12 === 0, '⑫ 软换行段落可匹配');

// ⑬ 完全相同的重复段落：有前后文时按前后文消歧
const DUP = '完全相同的重复段落，里面有目标词甲乙。';
const N13 = ['---', 'title: t', '---', '', '开头段落，前面的话。', '', DUP, '', '中间隔开的段落。', '', DUP].join('\n');
const r13a = occurrenceFromReadingAnchor(N13, { block: DUP, offset: DUP.indexOf('甲乙') }, '甲乙');
const r13b = occurrenceFromReadingAnchor(
  N13,
  { block: DUP, offset: DUP.indexOf('甲乙'), prev: '中间隔开的段落。' },
  '甲乙',
);
assert(r13a === null, '⑬ 重复段落无上下文 → null（不瞎猜）');
assert(r13b === 1, '⑬ 前一段对得上 → 定位后一处');

// ⑭ 前一段对不上 → null（不前移到错误段落）
const r14 = occurrenceFromReadingAnchor(
  N13,
  { block: DUP, offset: DUP.indexOf('甲乙'), prev: '和哪段都不一样的话。' },
  '甲乙',
);
assert(r14 === null, '⑭ 前后文都对不上 → null');

// ⑮ 防重复高亮要按「所选那一处」判断，而不是按「前面已有几处高亮」推断：
//    修复后的形态是开头段未高亮、结尾段已高亮；若按数量，开头段会被误判为已高亮而无法再标。
const NH = ['---', 'title: t', '---', '', PARA_A, '', '中间隔开的段落。', '', `==${SEL}==而不懈收束。`].join('\n');
assert(isOccurrenceHighlighted(NH, SEL, 0) === false, '⑮ 未包裹的第一处 → 未高亮');
assert(isOccurrenceHighlighted(NH, SEL, 1) === true, '⑮ 已包裹的第二处 → 已高亮');
assert(isOccurrenceHighlighted(NH, SEL, 5) === false, '⑮ 越界 occurrence → 未高亮');

// ⑯ 删除：只拆「所选那一处」的那对 ==，不能按「所有 ==text== 对里数第几个」定位
//    （高亮不从第一处开始时，按对计数会找不到，最后退化成删掉裸文字——句子少词）
const unwrapped = unwrapHighlightAtOccurrence(NH, SEL, 1);
assert(unwrapped !== null && unwrapped.includes(PARA_A + '\n'), '⑯ 析构后开头段原样保留');
assert(unwrapped !== null && unwrapped.split('\n')[8] === `${SEL}而不懈收束。`, '⑯ 结尾段的 == 已拆掉、文字保留');
assert(unwrapped !== null && (unwrapped.split('==').length - 1) === 0, '⑯ 全文无残留 ==');
assert(unwrapHighlightAtOccurrence(NH, SEL, 0) === null, '⑯ 第一处本来就没高亮 → null');



console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
