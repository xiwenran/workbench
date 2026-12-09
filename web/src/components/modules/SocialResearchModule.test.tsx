import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { parseHTML } from "linkedom";
import type { ResearchJob } from "@core/social-research/workspace.js";
import type { BootstrapState } from "../../shared/contracts.js";
import { socialResearchApi } from "../../lib/social-research-api.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { codexAccountApi } from "../../lib/codex-account-api.js";
import { SocialResearchModule } from "./SocialResearchModule.js";

test("动态监控按账号读取作品，采集历史、助理成果和内容雷达会话继续可用", async context => {
  const project = { id: "p", path: "/project", name: "测试项目", status: "available" } as BootstrapState["projects"][number];
  context.mock.method(socialResearchApi, "accounts", async () => [{ id: "a1", projectId: "p", name: "木子老师", platform: "xhs" as const, url: "https://www.xiaohongshu.com/user/profile/a1", createdAt: "2026-10-01T00:00:00.000Z" }]);
  const oldMedia: ResearchJob = {
    id: "old-media", projectId: "p", source: "downloads", target: "", createdAt: "2026-10-30T00:00:00.000Z",
    status: "partial", title: "历史素材", message: "部分资料已保存", items: [], warnings: [],
    downloads: [{ index: 0, url: "", title: "已采集作品", status: "partial", expectedFiles: 2,
      files: [{ name: "old.webp", bytes: 30, mime: "image/webp" }] }],
  };
  context.mock.method(socialResearchApi, "list", async () => [{
    id: "legacy", projectId: "p", source: "xhs" as const, target: "", createdAt: "2026-10-29T00:00:00.000Z",
    status: "failed" as const, title: "旧账号失败记录", message: "旧账号失败详情", warnings: [], itemCount: 0,
  }, { ...oldMedia, itemCount: 0 }]);
  context.mock.method(socialResearchApi, "get", async () => oldMedia);
  const start = context.mock.method(socialResearchApi, "start", async () => ({ ...oldMedia, id: "text", source: "link" as const, downloads: undefined }));
  let nextRefreshFails = false;
  const works = context.mock.method(socialResearchApi, "authorWorks", async (_project: string, accountId: string, refresh = false) => {
    if (refresh && nextRefreshFails) throw new Error("易撰查询超时");
    return {
      accountId, sampleId: "sample", fetchedAt: "2026-11-16T03:00:00.000Z", partial: false,
      source: refresh ? "library" as const : "monitor" as const,
      monitorNote: refresh ? "易撰账号监控尚未返回该账号近 14 天的动态。" : undefined,
      days: Array.from({ length: 14 }, (_, i) => "2026-11-" + String(i + 3).padStart(2, "0")),
      items: [
        { id: "own", title: "实际所选账号作品", url: "https://www.xiaohongshu.com/", publishedOn: "2026-11-15", views: refresh ? 0 : 985, likes: 9, saves: 2, comments: 0 },
        { id: "unknown", title: "浏览量待核实的作品", url: "https://www.xiaohongshu.com/", publishedOn: "2026-11-14", views: 0, likes: 50, saves: 8, comments: 4 },
      ],
    };
  });
  const board = { items: [], updatedAt: null, problem: null };
  const topics = { boards: { douyin: board, xiaohongshu: board, bilibili: board, weibo: board }, refreshing: false };
  context.mock.method(socialResearchApi, "topics", async () => topics);
  const refresh = context.mock.method(socialResearchApi, "refreshTopics", async () => ({
    ...topics, boards: { ...topics.boards, xiaohongshu: { ...board, updatedAt: "2026-11-09T12:00:00Z",
      items: [{ title: "隔离热榜样本", rank: 1, hot: "5 万", url: "https://www.xiaohongshu.com/" }] } },
  }));
  let commentCalls = 0;
  context.mock.method(socialResearchApi, "topicComments", async () => {
    if (++commentCalls > 1) throw new Error("暂时无法连接易撰");
    return { items: [{ text: "隔离评论样本", author: "甲", likeCount: null, replyCount: null }], nextCursor: "next", continuationUnknown: false };
  });
  let failAvailability: ((error: Error) => void) | undefined;
  let availabilitySignal: AbortSignal | undefined;
  context.mock.method(socialResearchApi, "assistantAvailable", async (id: string, signal?: AbortSignal) => {
    if (id === "unavailable") return { available: false };
    if (id === "not-implemented") throw new Error("请求的功能不可用");
    if (id === "failed") throw new Error("工作台会话验证失败");
    if (id === "cancelling") {
      availabilitySignal = signal;
      return new Promise<{ available: boolean }>((_resolve, reject) => { failAvailability = reject; });
    }
    return { available: true };
  });
  let finish: ((value: Awaited<ReturnType<typeof socialResearchApi.assistantResult>>) => void) | undefined;
  const preview = context.mock.method(socialResearchApi, "assistantResult", async () =>
    new Promise<Awaited<ReturnType<typeof socialResearchApi.assistantResult>>>(resolve => { finish = resolve; }));
  context.mock.method(socialResearchApi, "environment", async () => ({ available: false, platform: "xhs" as const, state: "unavailable", busy: false }));
  context.mock.method(codexAccountApi, "subscribe", () => () => {});
  context.mock.method(conversationApi, "preferences", async () => ({ pinnedThreads: [], collapsedCwds: [] }));
  context.mock.method(conversationApi, "savePreferences", async (value: Parameters<typeof conversationApi.savePreferences>[0]) => value);
  context.mock.method(conversationApi, "clientState", async () => ({}));
  context.mock.method(conversationApi, "saveClientState", async () => ({}));
  context.mock.method(conversationApi, "list", async () => ({ threads: [], nextCursor: null }));
  context.mock.method(conversationApi, "skills", async (cwd: string) => ({ cwd, skills: [], errors: [] }));
  context.mock.method(conversationApi, "events", () => () => {});
  const { window } = parseHTML("<html><body></body></html>"); window.document.oninput = null;
  Object.defineProperty(window, "location", { configurable: true, value: { protocol: "http:", hostname: "localhost", port: "5274" } });
  Object.assign(globalThis, { React, window, document: window.document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SocialResearchModule active projects={[project]} projectId="p"
      bootstrap={{ projects: [project], settings: { projectRoot: "/project" } } as BootstrapState}
      workspaceDirectories={[]} skillConfigurationRevision={0} onSelectProject={() => {}} />));
    assert.equal(host.querySelectorAll(".research-conversation .conversation__composer").length, 1);
    assert.equal(host.querySelector(".research-conversation .conversation__research-approval"), null);
    assert.doesNotMatch(host.querySelector(".research-conversation")?.textContent ?? "", /允许本轮登记账号|本轮允许登记/);
    await act(async () => host.querySelector<HTMLButtonElement>('.research-history > button')!.click());
    assert.equal(host.querySelectorAll(".research-conversation textarea").length, 1);
    assert.match((host.querySelector(".research-conversation textarea") as HTMLTextAreaElement).placeholder, /作品分享链接/);
    assert.deepEqual(works.mock.calls[0]?.arguments.slice(0, 2), ["p", "a1"]);
    assert.equal(works.mock.calls[0]?.arguments[2], false);
    assert.ok(host.querySelector(".research-main--monitor"));
    assert.match(host.querySelector('[aria-label="近 7 天概况"]')?.textContent ?? "", /作品累计浏览量9851／2 篇可统计/);
    assert.match(host.textContent ?? "", /易撰账号监控 · 上次查询/);
    assert.match(host.querySelector('[aria-label="近期高表现作品"]')?.textContent ?? "", /实际所选账号作品985/);
    assert.doesNotMatch(host.querySelector('[aria-label="近期高表现作品"]')?.textContent ?? "", /浏览量待核实的作品/);
    assert.match(host.textContent ?? "", /近 7 天与前 7 天/);
    assert.match(host.textContent ?? "", /实际所选账号作品/);
    assert.doesNotMatch(host.textContent ?? "", /旧账号失败/);
    const refreshWorks = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "刷新作品")!;
    await act(async () => refreshWorks.click());
    assert.equal(works.mock.calls[1]?.arguments[2], true);
    assert.match(host.querySelector('[aria-label="近 7 天概况"]')?.textContent ?? "", /作品累计浏览量暂无/);
    assert.match(host.textContent ?? "", /易撰账号监控尚未返回.*易撰作品库 · 上次查询/);
    assert.match(host.querySelector('[aria-label="近期高表现作品"]')?.textContent ?? "", /累计互动.*浏览量待核实的作品62/);
    nextRefreshFails = true;
    await act(async () => refreshWorks.click());
    assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /易撰查询超时.*已保留上次保存的数据/);
    assert.match(host.querySelector('[aria-label="近期高表现作品"]')?.textContent ?? "", /浏览量待核实的作品62/);

    await act(async () => (host.querySelectorAll(".research-nav__items button")[1] as HTMLButtonElement).click());
    assert.equal(host.querySelector(".research-main--monitor"), null);
    assert.match(host.textContent ?? "", /旧账号失败记录/);
    assert.doesNotMatch(host.textContent ?? "", /旧账号失败详情|实际所选账号作品/);
    assert.doesNotMatch(host.textContent ?? "", /采集与下载|开始批量下载|重试未完成项/);
    assert.equal(host.querySelector(".research-result [download]"), null);
    assert.match(host.textContent ?? "", /在对话中分析/);
    assert.match(host.querySelector('[aria-label="历史素材记录"]')?.textContent ?? "", /已保存 1／2 个文件/);
    const collectionInput = host.querySelector<HTMLTextAreaElement>(".research-collection-history textarea")!;
    const collectionPropsKey = Object.keys(collectionInput).find(key => key.startsWith("__reactProps$"))!;
    const collectionProps = (collectionInput as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[collectionPropsKey]!;
    await act(async () => collectionProps.onChange({ target: { value: "https://example.com/article" } }));
    await act(async () => collectionInput.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(start.mock.calls[0]!.arguments, ["p", { source: "link", input: "https://example.com/article" }]);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="助理成果编号"]')!;
    const key = "research-" + "3".repeat(32);
    const propsKey = Object.keys(input).find(key => key.startsWith("__reactProps$"))!;
    const inputProps = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[propsKey]!;
    await act(async () => inputProps.onChange({ target: { value: key } }));
    await act(async () => input.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(preview.mock.calls[0]!.arguments.slice(0, 3), ["p", "research", key]);
    await act(async () => finish!({ id: key, status: "completed", version: 1, markdown: "<script>合成成果</script>" }));
    assert.equal(host.querySelector("details pre")?.textContent, "<script>合成成果</script>");
    assert.equal(host.querySelector("details script"), null);
    await act(async () => input.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true })));
    assert.equal(preview.mock.calls.length, 2);
    await act(async () => root.render(<SocialResearchModule active projects={[project]} projectId="other"
      bootstrap={{ projects: [project], settings: { projectRoot: "/project" } } as BootstrapState}
      workspaceDirectories={[]} skillConfigurationRevision={0} onSelectProject={() => {}} />));
    await act(async () => finish!({ id: key, status: "completed", version: 1, markdown: "旧项目成果" }));
    assert.doesNotMatch(host.textContent ?? "", /旧项目成果/);
    assert.equal(host.querySelector<HTMLInputElement>('input[aria-label="助理成果编号"]')?.value, "");
    const switchProject = (id: string) => act(async () => root.render(<SocialResearchModule active projects={[project]} projectId={id}
      bootstrap={{ projects: [project], settings: { projectRoot: "/project" } } as BootstrapState}
      workspaceDirectories={[]} skillConfigurationRevision={0} onSelectProject={() => {}} />));
    await switchProject("unavailable");
    assert.doesNotMatch(host.textContent ?? "", /查看助理成果|无法检查助理成果/);
    await switchProject("not-implemented");
    assert.doesNotMatch(host.textContent ?? "", /查看助理成果|无法检查助理成果|请求的功能不可用/);
    await switchProject("failed");
    assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /无法检查助理成果是否可用：工作台会话验证失败/);
    assert.doesNotMatch(host.textContent ?? "", /查看助理成果/);
    await switchProject("cancelling");
    await switchProject("unavailable");
    assert.equal(availabilitySignal?.aborted, true);
    await act(async () => failAvailability!(new Error("取消请求")));
    assert.doesNotMatch(host.textContent ?? "", /取消请求|无法检查助理成果/);
    const topicsTab = [...host.querySelectorAll<HTMLButtonElement>(".research-nav__items button")].find(button => button.textContent === "热点与选题")!;
    await act(async () => topicsTab.click());
    assert.match(host.textContent ?? "", /抖音热榜/);
    assert.match(host.textContent ?? "", /看抖音作品评论/);
    const selector = host.querySelector<HTMLButtonElement>('button[aria-label="热点平台"]')!;
    Object.defineProperty(selector, "getBoundingClientRect", { value: () => ({ left: 0, top: 0, bottom: 0 }) });
    Object.defineProperties(window, { innerWidth: { value: 1280 }, innerHeight: { value: 800 } });
    await act(async () => selector.click());
    const choices = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="选择热点平台"] button[aria-selected]')];
    assert.deepEqual(choices.map(choice => choice.textContent?.replace(/✓$/, "")), ["抖音", "小红书", "B 站", "微博"]);
    await act(async () => choices[1]!.click());
    assert.match(host.textContent ?? "", /看小红书作品评论/);
    assert.equal(refresh.mock.calls.length, 0);
    const updateButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "立即更新")!;
    await act(async () => updateButton.click());
    assert.equal(refresh.mock.calls.length, 1);
    assert.match(host.textContent ?? "", /隔离热榜样本/);
    const commentInput = host.querySelector<HTMLInputElement>('[aria-label="小红书作品链接或编号"]')!;
    const commentPropsKey = Object.keys(commentInput).find(key => key.startsWith("__reactProps$"))!;
    const commentProps = (commentInput as unknown as Record<string, typeof inputProps>)[commentPropsKey]!;
    const enterWork = (id: string) => act(async () => commentProps.onChange({ target: { value: id } }));
    const submit = async () => await act(async () => {
      commentInput.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await enterWork("0123456789abcdef01234567");
    await submit();
    assert.match(host.textContent ?? "", /隔离评论样本/);
    await enterWork("abcdef0123456789abcdef01");
    await submit();
    assert.match(host.textContent ?? "", /暂时无法连接易撰/);
    assert.match(host.textContent ?? "", /隔离评论样本/);
    assert.match(host.textContent ?? "", /来自 0123456789abcdef01234567/);
  } finally { await act(async () => root.unmount()); }
});
