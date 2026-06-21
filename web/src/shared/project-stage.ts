import type { ProjectStage } from "./contracts.js";

export interface StageInput {
  hasImportedSource: boolean;
  hasNormalized: boolean;
  hasTranslated: boolean;
  hasVisual: boolean;
  hasPublished: boolean;
}

export type NextStepModule = "import" | "normalize" | "visual" | "publish" | "library";

export interface NextStepAction {
  module: NextStepModule;
  label: string;
}

export function deriveProjectStage(input: StageInput): ProjectStage {
  if (input.hasPublished) return "published";
  if (input.hasVisual) return "visualized";
  if (input.hasTranslated) return "translated";
  if (input.hasNormalized) return "normalized";
  if (input.hasImportedSource) return "imported";
  return "empty";
}

export function getNextStepAction(stage: ProjectStage): NextStepAction {
  switch (stage) {
    case "empty":
      return { module: "import", label: "去导入内容" };
    case "imported":
      return { module: "normalize", label: "开始整理内容" };
    case "normalized":
      return { module: "normalize", label: "开始翻译" };
    case "translated":
      return { module: "visual", label: "去生成图片" };
    case "visualized":
      return { module: "publish", label: "去发布" };
    case "published":
      return { module: "library", label: "返回内容库" };
  }
}

type InlineVitest = {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => void): void;
  expect<T>(value: T): {
    toBe(expected: T): void;
  };
};

const vitest = (import.meta as ImportMeta & { vitest?: InlineVitest }).vitest;

if (vitest) {
  const { describe, it, expect } = vitest;

  describe("project-stage", () => {
    const empty: StageInput = {
      hasImportedSource: false,
      hasNormalized: false,
      hasTranslated: false,
      hasVisual: false,
      hasPublished: false
    };

    it("derives empty stage", () => {
      expect(deriveProjectStage(empty)).toBe("empty");
    });
    it("derives imported stage", () => {
      expect(deriveProjectStage({ ...empty, hasImportedSource: true })).toBe("imported");
    });
    it("derives normalized stage", () => {
      expect(deriveProjectStage({ ...empty, hasImportedSource: true, hasNormalized: true })).toBe("normalized");
    });
    it("derives translated stage", () => {
      expect(
        deriveProjectStage({ ...empty, hasImportedSource: true, hasNormalized: true, hasTranslated: true })
      ).toBe("translated");
    });
    it("derives visualized stage", () => {
      expect(
        deriveProjectStage({
          ...empty,
          hasImportedSource: true,
          hasNormalized: true,
          hasTranslated: true,
          hasVisual: true
        })
      ).toBe("visualized");
    });
    it("derives published stage", () => {
      expect(
        deriveProjectStage({
          hasImportedSource: true,
          hasNormalized: true,
          hasTranslated: true,
          hasVisual: true,
          hasPublished: true
        })
      ).toBe("published");
    });

    it("maps empty to import", () => {
      const next = getNextStepAction("empty");
      expect(`${next.module}|${next.label}`).toBe("import|去导入内容");
    });
    it("maps imported to normalize", () => {
      const next = getNextStepAction("imported");
      expect(`${next.module}|${next.label}`).toBe("normalize|开始整理内容");
    });
    it("maps normalized to translate", () => {
      const next = getNextStepAction("normalized");
      expect(`${next.module}|${next.label}`).toBe("normalize|开始翻译");
    });
    it("maps translated to visual", () => {
      const next = getNextStepAction("translated");
      expect(`${next.module}|${next.label}`).toBe("visual|去生成图片");
    });
    it("maps visualized to publish", () => {
      const next = getNextStepAction("visualized");
      expect(`${next.module}|${next.label}`).toBe("publish|去发布");
    });
    it("maps published to library", () => {
      const next = getNextStepAction("published");
      expect(`${next.module}|${next.label}`).toBe("library|返回内容库");
    });
  });
}
