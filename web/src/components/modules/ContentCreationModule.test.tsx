import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { parseHTML } from "linkedom";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";

import { ContentCreationModule, type VisualKind } from "./ContentCreationModule.js";
import { workbenchApi } from "../../lib/workbench-api.js";
import type { BootstrapState } from "../../shared/contracts.js";
import type { SkillCatalog } from "@core/skill-catalog-types.js";

const catalog: SkillCatalog = {
  skillName: "tuyan-cover",
  displayName: "封面图",
  kind: "visual",
  aspectRatios: [{ value: "4:3", label: "4:3", default: true }],
  multiImage: false,
  dimensions: [
    {
      key: "style",
      label: "风格快捷",
      required: false,
      options: [{ value: "warm", label: "温暖", previewUrl: "/workflow-previews/cover-editorial.png" }]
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
    tasks: [],
    extensions: [],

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
  assert.match(presetCard?.querySelector("img")?.getAttribute("src") ?? "", /workflow-previews\/cover-editorial\.png/);
  assert.match(presetCard?.textContent ?? "", /课堂氛围/);

  // 没有专属真图的预设：禁止兜底复用别的图，显示统一占位样式而不是 img
  assert.equal(noImagePresetCard?.querySelector("img"), null);
  assert.ok(noImagePresetCard?.querySelector(".cc-preset-card__preview-placeholder"));

  // 个性设置在参数列下半部分
  assert.match(settingsArea.textContent ?? "", /个性设置/);
  assert.match(host.querySelector(".cc-paramcol__source")?.textContent ?? "", /制作要求（可选）/);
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
    /workflow-previews\/cover-editorial\.png/
  );
  assert.match(canvasPresetPreview?.textContent ?? "", /版式示意 · 仅说明信息结构，实际结果由生成内容决定/);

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

test("ContentCreationModule 可选择项目中的具体文本和确认成品", async () => {
  const originalList = workbenchApi.listVisualCatalogs;
  const originalRun = workbenchApi.runCatalogVisualSkill;
  const originalFetch = globalThis.fetch;
  workbenchApi.listVisualCatalogs = async () => [catalog];
  let generatedWith = "";
  workbenchApi.runCatalogVisualSkill = async (input) => {
    generatedWith = input.articleContext;
    return { imagePaths: [], promptFilePaths: [], task: {} as never };
  };
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    const body = url.endsWith("/contents") ? { items: [
      { id: "normalized", title: "当前正文", kind: "text", status: "draft", path: "/tmp/a.md", tool: "导入正文", timestamp: 1 },
      { id: "confirmed-1", title: "第二条成品", kind: "text", status: "confirmed", path: "/tmp/b.md", tool: "创作会话", timestamp: 2 }
    ] } : { item: {}, text: url.endsWith("/confirmed-1") ? "第二条的正文" : "第一条的正文" };
    return { ok: true, json: async () => body } as Response;
  }) as typeof fetch;
  try {
    const view = await render(<ContentCreationModule
      bootstrap={createBootstrap()} selectedProjectId="p1" visualKind="cover" visualProviderId="img-1"
      visualImagePath="" visualImagePaths={[]} visualPreviewPath="" visualPromptPreview="" articleContext="旧项目预览"
      catalogDimensions={{}} catalogAspectRatios={{}}
      onSelectProject={() => undefined} onVisualKindChange={() => undefined}
      onCatalogDimensionChange={() => undefined} onCatalogDimensionsBulkSet={() => undefined}
      onCatalogAspectRatioChange={() => undefined} onClearCatalogDimensions={() => undefined}
      onCatalogVisualGenerated={() => undefined} onShowToast={() => undefined} onError={() => undefined}
      onBusyChange={() => undefined} onCompressImage={() => undefined}
    />);
    await flush();
    await flush();
    const source = view.host.querySelector(".cc-paramcol__source")!;
    const select = source.querySelector('[aria-label="本次内容"]') as HTMLButtonElement;
    view.window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 32, right: 180, width: 180, height: 32, x: 0, y: 0, toJSON: () => ({}) });
    assert.match(source.textContent ?? "", /第一条的正文/);
    assert.doesNotMatch(source.textContent ?? "", /旧项目预览/);
    await act(async () => select.click());
    const option = view.window.document.querySelector<HTMLButtonElement>('[data-value="confirmed-1"]')!;
    assert.match(option.textContent ?? "", /第二条成品 · 确认成品/);
    await act(async () => option.click());
    await flush();
    assert.match(source.textContent ?? "", /第二条的正文/);
    assert.doesNotMatch(source.textContent ?? "", /第一条的正文/);
    assert.ok(requested.includes("/api/projects/p1/contents/confirmed-1"));
    await act(async () => {
      view.host.querySelector(".studio-btn-primary-lg")!.dispatchEvent(new view.window.Event("click", { bubbles: true }));
    });
    assert.equal(generatedWith, "第二条的正文");
    await view.cleanup();
  } finally {
    globalThis.fetch = originalFetch;
    workbenchApi.listVisualCatalogs = originalList;
    workbenchApi.runCatalogVisualSkill = originalRun;
  }
});

test("原创目录的风格样张及小红书整套页面都存在于静态资源目录", async () => {
  const { listVisualCatalogs } = await import("@core/skill-catalog-registry.js");
  for (const item of listVisualCatalogs()) {
    for (const option of item.dimensions.flatMap((dimension) => dimension.options)) {
      if (option.previewUrl) assert.ok(existsSync(join(process.cwd(), "web/public", option.previewUrl.slice(1))));
      for (const page of option.previewPages ?? []) assert.ok(existsSync(join(process.cwd(), "web/public", page.url.slice(1))), page.url);
    }
  }
});

function mockWorkflowConversation() {
  return registerHooks({ load(url, context, nextLoad) {
    if (/\/ConversationModule\.(tsx|js)$/.test(url)) return {
      format: "module", shortCircuit: true, source: `
        import React from "react";
        export function ConversationModule({ workflow, draftHandoff, onThreadChange }) {
          const [draft, setDraft] = React.useState("");
          return React.createElement("div", {
            "data-workflow": JSON.stringify(workflow), "data-handoff": JSON.stringify(draftHandoff)
          },
          React.createElement("button", { "data-start-thread": true, onClick: () => onThreadChange("existing-thread") }, "打开已有会话"),
          React.createElement("textarea", { value: draft, onInput: event => setDraft(event.currentTarget.value) }));
        }
      `
    };
    return nextLoad(url, context);
  } });
}

test("原生做图可点击样张选风格、翻看整套及重试失败图片，参考不进入附件", async () => {
  const hook = mockWorkflowConversation();
  const { host, window } = setupDom();
  const root = createRoot(host);
  try {
    const { NativeWorkflowModule } = await import("./NativeWorkflowModule.js");
    const { conversationWorkflowContext } = await import("@core/conversation-workflow.js");
    await act(async () => root.render(<NativeWorkflowModule kind="visual" tool="xhs" bootstrap={{ ...createBootstrap(), managedCodex: true }} workspaceDirectories={[]} selectedProjectId="p1" active />));
    const draft = host.querySelector("textarea")!;
    await act(async () => { draft.value = "保留当前创作草稿"; draft.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.equal(host.querySelectorAll(".native-workflow__references article").length, 5);
    const ratioGroup = host.querySelector('[role="group"][aria-label="画幅比例"]')!;
    assert.ok(ratioGroup.classList.contains("native-workflow__ratios--two"));
    const ratioButtons = [...ratioGroup.querySelectorAll<HTMLButtonElement>("button")];
    assert.ok(ratioButtons.length > 1);
    assert.equal(host.querySelector(".native-workflow__settings .workbench-select"), null);
    const otherRatio = ratioButtons.find((button) => button.getAttribute("aria-pressed") === "false")!;
    await act(async () => otherRatio.click());
    assert.equal(otherRatio.getAttribute("aria-pressed"), "true");
    assert.equal(ratioGroup.querySelectorAll('[aria-pressed="true"]').length, 1);
    assert.equal(ratioButtons.length, 4);
    const selectedRatio = JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!).aspectRatio;
    assert.notEqual(selectedRatio, "3:4");
    const densityGroup = host.querySelector('[role="group"][aria-label="内容密度"]')!;
    assert.ok(densityGroup.classList.contains("native-workflow__ratios--density"));
    assert.equal(densityGroup.querySelector('[aria-pressed="true"]')!.textContent, "均衡");
    const rich = [...densityGroup.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "充实")!;
    await act(async () => rich.click());
    assert.equal(densityGroup.querySelectorAll('[aria-pressed="true"]').length, 1);
    const firstCard = host.querySelector(".native-workflow__references article")!;
    assert.match(firstCard.querySelector(".native-workflow__reference-details")!.textContent!, /4 页/);
    assert.match(firstCard.querySelector(".native-workflow__reference-heading")!.textContent!, /纸感手记.*4 页/);
    const styleDescription = firstCard.querySelector(".native-workflow__reference-description")!.textContent!;
    assert.match(styleDescription, /纸白底.*森林绿/);
    assert.match(styleDescription, /封面、内容页与收尾页/, "选中风格展示完整说明");
    assert.equal(firstCard.querySelector(".native-workflow__reference-preview")!.closest(".native-workflow__style-choice"), null);
    const bold = host.querySelector('img[alt="醒目大字风格参考"]')!;
    await act(async () => (bold.closest("button") as HTMLButtonElement).click());
    assert.equal(bold.closest("button")!.getAttribute("aria-pressed"), "true");
    assert.doesNotMatch(firstCard.querySelector(".native-workflow__reference-description")!.textContent!, /封面、内容页与收尾页/, "未选中风格恢复短摘要");
    assert.match(bold.closest("article")!.querySelector(".native-workflow__reference-description")!.textContent!, /封面抓住主题/, "新选中风格展示完整说明");
    const workflow = JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!);
    assert.deepEqual(workflow.dimensions, { style: "cards-bold", density: "rich" });
    assert.equal(workflow.aspectRatio, selectedRatio);
    assert.deepEqual(conversationWorkflowContext(workflow).referenceFiles, []);
    assert.match(conversationWorkflowContext(workflow).text, /内容密度：充实.*实际材料.*必要时拆页/);
    const open = [...host.querySelectorAll("button")].find((button) => button.textContent === "查看整套")!;
    await act(async () => open.click());
    assert.match(document.body.textContent!, /1 \/ 4 · 封面/);
    const next = [...document.querySelectorAll("button")].find((button) => button.textContent === "下一页")!;
    await act(async () => next.click());
    assert.match(document.body.textContent!, /2 \/ 4 · 内容 1/);
    assert.ok(document.querySelector('.native-workflow__preview-picture > img[src="/workflow-previews/cards-journal-structure.png"]'));
    assert.equal(JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!).dimensions.style, "cards-bold");
    const pageButtons = document.querySelectorAll<HTMLButtonElement>(".native-workflow__preview-pages .native-workflow__style-choice");
    await act(async () => pageButtons[3]!.click());
    assert.match(document.body.textContent!, /4 \/ 4 · 收尾/);
    assert.equal(next.disabled, true);
    await act(async () => pageButtons[1]!.click());
    const failedImage = document.querySelector('.native-workflow__preview-picture > img')!;
    await act(async () => failedImage.dispatchEvent(new window.Event("error")));
    assert.match(document.querySelector(".native-workflow__image-preview")!.textContent!, /图片加载失败/);
    const retry = document.querySelector(".native-workflow__image-preview .native-workflow__image-error-retry button") as HTMLButtonElement;
    await act(async () => retry.click());
    assert.match(document.querySelector('.native-workflow__preview-picture > img')!.getAttribute("src")!, /retry=1/);
    assert.equal(document.querySelectorAll("button button").length, 0);
    // 换工具再返回，已选画幅和风格仍在。
    const settingsPreview = host.querySelector(".native-workflow__references article img")!;
    await act(async () => settingsPreview.dispatchEvent(new window.Event("error")));
    const cardRetry = host.querySelector<HTMLButtonElement>(".native-workflow__references .native-workflow__image-error-retry button")!;
    assert.equal(cardRetry.closest(".native-workflow__style-choice"), null);
    await act(async () => cardRetry.click());
    assert.match(host.querySelector(".native-workflow__references article img")!.getAttribute("src")!, /retry=1/);
    await act(async () => root.render(<NativeWorkflowModule kind="visual" tool="cover" bootstrap={{ ...createBootstrap(), managedCodex: true }} workspaceDirectories={[]} selectedProjectId="p1" active />));
    const coverRatios = host.querySelector('[role="group"][aria-label="画幅比例"]')!;
    assert.ok(coverRatios.classList.contains("native-workflow__ratios--three"));
    assert.equal(coverRatios.querySelectorAll("button").length, 6);
    await act(async () => root.render(<NativeWorkflowModule kind="visual" tool="slides" bootstrap={{ ...createBootstrap(), managedCodex: true }} workspaceDirectories={[]} selectedProjectId="p1" active />));
    const slideRatios = host.querySelector('[role="group"][aria-label="画幅比例"]')!;
    assert.ok(slideRatios.classList.contains("native-workflow__ratios--two"));
    assert.equal(slideRatios.querySelectorAll("button").length, 2);
    assert.equal(host.querySelectorAll(".native-workflow__references article").length, 2);
    assert.equal(host.querySelectorAll(".native-workflow__reference-preview").length, 2);
    await act(async () => root.render(<NativeWorkflowModule kind="visual" tool="xhs" bootstrap={{ ...createBootstrap(), managedCodex: true }} workspaceDirectories={[]} selectedProjectId="p1" active />));
    const restoredWorkflow = JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!);
    assert.equal(restoredWorkflow.dimensions.style, "cards-bold");
    assert.equal(restoredWorkflow.dimensions.density, "rich");
    assert.equal(restoredWorkflow.aspectRatio, selectedRatio);
    assert.equal(host.querySelector("textarea"), draft);
    assert.equal(draft.value, "保留当前创作草稿");
    await act(async () => root.render(<NativeWorkflowModule kind="visual" tool="xhs" bootstrap={{ ...createBootstrap(), managedCodex: true }} workspaceDirectories={[]} selectedProjectId="p1" active historyHandoff={{ requestId: "legacy-density", tool: "xhs", cwd: "/tmp/projects/one", text: "旧历史草稿", attachments: [], dimensions: { style: "cards-bold" } }} />));
    const legacyWorkflow = JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!);
    assert.equal(legacyWorkflow.dimensions.density, "balanced");
  } finally { await act(async () => root.unmount()); hook.deregister(); }
});

test("图类从外部导航切换，中栏风格在上设置在下并恢复各图类选项与草稿", async () => {
  const hook = mockWorkflowConversation();
  const { host, window } = setupDom();
  const root = createRoot(host);
  try {
    const { NativeWorkflowModule } = await import("./NativeWorkflowModule.js");
    function Harness() {
      const [tool, setTool] = React.useState<VisualKind>("xhs");
      return <><nav aria-label="测试图类导航"><button onClick={() => setTool("slides")}>PPT 幻灯片</button><button onClick={() => setTool("xhs")}>小红书卡片</button></nav><NativeWorkflowModule kind="visual" tool={tool} bootstrap={{ ...createBootstrap(), managedCodex: true }} workspaceDirectories={[]} selectedProjectId="p1" active /></>;
    }
    await act(async () => root.render(<Harness />));
    const settings = host.querySelector(".native-workflow__settings")!;
    const tools = host.querySelector('[aria-label="测试图类导航"]')!;
    assert.equal(settings.querySelector('[aria-label="图类选择"]'), null);
    assert.equal(settings.firstElementChild?.getAttribute("aria-label"), "风格参考");
    assert.equal(settings.lastElementChild?.getAttribute("aria-label"), "做图设置");
    const draft = host.querySelector("textarea")!;
    await act(async () => { draft.value = "待发送的内容"; draft.dispatchEvent(new window.Event("input", { bubbles: true })); });
    const ratio = [...settings.querySelectorAll<HTMLButtonElement>('[aria-label="画幅比例"] button')].find((button) => button.getAttribute("aria-pressed") === "false")!;
    await act(async () => ratio.click());
    const selectedRatio = JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!).aspectRatio;
    await act(async () => (settings.querySelector('[aria-label="内容密度"] button:last-child') as HTMLButtonElement).click());
    await act(async () => (settings.querySelector('img[alt="醒目大字风格参考"]')!.closest("button") as HTMLButtonElement).click());
    await act(async () => ([...tools.querySelectorAll("button")].find((button) => button.textContent === "PPT 幻灯片") as HTMLButtonElement).click());
    assert.equal(settings.querySelector('[aria-label="画幅比例"]')!.querySelectorAll("button").length, 2);
    assert.equal(settings.querySelectorAll(".native-workflow__references article").length, 2);
    assert.equal(JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!).tool, "slides");
    await act(async () => ([...tools.querySelectorAll("button")].find((button) => button.textContent === "小红书卡片") as HTMLButtonElement).click());
    const restored = JSON.parse(host.querySelector("[data-workflow]")!.getAttribute("data-workflow")!);
    assert.equal(restored.tool, "xhs");
    assert.equal(restored.aspectRatio, selectedRatio);
    assert.deepEqual(restored.dimensions, { style: "cards-bold", density: "rich" });
    assert.equal(host.querySelector("textarea"), draft);
    assert.equal(draft.value, "待发送的内容");
    await act(async () => (host.querySelector('[data-start-thread]') as HTMLButtonElement).click());
    await act(async () => ([...tools.querySelectorAll("button")].find((button) => button.textContent === "PPT 幻灯片") as HTMLButtonElement).click());
    assert.equal(JSON.parse(host.querySelector('[data-workflow]')!.getAttribute('data-workflow')!).tool, "slides");
    assert.equal(JSON.parse(host.querySelector('[data-handoff]')!.getAttribute('data-handoff')!).preserveExistingDraft, true);
    assert.equal(host.querySelector(".native-workflow__continuation"), null);
  } finally { await act(async () => root.unmount()); hook.deregister(); }
});

test("ContentCreationModule 当前项目文件夹不存在时禁用生成并提示切换项目", async () => {
  const originalListVisualCatalogs = workbenchApi.listVisualCatalogs;
  const originalFetch = globalThis.fetch;
  let contentRequests = 0;
  globalThis.fetch = (async () => {
    contentRequests += 1;
    throw new Error("缺失项目不应读取内容");
  }) as typeof fetch;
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
  assert.equal(contentRequests, 0);
  const projectSelect = view.host.querySelector('.cc-paramcol__source [aria-label="选择项目"]') as HTMLButtonElement;
  view.window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 32, right: 180, width: 180, height: 32, x: 0, y: 0, toJSON: () => ({}) });
  assert.match(projectSelect.textContent ?? "", /项目一（文件夹不存在）/);
  await act(async () => projectSelect.click());
  assert.ok(view.window.document.querySelector<HTMLButtonElement>('[data-value="p1"]')?.disabled);
  assert.ok((view.host.querySelector('.cc-paramcol__source [aria-label="本次内容"]') as HTMLButtonElement).disabled);
  assert.doesNotMatch(view.host.textContent ?? "", /读取项目内容失败/);

  await view.cleanup();
  workbenchApi.listVisualCatalogs = originalListVisualCatalogs;
  globalThis.fetch = originalFetch;
});

test("ContentCreationModule 对 PPT 结果显示文件状态而非图片", async () => {
  const slidesCatalog: SkillCatalog = {
    ...catalog,
    skillName: "tuyan-slides",
    displayName: "PPT 幻灯片",
    dimensions: [{ key: "slides", label: "页数", required: true, default: "3", options: [{ value: "3", label: "3 页" }] }]
  };
  const originalList = workbenchApi.listVisualCatalogs;
  const originalRun = workbenchApi.runCatalogVisualSkill;
  const originalReveal = workbenchApi.revealPath;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => ({
    ok: true,
    json: async () => String(input).endsWith("/contents")
      ? { items: [{ id: "normalized", title: "当前正文", kind: "text", status: "draft", path: "/tmp/a.md", tool: "导入正文", timestamp: 1 }] }
      : { item: {}, text: "# 待生成内容" }
  } as Response)) as typeof fetch;
  workbenchApi.listVisualCatalogs = async () => [slidesCatalog];
  workbenchApi.runCatalogVisualSkill = async () => ({
    imagePaths: [], promptFilePaths: [], pptxPath: "/tmp/projects/one/visuals/tuyan-slides-2000-1.pptx", task: {} as never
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
  globalThis.fetch = originalFetch;
});
