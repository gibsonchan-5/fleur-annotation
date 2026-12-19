// 移动端 AI 传输回归测试：Key 首尾空白归一 / 原生 fetch 失败时降级 requestUrl / HTTP 错误不降级
import { __setRequestUrlHandler } from 'obsidian';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

const { AIService, normalizeApiKey, extractResponseText } = await import('../src/ai-service');

function makePlugin(over: Record<string, unknown> = {}) {
  return {
    settings: {
      aiProvider: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-demo-key',
      model: 'qwen-plus',
      temperature: 0.7, maxTokens: 800, topP: 0.95, aiWebSearch: false,
      ...over,
    },
  } as any;
}

console.log('\n═══ 1. API Key 规范化 ═══');
{
  assert(normalizeApiKey('  sk-abc\n') === 'sk-abc', '去除首尾空白与换行（移动端粘贴常见）');
  assert(normalizeApiKey(undefined) === '' && normalizeApiKey('   ') === '', '空白 Key 归一为空串');
  assert(extractResponseText('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n') === '你好', 'SSE 文本解析');
  assert(extractResponseText('{"choices":[{"message":{"content":"整段"}}]}') === '整段', '普通 JSON 解析');
}

console.log('\n═══ 2. 原生 fetch 被拦 → requestUrl 兜底 ═══');
{
  const calls: any[] = [];
  (globalThis as any).fetch = async () => { throw new TypeError('Failed to fetch'); };
  __setRequestUrlHandler(async (req: any) => {
    calls.push(req);
    return {
      status: 200,
      text: 'data: {"choices":[{"delta":{"content":"千问"}}]}\n\ndata: {"choices":[{"delta":{"content":"可用"}}]}\n\ndata: [DONE]\n',
    };
  });
  let out = '';
  let err = '';
  await new AIService(makePlugin({ apiKey: ' sk-demo-key\n' }))
    .streamChat([{ role: 'user', content: 'hi' }], (c) => { out += c; }, undefined, (e) => { err = e; });
  assert(calls.length === 1, 'fetch 失败后调用 requestUrl 一次');
  assert(calls[0]?.url === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', 'requestUrl 终点正确');
  assert(calls[0]?.headers?.Authorization === 'Bearer sk-demo-key', `Authorization 已 trim（实际 ${JSON.stringify(calls[0]?.headers?.Authorization)}）`);
  const body = JSON.parse(calls[0]?.body ?? '{}');
  assert(body.stream === false, 'requestUrl 兜底用非流式请求');
  assert(body.model === 'qwen-plus', '模型透传 qwen-plus');
  assert(out === '千问可用', `兜底解析出正文（实际：${out}）`);
  assert(err === '', '兜底成功不报错');
}

console.log('\n═══ 3. HTTP 业务错误不降级 / 错误信息透出 ═══');
{
  let reqCalls = 0;
  __setRequestUrlHandler(async () => { reqCalls++; return { status: 401, text: '{"error":{"message":"Incorrect API key"}}' }; });
  (globalThis as any).fetch = async () => ({
    ok: false, status: 401,
    text: async () => '{"error":{"message":"Incorrect API key"}}',
  });
  let err = '';
  await new AIService(makePlugin())
    .streamChat([{ role: 'user', content: 'hi' }], () => {}, undefined, (e) => { err = e; });
  assert(reqCalls === 0, 'fetch 拿到 401 时不重复请求');
  assert(err.includes('401') && err.includes('Incorrect API key'), `把服务端错误如实透出（实际：${err}）`);

  // 原生 fetch 网络失败 + requestUrl 返回 401（如 Key 错误）
  (globalThis as any).fetch = async () => { throw new TypeError('Failed to fetch'); };
  __setRequestUrlHandler(async () => ({ status: 401, text: '{"error":{"message":"Invalid API-key"}}' }));
  err = '';
  await new AIService(makePlugin())
    .streamChat([{ role: 'user', content: 'hi' }], () => {}, undefined, (e) => { err = e; });
  assert(err.includes('401') && err.includes('Invalid API-key'), `兜底路径的 401 也透出（实际：${err}）`);
}

console.log('\n═══ 4. 未配置 Key 的提示更明确 ═══');
{
  let err = '';
  await new AIService(makePlugin({ apiKey: '   ' }))
    .streamChat([{ role: 'user', content: 'hi' }], () => {}, undefined, (e) => { err = e; });
  assert(err.includes('未配置 API Key'), `空 Key 提示可定位（实际：${err}）`);
}

__setRequestUrlHandler(null);
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
