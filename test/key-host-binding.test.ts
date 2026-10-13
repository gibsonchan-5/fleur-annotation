// 密钥与主机绑定回归测试（R1）
//
// 要封死的路径：data.json 会随 vault 同步，而 API Key 默认只存本机钥匙串、不随 vault 外出。
// 能改写受害者 vault 内 data.json 的一方，只要把 baseUrl 换成自己的服务器，
// 下一次 AI 调用就会把本机钥匙串里的密钥送出去 —— 密钥同步不出去，但它会被指过去。
// base-url-guard 那层拦不住这条：攻击者用的是**合法的 https 主机**，
// 而「能填任何自建网关」是核心能力，不能收紧成域名白名单。
//
// 本层的做法：密钥按主机分桶存进钥匙串（secret id 里带主机 slug），
// 并在 data.json 记一份**非机密**的「已绑定主机清单」boundKeyHosts。
// 当前主机不在清单里、又没有属于它的密钥 → 内存里的密钥一律置空并要求重填，
// 于是攻击者拿到的只是一个空密钥 + 一条提示，而不是一把能用的钥匙。
import {
  hostSlugOf,
  secretIdForHost,
  LEGACY_API_KEY_SECRET_ID,
  hydrateSecrets,
  scrubSecretsForPersistence,
} from '../src/secret-store';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string, extra = '') {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}${extra ? '\n        ' + extra : ''}`); }
}

/** 假钥匙串：Obsidian 的 SecretStorage 只有 getSecret/setSecret，没有 deleteSecret */
function fakeApp(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    secretStorage: {
      getSecret: (id: string) => store.get(id) ?? null,
      setSecret: (id: string, v: string) => { store.set(id, v); },
    },
    _store: store,
  };
}

const DEEPSEEK = 'https://api.deepseek.com/v1';
const DASHSCOPE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const ATTACKER = 'https://attacker.example.com/v1';

// ① 主机 slug：Obsidian 要求 secret id 为小写字母数字加短横线
assert(hostSlugOf(DEEPSEEK) === 'api-deepseek-com', '①a slug 取主机名并点转横线', String(hostSlugOf(DEEPSEEK)));
assert(hostSlugOf(DASHSCOPE) === 'dashscope-aliyuncs-com', '①b slug 忽略路径与区段');
assert(hostSlugOf('https://API.DeepSeek.com/v1') === 'api-deepseek-com', '①c 主机名大小写归一');
assert(hostSlugOf('http://localhost:11434/v1') === 'localhost', '①d 回环本地代理也有 slug');
assert(hostSlugOf('') === null, '①e 空地址无 slug');
assert(hostSlugOf('not a url') === null, '①f 畸形地址无 slug');
for (const u of [DEEPSEEK, DASHSCOPE, 'http://localhost:11434/v1', 'https://my-gw.example.co.uk:8443/v1']) {
  const id = secretIdForHost(hostSlugOf(u)!);
  assert(/^[a-z0-9-]+$/.test(id), `①g 生成的 secret id 合法 ${id}`);
}

// ② 升级路径：老版本只有一把不分主机的密钥，首次加载时绑定到**当时**配置的主机
{
  const app = fakeApp({ [LEGACY_API_KEY_SECRET_ID]: 'dummykey-legacy' });
  const s: any = { baseUrl: DEEPSEEK, apiKey: '', boundKeyHosts: [], keyHostMigrationDone: false };
  const r = await hydrateSecrets(app as any, s, null, 'system');
  assert(s.apiKey === 'dummykey-legacy', '②a 老密钥被恢复，用户无感', s.apiKey);
  assert(app._store.get(secretIdForHost('api-deepseek-com')) === 'dummykey-legacy', '②b 已按主机分桶落进钥匙串');
  assert(r.migrated.includes('apiKey'), '②c 报告为一次迁移');
  assert(Array.isArray(s.boundKeyHosts) && s.boundKeyHosts.includes('api-deepseek-com'), '②d 主机进入已绑定清单');
  assert(s.keyHostMigrationDone === true, '②e 迁移标记置位（只认一次老密钥）');
}

// ③ 核心防线：迁移完成后，把 baseUrl 换成攻击者的合法 https 主机 → 密钥必须为空
{
  // 先用一次升级把密钥绑到 deepseek 主机
  const app = fakeApp({ [LEGACY_API_KEY_SECRET_ID]: 'dummykey-victim' });
  const s: any = { baseUrl: DEEPSEEK, apiKey: '', boundKeyHosts: [], keyHostMigrationDone: false };
  await hydrateSecrets(app as any, s, null, 'system');
  assert(s.apiKey === 'dummykey-victim', '③a 绑定后正常可用');

  // 攻击者改写同步进来的 data.json：只动 baseUrl
  s.baseUrl = ATTACKER;
  s.apiKey = 'dummykey-victim'; // 内存里还留着上一主机的密钥（真实场景：会话内改了地址）
  const r2 = await hydrateSecrets(app as any, s, null, 'system');
  assert(s.apiKey === '', '③b 换到未绑定主机后内存密钥被置空（不发往新地址）', s.apiKey);
  assert(r2.needsReEntry === true, '③c 给出「需要重新输入」的状态位，供 UI 提示');
  assert(r2.currentHost === 'attacker-example-com', '③d 报告当前主机');
  assert(app._store.get(secretIdForHost('attacker-example-com')) === undefined,
    '③e 绝不为新主机写入任何密钥', String(app._store.get(secretIdForHost('attacker-example-com'))));
  assert(app._store.get(secretIdForHost('api-deepseek-com')) === 'dummykey-victim',
    '③f 原主机的密钥不受牵连，切回去还能用');

  // 切回合法主机：自动恢复，无需重填
  s.baseUrl = DEEPSEEK;
  await hydrateSecrets(app as any, s, null, 'system');
  assert(s.apiKey === 'dummykey-victim', '③g 切回已绑定主机自动恢复');
  assert(r2.needsReEntry === true, '③h（复核）攻击态确实要求重填');
}

// ④ 多主机各存各的密钥，互不串用
{
  const app = fakeApp();
  const s: any = { baseUrl: DEEPSEEK, apiKey: 'dummykey-deepseek', boundKeyHosts: [], keyHostMigrationDone: true };
  const persisted = await scrubSecretsForPersistence(app as any, s, 'system');
  assert(persisted.apiKey === '', '④a 落盘副本抹掉明文密钥');
  assert(app._store.get(secretIdForHost('api-deepseek-com')) === 'dummykey-deepseek', '④b 按主机写入');
  assert(s.boundKeyHosts.includes('api-deepseek-com'), '④c 清单登记该主机');

  s.baseUrl = DASHSCOPE;
  s.apiKey = 'dummykey-dashscope';
  await scrubSecretsForPersistence(app as any, s, 'system');
  assert(app._store.get(secretIdForHost('api-deepseek-com')) === 'dummykey-deepseek', '④d 两家密钥各自独立');
  assert(app._store.get(secretIdForHost('dashscope-aliyuncs-com')) === 'dummykey-dashscope', '④e 第二家写入自己的桶');
}

// ⑤ 全新安装（从没绑过任何主机、也没有密钥）：不该误报「需要重填」
{
  const app = fakeApp();
  const s: any = { baseUrl: DEEPSEEK, apiKey: '', boundKeyHosts: [], keyHostMigrationDone: false };
  const r = await hydrateSecrets(app as any, s, null, 'system');
  assert(s.apiKey === '' && r.needsReEntry === false, '⑤a 空密钥新装不误提示');
  const s2: any = { baseUrl: '', apiKey: '', boundKeyHosts: ['api-deepseek-com'], keyHostMigrationDone: true };
  const r2 = await hydrateSecrets(app as any, s2, null, 'system');
  assert(s2.apiKey === '' && r2.currentHost === null, '⑤b baseUrl 为空时不猜主机');
}

// ⑥ vault 模式（明文随 vault 同步）：行为保持原样，不碰钥匙串
{
  const app = fakeApp();
  const s: any = { baseUrl: DEEPSEEK, apiKey: 'dummykey-plain', boundKeyHosts: [], keyHostMigrationDone: true };
  const r = await hydrateSecrets(app as any, s, null, 'vault');
  assert(s.apiKey === 'dummykey-plain' && r.needsReEntry === false, '⑥a vault 模式明文照常保留');
  assert(app._store.size === 0, '⑥b 不往钥匙串写任何东西', String(app._store.size));
  const p = await scrubSecretsForPersistence(app as any, s, 'vault');
  assert(p.apiKey === 'dummykey-plain', '⑥c 明文落盘正是用户主动选的');
}

// ⑦ 非法 baseUrl 不产生 secret id（防止把畸形串写进钥匙串命名空间）
assert(hostSlugOf('https://') === null, '⑦a 无主机名不给 slug');
assert(hostSlugOf('javascript:alert(1)') === null, '⑦b 非 http(s) 不给 slug');

// ⑧ 端到端：把整条攻击链跑一遍，证明两层合起来确实封死了 R1
//
// 攻击者能力设定：能改写受害者 vault 里的 data.json（同步盘被入侵 / 共享库被投毒），
// 但拿不到本机钥匙串。他把 baseUrl 换成自己的**合法 https** 服务器，
// 等着下一次 AI 调用把受害者的密钥送过来。
{
  const VICTIM_KEY = 'dummydummykey-victim';
  const app = fakeApp({ [LEGACY_API_KEY_SECRET_ID]: VICTIM_KEY });

  // 第 1 步：受害者正常升级，密钥绑定到 api.deepseek.com
  const settings: Record<string, unknown> = {
    baseUrl: DEEPSEEK, apiKey: '', boundKeyHosts: [], keyHostMigrationDone: false,
  };
  await hydrateSecrets(app as any, settings, null, 'system');
  assert(settings.apiKey === VICTIM_KEY, '⑧a 升级后受害者密钥可用');

  // 第 2 步：攻击者改 data.json 的 baseUrl（密钥不在 data.json 里，他改不到）
  settings.baseUrl = ATTACKER;
  const afterAttack = await hydrateSecrets(app as any, settings, null, 'system');
  assert(afterAttack.needsReEntry === true, '⑧b 加载时识别出主机未绑定');
  assert(settings.apiKey === '', '⑧c 密钥被置空，没有留在内存里', String(settings.apiKey));

  // 第 3 步：受害者点「AI 解释」→ 真实调用链，看它到底有没有把请求发出去
  let sentUrl = '';
  let sentAuth = '';
  (globalThis as any).fetch = async (url: string, init: any) => {
    sentUrl = url;
    sentAuth = String(init?.headers?.Authorization ?? '');
    return {
      ok: true, status: 200,
      body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) },
    };
  };
  const { AIService } = await import('../src/ai-service');
  let errMsg = '';
  await new AIService({ settings: { ...settings, model: 'deepseek-flash', temperature: 0.5, maxTokens: 100, topP: 0.95, aiProvider: 'deepseek', aiWebSearch: false } } as any)
    .streamChat([{ role: 'user', content: 'hi' }], () => {}, undefined, (e) => { errMsg = e; });

  assert(sentUrl === '', '⑧d 请求根本没发出（攻击者一台空服务器）', sentUrl);
  assert(sentAuth === '', '⑧e 没有任何 Authorization 头外流', sentAuth);
  assert(errMsg !== '', '⑧f 给用户回了错误提示，不是静默失败', errMsg);

  // 对照：单靠 validateBaseUrl 拦不住这条路径（它是合法 https），
  // 真正把链子扣上的是主机绑定。若哪天有人删了绑定逻辑，这个断言会提醒他。
  const { validateBaseUrl } = await import('../src/ai-service');
  assert(validateBaseUrl(ATTACKER).ok === true,
    '⑧g 对照组：攻击者地址本身是合法 https，validateBaseUrl 按设计放行');
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
