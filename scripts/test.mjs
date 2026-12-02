import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const suites = [
  { label: "核心测试", directory: "packages", config: "tsconfig.json" },
  { label: "网页测试", directory: "web/src", config: "web/tsconfig.json", preload: "./scripts/test-browser.mjs" },
];

for (const { label, directory, config, preload } of suites) {
  const patterns = ["ts", "tsx"].map(extension => `${directory}/**/*.test.${extension}`);
  const files = globSync(patterns, { cwd, exclude: ["**/node_modules/**"] }).sort();
  if (files.length === 0) throw new Error(`未找到${label}`);

  console.log(label);
  const args = ["--import", "tsx"];
  if (preload) args.push("--import", preload);
  args.push("--test", "--test-concurrency=4", ...files);
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: { ...process.env, TSX_TSCONFIG_PATH: resolve(cwd, config) },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.signal) process.exitCode = result.status || 1;
  if (result.signal) break;
}
