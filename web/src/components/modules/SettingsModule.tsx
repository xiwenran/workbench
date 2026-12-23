import type { Dispatch, SetStateAction } from "react";
import { useEffect, useState } from "react";
import type { AppSettings } from "@core/types.js";
import { SIDEBAR_MODULES, VISIBLE_SIDEBAR_MODULES, type SidebarModule } from "@core/sidebar-navigation.js";
import type { BootstrapState, WorkspaceDirectory } from "../../shared/contracts.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { ProjectSelector } from "../ProjectSelector.js";
import { LocalCliSettingsPanel } from "../LocalCliSettingsPanel.js";
import { APP_VERSION } from "../../lib/app-version.js";
import { ConversationDataSettings } from "../ConversationDataSettings.js";
import { LarkConnectionPanel } from "../LarkConnectionPanel.js";
import { RongjingSettings } from "../RongjingSettings.js";
import { ZhifaSettings } from "../ZhifaSettings.js";
import { XiaohongshuProductSettings } from "../XiaohongshuProductSettings.js";
import { conversationApi } from "../../lib/conversation-api.js";
import { SettingsNavIcon } from "../SettingsNavIcon.js";
import { AgentGuideSettings } from "../AgentGuideSettings.js";
import { SettingsCard, SettingsSwitch } from "../SettingsKit.js";
import { ZhifaBackupPanel } from "../ZhifaBackupPanel.js";
import { useLocalCliStatus } from "../../lib/local-cli-api.js";

export type SettingsNavSection =
  | "ai"
  | "project"
  | "publishing"
  | "connections"
  | "rongjing"
  | "agent"
  | "about"
  | "publish-feishu"
  | "zhifa";

const PUBLISH_SERVER_NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "publishing", name: "发布账号", desc: "连接凭据与账号授权映射" },
  { id: "publish-feishu", name: "飞书发布表格", desc: "飞书应用与排期数据表" },
  { id: "zhifa", name: "排期与主机", desc: "发布主机开关与扫描间隔" },
];

/** 精简收口后的 7 大设置分区 */
const NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "ai", name: "AI 引擎", desc: "本机官方 CLI 与执行模式" },
  { id: "project", name: "项目管理", desc: "项目目录登记与侧栏显示" },
  { id: "publishing", name: "发布与店铺", desc: "发布账号与千帆店铺配置" },
  { id: "connections", name: "外部连接", desc: "飞书、百度网盘与发布渠道" },
  { id: "rongjing", name: "制作与排期", desc: "制作缓存、备份与排期设置" },
  { id: "agent", name: "Agent 接入", desc: "三端 CLI 与 6 项内置业务能力" },
  { id: "about", name: "关于与更新", desc: "工作台名称、目录与版本更新" },
];

export function SettingsModule(props: {
  initialSection?: SettingsNavSection;
  initialIntegration?: "rongjing" | "zhifa" | "publishing" | "products";
  preparationRequest?: string;
  onImportedConversation?: (threadId: string, cwd: string) => void;
  bootstrap: BootstrapState | null;
  sidebarNavigation?: {
    hiddenModules: ReadonlySet<SidebarModule>;
    saving: boolean;
    error: string;
    onChange: (module: SidebarModule, visible: boolean) => void;
  };
  selectedProjectId: string;
  selectedCwd?: string;
  newProjectName: string;
  onSelectProject: (id: string) => void;
  onNewProjectNameChange: (name: string) => void;
  onCreateProject: () => void;
  onRemoveProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onManageProject: (id: string) => void;
  workspaceDirectories: WorkspaceDirectory[];
  onAddWorkspaceDirectory: () => void;
  onRemoveWorkspaceDirectory: (cwd: string) => void;
  onSelectWorkspaceDirectory?: (cwd: string) => void;
  onManageWorkspaceDirectory?: (cwd: string) => void;
  settingsDraft: AppSettings;
  onSettingsChange: Dispatch<SetStateAction<AppSettings>>;
  onPickProjectDirectory: () => Promise<void>;
  onSaveSettings: () => void;
}) {
  const sidebar = props.sidebarNavigation;
  const integrationProjectId = props.bootstrap?.businessWorkspaces?.publishing.id || "";
  const publishServerMode = props.bootstrap?.publishServerMode === true;
  const localCli = useLocalCliStatus(!publishServerMode);

  function resolveInitialNav(): SettingsNavSection {
    if (publishServerMode) {
      return props.initialIntegration === "zhifa" ? "zhifa" : "publishing";
    }
    if (props.preparationRequest) return "about";
    if (props.initialSection) return props.initialSection;
    if (props.initialIntegration === "rongjing" || props.initialIntegration === "zhifa") return "rongjing";
    if (props.initialIntegration === "products" || props.initialIntegration === "publishing") return "publishing";
    return "ai";
  }

  const [navSection, setNavSection] = useState<SettingsNavSection>(resolveInitialNav);
  const [publishingTab, setPublishingTab] = useState(props.initialIntegration === "products" ? "shop" : "accounts");
  const [connectionTab, setConnectionTab] = useState<"feishu" | "baidu" | "channel">("feishu");
  const [feishuTab, setFeishuTab] = useState<"account" | "publishing">("account");
  const [conversationDirectories, setConversationDirectories] = useState<string[]>([]);
  const [hiddenDirectories, setHiddenDirectories] = useState<string[]>([]);
  const [directoryError, setDirectoryError] = useState("");
  const [rongjingCacheRevision, setRongjingCacheRevision] = useState(0);

  useEffect(() => {
    if (props.preparationRequest) setNavSection("about");
  }, [props.preparationRequest]);

  useEffect(() => {
    if (props.initialSection) setNavSection(props.initialSection);
  }, [props.initialSection]);

  useEffect(() => {
    if (publishServerMode || navSection !== "project") return;
    let active = true;
    void Promise.all([
      conversationApi.list(undefined, undefined, false, { archived: false }),
      conversationApi.preferences(),
    ])
      .then(([recent, preferences]) => {
        if (!active) return;
        setConversationDirectories([
          ...new Set(
            [
              ...recent.threads.map(thread => thread.cwd),
              ...preferences.pinnedThreads.map(thread => thread.cwd),
            ].filter((cwd): cwd is string => typeof cwd === "string" && /^(\/|[A-Za-z]:[\\/])/.test(cwd)),
          ),
        ]);
        setHiddenDirectories(preferences.hiddenCwds ?? []);
        setDirectoryError("");
      })
      .catch((error: unknown) => {
        if (active) setDirectoryError(error instanceof Error ? error.message : "会话目录读取失败");
      });
    return () => { active = false; };
  }, [navSection, publishServerMode]);

  const visibleNavItems = publishServerMode ? PUBLISH_SERVER_NAV_ITEMS : NAV_ITEMS;
  const shownSection = visibleNavItems.some(item => item.id === navSection) ? navSection : visibleNavItems[0]!.id;
  const activeItem = visibleNavItems.find(item => item.id === shownSection) ?? visibleNavItems[0]!;
  const cliReady = localCli.activeClient?.status === "ready";

  const currentProjectName = props.selectedCwd
    ? (props.bootstrap?.projects ?? []).find(project => project.path === props.selectedCwd)?.name ??
      (props.workspaceDirectories ?? []).find(directory => directory.cwd === props.selectedCwd)?.name ??
      props.selectedCwd.split(/[\\/]/).filter(Boolean).at(-1) ??
      ""
    : (props.bootstrap?.projects ?? []).find(project => project.id === props.selectedProjectId)?.name ?? "";

  function navItemDesc(id: SettingsNavSection, fallback: string): string {
    if (id === "project") return currentProjectName || "未选择项目";
    if (id === "ai") return cliReady ? `${localCli.activeClient?.label ?? "CLI"} 已就绪` : "检查本机官方 CLI 状态";
    return fallback;
  }

  function renderSection(section: SettingsNavSection) {
    if (section === "ai") {
      return <LocalCliSettingsPanel />;
    }
    if (section === "project") {
      return (
        <div className="settings-page-stack">
          <ProjectSelector
            bootstrap={props.bootstrap}
            selectedProjectId={props.selectedProjectId}
            selectedCwd={props.selectedCwd}
            newProjectName={props.newProjectName}
            onSelectProject={props.onSelectProject}
            onNewProjectNameChange={props.onNewProjectNameChange}
            onCreateProject={props.onCreateProject}
            onRemoveProject={props.onRemoveProject}
            onDeleteProject={props.onDeleteProject}
            onManageProject={props.onManageProject}
            variant="flat"
            hideLabel
            workspaceDirectories={props.workspaceDirectories.filter(
              directory => !hiddenDirectories.includes(directory.cwd),
            )}
            recentDirectories={conversationDirectories.filter(cwd => !hiddenDirectories.includes(cwd))}
            onAddWorkspaceDirectory={props.onAddWorkspaceDirectory}
            onRemoveWorkspaceDirectory={cwd => {
              setHiddenDirectories(current => [...new Set([...current, cwd])]);
              props.onRemoveWorkspaceDirectory(cwd);
            }}
            onSelectWorkspaceDirectory={props.onSelectWorkspaceDirectory}
            onManageWorkspaceDirectory={props.onManageWorkspaceDirectory}
            directoryError={directoryError}
          />
          {sidebar && (
            <SettingsCard title="侧栏导航显示">
              <p className="sc__hint">「AI 对话」与「设置」常驻显示。隐藏其他业务模块入口不影响命令行调用。</p>
              {VISIBLE_SIDEBAR_MODULES.map(module => (
                <SettingsSwitch
                  key={module}
                  label={SIDEBAR_MODULES[module]}
                  checked={!sidebar.hiddenModules.has(module)}
                  disabled={sidebar.saving}
                  onChange={visible => sidebar.onChange(module, visible)}
                />
              ))}
              {sidebar.error && <p className="sc__alert" role="alert">{sidebar.error}</p>}
            </SettingsCard>
          )}
        </div>
      );
    }
    if (section === "publishing") {
      const tabs = publishServerMode
        ? ([["accounts", "发布账号"], ["connection", "渠道连接"]] as const)
        : ([["accounts", "发布账号"], ["connection", "渠道连接"], ["shop", "千帆店铺"], ["feishu", "商品资料"]] as const);
      return (
        <div className="settings-page-stack">
          <div className="studio-settings-tabs" role="tablist" aria-label="发布与店铺设置">
            {tabs.map(([value, label]) => (
              <button
                type="button"
                role="tab"
                key={value}
                aria-selected={publishingTab === value}
                className={publishingTab === value ? "is-active" : ""}
                onClick={() => setPublishingTab(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div hidden={publishingTab !== "accounts"}>
            <ZhifaSettings projectId={integrationProjectId || null} part="accounts" />
          </div>
          <div hidden={publishingTab !== "connection"}>
            <ZhifaSettings projectId={integrationProjectId || null} part="yixiaoer" />
          </div>
          {!publishServerMode && (
            <div hidden={publishingTab !== "shop"}>
              <XiaohongshuProductSettings part="shop" />
            </div>
          )}
          {!publishServerMode && (
            <div hidden={publishingTab !== "feishu"}>
              <XiaohongshuProductSettings part="feishu" />
            </div>
          )}
        </div>
      );
    }
    if (section === "publish-feishu") {
      return <ZhifaSettings projectId={integrationProjectId || null} part="feishu" />;
    }
    if (section === "zhifa") {
      return <ZhifaSettings projectId={integrationProjectId || null} part="schedule" />;
    }
    if (section === "connections") {
      return (
        <div className="settings-page-stack">
          <div className="studio-settings-tabs" role="tablist" aria-label="外部连接设置">
            {([["feishu", "飞书"], ["baidu", "百度网盘"], ["channel", "发布渠道"]] as const).map(([value, label]) => (
              <button
                type="button"
                role="tab"
                key={value}
                aria-selected={connectionTab === value}
                className={connectionTab === value ? "is-active" : ""}
                onClick={() => setConnectionTab(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div hidden={connectionTab !== "feishu"}>
            <div className="settings-page-stack">
              <div className="zf-seg" role="tablist" aria-label="飞书用途">
                {([["account", "账号授权"], ["publishing", "发布表格"]] as const).map(([value, label]) => (
                  <button
                    type="button"
                    role="tab"
                    key={value}
                    aria-selected={feishuTab === value}
                    aria-pressed={feishuTab === value}
                    onClick={() => setFeishuTab(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div hidden={feishuTab !== "account"}><LarkConnectionPanel /></div>
              <div hidden={feishuTab !== "publishing"}>
                <ZhifaSettings projectId={integrationProjectId || null} part="feishu" />
              </div>
            </div>
          </div>
          <div hidden={connectionTab !== "baidu"}>
            <XiaohongshuProductSettings part="baidu" />
          </div>
          <div hidden={connectionTab !== "channel"}>
            <ZhifaSettings projectId={integrationProjectId || null} part="yixiaoer" />
          </div>
        </div>
      );
    }
    if (section === "rongjing") {
      return (
        <div className="settings-page-stack">
          <ZhifaSettings projectId={integrationProjectId || null} part="schedule" />
          <ConversationDataSettings
            bootstrap={props.bootstrap}
            directories={props.workspaceDirectories}
            onImported={(threadId, cwd) => props.onImportedConversation?.(threadId, cwd)}
          />
          <SettingsCard title="导出备份">
            <RongjingSettings slot="export" />
            <ZhifaBackupPanel slot="export" projectId={integrationProjectId || null} onRestored={async () => {}} />
            <ZhifaSettings projectId={integrationProjectId || null} part="draftExport" />
          </SettingsCard>
          <SettingsCard title="清理缓存">
            <RongjingSettings key={rongjingCacheRevision} slot="cleanup" />
          </SettingsCard>
          <SettingsCard title="导入备份">
            <RongjingSettings slot="import" onRestored={() => setRongjingCacheRevision(r => r + 1)} />
            <ZhifaBackupPanel slot="import" projectId={integrationProjectId || null} onRestored={async () => {}} />
            <ZhifaSettings projectId={integrationProjectId || null} part="draftImport" />
          </SettingsCard>
        </div>
      );
    }
    if (section === "agent") {
      return <AgentGuideSettings />;
    }
    return (
      <SettingsEditor
        bootstrap={props.bootstrap}
        settingsDraft={props.settingsDraft}
        onSettingsChange={props.onSettingsChange}
        onPickProjectDirectory={props.onPickProjectDirectory}
      />
    );
  }

  return (
    <div className="studio-settings-shell">
      <nav className="studio-settings-nav" aria-label="设置分区">
        {visibleNavItems.map(item => {
          const active = shownSection === item.id;
          const desc = navItemDesc(item.id, item.desc);
          const iconKind =
            item.id === "publishing" || item.id === "publish-feishu"
              ? "zhifa"
              : item.id === "agent"
                ? "skills"
                : item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`studio-settings-nav__item${active ? " is-active" : ""}`}
              aria-current={active ? "page" : undefined}
              title={desc}
              onClick={() => setNavSection(item.id)}
            >
              <SettingsNavIcon kind={iconKind} />
              <span className="studio-settings-nav__text">
                <span className="studio-settings-nav__name">{item.name}</span>
              </span>
              {item.id === "ai" && (
                <span className={`studio-settings-nav__dot${cliReady ? " is-on" : ""}`} />
              )}
            </button>
          );
        })}
      </nav>

      <main className="studio-settings-main">
        <div className="studio-settings-main__header">
          <h3>{activeItem.name}</h3>
        </div>

        <div className="studio-settings-main__body">
          <div className="settings-section-part">{renderSection(shownSection)}</div>
        </div>

        <div className="studio-settings-footer">
          <span className="studio-settings-version" title="应用版本与构建提交">
            {APP_VERSION}
          </span>
          {shownSection === "about" && (
            <button
              type="button"
              className="studio-settings-save primary-button"
              onClick={props.onSaveSettings}
            >
              保存更改
            </button>
          )}
        </div>
      </main>
    </div>
  );
}
