#!/usr/bin/env node
/**
 * 工作台 UI 规范静态棘轮门禁（零外部依赖）
 * 按重构批次单向收紧基线，防止 !important、杂灰硬编码、双皮肤、悬浮聊天框与原生 <select> 回潮。
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());
const WEB_SRC = path.join(ROOT, "web/src");

/** 当前批次（批次 1+2）棘轮基线：后续批次只减不增 */
const RATCHET = {
  maxTotalImportant: 120,          // 重构前 422；当前已压至 118（降幅 72%）
  maxNativeSelects: 0,             // 批次 3 已清零锁死
  forbiddenFiles: ["web/src/theme-paper-teal.css"],
  zeroImportantFiles: ["web/src/ui-primitives.css", "web/src/motion.css"],
  noFloatingChatFiles: [
    "web/src/components/social-research.css",
    "web/src/components/modules/knowledge-reader.css",
    "web/src/animation-effects.css",
  ],
};

function walk(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.some(ext => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

const cssFiles = walk(WEB_SRC, [".css"]).sort();
const tsxFiles = walk(WEB_SRC, [".tsx"]).filter(f => !f.includes(".test.")).sort();

const errors = [];

// 1. 正向扫描计数断言，防止路径漂移导致假绿灯
if (cssFiles.length < 10) errors.push(`CSS 扫描数量异常偏低（仅 ${cssFiles.length} 个），请检查目录结构`);
if (tsxFiles.length < 20) errors.push(`TSX 扫描数量异常偏低（仅 ${tsxFiles.length} 个），请检查目录结构`);

// 2. 禁止已退场文件回潮
for (const rel of RATCHET.forbiddenFiles) {
  if (fs.existsSync(path.join(ROOT, rel))) {
    errors.push(`已退场样式文件重新出现：${rel}`);
  }
}

// 3. design-tokens.css 必须在 main.tsx 中作为第一份 CSS 加载
const mainTsx = fs.readFileSync(path.join(WEB_SRC, "main.tsx"), "utf8");
const cssImports = [...mainTsx.matchAll(/import\s+["']([^"']+\.css)["']/g)].map(m => m[1]);
if (cssImports.length === 0) {
  errors.push("未在 web/src/main.tsx 中探测到 CSS 导入");
} else if (cssImports[0] !== "./design-tokens.css") {
  errors.push(`design-tokens.css 必须作为 main.tsx 第一份加载的 CSS，当前首位为：${cssImports[0]}`);
}
if (!cssImports.includes("./ui-primitives.css")) {
  errors.push("web/src/main.tsx 缺少 ./ui-primitives.css 导入");
}
if (cssImports.includes("./theme-paper-teal.css")) {
  errors.push("web/src/main.tsx 仍残留已退场的 ./theme-paper-teal.css 导入");
}

// 4. 统计 !important（排除 prefers-reduced-motion 区块内的白名单）
let totalImportant = 0;
for (const file of cssFiles) {
  const rel = path.relative(ROOT, file);
  const clean = stripComments(fs.readFileSync(file, "utf8"));
  const withoutReducedMotion = clean.replace(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g, "");
  const count = (withoutReducedMotion.match(/!important\b/g) ?? []).length;
  totalImportant += count;
  if (RATCHET.zeroImportantFiles.includes(rel) && count > 0) {
    errors.push(`公共规范层 ${rel} 禁止使用 !important（当前检测到 ${count} 处）`);
  }
}
if (totalImportant > RATCHET.maxTotalImportant) {
  errors.push(`全站 !important 总数 ${totalImportant} 超出当前批次上限 ${RATCHET.maxTotalImportant}`);
}

// 5. 禁止运营数据与知识库恢复底部悬浮聊天框
for (const rel of RATCHET.noFloatingChatFiles) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const clean = stripComments(fs.readFileSync(full, "utf8"));
  if (/\.research-conversation[\s\S]{0,200}position\s*:\s*absolute/.test(clean) ||
      /\.knowledge-reader__chat-dock[\s\S]{0,200}position\s*:\s*absolute/.test(clean)) {
    errors.push(`${rel} 检测到已废止的底部悬浮聊天框（position: absolute），应统一走 ModuleAiDrawer 右侧分栏`);
  }
}

// 6. 原生 <select> 棘轮计数
let nativeSelectCount = 0;
for (const file of tsxFiles) {
  const text = fs.readFileSync(file, "utf8");
  nativeSelectCount += (text.match(/<select\b/g) ?? []).length;
}
if (nativeSelectCount > RATCHET.maxNativeSelects) {
  errors.push(`原生 <select> 数量 ${nativeSelectCount} 超出当前批次上限 ${RATCHET.maxNativeSelects}，请改用 WorkbenchSelect`);
}

// 7. 禁止 ui-primitives.css 写死裸 hex 颜色（仅允许 token 引用）
const primitivesClean = stripComments(fs.readFileSync(path.join(WEB_SRC, "ui-primitives.css"), "utf8"));
const primitiveHex = primitivesClean.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
if (primitiveHex.length > 0) {
  errors.push(`web/src/ui-primitives.css 应全部走 --t-* 令牌，检测到 ${primitiveHex.length} 处硬编码色值：${primitiveHex.slice(0, 6).join(", ")}`);
}

console.log(`[check-ui-spec] 扫描完成：CSS ${cssFiles.length} 份，TSX ${tsxFiles.length} 份`);
console.log(`[check-ui-spec] 指标：!important=${totalImportant}/${RATCHET.maxTotalImportant}，原生 <select>=${nativeSelectCount}/${RATCHET.maxNativeSelects}，main.tsx 首位 CSS=${cssImports[0]}`);

if (errors.length > 0) {
  console.error("\n[check-ui-spec] 门禁未通过：");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log("[check-ui-spec] 通过。");
