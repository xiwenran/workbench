import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { LocalCliHeaderBar, LocalCliLoginCard } from "./LocalCliEngineBar.js";
import { localCliApi, resetLocalCliStoreForTests, useLocalCliStatus, type LocalCliStatusSnapshot } from "../lib/local-cli-api.js";

function setupDom() {
  const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
  window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "127.0.0.1", port: "48231" } });
  const copied: string[] = [];
  const nav = {
    userAgent: window.navigator.userAgent,
    clipboard: { writeText: async (text: string) => { copied.push(text); } },
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    React,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Event: window.Event,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: nav });
  return { window, copied, host: window.document.getElementById("root")! };
}

function Harness() {
  const cli = useLocalCliStatus(true);
  return (
    <div>
      <LocalCliHeaderBar
        snapshot={cli.snapshot}
        busy={cli.loading || cli.refreshing}
        onSelectCli={id => void cli.select({ cli: id })}
        onSelectMode={mode => void cli.select({ executionMode: mode })}
        onRefresh={() => void cli.refresh(true)}
      />
      <LocalCliLoginCard
        activeClient={cli.activeClient}
        allNotInstalled={cli.allNotInstalled}
        refreshing={cli.loading}
        onOpenLogin={id => cli.openLogin(id)}
        onRefresh={() => void cli.refresh(true)}
      />
    </div>
  );
}

test("CLI 未登录时显示提醒卡，支持复制登录命令、打开终端登录及窗口切回节流自动复检", async context => {
  const { window, copied, host } = setupDom();
  resetLocalCliStoreForTests();
  let statusCalls = 0;
  let refreshCalls = 0;
  const openedLogins: string[] = [];
  let currentStatus: "needs_login" | "ready" = "needs_login";
  const makeResp = (): LocalCliStatusSnapshot => ({
    ok: true,
    activeCli: "codex",
    executionMode: "auto",
    clients: [
      { id: "codex", label: "Codex CLI", status: currentStatus, version: "0.99.0", loginCommand: "codex login", skillsDir: "~/.codex/skills", detail: "" },
      { id: "agy", label: "Antigravity CLI", status: "not_installed", version: null, loginCommand: "agy auth login", skillsDir: "~/.gemini/config/skills", detail: "" },
      { id: "grok", label: "Grok CLI", status: "not_installed", version: null, loginCommand: "grok auth login", skillsDir: "~/.grok/skills", detail: "" },
    ],
  });
  context.mock.method(localCliApi, "status", async (refresh?: boolean) => {
    statusCalls += 1;
    if (refresh) refreshCalls += 1;
    return makeResp();
  });
  context.mock.method(localCliApi, "openLogin", async (cli: string) => {
    openedLogins.push(cli);
    return { ok: true, cli: cli as any, command: "codex login" };
  });

  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    assert.equal(statusCalls, 1);
    const card = host.querySelector(".local-cli-alert");
    assert.ok(card, "待登录状态必须展示未登录提醒卡");
    assert.match(card.textContent ?? "", /Codex CLI/);
    assert.match(card.textContent ?? "", /codex login/);

    const copyBtn = [...card.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("复制登录命令"));
    assert.ok(copyBtn);
    await act(async () => copyBtn.click());
    assert.deepEqual(copied, ["codex login"]);

    const openBtn = [...card.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("打开终端登录"));
    assert.ok(openBtn);
    await act(async () => openBtn.click());
    assert.deepEqual(openedLogins, ["codex"]);

    // 切回窗口自动触发 ?refresh=1 复检，变为 ready 后卡片自动消失
    currentStatus = "ready";
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
    });
    assert.equal(refreshCalls, 1);
    assert.equal(host.querySelector(".local-cli-alert"), null, "登录完成后切回窗口应自动解锁隐藏提醒卡");
  } finally {
    await act(async () => root.unmount());
    resetLocalCliStoreForTests();
  }
});

test("三端 CLI 均未安装且 activeCli 为 null 时不伪标当前引擎，展示官方 CLI 安装说明", async context => {
  const { host } = setupDom();
  resetLocalCliStoreForTests();
  context.mock.method(localCliApi, "status", async () => ({
    ok: true,
    activeCli: null,
    executionMode: "auto",
    clients: [
      { id: "codex", label: "Codex CLI", status: "not_installed", version: null, loginCommand: "codex login", skillsDir: "~/.codex/skills", detail: "" },
      { id: "agy", label: "Antigravity CLI", status: "not_installed", version: null, loginCommand: "agy auth login", skillsDir: "~/.gemini/config/skills", detail: "" },
      { id: "grok", label: "Grok CLI", status: "not_installed", version: null, loginCommand: "grok auth login", skillsDir: "~/.grok/skills", detail: "" },
    ],
  }));
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    const card = host.querySelector(".local-cli-alert");
    assert.ok(card);
    assert.match(card.textContent ?? "", /未检测到本机官方 AI 命令行工具/);
    assert.match(card.textContent ?? "", /其余 4 个业务模块仍可正常使用/);
    assert.equal(host.querySelectorAll('.local-cli-pill.is-active').length, 0, "activeCli 为 null 时不应高亮任何 CLI 为当前引擎");
  } finally {
    await act(async () => root.unmount());
    resetLocalCliStoreForTests();
  }
});
