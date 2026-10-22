/** 浏览器开发入口；桌面宿主使用 desktop-entry.ts。 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { startLocalService } from "./local-service.js";
import { localServiceOptionsFromEnvironment } from "./service-options.js";

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  const service = await startLocalService(localServiceOptionsFromEnvironment());
  console.log(`✓ 内容工作台后端已启动: ${service.origin}`);
  const stop = () => { void service.stop().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); }); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (process.env["NO_OPEN"] !== "1") {
    const command = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
    const entry = service.browserEntryUrl();
    const args = process.platform === "win32" ? ["/c", "start", "", entry] : [entry];
    const browser = spawn(command, args, { detached: true, stdio: "ignore" });
    browser.on("error", (error) => console.error(`打开浏览器失败：${error.message}`));
    browser.unref();
  }
}
