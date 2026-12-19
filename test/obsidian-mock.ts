// 测试专用 obsidian 模块替身（esbuild alias:obsidian → 本文件）
// 仅覆盖被测文件（patcher.ts / ai-chat-modal.ts / editor.ts）用到的值导入。

export class Platform {
	static isMobile = false;
	static isIosApp = false;
	static isAndroidApp = false;
	static isTablet = false;
	static resourcePath = '/tmp/';
}

export class Notice {
	constructor(public message?: string, public timeout?: number) {}
	hide() {}
}

export class Menu {
	addItem(_cb: (item: any) => any): Menu {
		_cb({
			setTitle: () => ({}),
			setIcon: () => ({}),
			onClick: () => ({}),
		});
		return this;
	}
	addSeparator(): Menu {
		return this;
	}
}

export class Modal {
	app: any;
	contentEl: any;
	modalEl: any;
	constructor(app?: any) {
		this.app = app;
	}
	open() {}
	close() {}
}

export class MarkdownView {}
export class TFile {}
export class TFolder {}
export class TAbstractFile {}
export class ItemView {}
export class WorkspaceLeaf {}
export class Component {}
export class Plugin {}
export class App {}
export class PluginSettingTab {
	constructor(_app: any, _plugin: any) {}
}
export class Setting {
	constructor(_container?: any) {}
	setName() { return this; }
	setDesc() { return this; }
	addToggle() { return this; }
	addText() { return this; }
	addTextArea() { return this; }
	addDropdown() { return this; }
	addButton() { return this; }
	addExtraButton() { return this; }
	addSlider() { return this; }
	setHeading() { return this; }
	setClass() { return this; }
}
export class TextComponent {
	setValue() { return this; }
	setPlaceholder() { return this; }
	onChange() { return this; }
}
export class TextAreaComponent {
	setValue() { return this; }
	setPlaceholder() { return this; }
	onChange() { return this; }
}
export class DropdownComponent {
	addOptions() { return this; }
	setValue() { return this; }
	onChange() { return this; }
}

export class MarkdownRenderer {
	static render(): Promise<void> {
		return Promise.resolve();
	}
	static renderMarkdown(_md: string, _el: any, _path: string, _component: any): Promise<void> {
		return Promise.resolve();
	}
}

export function setIcon(_el: any, _icon: string) {}
export function normalizePath(p: string): string {
	return p;
}
export function getAllTags(_cache: any): Record<string, number> {
	return {};
}
// 出网一律炸掉：与测试里 fetch 拦截同策略，避免无头跑测试时真打有道/DashScope
let requestUrlHandler: (req: any) => Promise<any> = () => Promise.reject(new Error('requestUrl blocked in headless test'));
export function __setRequestUrlHandler(fn: ((req: any) => Promise<any>) | null): void {
	requestUrlHandler = fn ?? (() => Promise.reject(new Error('requestUrl blocked in headless test')));
}
export function requestUrl(req: any): Promise<any> {
	return requestUrlHandler(req);
}
