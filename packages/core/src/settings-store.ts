import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { AppSettings } from "./types.js";
import { validateIntegrationSettings } from "./integration-settings.js";

interface SettingsStoreOptions {
  appDataDir: string;
}

const DEFAULT_SETTINGS: AppSettings = {
  projectRoot: "",
  providers: [],
  imageProviders: [{ id: "image-provider-codex", kind: "codex-cli", label: "Codex 本机订阅", model: "" }],
  defaultImageProviderId: "image-provider-codex",
  extensions: []
};

export class SettingsStore {
  #settingsPath: string;

  constructor(options: SettingsStoreOptions) {
    this.#settingsPath = path.join(options.appDataDir, "state", "settings.json");
  }

  async load(): Promise<AppSettings> {
    try {
      const raw = await fs.readFile(this.#settingsPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      return {
        projectRoot: parsed.projectRoot ?? DEFAULT_SETTINGS.projectRoot,
        providers: parsed.providers ?? DEFAULT_SETTINGS.providers,
        imageProviders: parsed.imageProviders ?? DEFAULT_SETTINGS.imageProviders,
        defaultImageProviderId: parsed.defaultImageProviderId,
        visualPresetPrefs: parsed.visualPresetPrefs,
        extensions: parsed.extensions ?? DEFAULT_SETTINGS.extensions,
        skillsRepoUrl: parsed.skillsRepoUrl,
        autoPublish: parsed.autoPublish,
        integrations: parsed.integrations ? validateIntegrationSettings(parsed.integrations) : undefined
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return DEFAULT_SETTINGS;
      }

      throw error;
    }
  }

  async save(input: AppSettings): Promise<AppSettings> {
    const settings: AppSettings = {
      projectRoot: input.projectRoot, providers: input.providers, imageProviders: input.imageProviders,
      defaultImageProviderId: input.defaultImageProviderId, visualPresetPrefs: input.visualPresetPrefs,
      extensions: input.extensions, skillsRepoUrl: input.skillsRepoUrl, autoPublish: input.autoPublish,
      integrations: input.integrations ? validateIntegrationSettings(input.integrations) : (await this.load()).integrations
    };
    await fs.mkdir(path.dirname(this.#settingsPath), { recursive: true });
    const temporary = `${this.#settingsPath}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(settings, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.rename(temporary, this.#settingsPath);
    return settings;
  }
}
