// 整段高亮里的字词批注：写入与删除的回归测试
//
// 回归场景一：整段高亮后，对段内某个字词 AI 解释并「写入批注」——侧边栏有批注，
//             原文里既没有这条批注的气泡，整段高亮也消失了。
// 回归场景二：把整段高亮在侧边栏删除后，原文里的高亮还在。
//
// 根因一：旧写入路径把内层包裹直接塞进外层 —— ==A ==字词==%% 批注 %% B==。
//         Obsidian 的 mark 规则显式拒绝 ==== 连写、且要求开定界符后/闭定界符前都不是空白，
//         于是外层整段高亮解析失败（高亮消失），字词也不落进任何 <mark>（没有气泡可挂）。
// 根因二：旧解包路径的纯文本视图把 %% 批注 %% 当成可见文本，标注文本映射不回原文区域；
//         嵌套形态又让所有精确/模糊回退都落空，于是 == 留在正文里。
//
// 期望形态：==左段==%% %%==字词==%% 批注 %%右段==
//   · 三段各自成对，段间用空注释隔开（空注释渲染为空，且能打断 ==== 连写）
import { MarkdownPatcher } from '../src/patcher';
import { normalizeNestedHighlights, sameVisibleText, findNthVisibleIndex, findNthIndexOutsideComments, getCommentSpans } from '../src/editor';
import type { Annotation } from '../src/types';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

const AI_TEXT = '**生词**：指阅读中遇到的、不认识或不熟悉的词。';
const AI_PLAIN = '生词：指阅读中遇到的、不认识或不熟悉的词。';
const PARA = '这是一段完整的文字，中间有生词需要解释，结尾还有别的内容。';
const P1 = '这是一段完整的文字，中间有';
const P2 = '需要解释，结尾还有别的内容。';

function makeEnv(content: string, annotations: Annotation[] = []) {
  let fileContent = content;
  const anns: Annotation[] = annotations.map(a => ({ ...a }));
  const plugin: any = {
    app: {
      workspace: {
        getActiveFile: () => ({ path: 'note.md' }),
        getLeavesOfType: () => [],
        getActiveViewOfType: () => null,
        getActiveView: () => null,
      },
      vault: {
        read: async () => fileContent,
        cachedRead: async () => fileContent,
        modify: async (_f: unknown, text: string) => { fileContent = text; },
      },
    },
    store: {
      load: async () => ({ fileId: 'note.md', annotations: anns.map(a => ({ ...a })) }),
      addAnnotation: async (_p: string, a: Annotation) => { anns.push({ ...a }); },
      updateAnnotation: async (_p: string, a: Annotation) => {
        const i = anns.findIndex(x => x.id === a.id);
        if (i !== -1) anns[i] = { ...a };
      },
      deleteAnnotation: async (_p: string, id: string) => {
        const i = anns.findIndex(x => x.id === id);
        if (i !== -1) anns[i].deletedAt = Date.now();
      },
    },
    settings: {},
    generateId: () => 'id-' + Math.random().toString(36).slice(2, 8),
    refreshSidebar: () => {},
  };
  const patcher: any = new MarkdownPatcher(plugin);
  patcher.injectCommentBubbles = () => Promise.resolve();
  return { patcher, content: () => fileContent, annotations: () => anns };
}

/** 按 Obsidian mark 规则粗解 == 对：拒绝 ====、拒绝空白贴定界符 */
function marks(content: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i + 1 < content.length) {
    if (content.startsWith('==', i) && !content.startsWith('====', i)) {
      const close = content.indexOf('==', i + 2);
      if (close === -1) break;
      const inner = content.slice(i + 2, close);
      if (inner && !/^\s/.test(inner) && !/\s$/.test(inner) && !inner.includes('==')) out.push(inner);
      i = close + 2;
      continue;
    }
    i++;
  }
  return out;
}

async function main() {
  // ── ① 整段高亮 → 段内字词 AI 写入批注：三段合法包裹，字词单独成 mark ──
  {
    const env = makeEnv(`==${PARA}==`, [
      { id: 'h1', type: 'highlight', text: PARA, occurrence: 0, createdAt: 1 },
    ]);
    const ok = await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    assert(ok, '① 写入成功');
    assert(
      env.content() === `==${P1}==%% %%==生词==%% ${AI_PLAIN} %%==${P2}==`,
      '① 拆成「左段 / 字词 / 右段」三段，空注释分隔',
      JSON.stringify(env.content())
    );
    assert(!env.content().includes('===='), '① 不产生 ==== 连写', env.content());
    assert(
      JSON.stringify(marks(env.content())) === JSON.stringify([P1, '生词', P2]),
      '① 按内核规则解析出 3 个 mark，字词自己一个（气泡有落点）',
      JSON.stringify(marks(env.content()))
    );
    const word = env.annotations().find(a => a.type === 'comment');
    assert(word?.text === '生词' && word?.comment === AI_PLAIN, '① 字词批注落库且 comment 为纯文本',
      JSON.stringify(word));
    assert(env.annotations().find(a => a.id === 'h1')?.text === PARA, '① 整段高亮记录未被改写');
  }

  // ── ② 删除整段高亮：清掉外层两对 ==，保留字词自己的包裹与批注 ──
  {
    const env = makeEnv(`==${PARA}==`, [
      { id: 'h1', type: 'highlight', text: PARA, occurrence: 0, createdAt: 1 },
    ]);
    await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    await env.patcher.deleteAnnotation('h1');
    assert(
      env.content() === `${P1}==生词==%% ${AI_PLAIN} %%${P2}`,
      '② 整段高亮已清除，字词的高亮与批注保留，分隔标记一并清掉',
      JSON.stringify(env.content())
    );
    assert(env.annotations().find(a => a.id === 'h1')?.deletedAt, '② 整段高亮记录已删除');
    assert(
      JSON.stringify(marks(env.content())) === JSON.stringify(['生词']),
      '② 剩下唯一 mark 是字词本身',
      JSON.stringify(marks(env.content()))
    );
  }

  // ── ③ 删除字词批注：断面合并回整段高亮 ──
  {
    const env = makeEnv(`==${PARA}==`, [
      { id: 'h1', type: 'highlight', text: PARA, occurrence: 0, createdAt: 1 },
    ]);
    await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    const word = env.annotations().find(a => a.type === 'comment')!;
    await env.patcher.deleteAnnotation(word.id);
    assert(env.content() === `==${PARA}==`, '③ 段落恢复成一整对 ==…==（不留空洞与分隔标记）',
      JSON.stringify(env.content()));
  }

  // ── ④ 段内加高亮（非批注）同样拆段，删掉后段落复原 ──
  {
    const env = makeEnv(`==${PARA}==`, [
      { id: 'h1', type: 'highlight', text: PARA, occurrence: 0, createdAt: 1 },
    ]);
    await env.patcher.addHighlight('生词', null, true, 0);
    assert(
      env.content() === `==${P1}==%% %%==生词==%% %%==${P2}==`,
      '④ 段内高亮拆成三段，段间都有空注释',
      JSON.stringify(env.content())
    );
    const word = env.annotations().find(a => a.text === '生词')!;
    await env.patcher.deleteAnnotation(word.id);
    assert(env.content() === `==${PARA}==`, '④ 删除段内高亮后段落复原', JSON.stringify(env.content()));
  }

  // ── ⑤ 旧版写坏的形态（==A==字词==%% 批注 %%B==）再写入：自动修正 ──
  {
    const legacy = `==${P1}==生词==%% 旧批注 %%${P2}==`;
    const env = makeEnv(legacy, [
      { id: 'h1', type: 'highlight', text: PARA, occurrence: 0, createdAt: 1 },
      { id: 'a1', type: 'comment', text: '生词', comment: '旧批注', occurrence: 0, createdAt: 2 },
    ]);
    const ok = await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    assert(ok, '⑤ 旧畸形文本里写入成功');
    assert(
      env.content() === `==${P1}==%% %%==生词==%% ${AI_PLAIN} %%==${P2}==`,
      '⑤ 畸形形态被修正成合法分段，旧批注被替换',
      JSON.stringify(env.content())
    );
    assert(!env.content().includes('旧批注'), '⑤ 旧批注内容不残留', env.content());
    assert(env.annotations().length === 2, '⑤ 不新增重复条目', String(env.annotations().length));
  }

  // ── ⑥ 旧版写坏的形态直接删整段高亮：高亮必须清掉，字词包裹保留 ──
  {
    const legacy = `==${P1}==生词==%% 旧批注 %%${P2}==`;
    const env = makeEnv(legacy, [
      { id: 'h1', type: 'highlight', text: PARA, occurrence: 0, createdAt: 1 },
      { id: 'a1', type: 'comment', text: '生词', comment: '旧批注', occurrence: 0, createdAt: 2 },
    ]);
    await env.patcher.deleteAnnotation('h1');
    assert(
      env.content() === `${P1}==生词==%% 旧批注 %%${P2}`,
      '⑥ 畸形形态也只剩字词自己的包裹（「删除后高亮还在」回归已修）',
      JSON.stringify(env.content())
    );
  }

  // ── ⑦ 修正函数幂等，且不误伤正常文档 ──
  {
    const clean = `==${PARA}==`;
    assert(normalizeNestedHighlights(clean) === clean, '⑦ 正常整段高亮原样不动', normalizeNestedHighlights(clean));
    const split = `==${P1}==%% %%==生词==%% ${AI_PLAIN} %%==${P2}==`;
    assert(normalizeNestedHighlights(split) === split, '⑦ 合法分段形态原样不动', normalizeNestedHighlights(split));
    const legacy = `==${P1}==生词==%% 旧批注 %%${P2}==`;
    const once = normalizeNestedHighlights(legacy);
    assert(once === split.replace(AI_PLAIN, '旧批注'), '⑦ 畸形形态被改写为分段形态', JSON.stringify(once));
    assert(normalizeNestedHighlights(once) === once, '⑦ 修正幂等', JSON.stringify(normalizeNestedHighlights(once)));
  }

  // ── ⑧ 段外文本不受影响：前后文保持原样 ──
  {
    const env = makeEnv(`前文。\n\n==${PARA}==\n\n后文。`, [
      { id: 'h1', type: 'highlight', text: PARA, occurrence: 0, createdAt: 1 },
    ]);
    await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    assert(
      env.content() === `前文。\n\n==${P1}==%% %%==生词==%% ${AI_PLAIN} %%==${P2}==\n\n后文。`,
      '⑧ 前后文与换行保持原样',
      JSON.stringify(env.content())
    );
    await env.patcher.deleteAnnotation('h1');
    assert(env.content() === `前文。\n\n${P1}==生词==%% ${AI_PLAIN} %%${P2}\n\n后文。`,
      '⑧ 删整段后前后文仍原样', JSON.stringify(env.content()));
  }

  // ── ⑨ 旧畸形形态：字词落在整段末尾（==A==词==%% c %%==）──
  {
    const A = '这是一段文字，末尾有';
    const legacy = `==${A}==生词==%% 旧批注 %%==`;
    const env = makeEnv(legacy, [
      { id: 'h1', type: 'highlight', text: `${A}生词`, occurrence: 0, createdAt: 1 },
      { id: 'a1', type: 'comment', text: '生词', comment: '旧批注', occurrence: 0, createdAt: 2 },
    ]);
    await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    assert(
      env.content() === `==${A}==%% %%==生词==%% ${AI_PLAIN} %%`,
      '⑨ 段末字词的畸形形态被修正，旧批注被替换',
      JSON.stringify(env.content())
    );
    await env.patcher.deleteAnnotation('h1');
    assert(env.content() === `${A}==生词==%% ${AI_PLAIN} %%`,
      '⑨ 删整段后只剩字词包裹', JSON.stringify(env.content()));
  }

  // ── ⑩ 空白的处理：定界符不能贴空白，空格留在包裹外（英文整段）──
  {
    const en = 'The word is here';
    const env = makeEnv(`==${en}==`, [
      { id: 'h1', type: 'highlight', text: en, occurrence: 0, createdAt: 1 },
    ]);
    await env.patcher.writeAIAnnotation('word', AI_TEXT, 0);
    assert(
      env.content() === `==The== ==word==%% ${AI_PLAIN} %% ==is here==`,
      '⑩ 空格留在包裹外，段落文字不变',
      JSON.stringify(env.content())
    );
    assert(
      JSON.stringify(marks(env.content())) === JSON.stringify(['The', 'word', 'is here']),
      '⑩ 三个 mark 都合法（开/闭定界符都没贴空白）',
      JSON.stringify(marks(env.content()))
    );
  }

  // ── ⑪ 批注正文里也提到同一个词：写入必须落在可见处，不能插进旧批注内部 ──
  // 回归场景三：第二条 AI 批注把 ==词==%% 新批注 %% 插进了前一条批注的正文里，
  // 提前闭合了前一条注释，后半条 AI 回答整段泄漏成笔记正文。
  {
    const A = '前半句解释';
    const B = '，后半句还有内容。';
    const OLD = '这条批注里提到生词和生词两次';
    const content = `==${A}==%% %%==解释==%% ${OLD} %%==生词${B}==`;
    const env = makeEnv(content, [
      { id: 'a0', type: 'comment', text: '解释', comment: OLD, occurrence: 0, createdAt: 1 },
    ]);
    const ok = await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    assert(ok, '⑪ 写入成功');
    assert(
      env.content() === `==${A}==%% %%==解释==%% ${OLD} %%==生词==%% ${AI_PLAIN} %%==${B}==`,
      '⑪ 落点是可见的字词段，旧批注正文一字未动',
      JSON.stringify(env.content())
    );
    assert(env.content().includes(OLD), '⑪ 旧批注内容仍完整可见于注释内', env.content());
    assert(
      JSON.stringify(marks(env.content())) === JSON.stringify([A, '解释', '生词', B]),
      '⑪ 解析出 4 个合法 mark，没有在注释里另起包裹',
      JSON.stringify(marks(env.content()))
    );
  }

  // ── ⑫ 字词已有批注、且更早的批注正文里也提到该词：只替换自己的旧标记 ──
  {
    const A = '前半句解释';
    const B = '，后半句还有内容。';
    const OLD = '这条批注里提到生词和生词两次';
    const content = `==${A}==%% %%==解释==%% ${OLD} %%==生词==%% 旧词批注 %%==${B}==`;
    const env = makeEnv(content, [
      { id: 'a0', type: 'comment', text: '解释', comment: OLD, occurrence: 0, createdAt: 1 },
      { id: 'a1', type: 'comment', text: '生词', comment: '旧词批注', occurrence: 0, createdAt: 2 },
    ]);
    const ok = await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    assert(ok, '⑫ 更新成功');
    assert(
      env.content() === `==${A}==%% %%==解释==%% ${OLD} %%==生词==%% ${AI_PLAIN} %%==${B}==`,
      '⑫ 只替换自己的旧批注标记，更早的批注不受影响',
      JSON.stringify(env.content())
    );
    assert(env.annotations().length === 2, '⑫ 不新增重复条目', String(env.annotations().length));
  }

  // ── ⑬ 目标只出现在注释里（可见处没有）：拒绝写入，笔记与数据都不动 ──
  {
    const A = '前半句解释';
    const B = '，后半句还有内容。';
    const OLD = '这条批注里提到生词一次';
    const content = `==${A}==%% %%==解释==%% ${OLD} %%==${B}==`;
    const env = makeEnv(content, [
      { id: 'a0', type: 'comment', text: '解释', comment: OLD, occurrence: 0, createdAt: 1 },
    ]);
    await env.patcher.writeAIAnnotation('生词', AI_TEXT, 0);
    assert(env.content() === content, '⑬ 笔记原样未动（不会把标记插进注释）', JSON.stringify(env.content()));
    assert(env.annotations().length === 1, '⑬ 不产生无落点的幻影批注', String(env.annotations().length));
  }

  // ── ⑭ 可见文本不变量 / 注释感知定位的单元断言 ──
  {
    const healthy = `==${P1}==%% %%==生词==%% ${AI_PLAIN} %%==${P2}==`;
    assert(sameVisibleText(healthy, `==${PARA}==`), '⑭ 合法分段与整段高亮的可见文本相同');
    const damaged = `${P1}%% %%==生词==%% 半截批注 %%泄漏出来的批注后半段${P2}`;
    assert(!sameVisibleText(`==${PARA}==`, damaged), '⑭ 标记插进注释导致的泄漏能被保险拦下');
    const withComment = `${P1}%% 这条批注提到生词 %%${P2}`;
    assert(
      findNthVisibleIndex(withComment, '生词', 1) === -1,
      '⑭ findNthVisibleIndex 跳过注释内部的同文本'
    );
    assert(
      findNthIndexOutsideComments(`${P1}==生词==%% 批注 %%${P2}`, '==生词==%% 批注 %%', 1) === P1.length,
      '⑭ 删除锚点允许向后包住注释（起点可见即可）'
    );
    assert(
      getCommentSpans(`a%% c %%b\nc%% d %%e`).length === 2,
      '⑭ 注释区间按行配对，两个独立注释各算一段'
    );
    assert(
      getCommentSpans('a%% 未闭合\nb%% c %%').every(([s]) => s > 0),
      '⑭ 跨行的 %% 不当作闭合（内联注释不跨行）'
    );
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

void main();
