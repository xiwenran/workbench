import { StrictMode } from "react";
import { applyReduceMotion } from "./lib/ui-preferences.js";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.js";
import "./ui-standard.css";
import "./design-tokens.css";
import "./ui-apple.css";
import "./ui-controls.css";
import "./components/modules/knowledge-reader.css";
import "./motion.css";
import { installMotion } from "./lib/motion.js";
import { installTauriBridge } from "./lib/tauri-bridge.js";
import { initializeBrowserSession } from "./lib/browser-session.js";

installTauriBridge();
const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Root element not found");
document.documentElement.dataset.desktopPlatform = window.tuyanDesktop?.platform ?? "";
void initializeBrowserSession().then(() => {
  createRoot(rootEl).render(<StrictMode><App /></StrictMode>);
}).catch(error => { rootEl.textContent = error instanceof Error ? error.message : "工作台会话建立失败，请重新启动。"; });
applyReduceMotion();
installMotion();
