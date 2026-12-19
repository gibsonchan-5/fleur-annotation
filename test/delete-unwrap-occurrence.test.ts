// 侧边栏删除后「批注没了，高亮还在」回归测试
// 回归场景：同一标注文本在正文出现多处，目标批注挂在后面某一处（occurrence 较大），
// 解包正则曾把整条长批注写进模式（全文仅 1 处匹配），却仍按 occurrence 取对应序号 →
// 所有精确路径落空，最后兜底只删了 %%批注%%、留下 ==标注文本==。
import { MarkdownPatcher } from '../src/patcher';
import type { Annotation } from '../src/types';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

const COMMENT = '「示例词」读音与释义占位说明：shì lì cí（示例注音） —— 仅用于回归测试的虚构批注内容。';

function makePatcher(): any {
  const plugin: any = {
    app: {
      workspace: { getActiveFile: () => ({ path: 'note.md' }), getLeavesOfType: () => [] },
      vault: { read: async () => '', modify: async () => {} },
    },
    store: { load: async () => ({ fileId: 'note.md', annotations: [] }) },
    settings: {},
    refreshSidebar: () => {},
  };
  return new MarkdownPatcher(plugin);
}

function ann(occurrence: number, comment = COMMENT): Annotation {
  return {
    id: 'a1', type: 'comment', text: '示例词', color: '#FFC107',
    comment, occurrence, createdAt: 1, updatedAt: 1,
  } as Annotation;
}

function main() {
  const patcher = makePatcher();
  const bare = '开头示例词，目录示例词，正文示例词，目标示例词出现最多，文末还有示例词。';
  const wrapped = bare.replace('目标示例词', `目标==示例词==%% ${COMMENT} %%`);

  // ① occurrence=3（第 4 处出现）也应完整解包，批注正文与高亮一起消失
  const out = patcher.tryUnwrapRaw(wrapped, ann(3), 3, []);
  assert(out === bare, '① 删除后 ==示例词== 与 %%批注%% 一并移除', out);
  assert(!out.includes('==') && !out.includes('%%'), '① 无残留标记');
  assert((out.match(/示例词/g) || []).length === 5, '① 可见正文一处不少');

  // ② occurrence=0 不被回归影响
  const out0 = patcher.tryUnwrapRaw(wrapped, ann(0), 0, []);
  assert(out0 === bare, '② occurrence=0 同样完整解包', out0);

  // ③ 同文多处各自带不同批注：唯一模式重试不能误拆别人的高亮
  const COMMENT2 = '这是另一条完全不同的批注内容 + 另一处区分。';
  const two = `第一段==示例词==%% ${COMMENT} %%结束；第二段==示例词==%% ${COMMENT2} %%结束。`;
  const out2 = patcher.tryUnwrapRaw(two, ann(1, COMMENT2), 1, []);
  assert(!out2.includes(COMMENT2) && out2.includes(`==示例词==%% ${COMMENT} %%`), '③ 只拆目标批注，不误拆另一条');
  assert(!out2.includes('==示例词==%% ' + COMMENT2), '③ 目标高亮一并解包');

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

main();
