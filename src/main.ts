// 主入口
import { Plugin, WorkspaceLeaf, TFile, TFolder, TAbstractFile, Notice, MarkdownView, Menu, Modal, App, Platform, normalizePath } from 'obsidian';
import { SidebarView, VIEW_TYPE_FLEUR_NOTE } from './sidebar';
import { MobileAnnotationPanel } from './mobile-sidebar';
import { MarkdownPatcher } from './patcher';
import { AnnotationStore, CORRUPT_BACKUP_RE, normalizeAnnotationsDataDir } from './store';
import type { MarkdownAnnotationData } from './types';
import { FleurSettings, DEFAULT_SETTINGS, FleurSettingTab, LEGACY_DEFAULT_SYSTEM_PROMPT } from './settings';
import {
  hydrateSecrets,
  scrubSecretsForPersistence,
  secretStorageAvailable,
  migrateSecrets,
  resolveBackend,
  hostSlugOf,
  type SecretBackend,
} from './secret-store';
import { getFleurDictBridge, queryMeaning, type FleurDictBridge } from './dict-bridge';
import { WordbookSync, type WordbookTombstone } from './wordbook-sync';

export default class FleurAnnotationPlugin extends Plugin {
  store: AnnotationStore;
  patcher: MarkdownPatcher;
  settings: FleurSettings = DEFAULT_SETTINGS;
  /** 本机 Obsidian 是否支持官方 SecretStorage（系统钥匙串）。 */
  secretStorageAvailable = false;

  /**
   * 内存里那把 API Key 实际属于哪个主机 slug（运行时状态，**不落 data.json**）。
   *
   * 这是主机绑定的关键一环：光靠「按主机分桶」还不够——用户在设置页把 Base URL
   * 从 A 改成 B 后，任何一次 saveSettings 都会把内存里 A 的密钥写进 B 的桶，
   * 等于自己把钥匙递过去。有了这个字段，scrub 就能识破「密钥与当前主机不匹配」
   * 并拒绝改绑，UI 也会在主机变化时立刻清空密钥。见 secret-store.ts。
   */
  keyHost: string | null = null;

  /** 独立生词本跨设备同步（wordbookSync 开关，默认关；详见 wordbook-sync.ts） */
  wordbookSync = new WordbookSync(this.app, this);

  /** 移动端批注侧边栏（自绘抽屉 + 悬浮入口；仅 Platform.isMobile 下创建） */
  mobilePanel: MobileAnnotationPanel | null = null;

  /** 外部同步到达（同步目录 sidecar 变更 / 回到前台）后的刷新防抖计时器 */
  private syncRefreshTimer: number | null = null;

  /** 当前实际生效的密钥后端（system=钥匙串，vault=data.json 明文）。 */
  get secretBackend(): SecretBackend {
    return resolveBackend(this.app, this.settings.secretStorageMode);
  }

  // ── 独立生词本（dictSyncWordbook = false 时使用；存 settings.wordbook → data.json）──
  // 移植自 fleur-pdf 同名方法；事件名改为 fleur-annotation:wordbook-changed。

  /**
   * 加入独立生词本：去重（同词忽略）、填充释义（复用 FleurDict 词典引擎，可失败）、
   * 落盘并 Notice。不触碰 FleurDict 的词库数据。
   */
  async addLocalWordbookEntry(word: string, context: string | undefined, bridge: FleurDictBridge | null, prefetched?: { meaning: string; phonetic: string }): Promise<void> {
    const norm = word.trim().toLowerCase();
    if (!norm) return;
    if (this.settings.wordbook.some((w) => w.word === norm)) {
      new Notice(`"${norm}" 已在独立生词本中`, 2000);
      return;
    }
    // 释义来源优先级：弹窗已查到的预取释义 > FleurDict 引擎查询 > 空串
    const { meaning, phonetic } = prefetched ?? (bridge ? await queryMeaning(bridge, norm) : { meaning: '', phonetic: '' });
    this.settings.wordbook.push({
      word: norm,
      meaning,
      phonetic,
      context: context?.trim() || undefined,
      addedAt: new Date().toISOString(),
    });
    await this.saveSettings();
    new Notice(`✓ "${norm}" 已加入 fleur-annotation 独立生词本`, 2500);
    await this.wordbookSync.push();
    this.app.workspace.trigger('fleur-annotation:wordbook-changed');
  }

  /** 删除独立生词本词条（生词本管理 Modal 用；广播事件） */
  async removeWordbookEntry(word: string): Promise<void> {
    const removed = this.settings.wordbook.find((w) => w.word === word);
    const before = this.settings.wordbook.length;
    this.settings.wordbook = this.settings.wordbook.filter((w) => w.word !== word);
    if (this.settings.wordbook.length === before) return;
    await this.saveSettings();
    new Notice(`已删除 "${word}"`, 2000);
    // 删除留墓碑：否则另一端合并时该词会被「复活」
    await this.wordbookSync.push(removed ? [{ word: removed.word, deletedAt: removed.addedAt }] : []);
    this.app.workspace.trigger('fleur-annotation:wordbook-changed');
  }

  /** 编辑独立生词本词条（按原词定位；word 字段允许改名） */
  async updateWordbookEntry(originalWord: string, patch: { word: string; phonetic: string; meaning: string }): Promise<void> {
    const entry = this.settings.wordbook.find((w) => w.word === originalWord);
    if (!entry) return;
    const renamed = patch.word !== originalWord;
    entry.word = patch.word;
    entry.phonetic = patch.phonetic;
    entry.meaning = patch.meaning;
    await this.saveSettings();
    // 改名 = 旧词留墓碑（否则另一端合并时新旧两词并存）；仅改释义不留
    await this.wordbookSync.push(renamed ? [{ word: originalWord, deletedAt: entry.addedAt }] : []);
    this.app.workspace.trigger('fleur-annotation:wordbook-changed');
  }

  /** 清空独立生词本（生词本管理 Modal 二次确认后调用） */
  async clearWordbook(): Promise<void> {
    // 全部词条留墓碑：否则另一端同步会把清空「复活」回来
    const deletions: WordbookTombstone[] = this.settings.wordbook.map((w) => ({ word: w.word, deletedAt: w.addedAt }));
    this.settings.wordbook = [];
    await this.saveSettings();
    await this.wordbookSync.push(deletions);
    new Notice('独立生词本已清空', 2500);
    this.app.workspace.trigger('fleur-annotation:wordbook-changed');
  }

  async onload() {
    await this.loadSettings();

    // 独立生词本跨设备同步（开关关闭时内部全部跳过，桌面/移动零影响）
    this.wordbookSync.init();

    this.store = new AnnotationStore(this.app, this.manifest.id, () => this.settings);
    this.patcher = new MarkdownPatcher(this);
    this.patcher.install();

    this.registerView(VIEW_TYPE_FLEUR_NOTE, (leaf) => {
      return new SidebarView(leaf, this);
    });

    // 移动端：自绘批注侧边栏（悬浮入口 + 右侧抽屉）。桌面端不创建，零影响
    if (Platform.isMobile) {
      this.mobilePanel = new MobileAnnotationPanel(this);
      this.mobilePanel.mount();
    }

    this.addRibbonIcon('feather', 'FleurAnnotation', () => {
      this.activateSidebar();
    });

    this.addCommand({
      id: 'open-sidebar',
      name: '打开批注侧边栏',
      callback: () => this.activateSidebar()
    });

    // 手动同步：立即从 Vault 同步目录重读当前笔记批注并刷新侧边栏/气泡（移动端与桌面端共用）
    this.addCommand({
      id: 'sync-annotations',
      name: '立即同步批注（移动端 / 桌面端）',
      callback: () => { void this.syncAnnotationsNow(false); }
    });

    // 只读同步诊断：报告当前笔记两种模式下 sidecar 的落点、存在性与批注数
    this.addCommand({
      id: 'sync-diagnose',
      name: '同步诊断（当前笔记）',
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice('没有活动笔记');
          return;
        }
        const lines = await this.store.diagnose(file.path);
        new SyncDiagnoseModal(this.app, lines).open();
      }
    });

    this.addSettingTab(new FleurSettingTab(this.app, this));

    // Live Preview 右键菜单：追加到原生菜单
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor, info) => {
        // 移动端不追加：长按选区时系统选区菜单必然弹出（拦不住），
        // 再追加会撑大菜单、加重遮挡选区手柄；移动端唯一入口 = 底部工具条 mselbar
        if (Platform.isMobile) return;
        const selection = editor.getSelection();
        if (!selection || selection.trim().length === 0) return;
        this.patcher.appendMenuItems(menu, selection);
      })
    );

    // 监听文件切换，刷新侧边栏
    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        if (file?.extension === 'md') this.refreshSidebar();
      })
    );
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        if (leaf?.view instanceof MarkdownView) {
          const file = leaf.view.file;
          if (file?.extension === 'md') this.refreshSidebar();
        }
      })
    );

    // 监听文件重命名/移动，让批注数据跟随迁移
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        void this.handleRename(file, oldPath);
      })
    );

    // 笔记被删除 → 对应批注 sidecar 一并清理（否则成为孤儿，全量体检时发现的存量问题）
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        void this.handleDelete(file);
      })
    );

    // 跨设备同步：同步器把另一端的 sidecar 拉到本机时，自动刷新当前笔记的侧边栏与气泡
    const onSyncFileChanged = (file: TAbstractFile) => {
      if (file instanceof TFile && this.isAnnotationSyncFile(file.path)) this.scheduleSyncRefresh();
    };
    this.registerEvent(this.app.vault.on('modify', onSyncFileChanged));
    this.registerEvent(this.app.vault.on('create', onSyncFileChanged));
    // 移动端从其他 App 切回 Obsidian、桌面端窗口重新聚焦时补一次刷新（同步器可能刚拉完数据）
    this.registerDomEvent(window, 'focus', () => {
      if (this.settings.syncAnnotationsToVault) this.scheduleSyncRefresh();
    });
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.settings.syncAnnotationsToVault) this.scheduleSyncRefresh();
    });

    // 默认打开侧边栏（移动端侧边栏会占满整屏，不自动打开，避免启动即被覆盖）
    this.app.workspace.onLayoutReady(() => {
      if (!Platform.isMobile) this.activateSidebar();
      else void this.mobilePanel?.updateFab();
      void this.migrateToVaultDir();
      void this.migrateOldSyncDir();
    });
  }

  /**
   * 同步设置：开启 / 关闭「移动端与桌面端批注同步」。
   * - 开启：立即把本机配置目录里的存量批注并入 Vault 同步目录（并集合并、可重复执行），
   *   随后刷新当前笔记 UI，无需重启 Obsidian；
   * - 关闭：先把 Vault 同步目录里的最新批注并回本机配置目录，保证本机不会「看不到
   *   开同步期间新增的批注」；Vault 内已同步的副本保留不动，之后新批注只写本机配置目录。
   */
  async setAnnotationSyncEnabled(enabled: boolean): Promise<void> {
    const was = !!this.settings.syncAnnotationsToVault;
    if (was === enabled) return;
    this.settings.syncAnnotationsToVault = enabled;
    await this.saveSettings();

    if (enabled) {
      // 强制补迁一次：上次开启后又关闭期间本机可能新增了批注，不能只靠一次性迁移标记
      await this.migrateToVaultDir(true);
      await this.migrateOldSyncDir();
      new Notice('已开启移动端与桌面端批注同步：批注将写入 Vault 同步目录，随同步工具跨设备流转', 3500);
    } else {
      const dir = normalizeAnnotationsDataDir(this.settings.annotationsDataDir);
      try {
        const moved = await this.store.migrateFromDir(dir, { removeOld: false });
        new Notice(
          moved > 0
            ? `已关闭批注同步：已将同步目录中的 ${moved} 条数据并回本机，Vault 内副本保留不动`
            : '已关闭批注同步：后续批注仅保存在本机，Vault 内副本保留不动',
          3000,
        );
      } catch (e) {
        console.error('FleurAnnotation: 关闭同步时并回本机数据失败', e);
      }
    }
    this.refreshSidebar();
    void this.patcher?.forceInject();
  }

  /**
   * 修改同步数据目录（Vault 内相对路径）。同步开启时把旧目录里的 sidecar 合并迁移到
   * 新目录（并集 + 墓碑，不覆盖新目录里已有的另一端数据），然后刷新当前笔记 UI。
   * 返回最终生效的规范化目录（非法路径回落默认目录）。
   */
  async setAnnotationsDataDir(raw: string): Promise<string> {
    const prev = normalizeAnnotationsDataDir(this.settings.annotationsDataDir);
    const next = normalizeAnnotationsDataDir(raw);
    if (next === prev) {
      this.settings.annotationsDataDir = next;
      await this.saveSettings();
      return next;
    }
    const wasSync = !!this.settings.syncAnnotationsToVault;
    this.settings.annotationsDataDir = next;
    await this.saveSettings();

    if (wasSync) {
      try {
        const moved = await this.store.migrateFromDir(prev, { removeOld: true });
        if (moved > 0) new Notice(`已将同步目录数据迁移到 ${next}（${moved} 条）`, 3000);
      } catch (e) {
        console.error('FleurAnnotation: 同步目录迁移失败', e);
      }
      this.refreshSidebar();
      void this.patcher?.forceInject();
    }
    return next;
  }

  /**
   * 手动 / 定时同步入口：重读当前笔记在同步目录中的最新批注并刷新侧边栏、移动端抽屉与气泡。
   * 数据本身直接以 Vault 内同步目录为落点，所以「同步」= 刷新读取 + 触发待迁数据迁移，
   * 不发起任何网络请求。同步关闭时静默返回（非静默调用给一次提示）。
   */
  async syncAnnotationsNow(silent = false): Promise<void> {
    if (!this.settings.syncAnnotationsToVault) {
      if (!silent) new Notice('未开启移动端与桌面端批注同步：请在「设置 → FleurAnnotation → 同步设置」中开启', 3500);
      return;
    }
    await this.migrateToVaultDir();
    await this.migrateOldSyncDir();
    const file = this.app.workspace.getActiveFile();
    let count = -1;
    if (file && file.extension === 'md') {
      try {
        const data = await this.store.load(file.path);
        count = data.annotations.length;
      } catch { /* 读取失败保持 -1，仅刷新 UI */ }
    }
    this.refreshSidebar();
    await this.patcher?.forceInject();
    if (!silent) {
      new Notice(
        count >= 0 ? `批注同步完成（${file?.basename}）：当前 ${count} 条批注` : '批注同步完成：请打开一篇 Markdown 笔记查看批注',
        3000,
      );
    }
  }

  /** 该路径是否是当前同步目录下的批注 sidecar（过滤 wordbook 与损坏备份） */
  private isAnnotationSyncFile(path: string): boolean {
    if (!this.settings.syncAnnotationsToVault) return false;
    const dir = normalizeAnnotationsDataDir(this.settings.annotationsDataDir);
    const p = normalizePath(path);
    if (!p.startsWith(dir + '/')) return false;
    if (!p.endsWith('.json') || CORRUPT_BACKUP_RE.test(p)) return false;
    return p !== `${dir}/wordbook.json`;
  }

  /** 外部同步到达后的防抖刷新（同步器一次可能连续触发多个文件事件） */
  private scheduleSyncRefresh(): void {
    if (this.syncRefreshTimer !== null) window.clearTimeout(this.syncRefreshTimer);
    this.syncRefreshTimer = window.setTimeout(() => {
      this.syncRefreshTimer = null;
      const file = this.app.workspace.getActiveFile();
      if (!file || file.extension !== 'md') return;
      this.refreshSidebar();
      void this.patcher?.forceInject();
    }, 400);
  }

  /**
   * 数据目录改名迁移（v1.3.5）：旧默认「FleurAnnotation 数据」（顶层独立目录）
   * → 「FleurAnnotation/data」（数据与批注导出笔记共用 FleurAnnotation 文件夹，
   * 与 FleurEpub 的 FleurEpub/data 结构同款，不再在根目录多占一个顶层条目）。
   * 合并语义迁移：旧文件并集并入新目录对应文件后删除旧文件，最后清掉旧目录树。
   * 幂等：以「旧目录是否存在」为条件，搬空即不再触发。
   */
  private async migrateOldSyncDir(): Promise<void> {
    const OLD = 'FleurAnnotation 数据';
    if (!this.settings.syncAnnotationsToVault) return;
    const dataDir = normalizeAnnotationsDataDir(this.settings.annotationsDataDir);
    if (dataDir === OLD) return;
    try {
      const moved = await this.store.migrateFromDir(OLD, { removeOld: true });
      if (moved > 0) new Notice(`FleurAnnotation：已迁移 ${moved} 条批注到 ${dataDir}`);
    } catch (e) {
      console.error('FleurAnnotation: 旧同步目录迁移失败', e);
    }
  }

  /**
   * 开启「移动端与桌面端批注同步」时的迁移：把配置目录里的存量 sidecar
   * （hash 文件名）并入 Vault 同步目录（真实路径镜像），按 fileId 对齐、并集合并。
   * 幂等：新文件已存在时合并语义天然安全；force=true 时即使迁移标记已置位也补迁一次
   * （覆盖「关闭同步期间本机新增批注 → 再次开启」的场景）。
   * 旧文件保留不删——回滚到关闭开关时数据仍在。
   */
  private async migrateToVaultDir(force = false): Promise<void> {
    if (!this.settings.syncAnnotationsToVault) return;
    if (this.settings.annotationsSyncMigrated && !force) return;
    try {
      const moved = await this.store.migrateFromDir(this.store.baseDir(), { removeOld: false });
      this.settings.annotationsSyncMigrated = true;
      await this.saveSettings();
      if (moved > 0) new Notice(`FleurAnnotation：已迁移 ${moved} 条批注到同步目录`);
    } catch (e) {
      console.error('FleurAnnotation: 批注数据迁移到同步目录失败', e);
    }
  }

  /** 笔记删除时清理其批注 sidecar（两种模式下都删，避免孤儿堆积） */
  private async handleDelete(file: TAbstractFile): Promise<void> {
    try {
      if (file instanceof TFile && file.extension === 'md') {
        await this.store.deleteSidecar(file.path);
      }
    } catch (e) {
      console.error('FleurAnnotation: 清理批注数据失败', file.path, e);
    }
  }

  /** 批注数据按路径键控，文件移动/重命名时同步迁移，避免批注与文件失联。 */
  private async handleRename(file: TAbstractFile, oldPath: string): Promise<void> {
    try {
      let moved = 0;
      if (file instanceof TFolder) {
        moved = await this.store.migrateFolder(oldPath, file.path);
      } else if (file instanceof TFile && file.extension === 'md') {
        moved = await this.store.migratePath(oldPath, file.path);
      }
      if (moved > 0) {
        new Notice(`FleurAnnotation：批注已跟随移动（${moved} 条）`);
        // 若移动的正是当前打开的文件，刷新侧边栏加载迁移后的数据
        const active = this.app.workspace.getActiveFile();
        if (active && (active.path === file.path || active.path.startsWith(file.path + '/'))) {
          this.refreshSidebar();
        }
      }
    } catch (e) {
      console.error('FleurAnnotation: 批注迁移失败', oldPath, e);
    }
  }

  onunload() {
    if (this.syncRefreshTimer !== null) {
      window.clearTimeout(this.syncRefreshTimer);
      this.syncRefreshTimer = null;
    }
    this.mobilePanel?.destroy();
    this.mobilePanel = null;
    this.patcher?.uninstall();
  }

  async loadSettings() {
    const raw = (await this.loadData()) as (Partial<FleurSettings> & { systemPrompt?: string }) | null;
    const settings = Object.assign({}, DEFAULT_SETTINGS, raw ?? {});

    // 旧版（≤1.0.8）只有一个 systemPrompt 字段。迁移：
    // 若用户改过（非默认值），迁入「自定义提示词 1」槽并选中 custom-1，避免自定义内容丢失。
    const legacyPrompt = raw?.systemPrompt;
    if (legacyPrompt && legacyPrompt.trim() && legacyPrompt !== LEGACY_DEFAULT_SYSTEM_PROMPT && !raw?.promptPreset) {
      settings.customPrompts = [legacyPrompt.trim(), '', ''];
      settings.promptPreset = 'custom-1';
    }
    // 自定义槽兜底：保证长度恒为 3
    if (!Array.isArray(settings.customPrompts) || settings.customPrompts.length < 3) {
      const list = Array.isArray(settings.customPrompts) ? settings.customPrompts : [];
      settings.customPrompts = [list[0] ?? '', list[1] ?? '', list[2] ?? ''];
    }
    this.settings = settings;

    // 数据目录改名迁移（v1.3.5）：旧默认「FleurAnnotation 数据」→「FleurAnnotation/data」，
    // 数据与批注导出笔记共用 FleurAnnotation 文件夹（FleurEpub 同款结构），根目录不再多一个顶层条目
    if (this.settings.syncAnnotationsToVault) {
      if (this.settings.annotationsDataDir === 'FleurAnnotation 数据') {
        this.settings.annotationsDataDir = DEFAULT_SETTINGS.annotationsDataDir;
        await this.saveSettings();
      } else if (this.settings.annotationsDataDir !== undefined) {
        const normalized = normalizeAnnotationsDataDir(this.settings.annotationsDataDir);
        if (normalized !== this.settings.annotationsDataDir) {
          this.settings.annotationsDataDir = normalized;
          await this.saveSettings();
        }
      }
    }

    // API Key 存入系统钥匙串（按主机分桶）；磁盘上若还留有明文，在这里迁走并清掉。
    // 用户切到 data.json 模式时则反其道行之：文件即真相，不写钥匙串。
    this.secretStorageAvailable = secretStorageAvailable(this.app);
    const secretState = await hydrateSecrets(
      this.app,
      this.settings as unknown as Record<string, unknown>,
      raw as Record<string, unknown> | null,
      this.secretBackend,
    );
    this.keyHost = secretState.migrated.length > 0 || secretState.hydrated.length > 0
      ? secretState.currentHost
      : null;
    if (secretState.migrated.length > 0) {
      await this.saveSettings();
      new Notice('FleurAnnotation：API Key 已移入系统钥匙串，data.json 中不再保存明文');
    }
    // 密钥与主机不匹配：baseUrl 被换成了一个从未绑定过的主机（可能是同步进来的
    // data.json 被改过）。这里只提示、不自动发任何请求，密钥保持为空。
    if (secretState.needsReEntry) {
      new Notice('FleurAnnotation：API 地址已变更为一个尚未绑定密钥的主机，请重新输入 API Key');
    }

    // 用户要求默认按笔记上下文排序：仅一次把旧 time 设置迁移为 line，之后尊重用户选择
    if (this.settings.annotationSort === 'time' && !this.settings.annotationSortMigrated) {
      this.settings.annotationSort = 'line';
      this.settings.annotationSortMigrated = true;
      await this.saveSettings();
    }
  }

  async saveSettings() {
    // 密钥只写系统钥匙串（且只写进它所属主机的桶）；写盘时从副本里抹掉
    // （钥匙串不可用时保留明文，避免丢密钥）。data.json 模式下原样落盘——明文正是用户的选择。
    await this.saveData(
      await scrubSecretsForPersistence(
        this.app,
        this.settings as unknown as Record<string, unknown>,
        this.secretBackend,
        this.keyHost,
      ),
    );
  }

  /**
   * 更换 API 地址的唯一入口（设置页手填与提供商下拉都走这里）。
   *
   * 主机变了就立刻丢掉内存里的密钥：那把钥匙是为上一个主机录入的，
   * 留着它只会让下一次保存把它改绑到新地址上——正是要防的事。
   * 回到已绑定过的主机时不用重填，下次 hydrate 会自己从对应的桶里取回来。
   */
  async setBaseUrl(newUrl: string): Promise<{ hostChanged: boolean }> {
    const nextHost = hostSlugOf(newUrl);
    const previousHost = hostSlugOf(this.settings.baseUrl);
    const hostChanged = nextHost !== previousHost;

    this.settings.baseUrl = newUrl;
    if (hostChanged) {
      this.settings.apiKey = '';
      this.keyHost = null;
    }
    await this.saveSettings();
    return { hostChanged };
  }

  /** 用户亲手录入密钥：此刻起它被认定属于当前主机（去掉首尾空白/换行，避免粘贴带入非法请求头）。 */
  async setApiKey(value: string): Promise<void> {
    const trimmed = (value ?? '').trim();
    this.settings.apiKey = trimmed;
    this.keyHost = trimmed ? hostSlugOf(this.settings.baseUrl) : null;
    await this.saveSettings();
  }

  /**
   * 切换密钥保存位置并搬迁现有密钥。
   *
   * 搬入钥匙串逐字段校验；任何一步写不进去就回滚到原模式，
   * 宁可维持明文也不丢密钥。
   */
  async setSecretStorageMode(
    mode: 'system' | 'vault',
  ): Promise<{ ok: boolean; failed: string[] }> {
    const previous = this.settings.secretStorageMode;
    const target = resolveBackend(this.app, mode);

    this.settings.secretStorageMode = mode;
    const result = await migrateSecrets(
      this.app,
      this.settings as unknown as Record<string, unknown>,
      target,
    );

    if (!result.ok) {
      this.settings.secretStorageMode = previous;
      await this.saveSettings();
      return { ok: false, failed: [...result.failed] };
    }

    // 搬进钥匙串时 migrateSecrets 写的是当前主机的桶，所以运行时归属也要跟上，
    // 否则下一次 saveSettings 会因为 keyHost 为空而拒绝改绑、把密钥留在原地。
    if (target === 'system' && result.moved.length > 0) {
      this.keyHost = hostSlugOf(this.settings.baseUrl);
    }

    await this.saveSettings();
    return { ok: true, failed: [] };
  }

  async activateSidebar() {
    // 移动端：打开自绘批注抽屉（不依赖 Obsidian 原生右栏；ribbon / 命令面板 / 悬浮入口同此入口）
    if (Platform.isMobile && this.mobilePanel) {
      this.mobilePanel.open();
      return;
    }
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_FLEUR_NOTE)[0];

    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: VIEW_TYPE_FLEUR_NOTE, active: true });
        leaf = rightLeaf;
      }
    }

    if (leaf) {
      workspace.revealLeaf(leaf);
    }
  }

  refreshSidebar() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_FLEUR_NOTE);
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view && typeof (view as any).refreshAnnotations === 'function') {
        (view as any).refreshAnnotations();
      }
    }
    if (this.mobilePanel) {
      void this.mobilePanel.refreshAnnotations();
      void this.mobilePanel.updateFab();
    }
  }

  generateId(): string {
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }
}

/** 同步诊断结果：纯文本可全选复制（移动端排查用） */
class SyncDiagnoseModal extends Modal {
  constructor(app: App, private lines: string[]) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: 'FleurAnnotation 同步诊断' });
    const pre = contentEl.createEl('pre');
    pre.setCssStyles({
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-all',
      userSelect: 'text',
      webkitUserSelect: 'text',
      fontSize: 'var(--font-ui-smaller)',
      lineHeight: '1.6',
      backgroundColor: 'var(--background-secondary)',
      borderRadius: '8px',
      padding: '10px 12px',
      maxHeight: '50vh',
      overflow: 'auto',
    });
    pre.setText(this.lines.join('\n'));
    const hint = contentEl.createEl('p', {
      text: '长按可全选复制以上内容。',
    });
    hint.setCssStyles({ color: 'var(--text-faint)', fontSize: 'var(--font-ui-smaller)' });
  }

  onClose() {
    this.contentEl.empty();
  }
}
