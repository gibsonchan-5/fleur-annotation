// AI「写入批注」回归测试
//
// 真机故障：对某个字词 AI 解释后点「写入批注」，右侧边栏有批注，
// 但原文中该字词没有高亮、没有批注气泡。
//
// 根因一：AI 面板只带文本不带 occurrence，writeAIAnnotation 恒按第 0 处包裹 ——
//         同文本多次出现时 == 包裹写到全文第一处，用户所选那一处无高亮无气泡。
// 根因二：writeAIAnnotation 的既有批注匹配用了双向 includes 且无长度约束 ——
//         短词会被「包含该词的长句旧批注」劫持，AI 批注嫁接到旧批注上，
//         字词本身永远不被包裹。
import { MarkdownPatcher } from '../src/patcher';
import type { Annotation } from '../src/types';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

interface Env {
  patcher: any;
  content: () => string;
  annotations: () => Annotation[];
}

function makeEnv(content: string, annotations: Annotation[] = []): Env {
  let fileContent = content;
  const anns: Annotation[] = annotations.map(a => ({ ...a }));
  const plugin: any = {
    app: {
      workspace: {
        getActiveFile: () => ({ path: 'note.md' }),
        getLeavesOfType: () => [],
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
    },
    settings: {},
    generateId: () => 'id-' + Math.random().toString(36).slice(2, 8),
    refreshSidebar: () => {},
  };
  const patcher: any = new MarkdownPatcher(plugin);
  patcher.injectCommentBubbles = () => Promise.resolve();
  return { patcher, content: () => fileContent, annotations: () => anns };
}

const AI_TEXT = '**生词**：指阅读中遇到的、不认识或不熟悉的词。\n\n- 要点一\n- 要点二';
const AI_PLAIN = '生词：指阅读中遇到的、不认识或不熟悉的词。 要点一 要点二';

async function main() {
  // ── 场景 1：干净文档，字词只出现一次 → 正常建批注（基线，不该被修坏）──
  {
    const env = makeEnv('这是一段文字，其中有一个生词需要解释。');
    const ok = await env.patcher.writeAIAnnotation('生词', AI_TEXT);
    assert(ok, '① 干净文档写入成功');
    assert(env.content().includes('==生词==%%'), '① 原文被 ==包裹== 并带批注标记', env.content());
    assert(env.annotations().length === 1 && env.annotations()[0].type === 'comment', '① 侧边栏生成一条批注');
    assert(env.annotations()[0]?.commentMd === AI_TEXT, '① 原始 Markdown 保留（commentMd）',
      JSON.stringify(env.annotations()[0]?.commentMd));
    assert(env.annotations()[0]?.comment === AI_PLAIN, '① 文件标记源 comment 为剥离后的纯文本',
      JSON.stringify(env.annotations()[0]?.comment));
  }

  // ── 场景 2：同文本出现两次，用户选的是第 2 处（occurrence=1）──
  //     修复前：包裹落在全文第 1 处，用户所选处无高亮无气泡
  {
    const env = makeEnv('第一个苹果在桌上。第二个苹果在篮子里。');
    const ok = await env.patcher.writeAIAnnotation('苹果', AI_TEXT, 1);
    assert(ok, '② 重复词写入成功');
    const idx = env.content().indexOf('==苹果==');
    assert(idx > env.content().indexOf('第二个'), '② 包裹落在用户所选的第 2 处', env.content());
    assert(env.annotations()[0]?.occurrence === 1, '② 批注记录 occurrence=1',
      JSON.stringify(env.annotations()[0]));
  }

  // ── 场景 3：文档里已有「包含该词的长句」旧批注 → 短词不能被劫持 ──
  //     修复前：includes 双向匹配命中长句批注，AI 批注嫁接过去，字词本身不被包裹
  {
    const env = makeEnv(
      '这句话里有一个苹果需要解释。苹果很有营养。',
      [{ id: 'a1', type: 'comment', text: '这句话里有一个苹果需要解释', comment: '旧批注内容', occurrence: 0, createdAt: 1 }],
    );
    const ok = await env.patcher.writeAIAnnotation('苹果', AI_TEXT, 1);
    assert(ok, '③ 有旧长句批注时写入成功');
    assert(env.content().includes('==苹果==%%'), '③ 字词自己获得高亮包裹', env.content());
    const old = env.annotations().find(a => a.id === 'a1');
    assert(old?.comment === '旧批注内容', '③ 旧长句批注内容不被改写', JSON.stringify(old));
    assert(env.annotations().length === 2, '③ 新建一条字词批注', JSON.stringify(env.annotations().map(a => a.text)));
  }

  // ── 场景 4：引号差异的近相等文本仍走「更新旧批注」路径（不应被长度约束误杀）──
  {
    const env = makeEnv(
      '前文。==「生词」==%% 旧批注 %%后文。',
      [{ id: 'a1', type: 'comment', text: '「生词」', comment: '旧批注', occurrence: 0, createdAt: 1 }],
    );
    const ok = await env.patcher.writeAIAnnotation('生词', AI_TEXT);
    assert(ok, '④ 引号差异近相等文本写入成功');
    const old = env.annotations().find(a => a.id === 'a1');
    assert(old?.comment !== '旧批注', '④ 旧批注被更新为 AI 内容', JSON.stringify(old));
    assert(env.content().includes('%% ' + AI_PLAIN + ' %%'), '④ 文件内旧标记被替换', env.content());
    assert(env.annotations().length === 1, '④ 不产生重复条目');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

void main();
