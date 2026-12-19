// 批注内容单行契约回归测试（多行批注曾泄漏进正文）
//
// 现象：批注输入含换行（textarea 回车/粘贴），落盘写成 ==文本==%% 第一行
//       第二行 %%，Obsidian 内联注释不能跨行 → 开/闭 %% 渲染成字面量，
//       注释内容整段泄漏成正文；且删除/更新按单行标记精确匹配，永远匹配不上。
//
// 契约（types.ts Annotation.comment）：comment 是剥离后的单行纯文本——
//       文件内 %%…%% 标记与删除匹配的事实来源。所有写入点必须先归一。
import { toSingleLine } from '../src/editor';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

// 换行 → 空格，连续空白压成单空格，首尾裁掉
assert(
  toSingleLine('第一行示例文本。\n第二行示例文本！') ===
  '第一行示例文本。 第二行示例文本！',
  '换行压成空格'
);
assert(
  toSingleLine('第一行\r\n第二行\r第三行') === '第一行 第二行 第三行',
  'CRLF / CR 一并压掉'
);
assert(
  toSingleLine('  多  空白\t\t缩进  ') === '多 空白 缩进',
  '连续空白压成单空格 + 首尾裁剪'
);
assert(toSingleLine('已经\n是单行') !== undefined && !toSingleLine('已经\n是单行').includes('\n'), '结果不含任何换行');
assert(toSingleLine('') === '' && toSingleLine('\n \n') === '', '空串 / 纯空白 → 空串');
assert(
  toSingleLine('公式 a %% b %% c') === '公式 a b c',
  '内容自带的 %% 被剔除（否则会在注释内部提前闭合、后半截泄漏成正文）'
);

// 事故输入形态：多行文本里夹着内联 %% 占位符，落盘前必须被归一，才能安全拼进 %% … %%
const rawInput = '第一行示例文本。\n第二行示例文本，包含 % 与 %% 占位符号。';
const single = toSingleLine(rawInput);
assert(!single.includes('\n'), '该输入归一后无换行');
assert(
  `==文本==%% ${single} %%`.split('\n').length === 1,
  '归一后拼出的标记是单行'
);

console.log(fail === 0 ? `\n${pass} passed` : `\n${fail} FAILED, ${pass} passed`);
if (fail > 0) process.exit(1);
