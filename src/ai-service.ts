// AI 服务层 - 流式 API 调用
import { requestUrl } from 'obsidian';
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


/** 去掉粘贴/输入时夹带的首尾空白与换行（移动端剪贴板常见），避免拼出非法 Authorization 头 */
export function normalizeApiKey(raw: string | undefined | null): string {
  return (raw ?? '').trim();
}

/** 从一行 SSE data 的 JSON 中提取正文增量（兼容 delta / message / text 三种形态） */
function contentFromSseJson(json: unknown): string {
  const choice = (json as { choices?: Array<Record<string, unknown>> } | null)?.choices?.[0];
  if (!choice) return '';
  const delta = choice.delta as { content?: unknown } | undefined;
  const message = choice.message as { content?: unknown } | undefined;
  for (const c of [delta?.content, message?.content, choice.text]) {
    if (typeof c === 'string' && c) return c;
  }
  return '';
}

/** 从整段响应文本提取正文：兼容 SSE 文本与普通 JSON（服务端忽略 stream 参数时） */
export function extractResponseText(text: string): string {
  let out = '';
  let parsedAny = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const content = contentFromSseJson(JSON.parse(data));
      if (content) { out += content; parsedAny = true; }
    } catch { /* 忽略单行解析失败 */ }
  }
  if (parsedAny) return out;
  try {
    const json = JSON.parse(text) as { choices?: Array<Record<string, unknown>>; error?: { message?: string } };
    const choice = json.choices?.[0];
    const message = choice?.message as { content?: unknown } | undefined;
    const delta = choice?.delta as { content?: unknown } | undefined;
    for (const c of [message?.content, delta?.content, choice?.text]) {
      if (typeof c === 'string' && c) return c;
    }
    if (typeof json.error?.message === 'string') return '';
  } catch { /* 非 JSON */ }
  return '';
}

/** 把浏览器模糊的网络错误翻译成可读中文，便于移动端排查 */
export function describeNetworkError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  switch (raw) {
    case 'Failed to fetch':
    case 'Load failed':
    case 'NetworkError when attempting to fetch resource.':
      return '无法建立连接（可能被同源策略拦截或网络不可达）';
    default:
      return raw || '未知错误';
  }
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
    const { baseUrl, model, temperature, maxTokens, topP, aiProvider, aiWebSearch } = this.plugin.settings;
    const apiKey = normalizeApiKey(this.plugin.settings.apiKey);

    if (!baseUrl || !apiKey) {
      onError?.(
        !apiKey
          ? '未配置 API Key：请在 设置 → FleurAnnotation → AI 配置 中填写（从其他设备同步来的系统钥匙串不会跨设备）'
          : '请先配置 API 地址',
      );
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

    const payloadObj = {
      model,
      messages,
      stream: true,
      temperature,
      max_tokens: maxTokens,
      top_p: topP,
      ...webSearchBody,
    };
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    };

    let emitted = false;
    const emit = (chunk: string) => {
      if (!chunk) return;
      emitted = true;
      onChunk(chunk);
    };

    // ── 通道 1：原生 fetch（支持逐字流式；桌面端与允许 CORS 的移动端走这里）──
    let networkError = '';
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payloadObj),
        signal
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        onError?.(`API 请求失败 (${response.status}): ${errorText}`);
        return;
      }

      if (!response.body) {
        // 部分 WebView 不支持 response.body 流：落到下面的 requestUrl 兜底
        networkError = '当前环境不支持读取流式响应';
      } else {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          if (signal?.aborted) {
            void reader.cancel().catch(() => {});
            return;
          }
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data:')) continue;

            const data = trimmed.slice(5).trim();
            if (data === '[DONE]') {
              onDone?.();
              return;
            }

            try {
              const json = JSON.parse(data);
              const content = contentFromSseJson(json);
              if (content) emit(content);
            } catch {
              // 忽略 JSON 解析错误
            }
          }
        }

        if (signal?.aborted) return;
        onDone?.();
        return;
      }
    } catch (error) {
      if (signal?.aborted) return; // 用户主动取消，不报错
      if (emitted) {
        // 已经输出过内容，不能换通道重放
        onError?.(describeNetworkError(error));
        return;
      }
      // 注意：不能仅凭 error.name==='AbortError' 就当成用户取消——
      // 部分移动端 WebView 的网络失败也会抛 AbortError，那样会静默吞掉而不走 requestUrl 兜底
      networkError = describeNetworkError(error);
    }

    // ── 通道 2：Obsidian requestUrl 兜底（走宿主网络栈，不受 WebView CORS 限制；
    //    不支持流式，整段拿到后一次解析。移动端原生 fetch 被拦时靠它保证可用）──
    if (signal?.aborted) return;
    try {
      const resp = await requestUrl({
        url: endpoint,
        method: 'POST',
        headers,
        // 关闭流式，让服务端直接返回整段 JSON，requestUrl 一次性拿完
        body: JSON.stringify({ ...payloadObj, stream: false }),
        throw: false,
      });
      if (signal?.aborted) return;
      const text = String(resp.text ?? '');
      if (resp.status < 200 || resp.status >= 300) {
        onError?.(`API 请求失败 (${resp.status}): ${text.slice(0, 600)}`);
        return;
      }
      const content = extractResponseText(text);
      if (!content) {
        // 200 但无正文：尝试把服务端错误信息带出来，否则给出明确空响应提示
        let detail = '';
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string } };
          detail = typeof parsed.error?.message === 'string' ? parsed.error.message : '';
        } catch { /* ignore */ }
        onError?.(detail ? `API 返回错误：${detail}` : '响应内容为空');
        return;
      }
      emit(content);
      onDone?.();
    } catch (fallbackError) {
      if (signal?.aborted) return;
      onError?.(networkError ? `网络请求失败：${networkError}` : describeNetworkError(fallbackError));
    }
  }
}
