import { Component, StrictMode, type ReactNode } from "react";
import { applyReduceMotion, applyUiTheme } from "./lib/ui-preferences.js";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.js";
import "./ui-standard.css";
import "./design-tokens.css";
import "./ui-apple.css";
import "./ui-controls.css";
import "./components/modules/knowledge-reader.css";
import "./components/agent-guide-settings.css";
import "./motion.css";
import "./theme-paper-teal.css";
import { installMotion } from "./lib/motion.js";
import { installTauriBridge } from "./lib/tauri-bridge.js";
import { initializeBrowserSession } from "./lib/browser-session.js";

class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 32, maxWidth: 640, margin: "64px auto", fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif", color: "#1c1c1e" }}>
          <h2 style={{ margin: "0 0 12px", fontSize: 18 }}>工作台界面加载遇到异常</h2>
          <p style={{ margin: "0 0 16px", fontSize: 13.5, color: "#6e6e73", lineHeight: 1.6, whiteSpace: "pre-wrap" }}>
            {this.state.error.message || String(this.state.error)}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ height: 34, padding: "0 16px", borderRadius: 9, border: "1px solid #d1d1d6", background: "#1c1c1e", color: "#fff", cursor: "pointer" }}
          >
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

installTauriBridge();
const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Root element not found");
document.documentElement.dataset.desktopPlatform = window.tuyanDesktop?.platform ?? "";
void initializeBrowserSession().then(() => {
  createRoot(rootEl).render(<StrictMode><RootErrorBoundary><App /></RootErrorBoundary></StrictMode>);
}).catch(error => { rootEl.textContent = error instanceof Error ? error.message : "工作台会话建立失败，请重新启动。"; });
applyUiTheme();
applyReduceMotion();
installMotion();
