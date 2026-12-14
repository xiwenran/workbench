import { getNativeBridge } from "./native-bridge.js";
import { isTauriRuntime } from "./tauri-bridge.js";

/** 浏览器会话按 origin 与标签页保存，流式请求也只向当前服务附加认证。 */
export async function initializeBrowserSession(): Promise<void> {
  if (isTauriRuntime()) {
    const code = new URLSearchParams(window.location.hash.slice(1)).get("workbench-launch");
    if (code) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      const response = await fetch("/_desktop/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "x-tuyan-launch": code }
      });
      if (!response.ok) {
        throw new Error("工作台桌面会话启动失败，请重新打开工作台。");
      }
      window.sessionStorage.setItem("workbench-tauri-session", "1");
      return;
    }
    if (window.sessionStorage.getItem("workbench-tauri-session") === "1") {
      return;
    }
    throw new Error("工作台桌面启动凭证缺失，请重新打开工作台。");
  }
  if (getNativeBridge()) return;
  const key = "workbench-browser-session";
  const code = new URLSearchParams(window.location.hash.slice(1)).get("workbench-launch");
  if (code) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    if (!/^[a-f0-9]{64}$/.test(code)) throw new Error("工作台启动链接无效，请重新启动。");
    const response = await fetch("/browser-session", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    const result = await response.json();
    if (!response.ok || typeof result.sessionToken !== "string" || !result.sessionToken || result.sessionToken.length > 8192 || /[\x00-\x20\x7f]/.test(result.sessionToken)) {
      throw new Error("启动链接已过期或已使用，请重新启动。");
    }
    window.sessionStorage.setItem(key, result.sessionToken);
  }
  const token = window.sessionStorage.getItem(key);
  if (!token) {
    // 新开标签页、点击书签或重开浏览器后 sessionStorage 为空；
    // 先尝试复用同源持久 HttpOnly Cookie，确认有效则直接放行，无需重复签发启动链接。
    const probe = await fetch("/api/bootstrap", {
      credentials: "same-origin",
      cache: "no-store"
    }).catch(() => null);
    if (probe?.ok) return;
    throw new Error("请通过本机工作台启动入口打开此页面。");
  }
  if (!navigator.serviceWorker) throw new Error("当前浏览器不支持工作台的安全会话，请使用桌面版或更新浏览器。");
  await navigator.serviceWorker.register("/browser-session-worker.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) await new Promise<void>((resolve, reject) => {
    const ready = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { navigator.serviceWorker.removeEventListener("controllerchange", ready); reject(new Error("安全会话未能就绪，请重新打开。")); }, 10000);
    navigator.serviceWorker.addEventListener("controllerchange", ready, { once: true });
  });
  await new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => { channel.port1.close(); reject(new Error("安全会话连接超时，请重新启动。")); }, 10000);
    channel.port1.onmessage = event => { clearTimeout(timer); channel.port1.close(); event.data?.ready === true ? resolve() : reject(new Error("安全会话建立失败。")); };
    navigator.serviceWorker.controller!.postMessage({ type: "workbench-session", token }, [channel.port2]);
  });
}
