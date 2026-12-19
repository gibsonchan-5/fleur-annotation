import { MarkdownRenderer, Notice, Platform } from 'obsidian';
import type FleurAnnotationPlugin from './main';
import { AIService } from './ai-service';
import { resolveSystemPrompt, resolveAskHint, buildTranslateDetailPrompt } from './ai-prompts';
import { lucideIcon } from './selection-menu';

export class AIChatPanel {
  private panelEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private followUpInput: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private clickOutsideHandler: ((e: MouseEvent) => void) | null = null;

  private chatHistory: { role: string; content: string }[] = [];
  private rawMarkdown = '';
  private initialSent = false;
  /** 翻译模式下是否已请求过详解（只给一次入口，避免每条消息都挂按钮） */
  private detailAsked = false;
  private lastResponseEl: HTMLElement | null = null;
  private lastActionsEl: HTMLElement | null = null;

  private abortController: AbortController | null = null;
  private isStreaming = false;

  // 预渲染的发送/停止 SVG 图标（避免 innerHTML）
  private sendIconEl: HTMLSpanElement | null = null;
  private stopIconEl: HTMLSpanElement | null = null;

  private isDragging = false;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private isResizing = false;

  private static readonly POS_KEY = 'fleur-annotation-ai-panel-pos';

  private static getSavedPos(): { left: number; top: number } | null {
    try {
      const raw = localStorage.getItem(AIChatPanel.POS_KEY);
      if (!raw) return null;
      const pos = JSON.parse(raw);
      if (typeof pos.left === 'number' && typeof pos.top === 'number') {
        // 验证坐标仍在屏幕范围内
        if (pos.left >= 0 && pos.left < window.innerWidth - 100 &&
            pos.top >= 0 && pos.top < window.innerHeight - 100) {
          return pos;
        }
      }
    } catch { /* ignore */ }
    return null;
  }

  private static savePos(left: number, top: number) {
    if (Platform.isMobile) return; // 移动端全屏面板，无位置可记
    try {
      localStorage.setItem(AIChatPanel.POS_KEY, JSON.stringify({ left, top }));
    } catch { /* ignore */ }
  }

  constructor(
    private plugin: FleurAnnotationPlugin,
    private selectedText: string,
    private mode: 'explain' | 'translate' = 'explain',
    /** 打开面板时所选文本是同文本的第几处出现（0-based）；写入批注时用于把 ==包裹== 落到用户所选的那一处 */
    private occurrence = 0
  ) {}

  open(anchorX?: number, anchorY?: number) {
    if (this.panelEl) this.close();
    this.buildPanel(anchorX, anchorY);
    requestAnimationFrame(() => this.sendInitial());
  }

  close() {
    this.abortStream();
    if (this.clickOutsideHandler) {
      document.removeEventListener('mousedown', this.clickOutsideHandler);
      this.clickOutsideHandler = null;
    }
    if (this.panelEl) {
      this.panelEl.remove();
      this.panelEl = null;
    }
  }

  private abortStream() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.isStreaming) {
      this.isStreaming = false;
      this.updateSendButton();
    }
  }

  private buildPanel(anchorX?: number, anchorY?: number) {
    const panelWidth = 440;
    const panelHeight = 560;
    const mobile = Platform.isMobile;
    let left = 0;
    let top = 0;

    // 移动端：底部轻量卡片（样式由 .fleur-ai-mobile 控制，纯 CSS 定位，
    // 对齐 fleurEpub 的两级形态），不参与桌面定位/记忆位置
    if (!mobile) {
      // 优先级：上次保存的位置 > 鼠标位置 > 默认位置
      const saved = AIChatPanel.getSavedPos();
      if (saved) {
        left = saved.left;
        top = saved.top;
      } else if (anchorX !== undefined && anchorY !== undefined) {
        // 优先在鼠标右侧打开，空间不够则放左侧
        if (anchorX + panelWidth + 20 < window.innerWidth) {
          left = anchorX + 20;
        } else {
          left = Math.max(20, anchorX - panelWidth - 20);
        }
        // 垂直方向：优先在鼠标下方，空间不够则放上方
        if (anchorY + panelHeight + 20 < window.innerHeight) {
          top = anchorY + 20;
        } else {
          top = Math.max(20, anchorY - panelHeight - 20);
        }
      } else {
        // 默认位置：屏幕右侧，垂直居中
        left = window.innerWidth - panelWidth - 24;
        top = (window.innerHeight - panelHeight) / 2;
        top = Math.max(20, top);
      }
    }

    this.panelEl = document.body.createDiv();
    this.panelEl.addClass('fleur-ai-panel');
    if (mobile) {
      this.panelEl.addClass('fleur-ai-mobile');
    } else {
      // 桌面：动态位置/尺寸通过 setCssStyles 设置；移动端由 CSS 接管定位
      this.panelEl.setCssStyles({
        top: `${top}px`,
        left: `${left}px`,
        right: 'auto',
        width: `${panelWidth}px`,
        height: `${panelHeight}px`
      });
    }

    // 动画 keyframes 已移至 styles.css

    this.clickOutsideHandler = (e: MouseEvent) => {
      if (this.panelEl && !this.panelEl.contains(e.target as Node)) {
        this.close();
      }
    };
    setTimeout(() => document.addEventListener('mousedown', this.clickOutsideHandler!), 50);

    // 标题栏:徽标 + 标题;右侧展开(移动端)/关闭按钮
    const header = this.panelEl.createDiv();
    header.addClass('fleur-ai-header');
    // 拖拽仅桌面;移动端以展开/收起替代拖拽(对齐 fleurEpub 两级形态)
    if (!mobile) header.addEventListener('mousedown', (e) => this.onDragStart(e));

    const headerLeft = header.createDiv('fleur-ai-header-left');
    const brandIcon = headerLeft.createSpan('fleur-ai-title-icon');
    const brandSvg = lucideIcon('sparkles', 15);
    if (brandSvg) brandIcon.appendChild(brandSvg);

    const title = headerLeft.createSpan({ text: '阅读助手' });
    title.addClass('fleur-ai-title');

    // 移动端:展开/收起按钮(底部轻量卡片 ↔ 大半屏对话,微信读书式)
    if (mobile) {
      const expandBtn = header.createEl('button');
      expandBtn.addClass('fleur-ai-expand-btn');
      expandBtn.setAttribute('aria-label', '展开对话');
      const setExpandIcon = (collapsed: boolean) => {
        expandBtn.empty();
        const svg = lucideIcon(collapsed ? 'chevron-up' : 'chevron-down', 18);
        if (svg) expandBtn.appendChild(svg);
      };
      setExpandIcon(true);
      expandBtn.addEventListener('click', () => {
        const el = this.panelEl;
        if (!el) return;
        const expanded = el.hasClass('is-expanded');
        el.toggleClass('is-expanded', !expanded);
        expandBtn.setAttribute('aria-label', expanded ? '展开对话' : '收起卡片');
        setExpandIcon(expanded);
      });
    }

    const closeBtn = header.createEl('button');
    closeBtn.addClass('fleur-ai-close-btn');
    closeBtn.setAttribute('aria-label', '关闭');
    const closeSvg = lucideIcon('x', 20);
    if (closeSvg) closeBtn.appendChild(closeSvg);
    else closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => this.close());

    // 内容区
    this.bodyEl = this.panelEl.createDiv();
    this.bodyEl.addClass('fleur-ai-body');

    // 底部输入区
    const footer = this.panelEl.createDiv();
    footer.addClass('fleur-ai-footer');

    this.followUpInput = footer.createEl('textarea');
    this.followUpInput.placeholder = '继续追问…';
    this.followUpInput.addClass('fleur-ai-input');
    this.followUpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendFollowUp();
      }
    });

    this.sendBtn = footer.createEl('button');
    this.sendBtn.addClass('fleur-ai-send-btn');
    // 预渲染 SVG 图标（发送/停止，同一套 lucide 图标工厂）
    const iconWrap = this.sendBtn.createSpan();
    iconWrap.addClass('fleur-ai-send-icon');
    const svgSend = lucideIcon('send', 18);
    if (svgSend) {
      iconWrap.appendChild(svgSend);
      this.sendIconEl = svgSend as unknown as HTMLSpanElement;
    }
    const svgStop = lucideIcon('square', 18);
    if (svgStop) {
      svgStop.addClass('fleur-hidden');
      iconWrap.appendChild(svgStop);
      this.stopIconEl = svgStop as unknown as HTMLSpanElement;
    }
    this.sendBtn.addEventListener('click', () => this.onSendOrAbort());

    // 右下角尺寸调整手柄（仅桌面；移动端以展开/收起替代缩放）
    if (mobile) return;
    const resizeHandle = this.panelEl.createDiv();
    resizeHandle.addClass('fleur-ai-resize-handle');
    resizeHandle.addEventListener('mousedown', (e) => this.onResizeStart(e));
  }

  // ── 拖拽 & 缩放 ───

  private onDragStart(e: MouseEvent) {
    if ((e.target as HTMLElement).tagName === 'BUTTON') return;
    this.isDragging = true;
    const rect = this.panelEl!.getBoundingClientRect();
    this.dragOffsetX = e.clientX - rect.left;
    this.dragOffsetY = e.clientY - rect.top;
    document.addEventListener('mousemove', this.onDragMove);
    document.addEventListener('mouseup', this.onDragEnd);
  }

  private onDragMove = (e: MouseEvent) => {
    if (!this.isDragging || !this.panelEl) return;
    const x = e.clientX - this.dragOffsetX;
    const y = e.clientY - this.dragOffsetY;
    this.panelEl.setCssStyles({
      left: `${x}px`,
      top: `${y}px`,
      right: 'auto'
    });
  };

  private onDragEnd = () => {
    this.isDragging = false;
    document.removeEventListener('mousemove', this.onDragMove);
    document.removeEventListener('mouseup', this.onDragEnd);
    if (this.panelEl) {
      const rect = this.panelEl.getBoundingClientRect();
      AIChatPanel.savePos(rect.left, rect.top);
    }
  };

  private onResizeStart(e: MouseEvent) {
    e.stopPropagation();
    this.isResizing = true;
    const rect = this.panelEl!.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const startW = rect.width;
    const startH = rect.height;

    const onMove = (e: MouseEvent) => {
      if (!this.isResizing || !this.panelEl) return;
      const w = startW + (e.clientX - startX);
      const h = startH + (e.clientY - startY);
      this.panelEl.setCssStyles({
        width: `${Math.max(320, w)}px`,
        height: `${Math.max(300, h)}px`
      });
    };
    const onUp = () => {
      this.isResizing = false;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (this.panelEl) {
        const rect = this.panelEl.getBoundingClientRect();
        AIChatPanel.savePos(rect.left, rect.top);
      }
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // ─── 消息渲染 ───

  private addMessage(role: 'user' | 'assistant', content: string) {
    if (!this.bodyEl) return;

    const msg = this.bodyEl.createDiv();
    msg.addClass('fleur-msg');
    msg.addClass(role === 'user' ? 'fleur-msg-user' : 'fleur-msg-assistant');

    const bubble = msg.createDiv();
    bubble.addClass('fleur-bubble');
    bubble.addClass(role === 'user' ? 'fleur-bubble-user' : 'fleur-bubble-assistant');

    if (role === 'user') {
      bubble.textContent = content;
    } else {
      // AI 消息使用 Markdown 渲染
      MarkdownRenderer.renderMarkdown(content, bubble, '', this as any);
      this.lastResponseEl = bubble;
    }

    // 操作按钮（仅 AI 消息）
    if (role === 'assistant') {
      const actions = msg.createDiv();
      actions.addClass('fleur-msg-actions');
      this.lastActionsEl = actions;
      this.buildActionButtons(actions, () => content);
    }

    this.bodyEl.scrollTop = this.bodyEl.scrollHeight;
  }

  /** AI 消息的操作按钮（图标 + 文案），完成态与流式态共用 */
  private buildActionButtons(actions: HTMLElement, getContent: () => string) {
    const makeBtn = (iconName: string, text: string, onClick: (btn: HTMLElement, label: HTMLElement) => void) => {
      const btn = actions.createEl('button');
      btn.addClass('fleur-msg-action-btn');
      const svg = lucideIcon(iconName, 13);
      if (svg) btn.appendChild(svg);
      const label = btn.createSpan('fleur-msg-action-label');
      label.setText(text);
      btn.addEventListener('click', () => onClick(btn, label));
      return btn;
    };
    // 按下后短暂显示完成态文案，再恢复
    const flash = (label: HTMLElement, done: string, reset: string) => {
      label.setText(done);
      setTimeout(() => label.setText(reset), 1500);
    };

    // 翻译模式：译文已经给出，一键在同一会话里追加精讲（词汇 / 句法 / 可推敲的译法）
    if (this.mode === 'translate' && !this.detailAsked) {
      makeBtn('sparkles', 'AI 详解', (btn) => {
        if (this.isStreaming) return;
        btn.remove();
        this.requestDetail();
      });
    }

    makeBtn('copy', '复制', (_btn, label) => {
      navigator.clipboard.writeText(getContent());
      flash(label, '已复制', '复制');
    });
    makeBtn('pen-line', '写入批注', (btn, label) => {
      void this.plugin.patcher.writeAIAnnotation(this.selectedText, getContent(), this.occurrence).then((ok) => {
        if (ok) flash(label, '已写入', '写入批注');
        else btn.addClass('is-failed');
      });
    });
    makeBtn('file-plus', '记入笔记', (_btn, label) => {
      void this.saveToNote(getContent()).then(() => flash(label, '已记入', '记入笔记'));
    });
    makeBtn('refresh-cw', '重新生成', () => this.regenerate());
  }

  private addStreamingChunk(content: string) {
    if (!this.bodyEl) return;

    if (!this.lastResponseEl) {
      const msg = this.bodyEl.createDiv();
      msg.addClass('fleur-msg');
      msg.addClass('fleur-msg-assistant');
      const bubble = msg.createDiv();
      bubble.addClass('fleur-bubble');
      bubble.addClass('fleur-bubble-assistant');
      this.lastResponseEl = bubble;

      const actions = msg.createDiv();
      actions.addClass('fleur-msg-actions');
      this.lastActionsEl = actions;
      this.buildActionButtons(actions, () => this.rawMarkdown);
    }

    this.rawMarkdown += content;
    // 清空后用 Markdown 重新渲染
    this.lastResponseEl.empty();
    MarkdownRenderer.renderMarkdown(this.rawMarkdown, this.lastResponseEl, '', this as any);
    this.bodyEl.scrollTop = this.bodyEl.scrollHeight;
  }

  // ─── 发送逻辑 ───

  private async sendInitial() {
    if (this.initialSent) return;
    this.initialSent = true;

    let systemPrompt: string;
    let userMessage: string;

    if (this.mode === 'translate') {
      // 翻译模式：专用角色，保持独立，不跟随「提示词模式」设置
      systemPrompt = '你是一位专业的翻译助手。请将用户提供的文本翻译成中文，保持原文的语义和风格。如果原文已经是中文，则翻译成英文。回答时只给出翻译结果，不需要额外解释。';
      userMessage = `请翻译以下内容：\n\n「${this.selectedText}」`;
    } else {
      // 解释模式：跟随设置里选的「提示词模式」，但作为对话场景不设字数限制
      systemPrompt = resolveSystemPrompt(
        this.plugin.settings.promptPreset,
        this.plugin.settings.customPrompts
      );
      systemPrompt += '回答时使用 Markdown 格式，标题用 ## 或 ###，重点加粗。';
      const hint = resolveAskHint(this.plugin.settings.promptPreset);
      userMessage = `以下是我从文档中选中的内容：\n\n「${this.selectedText}」\n\n${hint}`;
    }

    this.chatHistory = [
      {
        role: 'system',
        content: systemPrompt
      },
      {
        role: 'user',
        content: userMessage
      }
    ];

    await this.doStream();
  }

  private async sendFollowUp() {
    const input = this.followUpInput;
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    input.value = '';

    this.addMessage('user', text);
    this.chatHistory.push({ role: 'user', content: text });

    await this.doStream();
  }

  /**
   * 「AI 详解」：译文留在上一轮，同一会话切换成精讲提示词后继续流式输出。
   * 翻译模式的系统提示词是「只给译文、不作解释」，不换掉会压住精讲请求。
   */
  private requestDetail() {
    if (this.detailAsked) return;
    this.detailAsked = true;
    if (this.chatHistory[0]?.role === 'system') {
      this.chatHistory[0].content = buildTranslateDetailPrompt(this.selectedText);
    }
    const ask = '请对原文做详细讲解：重点词汇、固定搭配与句法结构。';
    this.addMessage('user', ask);
    this.chatHistory.push({ role: 'user', content: ask });
    void this.doStream();
  }

  private async doStream() {
    const service = new AIService(this.plugin);
    this.rawMarkdown = '';
    this.lastResponseEl = null;
    this.lastActionsEl = null;
    this.isStreaming = true;
    this.updateSendButton();

    this.abortController = new AbortController();

    try {
      let errMessage = '';
      await service.streamChat(
        this.chatHistory,
        (chunk) => this.addStreamingChunk(chunk),
        undefined,
        (error) => { errMessage = error; },
        this.abortController.signal
      );

      if (errMessage) {
        this.addMessage('assistant', `❌ ${errMessage}`);
      } else if (this.rawMarkdown) {
        this.chatHistory.push({ role: 'assistant', content: this.rawMarkdown });
      }
    } catch (err: any) {
      if (err.name === 'AbortError') {
        // 用户主动中断
        if (this.rawMarkdown) {
          this.chatHistory.push({ role: 'assistant', content: this.rawMarkdown });
        }
      } else {
        this.addMessage('assistant', `❌ 请求失败：${err.message}`);
      }
    } finally {
      this.isStreaming = false;
      this.abortController = null;
      this.updateSendButton();
    }
  }

  private async regenerate() {
    if (this.isStreaming) return;
    if (this.chatHistory.length < 2) return;

    // 移除最后一条 AI 回复
    this.chatHistory.pop();
    this.bodyEl!.lastElementChild?.remove(); // 移除最后一条消息 DOM

    await this.doStream();
  }

  private onSendOrAbort() {
    if (this.isStreaming) {
      this.abortStream();
    } else {
      this.sendFollowUp();
    }
  }

  private updateSendButton() {
    if (!this.sendBtn || !this.sendIconEl || !this.stopIconEl) return;
    this.sendBtn.toggleClass('is-streaming', this.isStreaming);
    this.sendIconEl.toggleClass('fleur-hidden', this.isStreaming);
    this.stopIconEl.toggleClass('fleur-hidden', !this.isStreaming);
  }

  /** 将 AI 回复保存为笔记，默认存到 FleurAnnotation 文件夹 */  private async saveToNote(content: string) {
    const file = this.plugin.app.workspace.getActiveFile();
    if (!file) {
      new Notice('请先打开一个笔记');
      return;
    }

    const folder = this.plugin.settings.noteFolder || 'FleurAnnotation';
    const baseName = file.basename;
    const fileName = `${baseName}-AI批注-${Date.now()}.md`;
    const filePath = folder ? `${folder}/${fileName}` : fileName;

    // 确保文件夹存在
    if (folder && !this.plugin.app.vault.getAbstractFileByPath(folder)) {
      await this.plugin.app.vault.createFolder(folder);
    }

    // 构建笔记内容
    const title = `${this.mode === 'translate' ? '翻译' : '解释'}：${baseName}`;
    const noteContent = `# ${title}\n\n**原文：**\n\n> ${this.selectedText}\n\n**AI 回复：**\n\n${content}\n\n---\n_由 FleurAnnotation 自动生成于 ${new Date().toLocaleString('zh-CN')}_\n`;

    await this.plugin.app.vault.create(filePath, noteContent);
    new Notice(`已保存到 ${filePath}`);
  }
}
