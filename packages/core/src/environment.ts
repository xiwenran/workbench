import fs from "node:fs/promises";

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

export async function inspectEnvironment(
  input: InspectEnvironmentInput = {}
): Promise<EnvironmentSnapshot> {
  const bunPath = await resolveInstalledPath(input.candidates?.bun);
  const nodePath = await resolveInstalledPath(input.candidates?.node);
  const chromePath = await resolveInstalledPath(input.candidates?.chrome);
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
