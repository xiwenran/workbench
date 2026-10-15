import type { CodexRateLimitWindow } from "@core/codex-account-types.js";

export function rateLimitPeriodLabel(window: Pick<CodexRateLimitWindow, "windowDurationMins">): string {
  const minutes = window.windowDurationMins;
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) return "额度窗口";
  if (minutes === 10080) return "每周";
  return minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
}
