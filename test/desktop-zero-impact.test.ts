// 桌面端零影响 · 运行时冒烟测试
// 真跑 patcher.ts / ai-chat-modal.ts 的桌面代码路径（Platform.isMobile=false），
// 并跑移动端对照组，证明 isMobile 分支真实分流、桌面路径与 1.1.10 行为一致。
import { createRequire } from 'module';
const { JSDOM } = createRequire(import.meta.url)('jsdom') as typeof import('jsdom');

// ── jsdom 环境 ──────────────────────────────────────────────
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
	pretendToBeVisual: true,
	url: 'http://localhost/',
});
const g = globalThis as any;
const setGlobal = (k: string, v: unknown) => {
	try {
		(g as any)[k] = v;
	} catch {
		Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
	}
};
setGlobal('window', dom.window);
setGlobal('document', dom.window.document);
setGlobal('navigator', dom.window.navigator);
setGlobal('localStorage', dom.window.localStorage);
setGlobal('HTMLElement', dom.window.HTMLElement);
setGlobal('Element', dom.window.Element);
setGlobal('Node', dom.window.Node);
setGlobal('MutationObserver', dom.window.MutationObserver);
// lucideIcon 走 DOMParser + importNode 构建 SVG（1.3.10 起不再用 innerHTML）
setGlobal('DOMParser', dom.window.DOMParser);
setGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
setGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
// 阻断意外网络访问（AI 流式请求绝不许在测试中出网）
g.fetch = async () => {
	throw new Error('network blocked in test');
};

// ── Obsidian DOM 扩展 polyfill ─────────────────────────────
const proto = dom.window.Element.prototype as any;
proto.createDiv = function (cls?: string) {
	const d = this.ownerDocument.createElement('div');
	if (cls) d.className = cls;
	this.appendChild(d);
	return d;
};
proto.createSpan = function (cls?: string) {
	const s = this.ownerDocument.createElement('span');
	if (cls) s.className = cls;
	this.appendChild(s);
	return s;
};
proto.createEl = function (tag: string, cls?: string) {
	const e = this.ownerDocument.createElement(tag);
	if (cls) e.className = cls;
	this.appendChild(e);
	return e;
};
proto.setCssStyles = function (styles: Record<string, string>) {
	Object.assign(this.style, styles);
};
proto.hasClass = function (c: string) {
	return this.classList.contains(c);
};
proto.addClass = function (c: string) {
	this.classList.add(c);
};
proto.removeClass = function (c: string) {
	this.classList.remove(c);
};
proto.toggleClass = function (c: string, v: boolean) {
	this.classList.toggle(c, !!v);
};
proto.empty = function () {
	this.textContent = '';
};
proto.setText = function (t: string) {
	this.textContent = t;
	return this;
};
proto.findAll = function (sel: string) {
	return Array.from(this.querySelectorAll(sel));
};

// ── 断言工具 ───────────────────────────────────────────────
let passed = 0;
const failures: string[] = [];
function assert(cond: boolean, name: string) {
	if (cond) {
		passed++;
		console.log(`  ✅ ${name}`);
	} else {
		failures.push(name);
		console.error(`  ❌ ${name}`);
	}
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── 被测模块（obsidian → mock，由 esbuild alias 处理）──────
const obsidian = await import('obsidian');
const { AIChatPanel } = await import('../src/ai-chat-modal');
const { MarkdownPatcher } = await import('../src/patcher');

// mock 插件实例
function makeMockPlugin() {
	return {
		app: {
			workspace: {
				getActiveViewOfType: () => null,
				getActiveFile: () => null,
				on: () => ({}),
			},
			vault: { read: async () => '', modify: async () => {} },
		},
		settings: {
			highlightColor: '#FFD43B',
			underlineColor: 'orangered',
			wavyColor: 'purple',
			readingContextMenu: true,
		},
		registerMarkdownPostProcessor: () => {},
		generateId: () => 'test-' + Math.random().toString(36).slice(2),
		store: { addAnnotation: async () => ({}) },
	} as any;
}

console.log('\n═══ 测试 1：桌面端 AIChatPanel（Platform.isMobile=false）═══');
{
	(obsidian.Platform as any).isMobile = false;
	const plugin = makeMockPlugin();
	const panel = new AIChatPanel(plugin, '测试文本', 'explain');
	(panel as any).buildPanel(80, 60);
	const el = (panel as any).panelEl as HTMLElement;

	assert(!!el, '面板创建成功');
	assert(!el.classList.contains('fleur-ai-mobile'), '不带移动端 class（.fleur-ai-mobile）');
	assert(!el.querySelector('.fleur-ai-expand-btn'), '不创建展开/收起按钮（移动端专属）');
	assert(!!el.querySelector('.fleur-ai-resize-handle'), '缩放手柄保留（桌面功能）');
	assert(el.style.top.endsWith('px') && parseFloat(el.style.top) > 0, `内联定位生效（top=${el.style.top}，桌面锚点/记忆定位逻辑未变）`);
	assert(el.style.width === '440px', `内联宽度 440px（桌面固定尺寸未变）`);
	const header = el.querySelector('.fleur-ai-header') as any;
	assert(!!header, '标题栏存在');
	panel.close();
	assert(!document.querySelector('.fleur-ai-panel'), 'close() 清理面板');
	assert(!localStorage.getItem('fleur-annotation-ai-panel-pos'), '未发生位置写入（桌面拖拽才会写，行为未变）');
}

console.log('\n═══ 测试 2：桌面端 patcher（不注册选区工具条）═══');
{
	(obsidian.Platform as any).isMobile = false;
	const added: string[] = [];
	const orig = document.addEventListener.bind(document);
	(document as any).addEventListener = (t: string, f: any, o?: any) => {
		added.push(t);
		return orig(t, f, o);
	};
	const patcher = new MarkdownPatcher(makeMockPlugin());
	patcher.install();
	assert(!added.includes('selectionchange'), '桌面不注册 selectionchange 监听（移动端选区工具条零残留）');
	assert(added.includes('contextmenu') && added.includes('mouseup'), '桌面原有 contextmenu/mouseup 监听完整保留');
	// 桌面上 selectionchange 事件即便触发也不应产生工具条
	document.dispatchEvent(new dom.window.Event('selectionchange'));
	await sleep(450);
	assert(!document.querySelector('.fleur-mselbar'), '桌面触发 selectionchange 也不出现 .fleur-mselbar');
	patcher.uninstall();
	assert(!document.querySelector('.fleur-mselbar'), 'uninstall 干净');
}

console.log('\n═══ 测试 3：移动端对照组（证明分支真实分流）═══');
{
	(obsidian.Platform as any).isMobile = true;
	const plugin = makeMockPlugin();
	const panel = new AIChatPanel(plugin, '测试文本', 'explain');
	(panel as any).buildPanel();
	const el = (panel as any).panelEl as HTMLElement;
	assert(el.classList.contains('fleur-ai-mobile'), '移动端带 .fleur-ai-mobile class');
	assert(!!el.querySelector('.fleur-ai-expand-btn'), '移动端创建展开/收起按钮');
	assert(el.style.top === '' && el.style.left === '', '移动端无内联定位（由 CSS 两级形态接管）');
	// 展开切换
	const expandBtn = el.querySelector('.fleur-ai-expand-btn') as HTMLElement;
	expandBtn.click();
	assert(el.classList.contains('is-expanded'), '点击展开 → is-expanded');
	expandBtn.click();
	assert(!el.classList.contains('is-expanded'), '再点收起 → 两级形态切回');
	panel.close();

	// 移动端 patcher：选区稳定 → 底部工具条
	const patcher = new MarkdownPatcher(plugin);
	patcher.install();
	// 模拟笔记正文容器（真实 Obsidian 中选区锚点位于 .markdown-*-view 内）
	const note = document.createElement('div');
	note.className = 'markdown-source-view';
	note.textContent = '这是需要批注的正文内容。';
	document.body.appendChild(note);
	const range = document.createRange();
	range.selectNodeContents(note);
	dom.window.getSelection()!.removeAllRanges();
	dom.window.getSelection()!.addRange(range);
	document.dispatchEvent(new dom.window.Event('selectionchange'));
	await sleep(450);
	const bar = document.querySelector('.fleur-mselbar') as HTMLElement;
	assert(!!bar, '移动端选区稳定后出现 .fleur-mselbar');
	assert(!!bar && !bar.querySelector('[aria-label="复制"]'), '工具条无复制按钮（fleurEpub 决策①）');
	assert(!!bar && bar.querySelectorAll('.fleur-mselbar-btn').length >= 4, '工具条按钮齐全（划线/批注/AI/译）');
	patcher.uninstall();
	(obsidian.Platform as any).isMobile = false;
}

	// ── 测试 4：CSS 作用域核查 ──────────────────────────────────
console.log('\n═══ 测试 5：移动端点按标注 → 清除动作卡（fleurEpub annquick 范式）═══');
{
	const deleted: string[] = [];
	function makeTapPlugin() {
		const p = makeMockPlugin();
		p.app.workspace.getActiveFile = () => ({ path: 'test.md' }) as any;
		p.refreshSidebar = () => {};
		p.store = {
			load: async () => ({
				annotations: [
					{ id: 'a1', type: 'highlight', text: '被高亮的文字', createdAt: 1, updatedAt: 1 },
					{ id: 'a2', type: 'comment', text: '带批注的句子', comment: '这是批注内容', createdAt: 2, updatedAt: 2 },
				],
			}),
			deleteAnnotation: async (_path: string, id: string) => { deleted.push(id); },
		};
		return p;
	}
	const clickAt = (el: Element) => {
		el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, clientX: 120, clientY: 200 }));
	};

	// ─ 桌面负例：点 mark 不弹卡 ─
	(obsidian.Platform as any).isMobile = false;
	{
		const plugin = makeTapPlugin();
		const patcher = new MarkdownPatcher(plugin);
		patcher.install();
		const mark = document.createElement('mark');
		mark.textContent = '被高亮的文字';
		document.body.appendChild(mark);
		clickAt(mark);
		await sleep(100);
		assert(!document.querySelector('.fleur-ann-mcard'), '桌面点按标注不弹动作卡（桌面零影响）');
		mark.remove();
		patcher.uninstall();
	}

	// ─ 移动端正例：点 mark → 卡 → 清除 ─
	(obsidian.Platform as any).isMobile = true;
	{
		// 清掉测试 3 遗留的活动选区：真实场景轻点会先塌缩选区，
		// 这里不清理会让 onMobileTap 误判为「正在选段」而放行失败
		dom.window.getSelection()!.removeAllRanges();
		const plugin = makeTapPlugin();
		const patcher = new MarkdownPatcher(plugin);
		patcher.install();
		const view = document.createElement('div');
		view.className = 'markdown-preview-view';
		view.innerHTML = '<p><mark>被高亮的文字</mark> 正文 <mark>带批注的句子</mark></p>';
		document.body.appendChild(view);
		await sleep(450); // 等 injectCommentBubbles debounce 注入 data-fleur-annotation id
		const marks = view.querySelectorAll('mark');
		assert(marks[0].getAttribute('data-fleur-annotation') === 'a1', '注入阶段给纯高亮也打了标注 id（点按命中前提）');
		// 气泡是 mark.after(bubble) 的兄弟节点（历史实现如此），不是子元素
		const bubbleCount = view.querySelectorAll('.fleur-annotation-bubble').length;
		assert(bubbleCount === 1, `纯高亮不注入气泡、带批注内容的注入一个（实际 ${bubbleCount} 个）`);

		clickAt(marks[0]);
		await sleep(100);
		let card = document.querySelector('.fleur-ann-mcard') as HTMLElement;
		assert(!!card, '移动端点按高亮 → 弹出动作卡');
		assert(!!card && !card.querySelector('.fleur-ann-mcard-text'), '纯高亮无批注内容区（紧凑清除卡）');
		const btnLabel = card?.querySelector('.fleur-ann-mcard-label')?.textContent;
		assert(btnLabel === '清除高亮', `清除按钮按类型描述（实际：${btnLabel}）`);
		(card!.querySelector('.fleur-ann-mcard-btn') as HTMLElement).click();
		await sleep(50);
		assert(deleted.includes('a1'), '点击清除 → 走 deleteAnnotation（墓碑删除链路）');
		assert(!document.querySelector('.fleur-ann-mcard'), '清除后动作卡关闭');

		// 真机修复回归：点按落在按钮子元素（图标/文字 span）上同样生效（closest 命中）
		clickAt(marks[0]);
		await sleep(100);
		card = document.querySelector('.fleur-ann-mcard') as HTMLElement;
		assert(!!card, '再次点按弹出动作卡');
		const labelSpan = card!.querySelector('.fleur-ann-mcard-label') as HTMLElement;
		labelSpan.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
		await sleep(50);
		assert(deleted.filter(d => d === 'a1').length === 2, '点按按钮子元素（label span）同样触发清除');
		assert(!document.querySelector('.fleur-ann-mcard'), '子元素点击后动作卡关闭');

		clickAt(marks[1]);
		await sleep(100);
		card = document.querySelector('.fleur-ann-mcard') as HTMLElement;
		assert(!!card && !!card.querySelector('.fleur-ann-mcard-text'), '点按带批注的标注 → 卡内展示批注内容');
		const btnLabel2 = card?.querySelector('.fleur-ann-mcard-label')?.textContent;
		assert(btnLabel2 === '清除批注', `批注型清除按钮文案正确（实际：${btnLabel2}）`);
		// 点外部关闭已改 pointerdown 捕获（fleurEpub 同款，先于 click 合成）
		document.body.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }));
		await sleep(50);
		assert(!document.querySelector('.fleur-ann-mcard'), 'pointerdown 点卡片外部 → 关闭（不误删）');
		assert(!deleted.includes('a2'), '仅点外部不触发删除');

		view.remove();
		patcher.uninstall();
		assert(!document.querySelector('.fleur-ann-mcard'), 'uninstall 清理动作卡');
	}
	(obsidian.Platform as any).isMobile = false;
}

console.log('\n═══ 测试 7：删除定位（occurrence 感知 + 分段解包 + 注入配对）═══');
{
	function mkPlugin() {
		const p = makeMockPlugin();
		p.app.workspace.getActiveFile = () => ({ path: 'test.md' }) as any;
		p.refreshSidebar = () => {};
		p.store = {
			load: async () => ({ annotations: [] }),
			deleteAnnotation: async () => {},
		};
		return p;
	}
	// ─ tryUnwrap：同文本多处高亮，occurrence 定位到正确的那一处 ─
	const patcher = new MarkdownPatcher(mkPlugin());
	const dupContent = '前文 ==重复文本== 中段 ==重复文本== 后文';
	const mkAnn = (occurrence: number) => ({ type: 'highlight', text: '重复文本', occurrence });
	const unwrap = (content: string, ann: any) => (patcher as any).tryUnwrap(content, ann, ann.occurrence ?? 0);

	const r0 = unwrap(dupContent, mkAnn(0));
	assert(r0 === '前文 重复文本 中段 ==重复文本== 后文', 'occurrence=0 解包第一处（首处高亮清除正确）');
	const r1 = unwrap(dupContent, mkAnn(1));
	assert(r1 === '前文 ==重复文本== 中段 重复文本 后文', 'occurrence=1 解包第二处（第二处清除不再错剥首处——真机「清除后高亮仍在」根因）');
	const r2 = unwrap(dupContent, mkAnn(5));
	assert(r2 === dupContent, 'occurrence 越界不改源码（宁可不剥也不错剥）');

	// ─ 分段包裹解包（创建端 wrapSegmented 的跨段/跨标记产物）──
	const segContent = '开头 ==甲段内容==\n\n==乙段内容== 结尾';
	const segAnn = { type: 'highlight', text: '甲段内容 乙段内容', occurrence: 0 };
	const rs = unwrap(segContent, segAnn);
	assert(rs === '开头 甲段内容\n\n乙段内容 结尾', '跨段分段高亮整窗解包（两处 == 同时移除）');

	// ─ 注入配对：同文本两条批注按文档顺序分配 id（与删除端 occurrence 闭环）──
	(obsidian.Platform as any).isMobile = true;
	{
		dom.window.getSelection()!.removeAllRanges();
		const plugin = mkPlugin();
		plugin.store = {
			load: async () => ({
				annotations: [
					{ id: 'd1', type: 'highlight', text: '重复文本', createdAt: 1, updatedAt: 1, occurrence: 0 },
					{ id: 'd2', type: 'highlight', text: '重复文本', createdAt: 2, updatedAt: 2, occurrence: 1 },
				],
			}),
			deleteAnnotation: async (_p: string, id: string) => { deleted.push(id); },
		} as any;
		const p2 = new MarkdownPatcher(plugin);
		p2.install();
		const view = document.createElement('div');
		view.className = 'markdown-preview-view';
		view.innerHTML = '<p><mark>重复文本</mark> 正文 <mark>重复文本</mark></p>';
		document.body.appendChild(view);
		await sleep(450);
		const marks = view.querySelectorAll('mark');
		assert(marks[0].getAttribute('data-fleur-annotation') === 'd1', '同文本第 1 处 mark 配对 occurrence=0 的批注');
		assert(marks[1].getAttribute('data-fleur-annotation') === 'd2', '同文本第 2 处 mark 配对 occurrence=1 的批注');
		view.remove();
		p2.uninstall();
	}
	(obsidian.Platform as any).isMobile = false;
}

console.log('\n═══ 测试 8：删除按视图模式分流（阅读模式走 vault 重载）═══');
{
	function mkRoutePlugin(ann: any) {
		const p = makeMockPlugin();
		p.app.workspace.getActiveFile = () => ({ path: 'test.md' }) as any;
		p.app.workspace.getLeavesOfType = () => [] as any;
		p.refreshSidebar = () => {};
		p.store = {
			load: async () => ({ annotations: [ann] }),
			deleteAnnotation: async (_path: string, id: string) => { deletedIds.push(id); },
		};
		return p;
	}
	const deletedIds: string[] = [];
	const ann = { id: 'r1', type: 'highlight', text: '被高亮的文字', createdAt: 1, updatedAt: 1 };
	const docWithMark = '正文前 ==被高亮的文字== 正文后';
	const unwrapped = '正文前 被高亮的文字 正文后';
	const run = async (mode: 'preview' | 'source') => {
		const plugin = mkRoutePlugin(ann);
		const editorCalls: string[] = [];
		const fakeEditor = {
			getValue: () => docWithMark,
			setValue: (v: string) => { editorCalls.push(v); },
		};
		let modified: string | null = null;
		plugin.app.vault.read = async () => docWithMark;
		plugin.app.vault.modify = async (_f: any, data: string) => { modified = data; };
		const patcher = new MarkdownPatcher(plugin);
		(patcher as any).getActiveView = () => ({ editor: fakeEditor, getMode: () => mode });
		await patcher.deleteAnnotation('r1');
		return { editorCalls, get modified() { return modified; } };
	};

	// 阅读模式：editor 存在但休眠 → 必须走 vault.modify + setViewState，不碰 editor.setValue
	{
		const r = await run('preview');
		assert(r.editorCalls.length === 0, '阅读模式下不写休眠 editor（真机「提示已删除而高亮仍在」根因）');
		assert((r as any).modified === unwrapped, '阅读模式走 vault.modify 改写源码');
		assert(deletedIds.includes('r1'), '阅读模式删除仍走墓碑链路');
	}
	// Live Preview / 源码模式：editor 即时生效
	{
		const r = await run('source');
		assert(r.editorCalls.length === 1 && r.editorCalls[0] === unwrapped, 'Live Preview 模式走 editor.setValue 即时生效');
		assert((r as any).modified === null, 'Live Preview 模式不绕道 vault');
	}
}

console.log('\n═══ 测试 6：styles.css 移动端块作用域 ═══');
{
	const fs = await import('fs');
	const css = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
	const mobileIdx = css.indexOf('移动端适配');
	assert(mobileIdx > 0, '找到移动端适配 CSS 块');
	// 作用域核查只该管移动端适配块本身：块结束标记之后是查词窗/生词本/选区菜单/阅读助手
	// 这些跨端样式，由插件自有类名前缀限定，不该要求 .is-mobile 前缀。
	// 结束标记一旦被删掉，退回「扫到文件末尾」——宁可误报也不悄悄放宽约束。
	const endIdx = css.indexOf('移动端适配块结束', mobileIdx);
	assert(endIdx > mobileIdx, '找到移动端适配块结束标记（缺失=按全文件扫描，会误报跨端样式）');
	const block = endIdx > mobileIdx ? css.slice(mobileIdx, endIdx) : css.slice(mobileIdx);
	const lines = block.split('\n');
	const offenders: string[] = [];
	let depth = 0;
	let currentSel = '';
	for (const line of lines) {
		const trimmed = line.trim();
		if (depth === 0 && trimmed && !trimmed.startsWith('/*') && !trimmed.startsWith('*') && !trimmed.startsWith('//')) {
			if (/[{,]\s*$/.test(trimmed) || trimmed.endsWith('{')) {
				currentSel = trimmed.replace(/\{.*$/, '').trim();
				// 逗号分隔的多选择器逐个检查
				for (const sel of currentSel.split(',')) {
					const s = sel.trim();
					if (!s) continue;
					const ok = s.startsWith('body.is-mobile') || s.startsWith('.fleur-ai-expand-btn');
					if (!ok) offenders.push(s);
				}
			}
		}
		depth += (line.match(/\{/g) || []).length;
		depth -= (line.match(/\}/g) || []).length;
		if (depth < 0) depth = 0;
	}
	assert(offenders.length === 0, `移动端块所有顶层选择器均限定作用域${offenders.length ? '，违规：' + offenders.join(' | ') : '（.fleur-ai-expand-btn 全局规则元素仅移动端创建，与 fleurEpub 同策略）'}`);
}

console.log(`\n═══════ 结果：${passed} 通过，${failures.length} 失败 ═══════`);
if (failures.length) {
	console.error('失败项：', failures);
	process.exit(1);
}
