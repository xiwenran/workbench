import type { Dispatch, SetStateAction } from "react";
import { useEffect, useState } from "react";
import type { AppSettings } from "@core/types.js";
import { SIDEBAR_MODULES, VISIBLE_SIDEBAR_MODULES, type SidebarModule } from "@core/sidebar-navigation.js";
import type { BootstrapState } from "../../shared/contracts.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { APP_VERSION } from "../../lib/app-version.js";
import { fetchUpdateStatus } from "../../lib/updates-api.js";
import { RongjingSettings } from "../RongjingSettings.js";
import { ZhifaSettings } from "../ZhifaSettings.js";
import { SettingsNavIcon, type SettingsNavIconKind } from "../SettingsNavIcon.js";
import { SettingsCard, SettingsSwitch } from "../SettingsKit.js";
import { ZhifaBackupPanel } from "../ZhifaBackupPanel.js";

export type SettingsNavSection =
  | "general"
  | "publishing"
  | "rongjing"
  | "about"
  | "publish-feishu"
  | "zhifa";

const PUBLISH_SERVER_NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "publishing", name: "发布账号", desc: "连接凭据与账号授权映射" },
  { id: "publish-feishu", name: "飞书发布表格", desc: "飞书应用与排期数据表" },
  { id: "zhifa", name: "排期与主机", desc: "发布主机开关与扫描间隔" },
];

/** 精简收口后的 4 大纯业务设置分区 */
const NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "general", name: "常规与导航", desc: "侧栏显示、工作台名称与数据目录" },
  { id: "publishing", name: "发布配置", desc: "发布账号、渠道连接与飞书表格" },
  { id: "rongjing", name: "制作与排期", desc: "制作缓存、备份与排期设置" },
  { id: "about", name: "关于与更新", desc: "版本更新与运行环境状态" },
];

function iconKindForSection(id: SettingsNavSection): SettingsNavIconKind {
  if (id === "general") return "sidebar";
  if (id === "publishing" || id === "publish-feishu" || id === "zhifa") return "zhifa";
  return id;
}

export function SettingsModule(props: {
  modal?: boolean;
  onClose?: () => void;
  initialSection?: SettingsNavSection;
  initialIntegration?: "rongjing" | "zhifa" | "publishing";
  preparationRequest?: string;
  bootstrap: BootstrapState | null;
  sidebarNavigation?: {
    hiddenModules: ReadonlySet<SidebarModule>;
    saving: boolean;
    error: string;
    onChange: (module: SidebarModule, visible: boolean) => void;
  };
  settingsDraft: AppSettings;
  onSettingsChange: Dispatch<SetStateAction<AppSettings>>;
  onPickProjectDirectory: () => Promise<void>;
  onSaveSettings: () => void;
}) {
  const sidebar = props.sidebarNavigation;
  const integrationProjectId = props.bootstrap?.businessWorkspaces?.publishing.id || "";
  const publishServerMode = props.bootstrap?.publishServerMode === true;

  function resolveInitialNav(): SettingsNavSection {
    if (publishServerMode) {
      return props.initialIntegration === "zhifa" ? "zhifa" : "publishing";
    }
    if (props.preparationRequest) return "about";
    if (props.initialSection) return props.initialSection;
    if (props.initialIntegration === "rongjing" || props.initialIntegration === "zhifa") return "rongjing";
    if (props.initialIntegration === "publishing") return "publishing";
    return "general";
  }

  const [navSection, setNavSection] = useState<SettingsNavSection>(resolveInitialNav);
  const [publishingTab, setPublishingTab] = useState<"accounts" | "connection" | "feishu">("accounts");
  const [rongjingCacheRevision, setRongjingCacheRevision] = useState(0);
  const [liveVersion, setLiveVersion] = useState(APP_VERSION);

  useEffect(() => {
    let active = true;
    fetchUpdateStatus()
      .then(status => {
        if (!active || !status?.hostVersion) return;
        const text = status.activeOverlay
          ? `v${status.hostVersion} · 增量 ${status.activeOverlay.commit}`
          : status.bundledCommit
            ? `v${status.hostVersion} (${status.bundledCommit})`
            : `v${status.hostVersion}`;
        setLiveVersion(text);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (props.preparationRequest) setNavSection("about");
  }, [props.preparationRequest]);

  useEffect(() => {
    if (props.initialSection) setNavSection(props.initialSection);
  }, [props.initialSection]);

  const visibleNavItems = publishServerMode ? PUBLISH_SERVER_NAV_ITEMS : NAV_ITEMS;
  const shownSection = visibleNavItems.some(item => item.id === navSection) ? navSection : visibleNavItems[0]!.id;
  const activeItem = visibleNavItems.find(item => item.id === shownSection) ?? visibleNavItems[0]!;

  function renderSection(section: SettingsNavSection) {
    if (section === "general") {
      return (
        <div className="settings-page-stack">
          {sidebar && (
            <SettingsCard title="侧栏导航显示">
              <p className="sc__hint">「设置」常驻显示。隐藏其他业务模块入口不影响命令行调用。</p>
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
          <SettingsEditor
            mode="general"
            bootstrap={props.bootstrap}
            settingsDraft={props.settingsDraft}
            onSettingsChange={props.onSettingsChange}
            onPickProjectDirectory={props.onPickProjectDirectory}
          />
        </div>
      );
    }
    if (section === "publishing") {
      const tabs = publishServerMode
        ? ([["accounts", "发布账号"], ["connection", "渠道连接"]] as const)
        : ([["accounts", "发布账号"], ["connection", "渠道连接"], ["feishu", "飞书表格"]] as const);
      const activeTab = tabs.some(([value]) => value === publishingTab) ? publishingTab : "accounts";
      return (
        <div className="settings-page-stack">
          <div className="studio-settings-tabs" role="tablist" aria-label="发布配置">
            {tabs.map(([value, label]) => (
              <button
                type="button"
                role="tab"
                key={value}
                aria-selected={activeTab === value}
                className={activeTab === value ? "is-active" : ""}
                onClick={() => setPublishingTab(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div hidden={activeTab !== "accounts"}>
            <ZhifaSettings projectId={integrationProjectId || null} part="accounts" />
          </div>
          <div hidden={activeTab !== "connection"}>
            <ZhifaSettings projectId={integrationProjectId || null} part="yixiaoer" />
          </div>
          {!publishServerMode && (
            <div hidden={activeTab !== "feishu"}>
              <ZhifaSettings projectId={integrationProjectId || null} part="feishu" />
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
    if (section === "rongjing") {
      return (
        <div className="settings-page-stack">
          <ZhifaSettings projectId={integrationProjectId || null} part="schedule" />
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
    return (
      <SettingsEditor
        mode="about"
        bootstrap={props.bootstrap}
        settingsDraft={props.settingsDraft}
        onSettingsChange={props.onSettingsChange}
        onPickProjectDirectory={props.onPickProjectDirectory}
      />
    );
  }

  const isModal = props.modal === true && !publishServerMode;
  const showFooter = !isModal || shownSection === "general";

  return (
    <div className={`studio-settings-shell${isModal ? " studio-settings-shell--modal" : ""}`}>
      <nav className="studio-settings-nav" aria-label="设置分区">
        {isModal && <div className="studio-settings-nav__title">设置</div>}
        <div className="studio-settings-nav__list">
          {visibleNavItems.map(item => {
            const active = shownSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`studio-settings-nav__item${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                title={item.desc}
                onClick={() => setNavSection(item.id)}
              >
                <SettingsNavIcon kind={iconKindForSection(item.id)} />
                <span className="studio-settings-nav__text">
                  <span className="studio-settings-nav__name">{item.name}</span>
                </span>
              </button>
            );
          })}
        </div>
        {isModal && (
          <div className="studio-settings-nav__footer">
            <span className="studio-settings-version" title="应用版本与构建提交">
              {liveVersion}
            </span>
          </div>
        )}
      </nav>

      <main className="studio-settings-main">
        <div className="studio-settings-main__header">
          <h3>{activeItem.name}</h3>
          {isModal && props.onClose && (
            <button
              type="button"
              className="studio-settings-close"
              aria-label="关闭设置"
              title="关闭（Esc）"
              onClick={props.onClose}
            >
              ×
            </button>
          )}
        </div>

        <div className="studio-settings-main__body">
          <div className="settings-section-part">{renderSection(shownSection)}</div>
        </div>

        {showFooter && (
          <div className="studio-settings-footer">
            {!isModal ? (
              <span className="studio-settings-version" title="应用版本与构建提交">
                {liveVersion}
              </span>
            ) : <span />}
            {shownSection === "general" && !publishServerMode && (
              <button
                type="button"
                className="studio-settings-save primary-button"
                onClick={props.onSaveSettings}
              >
                保存更改
              </button>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
