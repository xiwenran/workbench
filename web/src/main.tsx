import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.js";
import "./ui-standard.css";
import "./design-tokens.css";
import "./ui-apple.css";
import "./ui-controls.css";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Root element not found");
document.documentElement.dataset.desktopPlatform = window.tuyanDesktop?.platform ?? "";
createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>
);
