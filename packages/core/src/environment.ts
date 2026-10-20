import fs from "node:fs/promises";
import path from "node:path";
import { createShellExecutor } from "./system-shell.js";

import type {
  EnvironmentSnapshot,
  ImageProviderConfig,
  ProviderConfig
} from "./types.js";

interface InspectEnvironmentInput {
  candidates?: {
    bun?: string[];
    node?: string[];
    chrome?: string[];
  };
  providers?: ProviderConfig[];
  imageProviders?: ImageProviderConfig[];
}

async function resolveInstalledPath(candidates: string[] = []) {
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }

  return undefined;
}

async function resolveManagedNodePath(): Promise<string | undefined> {
  const executable = process.env["CONTENT_WORKBENCH_NODE_PATH"];
  if (!executable || !path.isAbsolute(executable)) return undefined;
  const executor = createShellExecutor();
  try {
    const result = await executor.executeResult({
      cmd: "", executable, args: ["--version"],
      env: { ELECTRON_RUN_AS_NODE: "1" }, timeoutMs: 5_000
    });
    return result.status === 0 && /^v\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(result.stdout.trim()) ? executable : undefined;
  } catch {
    return undefined;
  } finally { await executor.dispose(); }
}

export async function inspectEnvironment(
  input: InspectEnvironmentInput = {}
): Promise<EnvironmentSnapshot> {
  const bunPath = await resolveInstalledPath(input.candidates?.bun);
  const nodePath = process.env["CONTENT_WORKBENCH_PACKAGED"] === "1"
    ? await resolveManagedNodePath() : await resolveInstalledPath(input.candidates?.node);
  const chromePath = await resolveInstalledPath(input.candidates?.chrome ?? (process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", path.join(process.env.HOME || "", "Applications/Google Chrome.app/Contents/MacOS/Google Chrome")]
    : process.platform === "win32"
      ? ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"]));
  const providers = input.providers ?? [];
  const imageProviders = input.imageProviders ?? [];
  const readyCount = providers.filter((provider) => provider.hasCredential).length;
  const readyImageCount = imageProviders.filter((provider) => provider.hasCredential).length;

  return {
    tools: {
      bun: {
        installed: Boolean(bunPath),
        path: bunPath
      },
      node: {
        installed: Boolean(nodePath),
        path: nodePath
      },
      chrome: {
        installed: Boolean(chromePath),
        path: chromePath
      }
    },
    providers: {
      readyCount,
      totalCount: providers.length,
      items: providers
    },
    imageProviders: {
      readyCount: readyImageCount,
      totalCount: imageProviders.length,
      items: imageProviders
    },
    overall: {
      readyForOnboarding: Boolean(nodePath && chromePath && readyCount > 0 && readyImageCount > 0)
    }
  };
}
