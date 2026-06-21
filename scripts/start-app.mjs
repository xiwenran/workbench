/**
 * 内容工作台启动器
 * 1. 检查 web/dist 是否存在，不存在则先 build
 * 2. 启动后端服务（自动打开浏览器）
 *
 * 用法：node scripts/start-app.mjs
 * 或：npm start
 */

import { existsSync } from "node:fs";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_DIST = path.join(ROOT, "web", "dist");
const WEB_DIST_INDEX = path.join(WEB_DIST, "index.html");

// 检查 web/dist 是否已有构建产物
if (!existsSync(WEB_DIST_INDEX)) {
  console.log("前端未构建，正在构建（首次约需 20 秒）...");
  try {
    execSync("npm run build:web", { cwd: ROOT, stdio: "inherit" });
    console.log("✓ 前端构建完成\n");
  } catch {
    console.error("前端构建失败，请检查 web/ 目录是否正常。");
    process.exit(1);
  }
} else {
  console.log("✓ 前端产物已存在，跳过构建");
}

// 启动后端服务（内部会自动打开浏览器）
console.log("正在启动内容工作台...\n");

const server = spawn(
  "node",
  ["--import", "tsx", "server/src/index.ts"],
  {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env
  }
);

server.on("error", (err) => {
  console.error("启动失败:", err.message);
  process.exit(1);
});

server.on("exit", (code) => {
  process.exit(code ?? 0);
});
