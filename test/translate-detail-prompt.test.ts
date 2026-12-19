// 「AI 翻译 → AI 详解」提示词路由回归测试
//
// 翻译入口是双向的（英→中、中→英），详解提示词必须跟着原文语言走：
// 英文原文要讲音标与句法，中文原文不能要求音标，否则模型会硬套英语模板。
// 断言落在提示词内容层，而不是「函数被调用过」。
import { buildTranslateDetailPrompt } from '../src/ai-prompts';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

const EN = 'The committee, having reviewed the proposal at length, decided to defer its decision until next spring.';
const ZH = '委员会在长时间审议之后，决定将这项提案的裁决推迟到明年春天。';

const en = buildTranslateDetailPrompt(EN);
const zh = buildTranslateDetailPrompt(ZH);

// ── 英文原文：精讲词汇 + 句法 ──
assert(en.includes('音标'), '英文提示词要求标注音标');
assert(en.includes('词') && en.includes('搭配'), '英文提示词覆盖词汇与固定搭配');
assert(en.includes('句法') && en.includes('主干'), '英文提示词要求拆解句法主干');
assert(en.includes('倒装') || en.includes('从句'), '英文提示词点出句法现象');
assert(en.includes('不要重复') && en.includes('译文'), '英文提示词明确不重复译文');
assert(en.includes('Markdown'), '英文提示词要求 Markdown');

// ── 中文原文：讲字词与结构，不套英语模板 ──
assert(!zh.includes('音标'), '中文提示词不得要求音标');
assert(zh.includes('术语') || zh.includes('成语'), '中文提示词覆盖术语/成语');
assert(zh.includes('结构') && zh.includes('主干'), '中文提示词要求拆解句子结构');
assert(zh.includes('不要重复') && zh.includes('译文'), '中文提示词明确不重复译文');
assert(zh.includes('Markdown'), '中文提示词要求 Markdown');

// ── 两条路都不能空 ──
assert(en.length > 100 && zh.length > 100, '两种语言的提示词都有实质内容');
assert(en !== zh, '中英文走不同提示词');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
