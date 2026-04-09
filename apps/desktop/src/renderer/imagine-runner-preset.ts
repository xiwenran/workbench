import type { AppSettings } from "../../../../packages/core/src/types.js";

export function createImagineRunnerPreset(workspaceRoot = "/Users/xili/xhsbj"): NonNullable<AppSettings["imagineRunner"]> {
  return {
    enabled: false,
    command: "node",
    args: [
      "--import",
      "tsx",
      `${workspaceRoot}/vendor/baoyu-skills/skills/baoyu-imagine/scripts/main.ts`
    ],
    workingDirectory: `${workspaceRoot}/vendor/baoyu-skills`,
    outputFormat: "png",
    contract: "baoyu-image-gen"
  };
}
