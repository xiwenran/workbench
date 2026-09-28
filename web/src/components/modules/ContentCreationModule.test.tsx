import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { parseHTML } from "linkedom";

import { ContentCreationModule } from "./ContentCreationModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { SkillCatalog } from "@core/skill-catalog-types.js";

const catalog: SkillCatalog = {
  skillName: "baoyu-cover-image",
  displayName: "封面图",
  kind: "visual",
  aspectRatios: [{ value: "4:3", label: "4:3", default: true }],
  multiImage: false,
  dimensions: [
    {
      key: "style",
      label: "风格快捷",
      required: false,
      options: [{ value: "warm", label: "温暖" }],
      screenshotDir: "cover-image-styles"
    },
    {
      key: "type",
      label: "类型",
      required: true,
      default: "hero",
      options: [{ value: "hero", label: "视觉主图" }]
    },
    {
      key: "palette",
      label: "色调",
      required: true,
      default: "warm",
      options: [
        { value: "warm", label: "暖调" },
        { value: "cool", label: "冷调" }
      ]
    }
  ],
  basePromptFile: "prompt.md",
  quickPresets: [
    {
      id: "preset-study",
      label: "课堂氛围",
      description: "适合教学封面",
      dimensions: { type: "hero", palette: "warm", style: "warm" }
    },
    {
      id: "preset-no-image",
      label: "无图预设",
      description: "没有专属截图",
      dimensions: { type: "hero", palette: "cool" }
    }
  ]
};

function createBootstrap(): BootstrapState {
  return {
    settings: {
      projectRoot: "/tmp/projects",
      providers: [],
      imageProviders: [
        {
          id: "img-1",
          kind: "openai-images",
          label: "默认出图",
          apiKey: "x",
          model: "model"
        }
      ],
      extensions: []
    },
    environment: {
      tools: {
        bun: { installed: true, path: "/usr/bin/bun" },
        node: { installed: true, path: "/usr/bin/node" },
        chrome: { installed: true, path: "/Applications/Google Chrome.app" }
      },
      providers: { readyCount: 0, totalCount: 0, items: [] },
      imageProviders: {
        readyCount: 1,
        totalCount: 1,
        items: [{ id: "img-1", kind: "openai-images", hasCredential: true }]
      },
      overall: { readyForOnboarding: true }
    },
    projects: [
      {
        id: "p1",
        name: "项目一",
        path: "/tmp/projects/one",
        status: "active",
        primaryLanguage: "zh-CN",
        createdAt: "",
        updatedAt: "",
        lastOpenedAt: ""
      }
    ],
    groups: [],
    screenshotBase: "/tmp/screenshots",
    tasks: [],
    extensions: [],
    vendoredSkills: {
      baoyuImageGen: {
        available: true,
        kind: "cli",
        entryPath: "",
        isStub: false,
        layout: { scripts: true, prompts: true, references: true }
      },
      baoyuImagine: {
        available: true,
        kind: "cli",
        entryPath: "",
        isStub: false,
        layout: { scripts: true, prompts: true, references: true }
      }
    }
  };
}

function setupDom() {
  const { window } = parseHTML("<html><body></body></html>");
  globalThis.window = window as typeof globalThis.window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: window.navigator
  });
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLButtonElement = window.HTMLButtonElement;
  globalThis.HTMLInputElement = window.HTMLInputElement;
  globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement;
  globalThis.HTMLSelectElement = window.HTMLSelectElement;
  globalThis.Event = window.Event;
  globalThis.MouseEvent = window.MouseEvent;
  globalThis.Node = window.Node;
  globalThis.getComputedStyle = window.getComputedStyle
    ? window.getComputedStyle.bind(window)
    : (() => ({}) as CSSStyleDeclaration);
  globalThis.React = React;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = (() => undefined) as typeof window.cancelAnimationFrame;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  return { window, host };
}

async function render(ui: React.ReactNode) {
  const { window, host } = setupDom();
  const root = createRoot(host);
  await act(async () => {
    root.render(ui);
  });
  return {
    window,
    host,
    rerender: async (nextUi: React.ReactNode) => {
      await act(async () => {
        root.render(nextUi);
      });
    },
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
    }
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

test("ContentCreationModule 两列布局：预设+预览与个性设置位于画布左侧参数列，操作区固定在生成画布主区底部", async () => {
  const originalListVisualCatalogs = workbenchApi.listVisualCatalogs;
  workbenchApi.listVisualCatalogs = async () => [catalog];

  const view = await render(
    <ContentCreationModule
      bootstrap={createBootstrap()}
      selectedProjectId="p1"
      visualKind="cover"
      visualProviderId="img-1"
      visualImagePath=""
      visualImagePaths={[]}
      visualPreviewPath=""
      visualPromptPreview=""
      articleContext=""
      catalogDimensions={{}}
      catalogAspectRatios={{}}
      onSelectProject={() => undefined}
      onVisualKindChange={() => undefined}
      onCatalogDimensionChange={() => undefined}
      onCatalogDimensionsBulkSet={() => undefined}
      onCatalogAspectRatioChange={() => undefined}
      onClearCatalogDimensions={() => undefined}
      onCatalogVisualGenerated={() => undefined}
      onShowToast={() => undefined}
      onError={() => undefined}
      onBusyChange={() => undefined}
      onCompressImage={() => undefined}
    />
  );
  const { window, host } = view;

  await flush();
  await flush();

  const shell = host.querySelector(".cc-shell");
  const stage = host.querySelector(".cc-stage");
  const paramcol = host.querySelector(".cc-paramcol");
  const presetsArea = host.querySelector(".cc-paramcol__presets");
  const settingsArea = host.querySelectorAll(".cc-paramcol__settings")[1];
  const actionBar = host.querySelector(".cc-stage__action-bar");
  const canvas = host.querySelector(".cc-stage__canvas");
  const projectBadge = host.querySelector(".cc-stage__project");
  const presetCards = host.querySelectorAll(".cc-preset-card");
  const presetCard = presetCards[0] ?? null;
  const noImagePresetCard = presetCards[1] ?? null;
  assert.ok(shell);
  assert.ok(stage);
  assert.ok(paramcol);
  assert.ok(presetsArea);
  assert.ok(settingsArea);
  assert.ok(actionBar);
  assert.ok(canvas);
  assert.ok(projectBadge);
  assert.ok(presetCard);
  assert.ok(noImagePresetCard);

  // 参数列（预设+设置）是 cc-shell 的第一个子元素，画布主区是第二个：导航 → 预设+设置列 → 画布
  const shellChildren = Array.from(shell!.children);
  assert.equal(shellChildren[0], paramcol);
  assert.equal(shellChildren[1], stage);

  // 预设选择在参数列上半部分，不在中间主区；大图预览已移到画布区（不在参数列常驻）
  assert.match(presetsArea.textContent ?? "", /预设选择/);
  assert.doesNotMatch(canvas.textContent ?? "", /预设选择/);
  assert.equal(host.querySelector(".cc-paramcol__preset-preview"), null);

  // 有专属真图（style: warm 命中 cover-image-styles/warm.webp）的预设显示真实缩略图
  assert.ok(presetCard?.querySelector("img"));
  assert.match(presetCard?.querySelector("img")?.getAttribute("src") ?? "", /cover-image-styles%2Fwarm\.webp/);
  assert.match(presetCard?.textContent ?? "", /课堂氛围/);

  // 没有专属真图的预设：禁止兜底复用别的图，显示统一占位样式而不是 img
  assert.equal(noImagePresetCard?.querySelector("img"), null);
  assert.ok(noImagePresetCard?.querySelector(".cc-preset-card__preview-placeholder"));

  // 个性设置在参数列下半部分
  assert.match(settingsArea.textContent ?? "", /个性设置/);
  assert.match(settingsArea.textContent ?? "", /补充要求（可选）/);
  assert.doesNotMatch(settingsArea.textContent ?? "", /开始生成/);

  // 「开始生成」固定在画布主区底部操作栏，不在参数列；主界面不再出现「出图服务」下拉
  assert.match(actionBar.textContent ?? "", /开始生成/);
  assert.doesNotMatch(paramcol.textContent ?? "", /开始生成/);
  assert.equal(host.querySelector(".cc-params__provider-select"), null);
  assert.doesNotMatch(actionBar.textContent ?? "", /出图服务/);
  assert.match(projectBadge.textContent ?? "", /当前项目：项目一/);

  // 未选中预设时，中间主区生成前显示引导占位
  assert.ok(canvas.querySelector(".cc-preview-placeholder"));
  assert.match(canvas.textContent ?? "", /配置出图服务后，点「开始生成」/);

  // 选中有专属真图的预设：中间画布区显示该预设的大图预览 + 说明文字，而不是引导占位
  await act(async () => {
    presetCard!.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await flush();

  assert.equal(canvas.querySelector(".cc-preview-placeholder"), null);
  const canvasPresetPreview = canvas.querySelector(".cc-canvas-preset-preview");
  assert.ok(canvasPresetPreview);
  assert.match(
    canvasPresetPreview?.querySelector("img")?.getAttribute("src") ?? "",
    /cover-image-styles%2Fwarm\.webp/
  );
  assert.match(canvasPresetPreview?.textContent ?? "", /预设效果预览 · 生成后这里显示你的结果/);

  // 切换到选中没有专属真图的预设：画布回到原空态引导，不显示错误 / 空白图
  await act(async () => {
    noImagePresetCard!.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await flush();

  assert.equal(canvas.querySelector(".cc-canvas-preset-preview"), null);
  assert.ok(canvas.querySelector(".cc-preview-placeholder"));
  assert.match(canvas.textContent ?? "", /配置出图服务后，点「开始生成」/);

  await view.cleanup();
  workbenchApi.listVisualCatalogs = originalListVisualCatalogs;
});

test("ContentCreationModule 当前项目文件夹不存在时禁用生成并提示切换项目", async () => {
  const originalListVisualCatalogs = workbenchApi.listVisualCatalogs;
  workbenchApi.listVisualCatalogs = async () => [catalog];
  const bootstrap = createBootstrap();
  bootstrap.projects[0]!.status = "missing";

  const view = await render(
    <ContentCreationModule
      bootstrap={bootstrap}
      selectedProjectId="p1"
      visualKind="cover"
      visualProviderId="img-1"
      visualImagePath=""
      visualImagePaths={[]}
      visualPreviewPath=""
      visualPromptPreview=""
      articleContext=""
      catalogDimensions={{}}
      catalogAspectRatios={{}}
      onSelectProject={() => undefined}
      onVisualKindChange={() => undefined}
      onCatalogDimensionChange={() => undefined}
      onCatalogDimensionsBulkSet={() => undefined}
      onCatalogAspectRatioChange={() => undefined}
      onClearCatalogDimensions={() => undefined}
      onCatalogVisualGenerated={() => undefined}
      onShowToast={() => undefined}
      onError={() => undefined}
      onBusyChange={() => undefined}
      onCompressImage={() => undefined}
    />
  );
  await flush();
  await flush();

  const button = view.host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  assert.ok(button.disabled);
  assert.match(view.host.textContent ?? "", /当前项目的文件夹已不存在，请到设置 → 项目管理切换或新建项目/);

  await view.cleanup();
  workbenchApi.listVisualCatalogs = originalListVisualCatalogs;
});

test("ContentCreationModule 对 PPT 结果显示文件状态而非图片", async () => {
  const slidesCatalog: SkillCatalog = {
    ...catalog,
    skillName: "baoyu-slide-deck",
    displayName: "PPT 幻灯片",
    dimensions: [{ key: "slides", label: "页数", required: true, default: "3", options: [{ value: "3", label: "3 页" }] }]
  };
  const originalList = workbenchApi.listVisualCatalogs;
  const originalRun = workbenchApi.runCatalogVisualSkill;
  const originalReveal = workbenchApi.revealPath;
  workbenchApi.listVisualCatalogs = async () => [slidesCatalog];
  workbenchApi.runCatalogVisualSkill = async () => ({
    imagePaths: [], promptFilePaths: [], pptxPath: "/tmp/projects/one/visuals/baoyu-slide-deck-2000-1.pptx", task: {} as never
  });
  workbenchApi.revealPath = async () => undefined;
  let cleared = 0;
  const moduleProps = {
    bootstrap: createBootstrap(), selectedProjectId: "p1", visualKind: "slides" as const, visualProviderId: "img-1",
    visualImagePath: "", visualImagePaths: [], visualPreviewPath: "", visualPromptPreview: "", articleContext: "# 待生成内容",
    catalogDimensions: {}, catalogAspectRatios: {}, onSelectProject: () => undefined, onVisualKindChange: () => undefined,
    onCatalogDimensionChange: () => undefined, onCatalogDimensionsBulkSet: () => undefined,
    onCatalogAspectRatioChange: () => undefined, onClearCatalogDimensions: () => undefined,
    onCatalogVisualGenerated: () => undefined, onClearGeneratedResults: () => { cleared += 1; }, onShowToast: () => undefined, onError: () => undefined,
    onBusyChange: () => undefined, onCompressImage: () => undefined
  };
  const view = await render(
    <ContentCreationModule
      {...moduleProps}
    />
  );
  await flush();
  await flush();
  const button = view.host.querySelector(".studio-btn-primary-lg") as HTMLButtonElement;
  await act(async () => { button.dispatchEvent(new view.window.Event("click", { bubbles: true })); });
  await flush();
  await flush();

  assert.match(view.host.textContent ?? "", /文件已生成/);
  assert.match(view.host.textContent ?? "", /打开所在文件夹/);
  assert.equal(view.host.querySelector(".cc-art-frame"), null);

  await view.rerender(<ContentCreationModule {...moduleProps} selectedProjectId="p2" />);
  assert.equal(cleared, 0);
  assert.doesNotMatch(view.host.textContent ?? "", /文件已生成/);

  await view.cleanup();
  workbenchApi.listVisualCatalogs = originalList;
  workbenchApi.runCatalogVisualSkill = originalRun;
  workbenchApi.revealPath = originalReveal;
});
