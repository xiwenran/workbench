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

export type UiTheme = "paper-teal" | "classic";
const THEME_KEY = "tuyan.ui.theme";
/** 界面皮肤偏好：默认采用「纸感青蓝」文档风格，可随时切回经典中性。 */
export function readUiTheme(): UiTheme {
  try {
    const value = window.localStorage?.getItem(THEME_KEY);
    return value === "classic" || value === "paper-teal" ? value : "paper-teal";
  } catch {
    return "paper-teal";
  }
}

export function writeUiTheme(theme: UiTheme) {
  try { window.localStorage?.setItem(THEME_KEY, theme); } catch { /* 存储不可用时本次运行内仍生效 */ }
  applyUiTheme(theme);
}

export function applyUiTheme(theme = readUiTheme()) {
  document.documentElement.dataset.uiTheme = theme;
}

/** 窗口不在前台时，用系统通知提示一轮任务完成。 */
export function notifyTurnCompleted() {
  if (!readUiPreference("notify") || document.hasFocus() || typeof Notification === "undefined") return;
  const show = () => { try { new Notification("工作台", { body: "任务已完成" }); } catch { /* 系统拒绝通知时不打扰 */ } };
  if (Notification.permission === "granted") show();
  else if (Notification.permission !== "denied") void Notification.requestPermission().then(result => { if (result === "granted") show(); });
}

export type DefaultApproval = "request" | "auto" | "full" | "custom";
const APPROVAL_KEY = "tuyan.ui.defaultApproval";
/** 新会话默认审批方式；未设置时按本人要求为「帮我批准」。 */
export function readDefaultApproval(): DefaultApproval {
  try {
    const value = window.localStorage?.getItem(APPROVAL_KEY);
    return value === "request" || value === "full" || value === "auto" || value === "custom" ? value : "auto";
  } catch {
    return "auto";
  }
}
export function writeDefaultApproval(value: DefaultApproval) {
  try { window.localStorage?.setItem(APPROVAL_KEY, value); } catch { /* 存储不可用时本次运行内仍生效 */ }
}
