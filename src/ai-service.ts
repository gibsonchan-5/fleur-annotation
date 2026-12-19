// AI 服务层 - 流式 API 调用
import type FleurAnnotationPlugin from './main';

/**
 * 联网搜索的落地方式。判据是「请求打到哪个端点」而不是「模型是谁」：
 * 百炼兼容模式下同时挂着第三方模型（deepseek-v4-* / Moonshot-Kimi-K2-Instruct / MiniMax-M2.1），
 * 这些模型在该端点上吃的是百炼的 enable_search，各家自有字段只在自家端点上有效。
 * 发错字段不是「没效果」而是 400 —— DeepSeek / OpenAI 对未知顶层字段直接报错。
 */
export type WebSearchMode = 'dashscope' | 'zhipu' | 'none';

export function webSearchMode(provider: string, baseUrl: string): WebSearchMode {
  const url = baseUrl || '';
  // 端点优先：提供商选错但地址填对时，按地址走
  if (url.includes('dashscope') || provider === 'qwen' || provider.startsWith('dashscope-')) return 'dashscope';
  if (url.includes('bigmodel') || provider === 'zhipu') return 'zhipu';
  return 'none';
}

/**
 * Base URL 校验结果。`url` 只在 ok 时有值，且已去掉结尾斜杠，可直接拼 `${url}/chat/completions`。
 */
export interface BaseUrlCheck {
  ok: boolean;
  url: string;
  reason?: string;
}

/**
 * 校验并规范化用户填的 Base URL。
 *
 * 为什么必须校验：这个值是自由文本设置项，却决定了 `Authorization: Bearer <apiKey>`
 * 发往何处。真正的威胁不是用户自己填错，而是 data.json 会随 vault 同步
 * （Remotely Save / iCloud / Obsidian Sync），而密钥默认只存本机钥匙串、不随 vault 外出。
 * 这个不对称意味着：能改写受害者 vault 里 data.json 的一方，把 baseUrl 换成自己的服务器，
 * 下一次 AI 调用就把本机密钥送了出去 —— 密钥同步不出去，但它会被指过去。
 * 所以校验放在**出网前**（streamChat 内），设置页那层只是提前反馈，不是唯一防线。
 *
 * 口径：
 *   · https 一律放行（含自建网关、非标准端口）
 *   · http 只放行回环地址 —— 本地推理代理（Ollama / LM Studio）是真实用法，不能一刀切；
 *     判定用 host 全等而非 includes，避免 `localhost.evil.com` 这类前缀伪装混过去
 *   · 拒绝在主机位之前内嵌账号密码的地址（这是夹带凭据的常见手法，也说明该串不是正常 API 地址）
 *   · 拒绝非 http(s) 协议与无法解析的串
 *
 * 边界（别把它当主机白名单）：任意**合法的 https 主机**都会放行，因为「填任何
 * OpenAI 兼容端点」是本插件的核心能力，收紧成固定域名表会砍掉自建 / 企业网关用户。
 * 因此上面那条「data.json 被改写成一个合法 https 攻击者地址」的路径本层拦不住，
 * 需要「密钥与主机绑定」（换主机就要求重填密钥）才能封死，属后续项。
 * 本层确定能拦的是：明文 http 降级、非 http(s) 协议、URL 内嵌凭据、畸形地址。
 */
export function validateBaseUrl(raw: string | undefined | null): BaseUrlCheck {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { ok: false, url: '', reason: 'Base URL 为空' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, url: '', reason: 'Base URL 无法解析为合法地址' };
  }

  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();

  // 回环主机名精确匹配；IPv6 的 hostname 会带方括号（[::1]），一并覆盖
  // 127.0.0.0/8 整段回环，但只认形如 127.x.x.x 的纯 IPv4 主机名：
  // startsWith('127.') 会误放行 127.0.0.1.evil.com 这类外域主机名（DNS 可指向任意地址）
  const isLoopback =
    host === 'localhost' || host === '[::1]' || host === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host);

  if (protocol === 'https:') {
    // 放行
  } else if (protocol === 'http:') {
    if (!isLoopback) {
      return { ok: false, url: '', reason: '仅允许本机回环地址使用 http，其余必须走 https，以免密钥明文传输' };
    }
  } else {
    return { ok: false, url: '', reason: `不支持的协议 ${protocol}` };
  }

  if (!host) return { ok: false, url: '', reason: 'Base URL 缺少主机名' };
  if (parsed.username || parsed.password) {
    return { ok: false, url: '', reason: 'Base URL 不允许内嵌账号密码' };
  }

  // 去掉结尾斜杠，避免拼出 //chat/completions
  const clean = trimmed.replace(/\/+$/, '');
  return { ok: true, url: clean };
}


export class AIService {
  private plugin: FleurAnnotationPlugin;

  constructor(plugin: FleurAnnotationPlugin) {
    this.plugin = plugin;
  }

  async streamChat(
    messages: Array<{ role: string; content: string }>,
    onChunk: (chunk: string) => void,
    onDone?: () => void,
    onError?: (error: string) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const { baseUrl, apiKey, model, temperature, maxTokens, topP, aiProvider, aiWebSearch } = this.plugin.settings;

    if (!baseUrl || !apiKey) {
      onError?.('请先配置 API 地址和密钥');
      return;
    }

    // 出网前最后一道校验：baseUrl 决定密钥发往何处，而它是个会随 vault 同步进来的设置项。
    const guard = validateBaseUrl(baseUrl);
    if (!guard.ok) {
      onError?.(`已阻止请求：${guard.reason}`);
      return;
    }
    const endpoint = `${guard.url}/chat/completions`;

    // 联网搜索按端点分流：百炼走顶层 enable_search，智谱走 tools 里的 web_search，
    // 其余家（DeepSeek 官方 / OpenAI / Moonshot）一个字段都不发，否则会被判未知字段返回 400。
    const mode = aiWebSearch ? webSearchMode(aiProvider, baseUrl) : 'none';
    const webSearchBody: Record<string, unknown> =
      mode === 'dashscope'
        // turbo = 官方默认策略，单次检索，附加费最低。兼容协议下 enable_source / enable_citation
        // 不生效，也拿不到搜索来源与角标（要出处得改走 DashScope 原生协议），故只传策略本身。
        ? { enable_search: true, search_options: { search_strategy: 'turbo' } }
        : mode === 'zhipu'
          // 服务端一次往返完成检索，搜索结果计入输入 token（每次约 +1000）。
          // 智谱侧 tools 与 function calling / 知识库检索互斥，本插件只用这一项，无冲突。
          ? { tools: [{ type: 'web_search', web_search: { enable: true } }] }
          : {};

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          temperature,
          max_tokens: maxTokens,
          top_p: topP,
          ...webSearchBody,
        }),
        signal
      });

      if (!response.ok) {
        const errorText = await response.text();
        onError?.(`API 请求失败 (${response.status}): ${errorText}`);
        return;
      }

      if (!response.body) {
        onError?.('响应体为空');
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;

          const data = trimmed.slice(6);
          if (data === '[DONE]') {
            onDone?.();
            return;
          }

          try {
            const json = JSON.parse(data);
            const content = json.choices?.[0]?.delta?.content;
            if (content) {
              onChunk(content);
            }
          } catch {
            // 忽略 JSON 解析错误
          }
        }
      }

      onDone?.();
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return; // 用户取消，不报错
      }
      onError?.(error instanceof Error ? error.message : '未知错误');
    }
  }
}
