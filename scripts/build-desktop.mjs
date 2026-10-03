import { build, transform } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "apps/desktop/dist");
const runtime = path.join(output, "package");
await fs.mkdir(path.join(runtime, "dist"), { recursive: true });
const options = { bundle: true, platform: "node", target: "node24", sourcemap: false, logLevel: "info" };
await build({ ...options, entryPoints: [path.join(root, "apps/desktop/src/main.ts")], outfile: path.join(runtime, "dist/main.mjs"), format: "esm", external: ["electron"] });
await build({ ...options, entryPoints: [path.join(root, "apps/desktop/src/preload.ts")], outfile: path.join(runtime, "dist/preload.cjs"), format: "cjs", external: ["electron"] });
await build({ ...options, entryPoints: [path.join(root, "server/src/desktop-entry.ts")], outfile: path.join(runtime, "dist/server.mjs"), format: "esm", banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
const resourceRoot = path.join(runtime, "resources");
await fs.cp(path.join(root, "web/dist"), path.join(resourceRoot, "web/dist"), { recursive: true });

// Vendor 的知识文件和运行资源保留；脚本转为 JS，不复制开发依赖树。
async function copyVendor(source, destination) {
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (["node_modules", ".git", ".DS_Store", "package-lock.json", "bun.lock"].includes(entry.name) || /\.test\.[cm]?tsx?$/.test(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyVendor(from, to);
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      const sourceText = await fs.readFile(from, "utf8");
      const result = await transform(sourceText, { loader: "ts", target: "node24", format: "esm" });
      const js = result.code.replace(/(from\s+["']|import\(\s*["'])(\.[^"']+)(["'])/g, (match, prefix, relative, quote) => {
        if (relative.endsWith(".ts")) return `${prefix}${relative.slice(0, -3)}.js${quote}`;
        if (!path.extname(relative)) return `${prefix}${relative}.js${quote}`;
        return match;
      });
      await fs.writeFile(to.slice(0, -3) + ".js", js);
    } else if (entry.isFile() && !entry.name.endsWith(".d.ts")) await fs.copyFile(from, to);
  }
}
await copyVendor(path.join(root, "vendor/baoyu-skills"), path.join(resourceRoot, "vendor/baoyu-skills"));
// 翻译脚本使用项目已安装的 markdown-it，将其直接打入可执行 JS。
await build({ ...options, entryPoints: [path.join(root, "vendor/baoyu-skills/skills/baoyu-translate/scripts/main.ts")], outfile: path.join(resourceRoot, "vendor/baoyu-skills/skills/baoyu-translate/scripts/main.js"), format: "esm", banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const commit = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
await fs.writeFile(path.join(runtime, "package.json"), JSON.stringify({ name: "tuyan", productName: "图言", version: pkg.version, description: pkg.description, author: pkg.author, type: "module", main: "dist/main.mjs" }, null, 2));
await fs.writeFile(path.join(runtime, "build-info.json"), JSON.stringify({ version: pkg.version, commit }, null, 2));
console.log(`图言桌面资源已构建：${runtime}`);
