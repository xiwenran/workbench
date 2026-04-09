import type {
  ExtensionManifest,
  ExtensionOperationKind
} from "./types.js";

const VALID_KINDS: ExtensionOperationKind[] = [
  "import",
  "transform",
  "generate",
  "export"
];

export class ExtensionRegistry {
  #extensions = new Map<string, ExtensionManifest & { url: string }>();

  async register(url: string, loader: () => Promise<ExtensionManifest>) {
    const manifest = await loader();
    this.#validate(manifest);
    this.#extensions.set(manifest.id, {
      ...manifest,
      url
    });
  }

  list() {
    return [...this.#extensions.values()];
  }

  #validate(manifest: ExtensionManifest) {
    if (!manifest.id || !manifest.name || !manifest.version) {
      throw new Error("manifest is missing required metadata");
    }

    for (const operation of manifest.operations) {
      if (!VALID_KINDS.includes(operation.kind)) {
        throw new Error(`invalid operation kind: ${operation.kind}`);
      }
    }
  }
}
