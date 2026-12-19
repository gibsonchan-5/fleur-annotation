// 移动端批注侧边栏（自绘右侧抽屉 + 常驻悬浮入口）
//
// 背景：Obsidian 移动端的右栏是原生抽屉，插件视角不可控且缺少常驻入口，
// 批注列表在移动端基本不可达。这里为移动端单独提供一套「批注侧边栏」：
//   - 常驻悬浮按钮（右下角，带批注数角标）作为入口，不依赖左栏 ribbon；
//   - 点按后从右侧滑出抽屉，内部复用 AnnotationListController，与桌面右栏
//     完全同一套卡片渲染 / 定位 / 编辑 / AI 批注 / 删除 / 导出逻辑；
//   - 平板宽度封顶 400px 不遮满整屏，手机全宽；
//   - 仅在 Platform.isMobile 下实例化（桌面端零影响）。
import { App, Component, setIcon } from 'obsidian';
import { AnnotationListController } from './sidebar';
import type FleurAnnotationPlugin from './main';

export class MobileAnnotationPanel {
  /** 常驻悬浮入口按钮 */
  private fabEl: HTMLElement | null = null;
  private fabBadgeEl: HTMLElement | null = null;
  /** 悬浮按钮计数的防乱序序号 */
  private fabSeq = 0;

  private backdropEl: HTMLElement | null = null;
  private drawerEl: HTMLElement | null = null;
  private controller: AnnotationListController | null = null;
  private escHandler: ((e: KeyboardEvent) => void) | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private isOpen = false;

  constructor(private plugin: FleurAnnotationPlugin) {}

  private get app(): App { return this.plugin.app; }

  get opened(): boolean { return this.isOpen; }

  /** 挂载悬浮入口并监听笔记切换（仅移动端调用） */
  mount(): void {
    if (this.fabEl) return;
    const fab = document.body.createDiv('fleur-ann-fab');
    fab.setAttribute('role', 'button');
    fab.setAttribute('tabindex', '0');
    fab.setAttribute('aria-label', '打开批注侧边栏');
    this.fabEl = fab;

    const iconEl = fab.createSpan('fleur-ann-fab-icon');
    setIcon(iconEl, 'feather');
    fab.createSpan('fleur-ann-fab-label').setText('批注');
    this.fabBadgeEl = fab.createSpan('fleur-ann-fab-badge');

    const onActivate = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      this.open();
    };
    fab.addEventListener('click', onActivate);
    fab.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') onActivate(e);
    });

    this.plugin.registerEvent(this.app.workspace.on('active-leaf-change', () => { void this.updateFab(); }));
    this.plugin.registerEvent(this.app.workspace.on('file-open', () => { void this.updateFab(); }));

    void this.updateFab();
  }

  /** 刷新悬浮入口显隐与角标（切笔记 / 批注增删后调用） */
  async updateFab(): Promise<void> {
    const seq = ++this.fabSeq;
    const fab = this.fabEl;
    if (!fab) return;
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md' || this.isOpen) {
      fab.addClass('is-hidden');
      return;
    }
    fab.removeClass('is-hidden');
    try {
      const data = await this.plugin.store.load(file.path);
      if (seq !== this.fabSeq || !this.fabEl) return;
      this.setFabCount(data.annotations.length);
    } catch {
      /* 读取失败保持上一次角标，不打断阅读 */
    }
  }

  private setFabCount(count: number): void {
    if (!this.fabBadgeEl) return;
    this.fabBadgeEl.setText(count > 99 ? '99+' : String(count));
    this.fabBadgeEl.toggleClass('is-empty', count <= 0);
  }

  /** 打开批注抽屉（已打开则忽略） */
  open(): void {
    if (this.isOpen) return;
    if (this.closeTimer) { clearTimeout(this.closeTimer); this.closeTimer = null; }
    // 清理可能残留的旧节点（快速开关/异常中断兜底）
    document.querySelectorAll('.fleur-ann-drawer-backdrop, .fleur-ann-drawer').forEach(el => el.remove());

    this.isOpen = true;
    this.fabEl?.addClass('is-hidden');

    // 从 Obsidian 左栏 ribbon 触发时顺手收起原生抽屉，避免其残留在遮罩后方
    try {
      const ws = this.app.workspace as unknown as { leftSplit?: { collapse?: () => void }; rightSplit?: { collapse?: () => void } };
      ws.leftSplit?.collapse?.();
      ws.rightSplit?.collapse?.();
    } catch { /* 桌面模拟/布局未就绪时忽略 */ }

    const backdrop = document.body.createDiv('fleur-ann-drawer-backdrop');
    const drawer = document.body.createDiv('fleur-ann-drawer');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-label', '批注侧边栏');
    this.backdropEl = backdrop;
    this.drawerEl = drawer;

    if (!this.controller) {
      this.controller = new AnnotationListController({
        app: this.app,
        plugin: this.plugin,
        getContainer: () => this.drawerEl,
        // 插件本身是 Component（与移动端气泡/动作卡的 Markdown 渲染同源）
        getComponent: () => this.plugin as unknown as Component,
        getFilePath: () => this.app.workspace.getActiveFile()?.path || '',
        // 点卡片定位：先收起抽屉，让定位结果直接可见
        onBeforeLocate: () => this.close(),
        renderHeaderActions: (header) => {
          const closeBtn = header.createEl('button');
          closeBtn.addClass('fleur-ann-drawer-close');
          closeBtn.setAttribute('aria-label', '关闭批注侧边栏');
          setIcon(closeBtn, 'x');
          closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.close();
          });
        },
      });
    }

    backdrop.addEventListener('click', () => this.close());
    this.escHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') this.close();
    };
    document.addEventListener('keydown', this.escHandler, true);

    // 下一帧加 is-open 触发滑入动画
    window.requestAnimationFrame(() => {
      if (this.drawerEl !== drawer) return;
      backdrop.addClass('is-open');
      drawer.addClass('is-open');
    });

    void this.controller.refresh();
  }

  /** 收起批注抽屉（等退场动画结束后移除节点） */
  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    if (this.escHandler) {
      document.removeEventListener('keydown', this.escHandler, true);
      this.escHandler = null;
    }
    const backdrop = this.backdropEl;
    const drawer = this.drawerEl;
    this.backdropEl = null;
    this.drawerEl = null;
    if (backdrop) backdrop.removeClass('is-open');
    if (drawer) drawer.removeClass('is-open');
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      backdrop?.remove();
      drawer?.remove();
    }, 230);
    void this.updateFab();
  }

  /** 批注增删/当前笔记变化时刷新抽屉内容（抽屉未打开时不做事） */
  async refreshAnnotations(): Promise<void> {
    if (!this.isOpen || !this.controller) return;
    await this.controller.refreshAnnotations();
  }

  /** 插件卸载：移除抽屉与悬浮入口 */
  destroy(): void {
    this.isOpen = false;
    if (this.escHandler) {
      document.removeEventListener('keydown', this.escHandler, true);
      this.escHandler = null;
    }
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    this.backdropEl?.remove();
    this.drawerEl?.remove();
    this.backdropEl = null;
    this.drawerEl = null;
    this.fabEl?.remove();
    this.fabEl = null;
    this.fabBadgeEl = null;
  }
}
