// 移动端批注侧边栏 · 运行时冒烟测试
// 验证：悬浮入口挂载与角标、抽屉打开/渲染批注卡片、点卡片定位前先收起抽屉、
// 批注刷新、非 Markdown 笔记隐藏入口、销毁清理。
import { createRequire } from 'module';
const { JSDOM } = createRequire(import.meta.url)('jsdom') as typeof import('jsdom');

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
	pretendToBeVisual: true,
	url: 'http://localhost/',
});
const g = globalThis as any;
const setGlobal = (k: string, v: unknown) => {
	try { (g as any)[k] = v; } catch { Object.defineProperty(g, k, { value: v, configurable: true, writable: true }); }
};
setGlobal('window', dom.window);
setGlobal('document', dom.window.document);
setGlobal('navigator', dom.window.navigator);
setGlobal('HTMLElement', dom.window.HTMLElement);
setGlobal('Element', dom.window.Element);
setGlobal('Node', dom.window.Node);
setGlobal('MutationObserver', dom.window.MutationObserver);
setGlobal('DOMParser', dom.window.DOMParser);
setGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
setGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));

const proto = dom.window.Element.prototype as any;
proto.createDiv = function (cls?: any) {
	const d = this.ownerDocument.createElement('div');
	if (typeof cls === 'string') d.className = cls;
	else if (cls && typeof cls === 'object') { if (cls.cls) d.className = cls.cls; if (cls.text) d.textContent = cls.text; }
	this.appendChild(d);
	return d;
};
proto.createSpan = function (cls?: any) {
	const s = this.ownerDocument.createElement('span');
	if (typeof cls === 'string') s.className = cls;
	else if (cls && typeof cls === 'object') { if (cls.cls) s.className = cls.cls; if (cls.text) s.textContent = cls.text; }
	this.appendChild(s);
	return s;
};
proto.createEl = function (tag: string, cls?: string) {
	const e = this.ownerDocument.createElement(tag);
	if (cls) e.className = cls;
	this.appendChild(e);
	return e;
};
proto.setCssStyles = function (styles: Record<string, string>) { Object.assign(this.style, styles); };
proto.setCssProps = function (props: Record<string, string>) {
	for (const k of Object.keys(props)) this.style.setProperty(k, props[k]);
};
proto.hasClass = function (c: string) { return this.classList.contains(c); };
proto.addClass = function (c: string) { this.classList.add(c); };
proto.removeClass = function (c: string) { this.classList.remove(c); };
proto.toggleClass = function (c: string, v?: boolean) { this.classList.toggle(c, v === undefined ? undefined : !!v); };
proto.empty = function () { this.textContent = ''; };
proto.setText = function (t: string) { this.textContent = t; return this; };

let passed = 0;
const failures: string[] = [];
function assert(cond: boolean, name: string) {
	if (cond) { passed++; console.log(`  ✅ ${name}`); }
	else { failures.push(name); console.error(`  ❌ ${name}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const { MobileAnnotationPanel } = await import('../src/mobile-sidebar');

const ANNOTATIONS = [
	{ id: 'a1', type: 'highlight', text: '第一处高亮的文字', createdAt: 1 },
	{ id: 'a2', type: 'comment', text: '带批注的句子', comment: '这是一条批注', createdAt: 2 },
];

let activeFile: any = { path: 'note.md', extension: 'md', basename: 'note' };
const revealed: string[] = [];
const mockPlugin: any = {
	app: {
		workspace: {
			getActiveFile: () => activeFile,
			on: () => ({}),
		},
	},
	settings: { annotationSort: 'line', highlightColor: '#FFC107', underlineColor: '#E8590C' },
	store: { load: async () => ({ annotations: ANNOTATIONS }) },
	patcher: { revealAnnotation: async (ann: any) => { revealed.push(ann.id); } },
	registerEvent: () => {},
};

const panel = new MobileAnnotationPanel(mockPlugin);
panel.mount();

console.log('\n═══ 悬浮入口 ═══');
{
	await sleep(30);
	const fab = document.querySelector('.fleur-ann-fab') as HTMLElement;
	assert(!!fab, '挂载后出现悬浮入口 .fleur-ann-fab');
	assert(!!fab && !fab.classList.contains('is-hidden'), '有 Markdown 笔记时入口可见');
	assert(fab?.querySelector('.fleur-ann-fab-badge')?.textContent === '2', `角标显示批注数（实际：${fab?.querySelector('.fleur-ann-fab-badge')?.textContent}）`);
}

console.log('\n═══ 打开抽屉 ═══');
{
	(panel as any).fabEl.click();
	await sleep(80);
	const drawer = document.querySelector('.fleur-ann-drawer') as HTMLElement;
	const backdrop = document.querySelector('.fleur-ann-drawer-backdrop') as HTMLElement;
	assert(!!drawer && !!backdrop, '打开后出现抽屉与遮罩');
	assert(!!drawer && drawer.classList.contains('fleur-sidebar'), '抽屉容器带 .fleur-sidebar 复用卡片样式');
	assert(!!drawer && drawer.classList.contains('is-open'), '下一帧进入 is-open（滑入）');
	assert(!!drawer && drawer.querySelectorAll('.fleur-card').length === 2, '渲染出当前笔记的两条批注卡片');
	assert(!!drawer && !!drawer.querySelector('.fleur-ann-drawer-close'), '标题栏含关闭按钮');
	assert(!!drawer && drawer.querySelector('.fleur-sidebar-title')?.textContent === '批注', '标题为「批注」');
	assert((document.querySelector('.fleur-ann-fab') as HTMLElement).classList.contains('is-hidden'), '抽屉打开时隐藏悬浮入口');
}

console.log('\n═══ 点卡片定位：先收起抽屉 ═══');
{
	const firstText = document.querySelector('.fleur-card-text') as HTMLElement;
	firstText.click();
	await sleep(30);
	assert(revealed.includes('a1'), '点卡片文本触发 revealAnnotation');
	assert(!document.querySelector('.fleur-ann-drawer')?.classList.contains('is-open'), '定位时抽屉退出 is-open（立即收起）');
	await sleep(260);
	assert(!document.querySelector('.fleur-ann-drawer'), '退场动画结束后移除抽屉节点');
	assert(!(document.querySelector('.fleur-ann-fab') as HTMLElement).classList.contains('is-hidden'), '抽屉关闭后悬浮入口恢复显示');
}

console.log('\n═══ 非 Markdown 笔记隐藏入口 / 销毁清理 ═══');
{
	activeFile = { path: 'file.pdf', extension: 'pdf', basename: 'file' };
	await panel.updateFab();
	assert((document.querySelector('.fleur-ann-fab') as HTMLElement).classList.contains('is-hidden'), '非 md 文件隐藏悬浮入口');
	activeFile = { path: 'note.md', extension: 'md', basename: 'note' };
	panel.open();
	await sleep(60);
	panel.destroy();
	assert(!document.querySelector('.fleur-ann-drawer'), 'destroy 移除抽屉');
	assert(!document.querySelector('.fleur-ann-drawer-backdrop'), 'destroy 移除遮罩');
	assert(!document.querySelector('.fleur-ann-fab'), 'destroy 移除悬浮入口');
}

console.log(`\n═══════ 结果：${passed} 通过，${failures.length} 失败 ═══════`);
if (failures.length) {
	console.error('失败项：', failures);
	process.exit(1);
}
