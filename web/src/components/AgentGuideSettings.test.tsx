import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import { AgentGuideSettings, type AgentGuideSnapshot } from "./AgentGuideSettings.js";

const SAMPLE_SNAPSHOT: AgentGuideSnapshot = {
  platform: "macos",
  platformNote: "当前为 macOS 环境，全部 6 项小红书业务技能均已内置随包。",
  readyCount: 5,
  totalCount: 6,
  paths: {
    appBundle: "/Applications/工作台.app",
    executable: "/Applications/工作台.app/Contents/MacOS/workbench-desktop",
    resources: "/Applications/工作台.app/Contents/Resources",
    appData: "~/.config/content-workbench",
    bundledNode: "/Applications/工作台.app/Contents/Resources/wechat-runtime/bin/node",
    radarDataDir: "~/Documents/内容工作台/业务资料/选题监控",
  },
  mcpConfigJson: '{\n  "mcpServers": {\n    "workbench_baidu_netdisk": {}\n  }\n}',
  doctor: [
    { id: "workbench-socket", label: "工作台受控本机通道", ok: true, detail: "ok" },
    { id: "yizhuan-cli", label: "易撰 CLI（选题采集）", ok: false, detail: "missing" },
  ],
  skills: [
    {
      id: "xiaohongshu-product-upload",
      name: "千帆商品上传",
      category: "商品与店铺",
      summary: "创建草稿与批量上传规格。",
      platformSupport: "macOS / Windows",
      ready: true,
      readyLabel: "已就绪",
      missingHints: [],
      skillDir: "/Applications/工作台.app/Contents/Resources/product-workspace/skills/xiaohongshu-product-upload",
      skillFile: "/Applications/工作台.app/Contents/Resources/product-workspace/skills/xiaohongshu-product-upload/SKILL.md",
      verifyCommand: "python3 upload.py doctor",
      agentPrompt: "接入千帆商品上传提示词",
      markdown: "# 千帆商品上传\n通用流程",
    },
    {
      id: "topic-radar",
      name: "选题监控数据同步与检索",
      category: "运营数据",
      summary: "多赛道采集与本地检索。",
      platformSupport: "macOS / Linux",
      ready: false,
      readyLabel: "待补齐前置条件",
      missingHints: ["未检测到 yizhuan"],
      skillDir: "/Applications/工作台.app/Contents/Resources/agent-skills/topic-radar",
      skillFile: "/Applications/工作台.app/Contents/Resources/agent-skills/topic-radar/SKILL.md",
      verifyCommand: "python3 yizhuan_radar_sync.py doctor",
      agentPrompt: "接入选题监控提示词",
      markdown: "# 选题监控\n通用流程",
    },
  ],
  masterPrompt: "完整 6 项技能接入提示词",
};

test("AgentGuideSettings 渲染体检、复制接入提示词、导出脱敏分享包与弹窗查看 SKILL.md", async () => {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const copied: string[] = [];
  Object.assign(globalThis, {
    React,
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "node", clipboard: { writeText: async (text: string) => { copied.push(text); } } },
  });

  const { createRoot } = await import("react-dom/client");
  let exported = 0;
  const revealed: unknown[] = [];
  const client = {
    snapshot: async () => SAMPLE_SNAPSHOT,
    exportBundle: async () => {
      exported += 1;
      return {
        ok: true,
        fileName: "工作台-Agent技能分享包-20261217-034500.zip",
        path: "/tmp/工作台-Agent技能分享包-20261217-034500.zip",
        skillCount: 6,
        fileCount: 18,
        sizeBytes: 42_000,
        sanitized: true,
      };
    },
    reveal: async (input: { kind: "skill" | "bundle"; skillId?: string; bundleName?: string }) => {
      revealed.push(input);
      return { ok: true, path: "/tmp/opened" };
    },
  };

  const host = window.document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(AgentGuideSettings, { client }));
  });

  assert.match(host.textContent ?? "", /5\/6 项已就绪/);
  assert.match(host.textContent ?? "", /千帆商品上传/);
  assert.match(host.textContent ?? "", /选题监控数据同步与检索/);

  const buttons = [...host.querySelectorAll("button")];
  const copyMaster = buttons.find(b => b.textContent?.includes("复制完整接入提示词"))!;
  await act(async () => { copyMaster.click(); });
  assert.equal(copied[0], "完整 6 项技能接入提示词");

  const exportBtn = buttons.find(b => b.textContent?.includes("导出脱敏分享包"))!;
  await act(async () => { exportBtn.click(); });
  assert.equal(exported, 1);
  assert.match(host.textContent ?? "", /工作台-Agent技能分享包-20261217-034500\.zip/);

  const viewBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "查看说明")!;
  await act(async () => { viewBtn.click(); });
  assert.match(window.document.body.textContent ?? "", /10 秒只读验通命令/);
  assert.match(window.document.body.textContent ?? "", /# 千帆商品上传/);

  const openDirBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "打开目录")!;
  await act(async () => { openDirBtn.click(); });
  assert.deepEqual(revealed[0], { kind: "skill", skillId: "xiaohongshu-product-upload" });

  await act(async () => { root.unmount(); });
});
