// 移动端选区工具条落位回归测试：贴近选中文本（优先下方、空间不足翻上方、四边钳制）
import { computeMobileBarPlacement } from '../src/patcher';

let pass = 0;
let fail = 0;
function assert(cond: boolean, name: string) {
  if (cond) { pass++; console.log(`  ok - ${name}`); }
  else { fail++; console.error(`  FAIL - ${name}`); }
}

const anchor = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const barW = 200, barH = 46, vw = 800, vh = 1000;

// ① 默认落在选区下方、水平居中对齐选区
let p = computeMobileBarPlacement(anchor(100, 200, 300, 230), barW, barH, vw, vh);
assert(p.left === 100 && p.top === 240, `① 选区下方居中（left=${p.left}, top=${p.top}）`);

// ② 靠近右边缘时向左钳制在视口内
p = computeMobileBarPlacement(anchor(700, 200, 780, 230), barW, barH, vw, vh);
assert(p.left === 592 && p.top === 240, `② 右缘钳制（left=${p.left}, top=${p.top}）`);

// ③ 靠近左边缘时向右钳制
p = computeMobileBarPlacement(anchor(0, 200, 40, 230), barW, barH, vw, vh);
assert(p.left === 8 && p.top === 240, `③ 左缘钳制（left=${p.left}, top=${p.top}）`);

// ④ 下方空间不足 → 翻到选区上方
p = computeMobileBarPlacement(anchor(100, 900, 300, 950), barW, barH, vw, vh);
assert(p.top === 844, `④ 下方放不下翻到上方（top=${p.top}）`);

// ⑤ 选区贴近顶部 → 仍在下方（不顶出上沿）
p = computeMobileBarPlacement(anchor(100, 2, 300, 40), barW, barH, vw, vh);
assert(p.top === 50, `⑤ 顶部选区落在下方（top=${p.top}）`);

// ⑥ 上下都放不下：选空间更大的一侧并钳制在视口内
p = computeMobileBarPlacement(anchor(100, 100, 300, 900), barW, barH, vw, vh);
assert(p.top !== null && p.top >= 8 && p.top + barH <= vh - 8, `⑥ 两侧都放不下时钳制在视口内（top=${p.top}）`);

// ⑦ 安全区：底部安全区把下方可用边界抬高，放不下时翻上方
p = computeMobileBarPlacement(anchor(100, 850, 300, 880), barW, barH, vw, vh, 0, 60);
assert(p.top === 794, `⑦ 底部安全区生效（top=${p.top}）`);

// ⑧ 无选区几何/无尺寸 → top=null，交由 CSS 底部居中兜底
p = computeMobileBarPlacement(null, 0, 0, vw, vh);
assert(p.top === null && p.left === 400, `⑧ 无锚点兜底（left=${p.left}, top=${p.top}）`);
p = computeMobileBarPlacement(anchor(100, 200, 300, 230), 200, 46, vw, vh, 0, 0);
assert(p.top === 240, '⑧b 有锚点保持下方落位');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
