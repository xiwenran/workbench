import test from "node:test";
import assert from "node:assert/strict";
import React, { useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { parseHTML } from "linkedom";

import { ProjectSelector } from "./ProjectSelector.js";
import { SettingsModule } from "./modules/SettingsModule.js";
import { conversationApi } from "../lib/conversation-api.js";
import type { BootstrapState } from "../shared/contracts.js";

function createBootstrap(): BootstrapState {
  return {
    settings: {
      projectRoot: "/tmp/projects",
      providers: [],
      imageProviders: [],
      extensions: []
    },
    environment: {
      tools: {
        bun: { installed: true, path: "/usr/bin/bun" },
        node: { installed: true, path: "/usr/bin/node" },
        chrome: { installed: true, path: "/Applications/Google Chrome.app" }
      },
      providers: { readyCount: 0, totalCount: 0, items: [] },
      imageProviders: { readyCount: 0, totalCount: 0, items: [] },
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
      },
      {
        id: "p2",
        name: "项目二",
        path: "/tmp/projects/two",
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
    root,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
    }
  };
}

function click(element: Element, window: Window) {
  const event = new window.Event("click", { bubbles: true });
  element.dispatchEvent(event);
}

test("明确准备请求在首次挂载及软件准备值未变时都进入软件准备", async () => {
  const bootstrap = createBootstrap();
  const original = { list: conversationApi.list, preferences: conversationApi.preferences };
  conversationApi.list = async () => ({ threads: [], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [], hiddenCwds: [] });
  const noop = () => undefined;
  function Harness() {
    const [request, setRequest] = useState("first");
    return <><button onClick={() => setRequest((value) => `${value}-next`)}>查看准备</button><SettingsModule preparationRequest={request} bootstrap={bootstrap} selectedProjectId="p1" newProjectName=""
      onRefreshAccount={async () => undefined} onSelectProject={noop} onNewProjectNameChange={noop} onCreateProject={noop} onRemoveProject={noop} onDeleteProject={noop} onManageProject={noop}
      workspaceDirectories={[]} onAddWorkspaceDirectory={noop} onRemoveWorkspaceDirectory={noop} settingsDraft={bootstrap.settings} activeSection="workspace" selectedImageProvider={null}
      settingsTestPrompt="" settingsTestImagePath="" onSectionChange={noop} onSettingsChange={noop} onPickProjectDirectory={async () => undefined} onApplyProviderPreset={noop} onApplyImageProviderPreset={noop}
      onProviderChange={noop} onImageProviderChange={noop} onAddProvider={noop} onAddImageProvider={noop} onRemoveProvider={noop} onRemoveImageProvider={noop} onSaveSettings={noop}
      onSettingsTestPromptChange={noop} onGenerateSettingsTestImage={noop} onOpenImageSettings={noop} onOpenLlmSettings={noop} /></>;
  }
  const view = await render(<Harness />);
  try {
    assert.ok(view.host.querySelector('[aria-label="工作台名称"]'));
    const project = [...view.host.querySelectorAll(".studio-settings-nav button")].find((node) => node.textContent?.startsWith("项目管理"))!;
    await act(async () => click(project, view.window));
    assert.equal(view.host.querySelector('[aria-label="工作台名称"]'), null);
    await act(async () => click([...view.host.querySelectorAll("button")].find((node) => node.textContent === "查看准备")!, view.window));
    assert.ok(view.host.querySelector('[aria-label="工作台名称"]'));
  } finally { await view.cleanup(); conversationApi.list = original.list; conversationApi.preferences = original.preferences; }
});

test("设置项目管理把每个文件夹列为一个项目，移出外部目录前确认并保留原文件", async () => {
  const bootstrap = createBootstrap();
  const original = { list: conversationApi.list, preferences: conversationApi.preferences };
  conversationApi.list = async () => ({ threads: [{ id: "session", cwd: "/tmp/仅有会话" }], nextCursor: null });
  conversationApi.preferences = async () => ({ pinnedThreads: [], collapsedCwds: [], hiddenCwds: [] });
  let additions = 0;
  const removed: string[] = [];
  const selected: string[] = [];
  const noop = () => undefined;
  const view = await render(<SettingsModule bootstrap={bootstrap} selectedProjectId="p1" selectedCwd="/tmp/仅有会话" newProjectName=""
    onRefreshAccount={async () => undefined} onSelectProject={noop} onNewProjectNameChange={noop}
    onCreateProject={noop} onRemoveProject={noop} onDeleteProject={noop} onManageProject={noop}
    workspaceDirectories={[{ cwd: "/tmp/工程", name: "工程", status: "missing", error: "文件夹已不存在" }]}
    onAddWorkspaceDirectory={() => { additions += 1; }} onRemoveWorkspaceDirectory={(cwd) => removed.push(cwd)}
    onSelectWorkspaceDirectory={(cwd) => selected.push(cwd)}
    settingsDraft={bootstrap.settings} activeSection="workspace" selectedImageProvider={null}
    settingsTestPrompt="" settingsTestImagePath="" onSectionChange={noop} onSettingsChange={noop}
    onPickProjectDirectory={async () => undefined} onApplyProviderPreset={noop} onApplyImageProviderPreset={noop}
    onProviderChange={noop} onImageProviderChange={noop} onAddProvider={noop} onAddImageProvider={noop}
    onRemoveProvider={noop} onRemoveImageProvider={noop} onSaveSettings={noop} onSettingsTestPromptChange={noop}
    onGenerateSettingsTestImage={noop} onOpenImageSettings={noop} onOpenLlmSettings={noop} />);
  try {
    assert.doesNotMatch(view.host.querySelector(".studio-settings-nav")?.textContent ?? "", /任务规则/);
    assert.match(view.host.querySelector(".studio-settings-nav")?.textContent ?? "", /知识库/);
    assert.ok(view.host.querySelector('[aria-label="删除项目一"]'));
    const registry = view.host.querySelector('.project-selector--flat')!;
    assert.equal(registry.querySelectorAll('.project-selector__list').length, 1);
    assert.doesNotMatch(registry.textContent ?? "", /内容项目|其他工作目录/);
    assert.equal(registry.querySelectorAll('.project-selector__item').length, 4);
    assert.match(registry.textContent ?? "", /文件夹已不存在/);
    assert.match(registry.textContent ?? "", /\/tmp\/工程/);
    assert.match(registry.textContent ?? "", /仅有会话/);
    const recent = [...registry.querySelectorAll<HTMLElement>(".project-selector__item")].find((item) => item.textContent?.includes("/tmp/仅有会话"))!;
    assert.match(recent.textContent ?? "", /当前/);
    await act(async () => click(recent.querySelector(".project-selector__item-main")!, view.window));
    assert.deepEqual(selected, ["/tmp/仅有会话"]);
    const add = [...registry.querySelectorAll("button")].find((button) => button.textContent === "登记已有文件夹")!;
    await act(async () => click(add, view.window));
    const remove = [...registry.querySelectorAll(".project-selector__item")].find((item) => item.textContent?.includes("/tmp/工程"))?.querySelector('[aria-label="移出列表工程"]');
    assert.ok(remove);
    await act(async () => click(remove, view.window));
    assert.deepEqual(removed, []);
    const confirm = [...view.window.document.body.querySelectorAll("button")].find((button) => button.textContent?.trim() === "确认移出");
    assert.ok(confirm);
    await act(async () => click(confirm, view.window));
    assert.equal(additions, 1);
    assert.deepEqual(removed, ["/tmp/工程"]);
  } finally { await view.cleanup(); Object.assign(conversationApi, original); }
});

test("ProjectSelector 点击其他项目后会更新当前项目名称并收起下拉", async () => {
  const selectedIds: string[] = [];

  function Wrapper() {
    const [selectedProjectId, setSelectedProjectId] = useState("p1");
    return (
      <ProjectSelector
        bootstrap={createBootstrap()}
        selectedProjectId={selectedProjectId}
        newProjectName=""
        onSelectProject={(id) => {
          selectedIds.push(id);
          setSelectedProjectId(id);
        }}
        onNewProjectNameChange={() => undefined}
        onCreateProject={() => undefined}
      />
    );
  }

  const view = await render(<Wrapper />);
  const currentButton = view.host.querySelector(".project-selector__current");
  assert.ok(currentButton);

  await act(async () => {
    click(currentButton, view.window);
  });

  const secondProjectButton = Array.from(
    view.host.querySelectorAll(".project-selector__item-main")
  ).find((item) => item.textContent?.includes("项目二"));
  assert.ok(secondProjectButton);

  await act(async () => {
    click(secondProjectButton, view.window);
  });

  assert.deepEqual(selectedIds, ["p2"]);
  assert.match(currentButton.textContent ?? "", /正在使用/);
  assert.match(currentButton.textContent ?? "", /项目二/);
  assert.equal(view.host.querySelector(".project-selector__dropdown"), null);

  await view.cleanup();
});

test("ProjectSelector 移出列表按钮会先弹确认，再调用 onRemoveProject", async () => {
  const removedIds: string[] = [];

  const view = await render(
    <ProjectSelector
      bootstrap={createBootstrap()}
      selectedProjectId="p1"
      newProjectName=""
      onSelectProject={() => undefined}
      onNewProjectNameChange={() => undefined}
      onCreateProject={() => undefined}
      onRemoveProject={(id) => {
        removedIds.push(id);
      }}
    />
  );

  const currentButton = view.host.querySelector(".project-selector__current");
  assert.ok(currentButton);

  await act(async () => {
    click(currentButton, view.window);
  });

  const removeButton = view.host.querySelector('[aria-label="移出列表项目二"]');
  assert.ok(removeButton);

  await act(async () => {
    click(removeButton, view.window);
  });

  // ConfirmDialog 通过 portal 渲染到 document.body，不在 view.host 内
  assert.ok(view.window.document.body.textContent?.includes("确认移出列表"));
  assert.ok(view.window.document.body.textContent?.includes("本地文件夹会保留"));

  const confirmButton = Array.from(view.window.document.body.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "确认移出"
  );
  assert.ok(confirmButton);

  await act(async () => {
    click(confirmButton, view.window);
  });

  assert.deepEqual(removedIds, ["p2"]);

  await view.cleanup();
});

test("ProjectSelector 删除按钮会先弹警示确认，再调用 onDeleteProject", async () => {
  const deletedIds: string[] = [];

  const view = await render(
    <ProjectSelector
      bootstrap={createBootstrap()}
      selectedProjectId="p1"
      newProjectName=""
      onSelectProject={() => undefined}
      onNewProjectNameChange={() => undefined}
      onCreateProject={() => undefined}
      onDeleteProject={(id) => {
        deletedIds.push(id);
      }}
    />
  );

  const currentButton = view.host.querySelector(".project-selector__current");
  assert.ok(currentButton);

  await act(async () => {
    click(currentButton, view.window);
  });

  const deleteButton = view.host.querySelector('[aria-label="删除项目二"]');
  assert.ok(deleteButton);

  await act(async () => {
    click(deleteButton, view.window);
  });

  // ConfirmDialog 通过 portal 渲染到 document.body，不在 view.host 内
  assert.ok(view.window.document.body.textContent?.includes("确认删除项目"));
  assert.ok(view.window.document.body.textContent?.includes("移到废纸篓"));

  const confirmButton = Array.from(view.window.document.body.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "删除项目"
  );
  assert.ok(confirmButton);
  assert.equal(confirmButton.hasAttribute("disabled"), true);
  await act(async () => click(confirmButton, view.window));
  assert.deepEqual(deletedIds, []);
  const input = view.window.document.body.querySelector<HTMLInputElement>(".studio-confirm-dialog__verify input");
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(view.window.HTMLInputElement.prototype, "value")!.set!.call(input, "项目二");
    input.dispatchEvent(new view.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new view.window.Event("change", { bubbles: true }));
  });
  assert.equal(confirmButton.hasAttribute("disabled"), false);

  await act(async () => {
    click(confirmButton, view.window);
  });

  assert.deepEqual(deletedIds, ["p2"]);

  await view.cleanup();
});

test("ProjectSelector 平铺模式将缺失项目灰显并只提供移出列表", async () => {
  const bootstrap = createBootstrap();
  bootstrap.projects[1] = { ...bootstrap.projects[1]!, status: "missing" };
  const removedIds: string[] = [];

  const view = await render(
    <ProjectSelector
      bootstrap={bootstrap}
      selectedProjectId="p1"
      newProjectName=""
      onSelectProject={() => undefined}
      onNewProjectNameChange={() => undefined}
      onCreateProject={() => undefined}
      onRemoveProject={(id) => removedIds.push(id)}
      onDeleteProject={() => undefined}
      variant="flat"
    />
  );

  const missingItem = Array.from(view.host.querySelectorAll(".project-selector__item")).find((item) =>
    item.textContent?.includes("项目二")
  );
  assert.ok(missingItem?.classList.contains("is-missing"));
  assert.match(missingItem.textContent ?? "", /文件夹已不存在，可移出列表/);
  assert.equal(missingItem.querySelector('[aria-label="删除项目二"]'), null);

  const missingMainButton = missingItem.querySelector(".project-selector__item-main") as HTMLButtonElement;
  assert.equal(missingMainButton.disabled, true);

  const removeButton = missingItem.querySelector('[aria-label="移出列表项目二"]');
  assert.ok(removeButton);
  await act(async () => {
    click(removeButton, view.window);
  });
  const confirmButton = Array.from(view.window.document.body.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "确认移出"
  );
  assert.ok(confirmButton);
  await act(async () => {
    click(confirmButton, view.window);
  });
  assert.deepEqual(removedIds, ["p2"]);

  await view.cleanup();
});
