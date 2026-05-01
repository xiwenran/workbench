function createDraftId(prefix: string) {
  const suffix =
    globalThis.crypto?.randomUUID?.() ??
    Math.random().toString(36).slice(2, 10);

  return `${prefix}-${suffix}`;
}

export function createDraftProviderId() {
  return createDraftId("provider");
}

export function createDraftImageProviderId() {
  return createDraftId("image-provider");
}

export function formatLanguageLabel(language: string) {
  if (language.startsWith("zh")) {
    return "中文";
  }

  if (language.startsWith("en")) {
    return "英文";
  }

  return language;
}
