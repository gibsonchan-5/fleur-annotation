// Markdown 编辑器操作层 - 支持 Live Preview 和 Reading Mode
import type { Editor, TFile } from 'obsidian';

/**
 * 清理 Markdown 格式标记，返回纯文本
 */
export function stripMarkdown(text: string): string {
  if (!text) return '';
  return text
    .replace(/^(\*\*)?批[注註](\*\*)?[：:]\s*/i, '') // 去掉 "批注：" 前缀
    .replace(/#{1,6}\s+/g, '')                          // 标题
    .replace(/\*\*(.+?)\*\*/g, '$1')                    // 粗体
    .replace(/\*(.+?)\*/g, '$1')                        // 斜体
    .replace(/__(.+?)__/g, '$1')                        // 下划线
    .replace(/~~(.+?)~~/g, '$1')                        // 删除线
    .replace(/`(.+?)`/g, '$1')                          // 行内代码
    .replace(/```[\s\S]*?```/g, '')                     // 代码块
    .replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1')           // 链接
    .replace(/^>\s+/gm, '')                             // 引用
    .replace(/^[-*+]\s+/gm, '')                         // 列表
    .replace(/^\d+\.\s+/gm, '')                         // 有序列表
    .replace(/---+/g, '')                               // 分隔线
    .replace(/\s+/g, ' ')                               // 合并空白
    .trim();
}

/**
 * 批注内容单行契约：文件内 %%…%% 标记必须落在同一行
 * （Obsidian 内联注释不能跨行，跨行时开/闭 %% 渲染成字面量、注释内容泄漏成正文）。
 * 同时剔除内容里自带的 %%：它会在注释内部提前闭合标记，后半截同样泄漏成正文。
 * 所有把 comment 拼进文件标记或写入 store 的入口都必须先过这里。
 */
export function toSingleLine(text: string): string {
  return text ? text.replace(/%%/g, '').replace(/\s+/g, ' ').trim() : '';
}

/**
 * 转义正则特殊字符
 */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 清理文本：移除所有不可见字符（零宽空格、零宽连接符等），保留可见空格
 */
function cleanInvisibleChars(s: string): string {
  return s
    .replace(/\u200B/g, '')  // 零宽空格
    .replace(/\u200C/g, '')  // 零宽非连接符
    .replace(/\u200D/g, '')  // 零宽连接符
    .replace(/\uFEFF/g, '')  // 字节顺序标记
    .replace(/\u2028/g, '')  // 行分隔符
    .replace(/\u2029/g, '')  // 段落分隔符
    .replace(/\u00A0/g, ' ') // 不换行空格 -> 普通空格
    .replace(/\u0085/g, ' ') // 下一行字符 -> 普通空格
    .replace(/\r\n/g, '\n')  // Windows 换行 -> Unix 换行
    .replace(/\r/g, '\n');   // Mac 换行 -> Unix 换行
}

/**
 * 归一化文本：清理不可见字符并去除首尾空白，用于匹配
 */
export function normalizeText(s: string): string {
  return cleanInvisibleChars(s).trim();
}

/**
 * 获取正文起始偏移量（跳过文件头 YAML frontmatter）
 * 剪藏类笔记的 description 常复述导语，若全文首个匹配落在 frontmatter，
 * == / <u> 等标记会被错误写入 YAML，导致正文无渲染、侧边栏却有记录
 */
export function getBodyStartOffset(content: string): number {
  const opening = /^---[ \t]*\r?\n/.exec(content);
  if (!opening) return 0;
  const rest = content.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) return 0;
  return opening[0].length + closing.index + closing[0].length;
}

/**
 * 查找第 nth 个（1-based）匹配的位置，找不到返回 -1
 */
export function findNthIndex(haystack: string, needle: string, nth = 1, from = 0): number {
  if (nth < 1) nth = 1;
  let idx = haystack.indexOf(needle, from);
  let count = 1;
  while (idx !== -1 && count < nth) {
    idx = haystack.indexOf(needle, idx + 1);
    count++;
  }
  return idx;
}

/**
 * 收集 %%…%% 内联注释的字符区间。
 * 口径与内核一致：内联注释不跨行，且至少包含一个字符（%% %% 是合法的空注释）。
 */
export function getCommentSpans(content: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (let i = 0; i + 3 < content.length; i++) {
    if (content.startsWith('%%', i)) {
      let close = content.indexOf('%%', i + 2);
      if (close !== -1) {
        // 不跨行：换行后出现的 %% 不是这一对的闭合
        const nl = content.indexOf('\n', i + 2);
        if (nl !== -1 && nl < close) close = -1;
      }
      if (close !== -1 && close > i + 2) {
        spans.push([i, close + 2]);
        i = close + 1;
      }
    }
  }
  return spans;
}

/** [start,end) 是否与任一注释区间重叠（注释内文字不可见，不能作为包裹落点） */
export function overlapsComment(spans: Array<[number, number]>, start: number, end: number): boolean {
  return spans.some(([s, e]) => start < e && end > s);
}

/**
 * 第 nth 个（1-based）出现在 %%…%% 之外的位置，找不到返回 -1。
 *
 * 为什么不能用 findNthIndex：AI 批注正文也以 %%…%% 藏在同一行，里面常复述正文词句。
 * 按裸文本数 occurrence 会把「批注里提到的同一个词」当成落点，把 ==/%% 标记插进注释内部，
 * 提前闭合注释 → 后半条批注整段泄漏成正文（真机：AI 写入批注直接出现在笔记里）。
 */
export function findNthVisibleIndex(haystack: string, needle: string, nth = 1, from = 0): number {
  if (!needle) return -1;
  if (nth < 1) nth = 1;
  const spans = getCommentSpans(haystack);
  let idx = haystack.indexOf(needle, from);
  let count = 0;
  while (idx !== -1) {
    if (!overlapsComment(spans, idx, idx + needle.length)) {
      count++;
      if (count === nth) return idx;
    }
    idx = haystack.indexOf(needle, idx + 1);
  }
  return -1;
}

/** 统计 %%…%% 之外出现的次数（与 findNthVisibleIndex 同口径，用于 occurrence 钳制） */
export function countVisibleOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  const spans = getCommentSpans(haystack);
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    if (!overlapsComment(spans, idx, idx + needle.length)) count++;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return count;
}

/**
 * 起点落在注释之外的匹配位置（nth 1-based）。
 * 与 findNthVisibleIndex 的区别：只要求锚点起点可见，允许匹配体向后包住 %% 批注 %%
 * （删除端的锚点 `==文本==%% 批注 %%` 本身就要跨过注释，不能按「与注释重叠」一刀切）。
 */
export function findNthIndexOutsideComments(haystack: string, needle: string, nth = 1, from = 0): number {
  if (!needle) return -1;
  if (nth < 1) nth = 1;
  const spans = getCommentSpans(haystack);
  const startsInside = (pos: number) => spans.some(([s, e]) => pos >= s && pos < e);
  let idx = haystack.indexOf(needle, from);
  let count = 0;
  while (idx !== -1) {
    if (!startsInside(idx)) {
      count++;
      if (count === nth) return idx;
    }
    idx = haystack.indexOf(needle, idx + 1);
  }
  return -1;
}

/**
 * 跨行内格式标记（**、~~）边界的选区包裹。
 * 选区起点/终点落在加粗等标记的一侧时，直接外层包裹会产生 ==…**。== 这类畸形嵌套
 * （== 跨越加粗边界，Obsidian 无法解析，原样显示）。这里把未配对的标记留在包裹之外，
 * 只包裹标记内的文本段，例如：
 *   一些…资金**。  →  ==一些…资金==**。
 * 配合外侧已有的 ** 开标记，最终渲染为加粗内高亮：**==…==**。
 *
 * 2026-10-12 修订：调用方必须先用 snapWrapRegion 把包裹区域吸附到标记跨度之外，
 * 否则本函数的"标记留在包裹外"会把两个 == 定界符拆进不同的加粗跨度（**==“**…**”**==**），
 * 那种形态下 == 会被 strong 分词器当正文吞掉，阅读模式渲染成字面等号。
 */
export function wrapSegmented(origMatched: string, wrapOne: (seg: string) => string): string {
  // == / <u> 不能跨段落/行，先按行拆分
  const sep = origMatched.includes('\n\n') ? '\n\n' : origMatched.includes('\n') ? '\n' : '';
  const parts = sep ? origMatched.split(/\n\n+|\n+/) : [origMatched];
  return parts.map(p => wrapInlineBalanced(p, wrapOne)).join(sep);
}

/**
 * 行内标记跨度（**…** / ~~…~~），按内核 strong/deletion 的配对规则：
 * 开标记与向后找到的第一个「其后不接第三个标记字符」的闭标记成对，内容需含非空白字符。
 * 位置为传入字符串（行文本）内的偏移。
 */
function inlineMarkerSpans(line: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const marker of ['**', '~~']) {
    const len = marker.length;
    let i = 0;
    while (i < line.length) {
      const open = line.indexOf(marker, i);
      if (open === -1) break;
      let close = line.indexOf(marker, open + len);
      while (close !== -1 && line.charAt(close + len) === marker.charAt(0)) close = line.indexOf(marker, close + len);
      if (close === -1) break;
      if (line.slice(open + len, close).trim()) spans.push([open, close + len]);
      i = close + len;
    }
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

/**
 * 包裹落点吸附：区域起止若落在 ** / ~~ 跨度内部，== 定界符会被 strong 分词器当作
 * 加粗正文吞掉（**==X** 解析为 <strong>==X</strong>），阅读模式里表现为「高亮变成等号」。
 * 这里把边界外扩到所属跨度的外侧——只外扩标记字符、不含可见字符时才动，
 * 扩出去会改变选区文字（如 **abcd** 里只选 bc）时保持原落点，交给 wrapSegmented。
 */
export function snapWrapRegion(content: string, start: number, end: number): [number, number] {
  if (start >= end) return [start, end];
  const lineStart = content.lastIndexOf('\n', start - 1) + 1;
  let lineEnd = content.indexOf('\n', end);
  if (lineEnd === -1) lineEnd = content.length;
  const line = content.slice(lineStart, lineEnd);
  const spans = inlineMarkerSpans(line);
  // 严格落在某个跨度内部（边界上算外侧）
  const spanAt = (pos: number): [number, number] | null => {
    const p = pos - lineStart;
    for (let k = spans.length - 1; k >= 0; k--) {
      if (p > spans[k][0] && p < spans[k][1]) return spans[k];
    }
    return null;
  };
  const sSpan = spanAt(start);
  const eSpan = spanAt(end);
  if (sSpan === eSpan) return [start, end]; // 同在跨度外或同一跨度内：两个 == 不会被切断
  const ns = sSpan ? lineStart + sSpan[0] : start;
  const ne = eSpan ? lineStart + eSpan[1] : end;
  const markersOnly = (s: string) => s.length === 0 || /^[*~`]+$/.test(s);
  if (!markersOnly(content.slice(ns, start)) || !markersOnly(content.slice(end, ne))) return [start, end];
  return [ns, ne];
}

/** 在 [start,end) 上落包裹：先吸附落点，再交给 wrapFn 生成标记 */
export function wrapRange(
  content: string,
  start: number,
  end: number,
  wrapFn: (matched: string) => string
): string {
  const [s, e] = snapWrapRegion(content, start, end);
  return content.substring(0, s) + wrapFn(content.substring(s, e)) + content.substring(e);
}

/** 不可见字符与空白（匹配时一律忽略） */
const INVISIBLE_OR_WS = /[\s\u00A0\u200B\u200C\u200D\uFEFF\u2028\u2029\u0085]/;

/**
 * 纯文本视图：跳过 ** / ~~ / ` / == 标记字符，返回可见文本与「视图下标 -> 原下标」映射。
 * 创建端用它定位选区，删除端用它把标注文本映射回带标记的原文区域，两端口径一致。
 */
export function buildPlainView(content: string): { text: string; plainToOrig: number[] } {
  const skip = new Set<number>();
  // %%…%% 内联注释不渲染，整段跳过（与内核 /^%%(.+?)%%/ 一致，至少一个字符）。
  // 否则高亮段里夹着子批注时，删除端的纯文本视图会多出「批注内容」，标注文本映射不上。
  const commentSpans: Array<[number, number]> = [];
  for (let i = 0; i + 3 < content.length; i++) {
    if (content.startsWith('%%', i)) {
      const close = content.indexOf('%%', i + 2);
      if (close > i + 2) {
        commentSpans.push([i, close + 2]);
        i = close + 1;
      }
    }
  }
  const commentEndAt = (pos: number): number => {
    for (const [s, e] of commentSpans) if (pos >= s && pos < e) return e;
    return -1;
  };
  for (const marker of ['**', '~~']) {
    const len = marker.length;
    let i = 0;
    while (i < content.length) {
      const open = content.indexOf(marker, i);
      if (open === -1) break;
      const inside = commentEndAt(open);
      if (inside !== -1) { i = inside; continue; }
      let close = content.indexOf(marker, open + len);
      while (close !== -1 && content.charAt(close + len) === marker.charAt(0)) close = content.indexOf(marker, close + len);
      if (close === -1) break;
      // 与创建端一致：跨空行的配对不算
      if (!content.slice(open + len, close).includes('\n\n')) {
        for (let k = 0; k < len; k++) {
          skip.add(open + k);
          skip.add(close + k);
        }
      }
      i = close + len;
    }
  }
  for (let i = 0; i < content.length; i++) {
    if (content.charAt(i) === '`') skip.add(i);
  }
  for (const [s, e] of commentSpans) for (let k = s; k < e; k++) skip.add(k);
  // == 定界符：不重叠扫描，整对跳过
  for (let i = 0; i + 1 < content.length; i++) {
    if (skip.has(i)) continue;
    if (content.charAt(i) === '=' && content.charAt(i + 1) === '=') { skip.add(i); skip.add(i + 1); i++; }
  }
  let text = '';
  const plainToOrig: number[] = [];
  for (let i = 0; i < content.length; i++) {
    if (skip.has(i)) continue;
    text += content.charAt(i);
    plainToOrig.push(i);
  }
  return { text, plainToOrig };
}

/**
 * 两次内容在「读者能看到的文本」上是否相同（忽略空白、内联标记与注释内容）。
 *
 * 建/改批注只应增删 ==、%% 这类不渲染的标记，可见正文一个字都不该变。
 * 用作写入前的保险：定位若误落在注释内部，会把后半条批注变成正文（可见文本变长），
 * 这里直接拒绝写入，宁可报「定位失败」也不污染笔记。
 */
export function sameVisibleText(a: string, b: string): boolean {
  const norm = (s: string) => buildPlainView(s).text.replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF\u2028\u2029\u0085]+/g, '');
  return norm(a) === norm(b);
}

/**
 * 扫描 [start, end) 内成对的 == 定界符（跳过 %%…%% 注释），返回每对的 [开,闭] 起始位置。
 * 不配对的开定界符不强行凑对，直接停止扫描。
 */
function scanEqPairs(content: string, start: number, end: number): Array<[number, number]> {
	const pairs: Array<[number, number]> = [];
	let i = start;
	while (i < end - 1) {
		if (content.startsWith('%%', i)) {
			const close = content.indexOf('%%', i + 2);
			if (close !== -1 && close + 2 <= end) { i = close + 2; continue; }
		}
		if (content.charAt(i) === '=' && content.charAt(i + 1) === '=') {
			const close = content.indexOf('==', i + 2);
			if (close === -1 || close + 2 > end) break;
			pairs.push([i, close]);
			i = close + 2;
			continue;
		}
		i++;
	}
	return pairs;
}

/**
 * 目标出现（第 occurrence+1 处可见）是否已经被 ==同文本== 包裹。
 * 按「所选那一处的位置」判断，而不是按「前面有几处高亮」推断：
 * 高亮不一定从正文第一处开始（历史修复场景：开头导语段未标、结尾段已标），
 * 数量比较会把未标的那一处误判成已高亮。
 */
export function isOccurrenceHighlighted(content: string, searchText: string, occurrence = 0): boolean {
  if (!searchText) return false;
  const bodyStart = getBodyStartOffset(content);
  const idx = findNthVisibleIndex(content, searchText, occurrence + 1, bodyStart);
  if (idx < 0) return false;
  const targetEnd = idx + searchText.length;
  for (const [open, close] of scanEqPairs(content, bodyStart, content.length)) {
    if (open >= idx) break;
    if (targetEnd <= close && content.slice(open + 2, close).trim() === searchText.trim()) return true;
  }
  return false;
}

/**
 * 拆掉第 occurrence+1 处可见文本外层的那对 ==…==（按位置判断）。
 * 位置不对应（那一处本来没高亮）就返回 null，交给旧的多级回退。
 * 旧逻辑按「所有 ==文本== 对里的第 N 个」定位：高亮不从正文第一处开始时
 * 会找不到目标，最终退化成删掉裸文字（句子少词）。
 */
export function unwrapHighlightAtOccurrence(content: string, searchText: string, occurrence = 0): string | null {
  if (!searchText) return null;
  const bodyStart = getBodyStartOffset(content);
  const idx = findNthVisibleIndex(content, searchText, occurrence + 1, bodyStart);
  if (idx < 0) return null;
  const targetEnd = idx + searchText.length;
  for (const [open, close] of scanEqPairs(content, bodyStart, content.length)) {
    if (open >= idx) break;
    if (targetEnd <= close && content.slice(open + 2, close).trim() === searchText.trim()) {
      return content.slice(0, open) + content.slice(open + 2, close) + content.slice(close + 2);
    }
  }
  return null;
}

/** 段与段之间必须有东西隔开：内核的 mark 规则显式拒绝 ==== 连写，空注释 %% %% 渲染为空 */
const SEG_SEPARATOR = '%% %%';

/**
 * 段内包裹：把 s 包成 ==s==，首尾空白留在包裹外。
 * 内核的 mark 规则要求开定界符后、闭定界符前都不是空白（== A== / ==A == 都不成立），
 * 所以空白必须移出定界符；移出后若与相邻包裹贴在一起，由调用方补 SEG_SEPARATOR。
 */
function wrapHlSegment(s: string): string {
	const lead = (s.match(/^\s*/) ?? [''])[0];
	const trail = (s.match(/\s*$/) ?? [''])[0];
	const core = s.slice(lead.length, s.length - trail.length);
	return core ? `${lead}==${core}==${trail}` : s;
}

/** 拼接多个片段：相邻两个包裹都以 == 收/开时插入 SEPARATOR，避免 ==== 连写 */
function joinSegments(segs: string[]): string {
	let out = '';
	for (const s of segs) {
		if (!s) continue;
		if (out.endsWith('==') && s.startsWith('==')) out += SEG_SEPARATOR;
		out += s;
	}
	return out;
}

/**
 * 修复历史畸形嵌套：==左段==字词==%% 批注 %%右段==。
 *
 * 旧版把内层包裹直接塞进外层 ==整段高亮==，内核拒绝读取 ⇒ 整段高亮不渲染（「高亮消失」）、
 * 字词也不落进任何 <mark>（「批注没有气泡」）。这里按创建端现行的分段形态改写：
 *   ==左段==%% %%==字词==%% 批注 %%右段==
 * 只有「第三个 == 紧跟 %% 批注 %%」这一旧版专有的形态才会命中，正常文档不受影响；幂等。
 */
export function normalizeNestedHighlights(content: string): string {
	// 左/中段排除 % ：合法分段形态里紧挨定界符的是空注释 %% %%，不排除会把它误当成待修文本
	// ① 后面还有右段：==A==X==%% c %%B== → ==A==%% %%==X==%% c %%==B==
	const mid = content.replace(
		/==([^=%\n]+)==([^=%\n]+)==(%%[^\n]*?%%)([^=\n]+)==/g,
		'==$1==%% %%==$2==$3==$4=='
	);
	// ② 目标落在段落末尾：==A==X==%% c %%== → ==A==%% %%==X==%% c %%
	return mid.replace(
		/==([^=%\n]+)==([^=%\n]+)==(%%[^\n]*?%%)==(?=\n|$)/g,
		'==$1==%% %%==$2==$3'
	);
}

/**
 * 在既有 ==整段高亮== 内部给选中文本单独包裹（批注 / 高亮）。
 *
 * Obsidian 的 mark 规则显式拒绝 ====，== 不能嵌套：直接把内层 ==词== 塞进外层会产出
 * ==A ==词== B== —— 外层整段高亮解析失败（真机表现为「高亮消失」），内层词也不落进
 * 任何 <mark>（「批注没有气泡」）。这里把外层拆成「左段 / 目标 / 右段」三段合法包裹，
 * 目标单独成 mark；段间用空注释隔开。
 *
 * 只用原文精确匹配定位（含 ** 的选区交给常规创建路径），找不到外层高亮返回 null。
 */
export function wrapInsideHighlight(
	content: string,
	searchText: string,
	occurrence: number,
	wrapFn: (matched: string) => string
): string | null {
	if (!searchText) return null;
	const bodyStart = getBodyStartOffset(content);
	// 只数可见处的出现：注释里的同文本不可见，不能作为落点（否则标记会插进注释内部）
	const idx = findNthVisibleIndex(content, searchText, occurrence + 1, bodyStart);
	if (idx < bodyStart) return null;
	const targetEnd = idx + searchText.length;

	// 取包含目标的最小 == 对（正常文档里不会嵌套，命中即最后一个）
	let pair: [number, number] | null = null;
	for (const [open, close] of scanEqPairs(content, bodyStart, content.length)) {
		if (open >= idx) break;
		if (targetEnd <= close) pair = [open, close];
	}
	if (!pair) return null;
	const [open, close] = pair;
	const inner = content.slice(open + 2, close);

	// 目标恰好就是这对高亮的全部内容：等效于「给已有高亮补批注」，整对替换
	if (inner === searchText) {
		return content.slice(0, open) + wrapFn(inner) + content.slice(close + 2);
	}

	const left = content.slice(open + 2, idx);
	const right = content.slice(targetEnd, close);
	const body = joinSegments([wrapHlSegment(left), wrapFn(searchText), wrapHlSegment(right)]);
	return content.slice(0, open) + body + content.slice(close + 2);
}

/**
 * 解包高亮：把标注文本映射回原文区域（区域里可能夹着 **“** 这类被留下的标记、
 * 甚至被拆成多对 ==段==），吃掉区域内成对的 == 定界符，还原原始文本。
 * 与创建端同源：创建端怎么写，这里就怎么还原，不再依赖「连续 ==段== 窗口拼接相等」。
 * protectedTexts：区域里属于其他批注的包裹（例如段内字词的批注）保持不变，
 * 否则删掉外层整段高亮会把子批注的 mark 一并吃掉，留下没有落点的孤儿批注。
 * 返回 null 表示本函数无法安全处理（文本没找到 / 定界符不配对，宁可不动也不留半截标记）。
 */
export function unwrapSegmentedHighlight(
	content: string,
	annotationText: string,
	occurrence = 0,
	protectedTexts: string[] = []
): string | null {
	const bareOf = (s: string) => {
		let out = '';
		for (const ch of s) if (!INVISIBLE_OR_WS.test(ch)) out += ch;
		return out;
	};
	const target = bareOf(annotationText);
	if (!target) return null;

	const view = buildPlainView(content);
	const bareIdx: number[] = []; // 去空白后的视图下标 -> 视图下标
	for (let j = 0; j < view.text.length; j++) {
		if (!INVISIBLE_OR_WS.test(view.text.charAt(j))) bareIdx.push(j);
	}
	const bareText = bareIdx.map(j => view.text.charAt(j)).join('');

	const at = findNthIndex(bareText, target, occurrence + 1);
	if (at === -1) return null;
	const firstPlain = bareIdx[at];
	const lastPlain = bareIdx[at + target.length - 1];
	if (firstPlain === undefined || lastPlain === undefined) return null;

	let start = view.plainToOrig[firstPlain];
	let end = view.plainToOrig[lastPlain] + 1;
	// 定界符常被标记隔开（**”**== 里的闭合 == 躲在外侧 ** 之后），所以只在
	// 「相邻两个保留字符之间的标记间隙」里继续吸收 ==，绝不吃掉别的可见字符
	for (;;) {
		const gapStart = firstPlain > 0 ? view.plainToOrig[firstPlain - 1] + 1 : 0;
		const atLeft = content.slice(gapStart, start).lastIndexOf('==');
		if (atLeft === -1) break;
		start = gapStart + atLeft;
	}
	for (;;) {
		const nextKept = lastPlain + 1 < view.plainToOrig.length ? view.plainToOrig[lastPlain + 1] : content.length;
		const atRight = content.slice(end, nextKept).indexOf('==');
		if (atRight === -1) break;
		end = end + atRight + 2;
	}

	// 区域必须完整覆盖开/闭定界符，半截标记一律不动（交给上层如实提示）。
	// 右边界允许以 **”** 这类标记收尾（跨加粗跨度时闭合 == 躲在引号内侧），
	// 只要求边界之外没有残留的半截 ==。
	const pairs = scanEqPairs(content, start, end);
	if (pairs.length === 0) return null;
	if (pairs[0][0] !== start) return null;
	const lastClose = pairs[pairs.length - 1][1] + 2;
	if (content.slice(lastClose, end).includes('==')) return null;

	const protect = protectedTexts.map(bareOf).filter(Boolean);
	const drop = new Set<number>();
	for (const [open, close] of pairs) {
		if (protect.length) {
			const inner = bareOf(content.slice(open + 2, close));
			if (inner && protect.includes(inner)) continue;
		}
		for (let k = 0; k < 2; k++) { drop.add(open + k); drop.add(close + k); }
	}
	if (drop.size === 0) return null;

	// 段间分隔用的空注释是本端拆段时插入的，解包后一起清掉，免得源文件留下无意义标记
	const seps: Array<[number, number]> = [];
	for (let p = content.indexOf(SEG_SEPARATOR, start); p !== -1 && p < end; p = content.indexOf(SEG_SEPARATOR, p + SEG_SEPARATOR.length)) {
		if (p + SEG_SEPARATOR.length <= end) seps.push([p, p + SEG_SEPARATOR.length]);
	}
	const inSeparator = (i: number) => seps.some(([s, e]) => i >= s && i < e);

	let out = '';
	for (let i = start; i < end; i++) if (!drop.has(i) && !inSeparator(i)) out += content.charAt(i);
	return content.slice(0, start) + out + content.slice(end);
}

function wrapInlineBalanced(seg: string, wrapOne: (seg: string) => string): string {
  for (const marker of ['**', '~~']) {
    const count = seg.split(marker).length - 1;
    if (count % 2 === 1) {
      // 奇数个标记：选区跨越了它的边界。判断第一个标记是收尾还是开头：
      // 标记前是正文字符（非标点/空白）→ 收尾标记（选区从标记内开始）；否则是开头标记
      const firstIdx = seg.indexOf(marker);
      const beforeCh = firstIdx > 0 ? seg[firstIdx - 1] : '';
      let inside = /[\u4e00-\u9fff\u3040-\u30ff\w]/.test(beforeCh);
      let pos = 0;
      let out = '';
      const emit = (text: string, isInside: boolean) => {
        if (!text) return;
        // 重高亮场景：该段已是完整 ==包裹==，不二次包裹
        if (isInside && text.startsWith('==') && text.endsWith('==')) { out += text; return; }
        out += isInside ? wrapOne(text) : text;
      };
      while (pos <= seg.length) {
        const next = seg.indexOf(marker, pos);
        if (next === -1) { emit(seg.slice(pos), inside); break; }
        emit(seg.slice(pos, next), inside);
        out += marker; // 标记本身留在包裹外
        pos = next + marker.length;
        inside = !inside;
      }
      return out;
    }
  }
  return wrapOne(seg);
}

/**
 * 从文件内容中查找并替换文本（宽松空白匹配）
 * @param wrapFn 包裹函数，接收源文件中匹配到的原始文本（含 ** 等 Markdown 标记），返回替换后的字符串
 *              注意：Obsidian 内联语法（==、<u>、%%）不能跨段落，wrapFn 需要自行处理
 * @param occurrence 0-based：同一文本多次出现时，包裹第几处（阅读模式下由选区在 DOM 中的位置推断）。
 *              缺省 0 = 首次出现，与旧行为一致
 */
export function findAndReplace(
  content: string,
  searchText: string,
  wrapFn: (origMatched: string) => string,
  occurrence = 0
): string | null {

  // 0. 优先在正文（跳过 YAML frontmatter）中匹配，避免标记被写入 frontmatter；
  //    正文未命中时回退到下面的全文匹配流程（保持旧行为）
  const bodyStart = getBodyStartOffset(content);
  if (bodyStart > 0) {
    const bodyResult = findAndReplace(content.slice(bodyStart), searchText, wrapFn, occurrence);
    if (bodyResult !== null) {
      return content.slice(0, bodyStart) + bodyResult;
    }
  }

  // 1. 先尝试精确匹配（原始文本）。只数可见处：%%…%% 注释里的同文本不可见，
  //    把标记插进去会提前闭合注释、让后半条批注泄漏成正文
  const exactIndex = findNthVisibleIndex(content, searchText, occurrence + 1);
  if (exactIndex !== -1) {
    return wrapRange(content, exactIndex, exactIndex + searchText.length, wrapFn);
  }

  // 2. 清理不可见字符后精确匹配
  const cleanedSearch = normalizeText(searchText);
  if (cleanedSearch.length === 0) return null;

  const cleanedIndex = findNthVisibleIndex(content, cleanedSearch, occurrence + 1);
  if (cleanedIndex !== -1) {
    return wrapRange(content, cleanedIndex, cleanedIndex + cleanedSearch.length, wrapFn);
  }

  const spans = getCommentSpans(content);
  const inComment = (s: number, e: number) => overlapsComment(spans, s, e);

  // 3. 在清理后的源文件中查找（建立精确的原始位置映射）
  const cleanedContent = normalizeText(content);
  const cleanedContentIndex = findNthIndex(cleanedContent, cleanedSearch, occurrence + 1);
  if (cleanedContentIndex !== -1) {
    const origToClean: Map<number, number> = new Map();
    let cleanPos = 0;
    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      const isClean = !/[\u200B\u200C\u200D\uFEFF\u2028\u2029]/.test(ch) && ch !== '\u00A0' && ch !== '\u0085';
      if (isClean) {
        origToClean.set(i, cleanPos);
        cleanPos++;
      } else {
        origToClean.set(i, cleanPos);
      }
    }
    origToClean.set(content.length, cleanPos);

    let origStart = -1;
    for (let i = 0; i < content.length; i++) {
      if (origToClean.get(i) === cleanedContentIndex) {
        origStart = i;
        break;
      }
    }
    if (origStart === -1) return null;

    const targetCleanEnd = cleanedContentIndex + cleanedSearch.length;
    let origEnd = -1;
    for (let i = origStart; i <= content.length; i++) {
      const cp = origToClean.get(i);
      if (cp !== undefined && cp >= targetCleanEnd) {
        origEnd = i;
        break;
      }
    }
    if (origEnd === -1) origEnd = content.length;
    if (inComment(origStart, origEnd)) return null;

    return wrapRange(content, origStart, origEnd, wrapFn);
  }

  // 4. 正则模糊匹配（允许单词间有多个空格）
  const words = cleanedSearch.split(/\s+/).filter(w => w.length > 0);
  if (words.length > 1) {
    const pattern = words.map(w => escapeRegex(w)).join('\\s+');
    const regex = new RegExp(pattern, 'g');
    let match: RegExpExecArray | null;
    let seen = 0;
    while ((match = regex.exec(content)) !== null) {
      if (!inComment(match.index, match.index + match[0].length)) {
        if (seen === occurrence) {
          return wrapRange(content, match.index, match.index + match[0].length, wrapFn);
        }
        seen++;
      }
      if (match[0].length === 0) regex.lastIndex++; // 防空匹配死循环
    }
  }

  // 5. 终极回退：忽略所有空白字符（含换行）进行匹配
  const stripAllWhitespace = (s: string) => s.replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF\u2028\u2029\u0085]+/g, '');
  const bareSearch = stripAllWhitespace(cleanedSearch);
  const bareContent = stripAllWhitespace(normalizeText(content));
  if (bareSearch.length === 0) return null;

  const bareIndex = findNthIndex(bareContent, bareSearch, occurrence + 1);
  if (bareIndex !== -1) {
    const bareToOrig: number[] = [];
    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      const isWs = /[\s\u00A0\u200B\u200C\u200D\uFEFF\u2028\u2029\u0085]/.test(ch);
      if (!isWs) bareToOrig.push(i);
    }
    const origStart = bareToOrig[bareIndex];
    if (origStart === undefined) return null;

    const bareEndIdx = bareIndex + bareSearch.length;
    const lastOrig = bareEndIdx - 1 < bareToOrig.length
      ? bareToOrig[bareEndIdx - 1]
      : content.length - 1;
    const origEnd = lastOrig + 1;

    if (inComment(origStart, origEnd)) return null;
    return wrapRange(content, origStart, origEnd, wrapFn);
  }

  // 6. 最终回退：忽略源文件中的简单 Markdown 内联标记（**、~~、`）
  const markdownStripped = stripInlineMarkdown(content);
  if (markdownStripped) {
    const bareFromStripped = stripAllWhitespace(markdownStripped.text);
    if (bareSearch.length > 0) {
      const bareStrippedIndex = findNthIndex(bareFromStripped, bareSearch, occurrence + 1);
      if (bareStrippedIndex !== -1) {
        const strippedStart = markdownStripped.bareToStripped[bareStrippedIndex];
        const strippedEndIdx = bareStrippedIndex + bareSearch.length - 1;
        const strippedEnd = strippedEndIdx < markdownStripped.bareToStripped.length
          ? markdownStripped.bareToStripped[strippedEndIdx]
          : markdownStripped.text.length - 1;

        const origStart = markdownStripped.strippedToOrig[strippedStart];
        const origEnd = markdownStripped.strippedToOrig[strippedEnd] + 1;

        if (inComment(origStart, origEnd)) return null;
        return wrapRange(content, origStart, origEnd, wrapFn);
      }
    }
  }

  // 7. 转义容忍匹配：剪藏/导入笔记常把脚注、符号写成 \[1\] 等转义形式，
  //    阅读模式渲染后用户选中的是未转义文本（[1]），导致前面所有步骤都无法命中。
  //    对 Markdown 可转义字符允许可选的前置反斜杠，空白容忍为 \s+。
  {
    const ESCAPABLE = new Set('\\`*_{}[]()#+-.!~>|<');
    let pattern = '';
    for (const ch of cleanedSearch) {
      if (/\s/.test(ch)) {
        pattern += '\\s+';
      } else if (ESCAPABLE.has(ch)) {
        // 正则层面 \\? = 可选的反斜杠（字符串需写 \\\\?）
        pattern += `\\\\?${escapeRegex(ch)}`;
      } else {
        pattern += escapeRegex(ch);
      }
    }
    const regex = new RegExp(pattern, 'g');
    let seen = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      if (!inComment(match.index, match.index + match[0].length)) {
        if (seen === occurrence) {
          return wrapRange(content, match.index, match.index + match[0].length, wrapFn);
        }
        seen++;
      }
      if (match[0].length === 0) regex.lastIndex++; // 防空匹配死循环
    }
  }

  return null;
}

/**
 * 清理简单 Markdown 内联标记（**、*、~~、==、`），返回：
 * - text: 清理后的文本
 * - strippedToOrig: 清理后位置 -> 原位置
 * - bareToStripped: 再去空白后位置 -> 清理后位置
 */
function stripInlineMarkdown(content: string) {
  const skipIndices = new Set<number>();

  // --- 手动解析 **...** 对（正则 /\*\*[^*]+?\*\*/g 会被前面的大跨度匹配吃掉后续 ** 标记） ---
  {
    const marker = '**';
    const markerLen = marker.length; // 2
    let searchFrom = 0;
    while (true) {
      const openIdx = content.indexOf(marker, searchFrom);
      if (openIdx === -1) break;
      const closeIdx = content.indexOf(marker, openIdx + markerLen);
      if (closeIdx === -1) break;
      // 过滤跨段落的匹配
      if (!content.substring(openIdx + markerLen, closeIdx).includes('\n\n')) {
        for (let i = 0; i < markerLen; i++) {
          skipIndices.add(openIdx + i);
          skipIndices.add(closeIdx + i);
        }
      }
      searchFrom = openIdx + markerLen;
    }
  }

  // --- ~~删除线~~（用正则，因为较少跨段落问题） ---
  {
    const pattern = /~~[^~]+?~~/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      if (match[0].includes('\n\n')) continue;
      const start = match.index;
      const end = match.index + match[0].length;
      for (let i = 0; i < 2; i++) {
        skipIndices.add(start + i);
        skipIndices.add(end - 1 - i);
      }
    }
  }

  // --- `行内代码`（用正则） ---
  {
    const pattern = /`[^`]+?`/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      if (match[0].includes('\n\n')) continue;
      const start = match.index;
      const end = match.index + match[0].length;
      skipIndices.add(start);
      skipIndices.add(end - 1);
    }
  }

  let strippedText = '';
  const strippedToOrig: number[] = [];
  const wsStrippedToStripped: number[] = [];

  for (let i = 0; i < content.length; i++) {
    if (skipIndices.has(i)) continue;

    const ch = content[i];
    const isWs = /[\s\u00A0\u200B\u200C\u200D\uFEFF\u2028\u2029\u0085]/.test(ch);

    strippedText += ch;
    strippedToOrig[strippedText.length - 1] = i;

    if (!isWs) {
      wsStrippedToStripped.push(strippedText.length - 1);
    }
  }

  return {
    text: strippedText,
    strippedToOrig,
    bareToStripped: wsStrippedToStripped,
  };
}

/**
 * 从文件内容中移除包裹标记（宽松空白匹配）
 */
export function unwrapText(content: string, prefix: string, suffix: string, searchText: string): string | null {
  // 精确匹配
  const wrapped = `${prefix}${searchText}${suffix}`;
  const exactIndex = content.indexOf(wrapped);
  if (exactIndex !== -1) {
    return content.substring(0, exactIndex) + searchText + content.substring(exactIndex + wrapped.length);
  }

  // 宽松匹配
  const parts = searchText.split(/\s+/);
  if (parts.length <= 1) return null;
  const escapedPrefix = escapeRegex(prefix);
  const escapedSuffix = escapeRegex(suffix);
  const pattern = `${escapedPrefix}${parts.map(p => escapeRegex(p)).join('\\s+')}\\s*${escapedSuffix}`;
  const regex = new RegExp(pattern);
  const match = content.match(regex);
  if (!match) return null;

  return content.substring(0, match.index!) + searchText + content.substring(match.index! + match[0].length);
}

/**
 * 在编辑器中包裹选中文本（Live Preview 模式）
 */
export function wrapSelection(editor: Editor, prefix: string, suffix: string): boolean {
  const selection = editor.getSelection();
  if (!selection) return false;
  
  editor.replaceSelection(`${prefix}${selection}${suffix}`);
  return true;
}

/**
 * 在编辑器中追加文本到选中内容后面
 */
export function appendToSelection(editor: Editor, suffix: string): boolean {
  const selection = editor.getSelection();
  if (!selection) return false;
  
  editor.replaceSelection(`${selection}${suffix}`);
  return true;
}

/** 阅读模式选区的渲染块锚点：块文本 + 块内偏移 + 前后块（消歧用） */
export interface ReadingSelectionAnchor {
  /** 选区所在渲染块（段落/标题/列表项…）的可见文本，不含插件注入的气泡 */
  block: string;
  /** 选区起点在 block 文本中的字符偏移 */
  offset?: number;
  /** 上一个渲染块的可见文本 */
  prev?: string;
  /** 下一个渲染块的可见文本 */
  next?: string;
}

/**
 * 锚点比对用的归一化：只留「读者能看到的字」。
 * 源码里的 ==、%%注释%%、**、`、<u>…</u>、链接语法、脚注引用、列表/标题前缀
 * 都不会出现在渲染块文本里，不归一化就对不上。
 */
function normalizeAnchorText(s: string): string {
  if (!s) return '';
  return s
    .replace(/!\[\[[^\]]*\]\]/g, '')              // 嵌入（渲染为图片/块，无文字）
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')         // 图片
    .replace(/\[\[([^\]]*)\]\]/g, (_m, inner: string) => {
      const parts = inner.split('|');
      return parts[parts.length - 1];             // wikilink：只留显示文字
    })
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')      // 链接：只留链接文字
    .replace(/\[\^[^\]]*\]/g, '')                 // 脚注引用
    .replace(/<[^>]*>/g, '')                      // <u> 等 HTML 标签
    .replace(/%%.*?%%/g, '')                      // 内联注释
    .replace(/\*\*|~~|==|`/g, '')                 // 行内标记字符
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    // 每行开头的标题/引用/列表标记
    .replace(/^[ \t>]*(?:#{1,6}[ \t]+|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,2}[.)][ \t]+)?/gm, '')
    .replace(/[\s\u00A0\u200B\u200C\u200D\uFEFF\u2028\u2029\u0085]+/g, '');
}

/** 按空行切段，返回 [start, end) 区间（保留原文下标，便于与纯文本视图对齐） */
function splitParagraphRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let lineStart = 0;
  let paraStart = -1;
  for (let i = 0; i <= text.length; i++) {
    const atEnd = i === text.length;
    const isNewline = !atEnd && text.charAt(i) === '\n';
    if (atEnd || isNewline) {
      const line = text.slice(lineStart, i);
      if (!line.trim()) {
        if (paraStart >= 0) { ranges.push({ start: paraStart, end: lineStart }); paraStart = -1; }
      } else if (paraStart < 0) {
        paraStart = lineStart;
      }
      if (isNewline) lineStart = i + 1;
    }
  }
  if (paraStart >= 0) ranges.push({ start: paraStart, end: text.length });
  return ranges;
}

/** 用渲染块锚点把选区换算成 occurrence（0-based）。返回 null 表示无法确定，调用方退回旧推断 */
export function occurrenceFromReadingAnchor(
  content: string,
  anchor: ReadingSelectionAnchor | null | undefined,
  selectionText?: string,
): number | null {
  if (!content || !anchor || !anchor.block) return null;
  const selection = (selectionText || '').trim();
  if (!selection) return null;

  const normSel = normalizeAnchorText(selection);
  const normBlock = normalizeAnchorText(anchor.block);
  if (!normSel || !normBlock) return null;
  // 锚点与选区对不上（上一个选区的快照 / 选区跨块）：不猜
  if (!normBlock.includes(normSel)) return null;

  // 选区起点在块文本中的归一化偏移，必须正好对准选区的开头
  const rawOffset = Math.max(0, Math.min(anchor.offset ?? 0, anchor.block.length));
  const startInBlock = normalizeAnchorText(anchor.block.slice(0, rawOffset)).length;
  if (startInBlock + normSel.length > normBlock.length) return null;
  if (!normBlock.startsWith(normSel, startInBlock)) return null;

  // 正文（跳过 frontmatter）的可见文本，按空行切段
  const body = content.slice(getBodyStartOffset(content));
  const plain = buildPlainView(body).text;
  const ranges = splitParagraphRanges(plain);
  if (ranges.length === 0) return null;

  const normParas: string[] = [];
  const normStarts: number[] = [];
  let running = 0;
  for (const r of ranges) {
    const np = normalizeAnchorText(plain.slice(r.start, r.end));
    normParas.push(np);
    normStarts.push(running);
    running += np.length;
  }

  // 候选段落：可见文本与渲染块完全一致（去标记/空白后）
  let candidates: number[] = [];
  for (let i = 0; i < normParas.length; i++) {
    if (normParas[i] === normBlock) candidates.push(i);
  }
  if (candidates.length === 0) return null;

  // 完全相同的重复段落：用相邻块消歧；对不上就不猜，交回旧推断
  if (candidates.length > 1) {
    const prev = normalizeAnchorText(anchor.prev || '');
    const next = normalizeAnchorText(anchor.next || '');
    candidates = candidates.filter((i) => {
      if (prev) {
        const before = i > 0 ? normParas[i - 1] : '';
        if (!before.endsWith(prev.slice(-24))) return false;
      }
      if (next) {
        const after = i + 1 < normParas.length ? normParas[i + 1] : '';
        if (!after.startsWith(next.slice(0, 24))) return false;
      }
      return true;
    });
  }
  if (candidates.length !== 1) return null;

  const target = normStarts[candidates[0]] + startInBlock;
  const normalized = normParas.join('');
  const before = normalized.slice(0, target);
  // 与 findNthVisibleIndex 同口径：逐个起点计数（允许重叠）
  let occurrence = 0;
  let idx = before.indexOf(normSel);
  while (idx !== -1) {
    occurrence++;
    idx = before.indexOf(normSel, idx + 1);
  }
  return occurrence;
}

/**
 * 从 Reading Mode 的 DOM 中获取选中文本
 */
export function getReadingModeSelection(): string | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return null;

  const text = selection.toString().trim();
  return text || null;
}

/**
 * 推断阅读模式选区中的文本是其在预览正文中的第几处出现（0-based，首个返回 0）。
 * 原理：用 Range 计算选区起点在预览容器文本流中的偏移，统计该偏移之前（含起点处）
 * 目标文本已完整出现的次数。同一段文本多次出现时，用它把 == 包裹写到正确的那一处。
 * 探测失败一律返回 0（退回旧行为）。
 */
export function getReadingModeOccurrence(selectionText: string): number {
  try {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return 0;
    const range = sel.getRangeAt(0);

    const startNode = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer as HTMLElement
      : range.startContainer.parentElement;
    const root = startNode?.closest('.markdown-preview-view, .markdown-rendered');
    if (!root) return 0;

    // 选区起点之前，预览容器内的文本长度
    const pre = document.createRange();
    pre.selectNodeContents(root);
    pre.setEnd(range.startContainer, range.startOffset);
    const pos = pre.toString().length;

    const probe = selectionText.trim();
    if (!probe) return 0;
    const text = root.textContent || '';

    // 属性面板（metadata-container）渲染在正文之前，其 description 常复述导语。
    // 计数时跳过该区域，否则正文首段的 occurrence 会被面板里的同文本推高，
    // 导致 == 包裹在原文中定位失败（弹「未能在原文中定位所选文本」）。
    const metaLen = Array.from(root.querySelectorAll('.metadata-container'))
      .reduce((sum, el) => sum + (el.textContent?.length ?? 0), 0);
    if (pos < metaLen) return 0; // 选区起点落在属性面板内：不参与正文 occurrence 推断

    // 精确统计：pos 及之前（跳过属性面板区域）完整出现的次数（第 N 处出现 → 返回 N-1）
    let count = 0;
    let idx = text.indexOf(probe);
    while (idx !== -1 && idx <= pos) {
      if (idx >= metaLen) count++;
      idx = text.indexOf(probe, idx + 1);
    }
    if (count > 0) return count - 1;

    // 回退：渲染文本与选区文本可能有空白差异，归一化后计数
    // （归一化前缀 = 选区起点之前的文本，其中完整出现过的次数即所选出现的 0-based 序号）
    const norm = (s: string) => s.replace(/\s+/g, '');
    const nProbe = norm(probe);
    if (nProbe.length < 2) return 0;
    const nText = norm(text.slice(metaLen, pos));
    let nCount = 0;
    let sIdx = nText.indexOf(nProbe);
    while (sIdx !== -1) {
      nCount++;
      sIdx = nText.indexOf(nProbe, sIdx + 1);
    }
    return nCount;
  } catch {
    return 0;
  }
}

/** 阅读模式下可作为锚点的文本块元素（取最内层） */
const ANCHOR_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, td, th, dt, dd, figcaption, pre, blockquote';

/**
 * 从当前阅读模式选区取「渲染块锚点」。
 * 懒渲染会让预览 DOM 缺少未滚到的段落，靠整页文本流数 occurrence 会从 0 起（回归场景）：
 * 结论段落与开头导语几乎相同，高亮被写到了开头那段。这里改用选区所在这一块的完整
 * 文本 + 块内偏移（+ 相邻块），回到原文里认出到底是哪一段。
 */
export function getReadingModeAnchor(): ReadingSelectionAnchor | null {
  try {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);

    const startEl = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer as Element
      : range.startContainer.parentElement;
    if (!startEl) return null;

    const root = startEl.closest('.markdown-preview-view, .markdown-rendered');
    if (!root) return null;
    // 属性面板（frontmatter）里的选区不参与正文定位
    if (startEl.closest('.metadata-container')) return null;

    const blockEl = (startEl.closest(ANCHOR_BLOCK_SELECTOR) as HTMLElement | null);
    if (!blockEl || !root.contains(blockEl)) return null;

    // 块文本：剔除插件自己注入的气泡/按钮等 UI（它们不是正文，且会污染比对）
    const visibleText = (el: Element): string => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone
        .querySelectorAll('.fleur-annotation-bubble, .fleur-annotation-tooltip, .copy-code-button, button, svg')
        .forEach((n) => n.remove());
      return clone.textContent || '';
    };

    const block = visibleText(blockEl);
    if (!block.trim()) return null;

    // 选区起点在块文本中的偏移
    const pre = document.createRange();
    pre.selectNodeContents(blockEl);
    pre.setEnd(range.startContainer, range.startOffset);
    const offset = Math.max(0, Math.min(pre.toString().length, block.length));

    // 相邻块文本：只在同层兄弟里找，不跨 section（远段文本只会误导）
    const siblingText = (dir: 'prev' | 'next'): string | undefined => {
      let cur: Element | null = blockEl;
      while (cur) {
        cur = dir === 'prev' ? cur.previousElementSibling : cur.nextElementSibling;
        if (!cur) return undefined;
        if (cur.classList.contains('fleur-annotation-bubble') || cur.classList.contains('fleur-annotation-tooltip')) continue;
        if (cur.classList.contains('metadata-container')) return undefined;
        const t = visibleText(cur);
        if (t.trim()) return t;
      }
      return undefined;
    };

    return { block, offset, prev: siblingText('prev'), next: siblingText('next') };
  } catch {
    return null;
  }
}

/**
 * 检查是否在 Reading Mode 中
 */
export function isInReadingMode(target: EventTarget | null): boolean {
  if (!target) return false;
  const el = target as HTMLElement;
  return !!el.closest?.('.markdown-preview-view, .markdown-rendered');
}

/**
 * 检查是否在 Live Preview 模式
 */
export function isInLivePreview(target: EventTarget | null): boolean {
  if (!target) return false;
  const el = target as HTMLElement;
  return !!el.closest?.('.markdown-source-view, .cm-editor');
}
