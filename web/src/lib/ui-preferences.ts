/** 本机界面偏好：完成提醒与减少动态效果，只存在当前电脑。 */
const KEYS = { notify: "tuyan.ui.notifyOnComplete", reduceMotion: "tuyan.ui.reduceMotion" } as const;
export type UiPreference = keyof typeof KEYS;

export function readUiPreference(name: UiPreference): boolean {
  try { return window.localStorage?.getItem(KEYS[name]) === "1"; } catch { return false; }
}

export function writeUiPreference(name: UiPreference, on: boolean) {
  try { window.localStorage?.setItem(KEYS[name], on ? "1" : "0"); } catch { /* 存储不可用时本次运行内仍生效 */ }
  if (name === "reduceMotion") applyReduceMotion(on);
}

export function applyReduceMotion(on = readUiPreference("reduceMotion")) {
  document.documentElement.classList.toggle("reduce-motion", on);
}

/** 窗口不在前台时，用系统通知提示一轮任务完成。 */
export function notifyTurnCompleted() {
  if (!readUiPreference("notify") || document.hasFocus() || typeof Notification === "undefined") return;
  const show = () => { try { new Notification("工作台", { body: "任务已完成" }); } catch { /* 系统拒绝通知时不打扰 */ } };
  if (Notification.permission === "granted") show();
  else if (Notification.permission !== "denied") void Notification.requestPermission().then(result => { if (result === "granted") show(); });
}
