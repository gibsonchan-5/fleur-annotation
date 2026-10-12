// 联网搜索请求体形状回归测试
//
// 背景：联网搜索在不同家的落地方式完全不同，发错字段不是「没效果」而是直接 400：
//   · 百炼（DashScope）兼容模式 → 顶层 enable_search + search_options.search_strategy
//     百炼这一条路下还挂着第三方模型（deepseek-v4-* / Moonshot-Kimi-K2-Instruct / MiniMax-M2.1），
//     所以「用不用 enable_search」取决于端点，不取决于模型是谁。
//   · 智谱官方（bigmodel）→ tools 里的 web_search 工具，服务端一次往返完成检索
//   · DeepSeek 官方 / OpenAI / Moonshot → 都不认这些字段，一律不发
//     （Kimi 的 $web_search 内置工具 2026-10-20 下线，且要走 tool_calls 回路，不接）
// 断言口径：把 fetch 拦下来看真实 body，而不是看代码写了什么。
import { AIService, webSearchMode } from '../src/ai-service';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

const DASHSCOPE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

/** 拦下 fetch，返回 { body, headers, url }；响应给一个立刻 done 的空 SSE 流 */
function capture(): { last: any } {
  const box: any = {};
  (globalThis as any).fetch = async (url: string, init: any) => {
    box.last = { url, headers: init.headers, body: JSON.parse(init.body) };
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) },
    };
  };
  return box;
}

async function call(provider: string, baseUrl: string, webSearch: boolean, model = 'x') {
  const box = capture();
  const plugin = {
    settings: {
      aiProvider: provider, baseUrl, apiKey: 'sk-test', model,
      temperature: 0.5, maxTokens: 100, topP: 0.95, aiWebSearch: webSearch,
    },
  };
  const svc = new AIService(plugin as any);
  await svc.streamChat([{ role: 'user', content: '今天北京天气' }], () => {});
  return box.last?.body;
}

// ① 分流函数本身：提供商与 Base URL 两条线索都要认
assert(webSearchMode('qwen', DASHSCOPE) === 'dashscope', '①a 千问 → dashscope');
assert(webSearchMode('dashscope-deepseek', DASHSCOPE) === 'dashscope', '①b 百炼下的 DeepSeek 预设 → dashscope');
assert(webSearchMode('openai', DASHSCOPE) === 'dashscope', '①c 提供商选 OpenAI 但手填百炼地址 → dashscope');
assert(webSearchMode('zhipu', 'https://open.bigmodel.cn/api/paas/v4') === 'zhipu', '①d 智谱 → zhipu');
assert(webSearchMode('deepseek', 'https://api.deepseek.com/v1') === 'none', '①e DeepSeek 官方 → none');
assert(webSearchMode('moonshot', 'https://api.moonshot.cn/v1') === 'none', '①f Moonshot → none');

// ② 百炼：enable_search + turbo 策略，且绝不带 tools
const b2 = await call('qwen', DASHSCOPE, true);
assert(b2.enable_search === true && b2.search_options?.search_strategy === 'turbo', '②a 百炼发 enable_search + turbo');
assert(b2.tools === undefined, '②b 百炼不带 tools');

// ③ 百炼挂第三方模型：同一个开关，DeepSeek 也走 enable_search
const b3 = await call('dashscope-deepseek', DASHSCOPE, true, 'deepseek-v4-flash');
assert(b3.enable_search === true && b3.model === 'deepseek-v4-flash', '③ 百炼 · DeepSeek 走 enable_search');

// ④ DeepSeek 官方开了联网：一个多余字段都不能发（发了会 400）
const b4 = await call('deepseek', 'https://api.deepseek.com/v1', true);
assert(b4.enable_search === undefined && b4.search_options === undefined && b4.tools === undefined,
  '④ DeepSeek 官方不发任何联网字段');

// ⑤ 智谱官方：走 tools 的 web_search，且不发 enable_search
const b5 = await call('zhipu', 'https://open.bigmodel.cn/api/paas/v4', true);
assert(b5.enable_search === undefined, '⑤a 智谱不发 enable_search');
assert(b5.tools?.[0]?.type === 'web_search' && b5.tools[0].web_search?.enable === true,
  '⑤b 智谱发 tools:[web_search enable]', JSON.stringify(b5.tools));

// ⑥ 开关关掉时，任何一家都不带联网字段
const b6a = await call('qwen', DASHSCOPE, false);
const b6b = await call('zhipu', 'https://open.bigmodel.cn/api/paas/v4', false);
assert(b6a.enable_search === undefined && b6b.tools === undefined, '⑥ 关闭后两家都不带联网字段');

// ⑦ 通用字段不受影响
const b7 = await call('qwen', DASHSCOPE, true);
assert(b7.stream === true && b7.model === 'x' && Array.isArray(b7.messages), '⑦ stream/model/messages 照常');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
