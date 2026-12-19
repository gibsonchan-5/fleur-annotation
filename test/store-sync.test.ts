// 多端同步行为测试：合并写 / 墓碑防复活 / 损坏保护 / 路径镜像 / 双端并发模拟 / 旧同步目录迁移
import { createRequire } from 'module';
import { normalizePath } from 'obsidian';
const { JSDOM } = createRequire(import.meta.url)('jsdom') as typeof import('jsdom');

// ── jsdom 环境（store 只用到 document 一角，但 obsidian normalizePath 不依赖 DOM）──
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const g = globalThis as any;
for (const k of ['document', 'HTMLElement', 'Element', 'Node', 'MutationObserver'] as const) {
	try {
		g[k] = (dom.window as any)[k];
	} catch {
		Object.defineProperty(g, k, { value: (dom.window as any)[k], configurable: true });
	}
}

// ── 内存文件系统 mock adapter ───────────────────────────────
class MemAdapter {
	files = new Map<string, string>();
	async read(p: string) {
		if (!this.files.has(p)) throw new Error(`ENOENT: no such file, read '${p}'`);
		return this.files.get(p)!;
	}
	async write(p: string, data: string) {
		this.files.set(p, data);
	}
	async exists(p: string) {
		return this.files.has(p) || [...this.files.keys()].some((k) => k.startsWith(p + '/'));
	}
	async mkdir(p: string) {
		this.files.set(p + '/', '');
	}
	async remove(p: string) {
		this.files.delete(p);
	}
	async list(p: string) {
		const norm = (s: string) => s.replace(/\/+$/, '');
		const all = [...this.files.keys()].map(norm);
		const direct = new Set<string>();
		for (const k of all) {
			if (!k.startsWith(p + '/')) continue;
			const rest = k.slice(p.length + 1);
			direct.add(rest.includes('/') ? p + '/' + rest.split('/')[0] : k);
		}
		// 目录判定：有任何键以它为前缀（或显式 mkdir 键）即为目录
		const isDir = (x: string) => this.files.has(x + '/') || all.some((k) => k.startsWith(x + '/'));
		const files = [...direct].filter((x) => !isDir(x));
		const folders = [...direct].filter(isDir);
		return { files, folders };
	}
}

function makeApp(adapter: MemAdapter) {
	return { vault: { configDir: '.obsidian', adapter } } as any;
}

const SYNC_ON = () => ({ syncAnnotationsToVault: true, annotationsDataDir: 'FleurAnnotation 数据' });
const SYNC_OFF = () => ({ syncAnnotationsToVault: false });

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

const { AnnotationStore, mergeAnnotations, normalizeAnnotationsDataDir } = await import('../src/store');

const NOTE = '示例/示例资料/示例专项/“示例材料汇总”.md';
const mkAnn = (id: string, over: Partial<any> = {}) => ({
	id,
	type: 'highlight' as const,
	text: '文本' + id,
	createdAt: 1700000000000 + Number(id),
	...over,
});

console.log('\n═══ 1. mergeAnnotations 纯函数 ═══');
{
	const a1 = mkAnn('1', { updatedAt: 100 });
	const a1n = mkAnn('1', { comment: '改过', updatedAt: 200 });
	const a2 = mkAnn('2');
	// 并集
	let m = mergeAnnotations([a1], [a2]);
	assert(m.length === 2 && m.some((x) => x.id === '1') && m.some((x) => x.id === '2'), '两端各自新增取并集');
	// LWW
	m = mergeAnnotations([a1], [a1n]);
	assert(m.length === 1 && m[0].comment === '改过', '同 id 按 updatedAt 取新');
	// 同毫秒删除优先（墓碑时间戳须取「现在」，遥远过去会被当过期墓碑回收——那是正确行为）
	const now = Date.now();
	const aNow = mkAnn('1', { updatedAt: now });
	const delNow = mkAnn('1', { updatedAt: now, deletedAt: now });
	m = mergeAnnotations([aNow], [delNow]);
	assert(m.length === 1 && m[0].deletedAt, '同毫秒冲突删除优先');
	// 收敛性：参数顺序无关
	const x = mkAnn('x', { comment: 'a', updatedAt: 5 });
	const y = mkAnn('x', { comment: 'b', updatedAt: 5 });
	assert(
		JSON.stringify(mergeAnnotations([x], [y])) === JSON.stringify(mergeAnnotations([y], [x])),
		'同毫秒同态按确定性序列化收敛（顺序无关）',
	);
	// 墓碑 TTL 内保留、过期回收
	const oldTomb = mkAnn('old', { deletedAt: Date.now() - 31 * 24 * 3600 * 1000, updatedAt: 1 });
	m = mergeAnnotations([], [oldTomb]);
	assert(m.length === 0, '过期墓碑回收');
}

console.log('\n═══ 2. 双端并发模拟（合并写）═══');
{
	const adapter = new MemAdapter();
	const app = makeApp(adapter);
	// 两端 = 两个独立 store 实例（各自的 lastWritten 内存互不相通）
	const desktop = new AnnotationStore(app, 'fleur-annotation', SYNC_ON);
	const mobile = new AnnotationStore(app, 'fleur-annotation', SYNC_ON);

	// 桌面加批注 A
	await desktop.addAnnotation(NOTE, mkAnn('A'));
	// 手机 load（拿到 A）→ 又加了批注 B
	await mobile.addAnnotation(NOTE, mkAnn('B'));
	const onMobile = await mobile.load(NOTE);
	assert(onMobile.annotations.length === 2, '移动端看到两端批注（文件层面已同步）');

	// 真实丢数据路径时序：桌面先 load（内存变陈旧）→ 手机写盘 → 桌面本地加批注后保存
	const desktop2 = new AnnotationStore(app, 'fleur-annotation', SYNC_ON);
	const staleView = await desktop2.load(NOTE); // 此刻磁盘 = A、B
	await mobile.addAnnotation(NOTE, mkAnn('C')); // 外部（手机）写入
	staleView.annotations.push(mkAnn('D')); // 桌面本地加 D（内存里没有 C）
	await desktop2.save(staleView); // lastWritten 已过期 → 合并写介入
	const final = await mobile.load(NOTE);
	const ids = final.annotations.map((a) => a.id).sort();
	assert(JSON.stringify(ids) === JSON.stringify(['A', 'B', 'C', 'D']), `合并写吸收外部批注（A/B/C/D 全保留，实际 ${ids}）`);
}

console.log('\n═══ 3. 删除墓碑（防复活）═══');
{
	const adapter = new MemAdapter();
	const app = makeApp(adapter);
	const desktop = new AnnotationStore(app, 'fleur-annotation', SYNC_ON);
	const mobile = new AnnotationStore(app, 'fleur-annotation', SYNC_ON);

	await desktop.addAnnotation(NOTE, mkAnn('A'));
	await desktop.addAnnotation(NOTE, mkAnn('B'));
	// 手机 load 过（内存有 A、B）
	await mobile.load(NOTE);
	// 桌面删除 A（打墓碑）
	await desktop.deleteAnnotation(NOTE, 'A');
	const onDesktop = await desktop.load(NOTE);
	assert(onDesktop.annotations.length === 1 && onDesktop.annotations[0].id === 'B', '删除后视图不再显示（墓碑过滤）');
	assert(adapter.files.get(`${'FleurAnnotation 数据'}/${NOTE}.json`)?.includes('"deletedAt"'), '磁盘保留墓碑');

	// 手机内存还是旧的（含 A），保存一次 → 墓碑必须活下来
	const staleMobile = new AnnotationStore(app, 'fleur-annotation', SYNC_ON);
	const view = await staleMobile.load(NOTE); // 此时磁盘已无 A（活条目）
	view.annotations.push(mkAnn('C')); // 手机又加了 C
	await staleMobile.save(view);
	const check = await desktop.load(NOTE);
	const ids = check.annotations.map((a) => a.id).sort();
	assert(
		JSON.stringify(ids) === JSON.stringify(['B', 'C']),
		`墓碑不被另一端旧内存复活（实际 ${ids}）`,
	);
	// 直接验证磁盘上墓碑仍在
	assert(adapter.files.get(`${'FleurAnnotation 数据'}/${NOTE}.json`)?.includes('"deletedAt"'), '墓碑仍在磁盘（30 天 TTL 内）');
}

console.log('\n═══ 4. 损坏保护 ═══');
{
	const adapter = new MemAdapter();
	const app = makeApp(adapter);
	const store = new AnnotationStore(app, 'fleur-annotation', SYNC_ON);
	await store.addAnnotation(NOTE, mkAnn('A'));
	// 外部把文件写坏
	const path = `${'FleurAnnotation 数据'}/${NOTE}.json`;
	await adapter.write(path, '{ corrupt json!!');
	// 本地保存 → 必须放弃写入并留备份
	const view = await store.load(NOTE); // load 读坏文件 → 空数据
	await store.save({ fileId: NOTE, annotations: [mkAnn('B')] });
	const files = [...adapter.files.keys()].filter((k) => k.includes('corrupt'));
	assert(files.length === 1, `损坏内容已另存备份（${files[0] ?? '无'}）`);
	assert(adapter.files.get(path) === '{ corrupt json!!', '磁盘原文件一个字节未动');
	// 同一份损坏内容第二次 → 允许覆盖自愈
	await store.save({ fileId: NOTE, annotations: [mkAnn('B')] });
	assert(adapter.files.get(path)?.includes('"annotations"'), '第二次起允许覆盖（自愈）');
}

console.log('\n═══ 5. Vault 模式路径镜像 ═══');
{
	const adapter = new MemAdapter();
	const store = new AnnotationStore(makeApp(adapter), 'fleur-annotation', SYNC_ON);
	await store.addAnnotation(NOTE, mkAnn('A'));
	const expected = 'FleurAnnotation 数据/示例/示例资料/示例专项/“示例材料汇总”.md.json';
	assert(adapter.files.has(expected), '中英文路径按目录树镜像，不再压成下划线');
	// 配置目录模式保持旧 hash 文件名（独立 adapter 验证，不与同步目录混淆）
	const legacyAdapter = new MemAdapter();
	const legacy = new AnnotationStore(makeApp(legacyAdapter), 'fleur-annotation', SYNC_OFF);
	await legacy.addAnnotation(NOTE, mkAnn('A'));
	const legacyFiles = [...legacyAdapter.files.keys()].filter((k) => !k.endsWith('/'));
	assert(
		legacyFiles.length === 1 && legacyFiles[0].startsWith('.obsidian/plugins/fleur-annotation/data/'),
		`SYNC_OFF 实例写入配置目录而非同步目录（${legacyFiles.join(', ')}）`,
	);
}

console.log('\n═══ 6. 开关关闭 = 原行为 ═══');
{
	const adapter = new MemAdapter();
	const app = makeApp(adapter);
	const store = new AnnotationStore(app, 'fleur-annotation', SYNC_OFF);
	await store.addAnnotation(NOTE, mkAnn('A'));
	const expected = '.obsidian/plugins/fleur-annotation/data/' + NOTE.replace(/[^a-zA-Z0-9]/g, '_') + '.json';
	assert(adapter.files.has(expected), '关闭开关时走旧 hash 路径（零影响）');
	const got = await store.load(NOTE);
	assert(got.annotations.length === 1, '读写正常');
}

console.log('\n═══ 7. 旧同步目录迁移（FleurAnnotation 数据 → FleurAnnotation/data）═══');
{
	const adapter = new MemAdapter();
	const app = makeApp(adapter);
	const OLD = 'FleurAnnotation 数据';
	const NOTE_B = '示例笔记本/2026-01-01/示例文章：甲、乙、丙的“存废之争”.md';
	// 旧目录：笔记 A 两条批注（一条与新目录重叠）、笔记 B 一条批注 + 一条 AI 结果
	await adapter.write(
		normalizePath(`${OLD}/${NOTE}.json`),
		JSON.stringify({
			fileId: NOTE,
			annotations: [mkAnn('A'), { ...mkAnn('OLD1'), createdAt: 1700000000010, updatedAt: 1700000000010 }],
		}),
	);
	await adapter.mkdir(normalizePath(OLD + '/示例笔记本'));
	await adapter.write(
		normalizePath(`${OLD}/${NOTE_B}.json`),
		JSON.stringify({
			fileId: NOTE_B,
			annotations: [mkAnn('B')],
			aiResults: [{ id: 'AI1', prompt: 'p', result: 'r', createdAt: 1700000000000, updatedAt: 1700000000000 }],
		}),
	);
	// 新目录：笔记 A 已有一条批注（与旧目录的 A 重叠）——验证并集不重复
	const settings = { syncAnnotationsToVault: true, annotationsDataDir: 'FleurAnnotation/data' };
	const store = new AnnotationStore(app, 'fleur-annotation', () => settings);
	await store.addAnnotation(NOTE, mkAnn('A'));

	const notices: string[] = [];
	const plugin: any = {
		settings,
		app,
		store,
		saveSettings: async () => {},
	};
	const { default: main } = await import('../src/main');
	const proto = main.prototype;
	await proto.migrateOldSyncDir.call(plugin);

	const merged = await store.load(NOTE);
	assert(merged.annotations.length === 2, `重叠并集：A 笔记应为 2 条批注（旧 2 条含 1 重叠，实际 ${merged.annotations.length}）`);
	assert(merged.annotations.some(a => a.id === 'OLD1'), '旧目录独有的 OLD1 批注已并入');
	const migratedB = await store.load(NOTE_B);
	assert(migratedB.annotations.length === 1 && (migratedB.aiResults?.length ?? 0) === 1, 'B 笔记批注与 AI 结果都已迁入');
	assert(
		adapter.files.has(normalizePath(`FleurAnnotation/data/${NOTE_B}.json`)),
		'新目录按笔记路径镜像落位',
	);
	assert(!adapter.files.has(normalizePath(`${OLD}/${NOTE}.json`)), '迁移成功后旧文件已删除');
	const oldList = await adapter.list(normalizePath(OLD));
	assert((oldList.files?.length ?? 0) === 0, '旧目录已清空');
	// 幂等：旧目录不存在时直接 return，不抛错
	settings.annotationsDataDir = 'FleurAnnotation/data';
	await proto.migrateOldSyncDir.call({ settings, app, store } as any);
	assert(true, '旧目录不存在时迁移幂等返回（不抛错）');
}

console.log('\n═══ 8. 同步目录规范与目录迁移（migrateFromDir）═══');
{
	// 目录规范化：空 / 越界 / 隐藏配置目录回落默认；斜杠归一
	assert(normalizeAnnotationsDataDir('') === 'FleurAnnotation/data', '空目录回落默认目录');
	assert(normalizeAnnotationsDataDir('../outside') === 'FleurAnnotation/data', '越界 .. 路径回落默认目录');
	assert(normalizeAnnotationsDataDir('.obsidian/plugins/fleur-annotation/data') === 'FleurAnnotation/data', '指向隐藏配置目录回落默认目录');
	assert(normalizeAnnotationsDataDir('/FleurAnnotation//custom/') === 'FleurAnnotation/custom', '多余斜杠归一 + 去首尾斜杠');

	const adapter = new MemAdapter();
	const app = makeApp(adapter);
	const settings = { syncAnnotationsToVault: true, annotationsDataDir: 'FleurAnnotation/data' };
	const store = new AnnotationStore(app, 'fleur-annotation', () => settings);

	// 旧目录有 A(旧版本) + B；新目录已有 A(更新版本)
	const OLD_DIR = 'FleurAnnotation/old-data';
	await adapter.write(
		normalizePath(`${OLD_DIR}/${NOTE}.json`),
		JSON.stringify({ fileId: NOTE, annotations: [mkAnn('A'), mkAnn('B')] }),
	);
	await store.save({ fileId: NOTE, annotations: [mkAnn('A', { comment: '新版本', updatedAt: 9999999999999 })] });

	const moved = await store.migrateFromDir(OLD_DIR, { removeOld: true });
	const merged = await store.load(NOTE);
	const byId = new Map(merged.annotations.map((a: any) => [a.id, a]));
	assert(byId.size === 2 && byId.get('A')?.comment === '新版本' && !!byId.get('B'), '旧目录并入当前目录：并集 + 同 id 保留 updatedAt 较新者');
	assert(moved === 2, `返回并入条目数（实际 ${moved}）`);
	assert(!adapter.files.has(normalizePath(`${OLD_DIR}/${NOTE}.json`)), 'removeOld=true 时旧目录文件已移除');
	assert(adapter.files.has(normalizePath(`FleurAnnotation/data/${NOTE}.json`)), '合并结果落在当前同步目录');

	// 关闭同步：Vault 同步目录数据并回本机配置目录，Vault 内副本保留
	settings.syncAnnotationsToVault = false;
	const back = await store.migrateFromDir('FleurAnnotation/data', { removeOld: false });
	const local = await store.load(NOTE);
	assert(local.annotations.length === 2 && back === 2, '关闭同步：同步目录数据并回本机配置目录');
	assert(adapter.files.has(normalizePath(`FleurAnnotation/data/${NOTE}.json`)), '并回本机后 Vault 内同步副本保留不动');

	// 伪造 fileId 的 sidecar：拒绝越界路径（不写到 Vault 外 / 配置目录），文件保留待人工检查
	settings.syncAnnotationsToVault = true;
	const BAD_DIR = 'FleurAnnotation/bad-data';
	await adapter.write(
		normalizePath(`${BAD_DIR}/${NOTE}.json`),
		JSON.stringify({ fileId: '../../outside', annotations: [mkAnn('EVIL')] }),
	);
	const movedBad = await store.migrateFromDir(BAD_DIR, { removeOld: true });
	assert(movedBad === 0, '越界 fileId 不并入、不计数');
	assert(![...adapter.files.keys()].some((k) => k.includes('outside')), '不会写出越界路径');
	assert(adapter.files.has(normalizePath(`${BAD_DIR}/${NOTE}.json`)), '可疑旧文件保留待人工检查');
}

console.log('\n═══ 9. 开关 / 改目录即时迁移（移动端与桌面端批注同步）═══');
{
	const adapter = new MemAdapter();
	const app = makeApp(adapter);
	const settings: any = {
		syncAnnotationsToVault: false,
		annotationsDataDir: 'FleurAnnotation/data',
		annotationsSyncMigrated: false,
	};
	const store = new AnnotationStore(app, 'fleur-annotation', () => settings);
	// 关闭状态下本机配置目录里已有旧批注
	await store.addAnnotation(NOTE, mkAnn('A'));

	const { default: main } = await import('../src/main');
	const fake: any = Object.assign(Object.create(main.prototype), {
		settings,
		app,
		store,
		saveSettings: async () => {},
		refreshSidebar: () => {},
		patcher: { forceInject: async () => {} },
	});

	await fake.setAnnotationSyncEnabled(true);
	const synced = await store.load(NOTE);
	assert(synced.annotations.some((a: any) => a.id === 'A'), '开启同步立即把本机存量批注并入同步目录（无需重启）');
	assert(adapter.files.has(normalizePath(`FleurAnnotation/data/${NOTE}.json`)), '同步模式下写入 Vault 可见目录');
	assert(settings.annotationsSyncMigrated === true, '迁移标记置位');

	// 开启期间新增 B，随后关闭同步：B 必须并回本机配置目录，不能在本机「消失」
	await store.addAnnotation(NOTE, mkAnn('B'));
	await fake.setAnnotationSyncEnabled(false);
	const local = await store.load(NOTE);
	const ids = local.annotations.map((a: any) => a.id).sort();
	assert(JSON.stringify(ids) === JSON.stringify(['A', 'B']), `关闭同步后本机仍可见全部批注（实际 ${ids}）`);
	assert(adapter.files.has(normalizePath(`FleurAnnotation/data/${NOTE}.json`)), '关闭同步后 Vault 内副本保留不动');

	// 再次开启 + 修改同步目录：旧目录数据应立即并入新目录
	await fake.setAnnotationSyncEnabled(true);
	const nextDir = await fake.setAnnotationsDataDir('FleurAnnotation/custom-sync');
	const migrated = await store.load(NOTE);
	assert(nextDir === 'FleurAnnotation/custom-sync', '目录规范化返回生效目录');
	assert(migrated.annotations.length === 2, '修改同步目录后数据自动并入新目录');
	assert(adapter.files.has(normalizePath(`FleurAnnotation/custom-sync/${NOTE}.json`)), '新目录出现 sidecar');
	assert(!adapter.files.has(normalizePath(`FleurAnnotation/data/${NOTE}.json`)), '旧同步目录文件已迁走');
}

console.log(`\n═══════ 结果：${passed} 通过，${failures.length} 失败 ═══════`);
if (failures.length) {
	console.error('失败项：', failures);
	process.exit(1);
}
