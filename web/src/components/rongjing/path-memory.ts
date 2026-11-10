const key = (tab: string, kind: "input" | "output") => `tuyan.rongjing.path.${tab}.${kind}`;

function read(name: string) {
  try { return localStorage.getItem(name) || undefined; } catch { return undefined; }
}
function write(name: string, value: string) {
  try { localStorage.setItem(name, value); } catch { /* 浏览器存储不可用时只影响记忆 */ }
}

export function rememberedPath(tab: string, kind: "input" | "output") {
  return read(key(tab, kind));
}

export function rememberPath(tab: string, kind: "input" | "output", value: string) {
  if (value) write(key(tab, kind), value);
}

export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/bmp,image/tiff,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff";

const BATCH_SETTINGS = "tuyan.rongjing.settings.batch";
export type BatchSettings = { format: string; maxWidth: string; fit: string; realism: boolean; strength: number; diversify: "none" | "low" | "medium" | "high" };
export const defaultBatchSettings: BatchSettings = { format: "JPEG", maxWidth: "1920", fit: "stretch", realism: true, strength: 70, diversify: "none" };

export function loadBatchSettings(): BatchSettings {
  try {
    const value = JSON.parse(localStorage.getItem(BATCH_SETTINGS) || "");
    if (!value || typeof value !== "object") return defaultBatchSettings;
    return {
      format: value.format === "PNG" ? "PNG" : "JPEG",
      maxWidth: ["0", "1920", "2560", "3840"].includes(value.maxWidth) ? value.maxWidth : "1920",
      fit: ["stretch", "contain", "cover"].includes(value.fit) ? value.fit : "stretch",
      realism: value.realism !== false,
      strength: Number.isInteger(value.strength) && value.strength >= 0 && value.strength <= 100 ? value.strength : 70,
      diversify: ["none", "low", "medium", "high"].includes(value.diversify) ? value.diversify : "none",
    };
  } catch { return defaultBatchSettings; }
}

export function saveBatchSettings(settings: BatchSettings) {
  try { localStorage.setItem(BATCH_SETTINGS, JSON.stringify(settings)); } catch { /* 浏览器存储不可用时只影响记忆 */ }
}

export function parentDirectory(filePath: string) {
  return filePath.replace(/[\\/][^\\/]+$/, "") || filePath;
}
