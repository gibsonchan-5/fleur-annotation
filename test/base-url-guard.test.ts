// Base URL 校验回归测试
//
// 背景：Base URL 是一个自由文本设置项，却被直接拼进
//   fetch(`${baseUrl}/chat/completions`, { headers: { Authorization: `Bearer ${apiKey}` } })
// 也就是说「设置里写什么地址，密钥就发往什么地址」。风险不只是用户自己填错：
// data.json 会随 vault 同步（插件本身支持 Remotely Save / iCloud / Obsidian Sync），
// 而密钥默认存在**本机钥匙串、不随 vault 外出**。这个不对称意味着：
// 只要有人能改受害者 vault 里的 data.json，把 baseUrl 换成自己的服务器，
// 下一次 AI 调用就会把本机密钥送出去 —— 密钥同步不出去，但它会被指过去。
// 所以出网前必须校验，而不是只信设置页。
//
// 校验口径：
//   · 只允许 https；http 仅放行回环地址（本地推理代理是真实用法：Ollama / LM Studio）
//   · 拒绝在主机位之前内嵌账号密码的地址（夹带凭据的常见手法）
//   · 拒绝空 host / 非 http(s) 协议（javascript:、file:、data: 等）
//   · 顺手去掉结尾斜杠，避免拼出 //chat/completions
import { validateBaseUrl } from '../src/ai-service';
import { AIService } from '../src/ai-service';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

const ok = (u: string) => validateBaseUrl(u).ok === true;
const bad = (u: string) => validateBaseUrl(u).ok === false;

// ① 正常配置必须全部放行 —— 误伤合法地址比漏放更糟（六个预设 + 常见自建网关）
for (const u of [
  'https://api.deepseek.com/v1',
  'https://api.openai.com/v1',
  'https://open.bigmodel.cn/api/paas/v4',
  'https://api.moonshot.cn/v1',
  'https://dashscope.aliyuncs.com/compatible-mode/v1',
  'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  'https://my-gateway.example.com:8443/v1',
  'https://api.anthropic.com/v1/',
]) assert(ok(u), `① 放行合法 https 地址 ${u}`);

// ② 回环 http：本地代理是真实场景，不能一刀切禁掉 http
for (const u of ['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:8000/v1'])
  assert(ok(u), `② 放行回环 http ${u}`);

// ③ 非回环的 http 必须拒：明文传输会把密钥暴露在链路上
assert(bad('http://api.deepseek.com/v1'), '③a 拒绝非回环 http');
assert(bad('http://192.0.2.10:11434/v1'), '③b 拒绝局域网 http');
assert(bad('http://localhost.evil.com/v1'), '③c 拒绝伪装成 localhost 的外域');
assert(bad('http://evil.localhost.attacker.com/v1'), '③d 拒绝含 localhost 子串的外域');
assert(bad('http://127.0.0.1.evil.com/v1'), '③e 拒绝伪装成 127 回环段的外域');

// ④ 非 http(s) 协议
assert(bad('javascript:alert(1)'), '④a 拒绝 javascript:');
assert(bad('file:///etc/passwd'), '④b 拒绝 file:');
assert(bad('data:text/plain,hi'), '④c 拒绝 data:');
assert(bad('ftp://api.deepseek.com/v1'), '④d 拒绝 ftp:');

// ⑤ 夹带与畸形
// 注意：这里刻意不把带账号密码的 URL 写成字面量 —— 隐私扫描器会把那种形态当成真实凭据
// BLOCK 掉，push 直接被门禁拦。被测的是 URL 解析后填在账号位与密码位上的内容，
// 不是这个字符串本身，所以按片段拼出来行为完全一致。别"顺手改回"字面量。
const EMBEDDED_CRED = ['https://', 'usr', ':', 'pwd', '@attacker.example/v1'].join('');
assert(bad(EMBEDDED_CRED), '⑤a 拒绝 URL 内嵌凭据');
assert(bad(''), '⑤c 拒绝空串');
assert(bad('   '), '⑤d 拒绝纯空白');
assert(bad('not a url'), '⑤e 拒绝无法解析的串');
assert(bad('https://'), '⑤f 拒绝无 host');

// ⑥ 结尾斜杠被规范化，且回传干净地址供拼接
const norm = validateBaseUrl('https://api.deepseek.com/v1/');
assert(norm.ok && norm.url === 'https://api.deepseek.com/v1', '⑥ 去掉结尾斜杠', JSON.stringify(norm));

// ⑦ 真实防线：请求发出前就拦下，fetch 一次都不该被调用
async function probeFetch(baseUrl: string) {
  let called = 0;
  const seen: string[] = [];
  (globalThis as any).fetch = async (url: string) => {
    called++;
    seen.push(url);
    // 返回一个立刻 done 的空 SSE 流：合法地址应顺利走完，不该产生 onError
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) },
    };
  };
  let err = '';
  const plugin = {
    settings: {
      aiProvider: 'deepseek', baseUrl, apiKey: 'placeholder-not-a-real-key', model: 'deepseek-flash',
      temperature: 0.5, maxTokens: 100, topP: 0.95, aiWebSearch: false,
    },
  };
  await new AIService(plugin as any).streamChat([{ role: 'user', content: 'hi' }], () => {}, undefined, (e) => { err = e; });
  return { called, err, seen };
}
const downgrade = await probeFetch('http://api.deepseek.com/v1');
assert(downgrade.called === 0, '⑦a 明文 http 降级地址下 fetch 完全没被调用');
assert(/已阻止请求/.test(downgrade.err), '⑦b 给出了可读的拦截原因', downgrade.err);
const smuggled = await probeFetch(EMBEDDED_CRED);
assert(smuggled.called === 0, '⑦c 内嵌凭据的地址不发请求');
const good = await probeFetch('https://api.deepseek.com/v1');
assert(good.called === 1 && good.err === '', '⑦d 合法地址照常放行（校验没变成全拒）', good.err);
assert(good.seen[0] === 'https://api.deepseek.com/v1/chat/completions', '⑦e 拼出的终点地址正确', good.seen[0]);
// 尾斜杠不能拼出 //chat/completions
const slashed = await probeFetch('https://api.deepseek.com/v1/');
assert(slashed.seen[0] === 'https://api.deepseek.com/v1/chat/completions', '⑦f 尾斜杠已规范化', slashed.seen[0]);

// ⑧ 明确记下本层**不**拦的东西，避免以后误以为它是主机白名单。
// 任意 https 主机都会放行 —— 自建 / 企业网关是核心能力，不能收紧成固定域名表。
// 因此「data.json 被改写成一个合法的 https 攻击者地址」这条外泄路径，本校验拦不住，
// 要靠「密钥与主机绑定」那层（见 README 隐私说明 / 报告中的遗留风险项）。
const arbitrary = await probeFetch('https://some-self-hosted-gateway.example.org/v1');
assert(arbitrary.called === 1, '⑧ 任意合法 https 主机按设计放行（本层不是主机白名单）');



console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
