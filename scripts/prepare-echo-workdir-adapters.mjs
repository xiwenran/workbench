import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EchoHookPackageManager } from "../packages/core/src/echo-hook-package.ts";

const [appDataDir, pythonPath, ...extra] = process.argv.slice(2);
if (!path.isAbsolute(appDataDir ?? "") || !path.isAbsolute(pythonPath ?? "") || extra.length) {
  throw new Error("用法：node --import tsx scripts/prepare-echo-workdir-adapters.mjs <工作台数据目录> <随包 Python>");
}
const links = JSON.parse(await readFile(path.join(appDataDir, "codex-managed-conversation-links.json"), "utf8"));
if (!Array.isArray(links)) throw new Error("会话登记格式无效");
const bindings = new Map();
for (const link of links) {
  const binding = link.echoHooks;
  if (binding?.engineVersion === "0.169.1" && binding.adapterVersion === 2) {
    bindings.set(binding.sha256, binding);
  }
}
const manager = new EchoHookPackageManager({
  appDataDir,
  pythonPath,
  adapterSourcePath: fileURLToPath(new URL("../packages/core/src/echo-hook-runner.py", import.meta.url)),
});
const prepared = [];
for (const binding of bindings.values()) {
  prepared.push({ binding: binding.sha256, adapter: (await manager.prepareConversationWorkdirAdapter(binding)).sha256 });
}
console.log(JSON.stringify({ prepared }));
