import type { Dispatch, SetStateAction } from "react";
import { useEffect, useState } from "react";
import type { AppSettings } from "@core/types.js";
import { SIDEBAR_MODULES, VISIBLE_SIDEBAR_MODULES, type SidebarModule } from "@core/sidebar-navigation.js";
import type { BootstrapState } from "../../shared/contracts.js";
import { SettingsEditor } from "../SettingsEditor.js";
import { APP_VERSION } from "../../lib/app-version.js";
import { LarkConnectionPanel } from "../LarkConnectionPanel.js";
import { RongjingSettings } from "../RongjingSettings.js";
import { ZhifaSettings } from "../ZhifaSettings.js";
import { SettingsNavIcon, type SettingsNavIconKind } from "../SettingsNavIcon.js";
import { SettingsCard, SettingsRow, SettingsSwitch } from "../SettingsKit.js";
import { ZhifaBackupPanel } from "../ZhifaBackupPanel.js";

export type SettingsNavSection =
  | "general"
  | "publishing"
  | "connections"
  | "rongjing"
  | "about"
  | "publish-feishu"
  | "zhifa";

const PUBLISH_SERVER_NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "publishing", name: "发布账号", desc: "连接凭据与账号授权映射" },
  { id: "publish-feishu", name: "飞书发布表格", desc: "飞书应用与排期数据表" },
  { id: "zhifa", name: "排期与主机", desc: "发布主机开关与扫描间隔" },
];

/** 精简收口后的 5 大纯业务设置分区 */
const NAV_ITEMS: { id: SettingsNavSection; name: string; desc: string }[] = [
  { id: "general", name: "常规与导航", desc: "侧栏显示、工作台名称与保存位置" },
  { id: "publishing", name: "发布配置", desc: "发布账号与渠道连接" },
  { id: "connections", name: "外部连接", desc: "飞书授权与 Skill 数据来源说明" },
  { id: "rongjing", name: "制作与排期", desc: "制作缓存、备份与排期设置" },
  { id: "about", name: "关于与更新", desc: "版本更新与运行环境状态" },
];

function iconKindForSection(id: SettingsNavSection): SettingsNavIconKind {
  if (id === "general") return "sidebar";
  if (id === "publishing" || id === "publish-feishu" || id === "zhifa") return "zhifa";
  return id;
}

export function SettingsModule(props: {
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
  const [publishingTab, setPublishingTab] = useState<"accounts" | "connection">("accounts");
  const [feishuTab, setFeishuTab] = useState<"account" | "publishing">("account");
  const [rongjingCacheRevision, setRongjingCacheRevision] = useState(0);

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
      const tabs = [["accounts", "发布账号"], ["connection", "渠道连接"]] as const;
      return (
        <div className="settings-page-stack">
          <div className="studio-settings-tabs" role="tablist" aria-label="发布配置">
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
          <SettingsCard
            title="外部 Skill 协作说明"
            description="下列业务能力由随包或独立 Skill 维护，工作台仅承担只读看板展示或无头命令调用，无需在界面重复配置。"
          >
            <SettingsRow label="店铺数据看板">
              <span className="sc-row__value">由 xiaohongshu-shop-ops Skill 拉取千帆订单与数据中心并聚合 digest/latest.json，工作台只读展示并支持切换目录。</span>
            </SettingsRow>
            <SettingsRow label="选题参考看板">
              <span className="sc-row__value">由 topic-radar Skill 同步，或在「运营数据 → 选题参考」直接导入本地 JSON / CSV 快照。</span>
            </SettingsRow>
            <SettingsRow label="商品上传与百度网盘">
              <span className="sc-row__value">由 xiaohongshu-product-upload 与 baidu-netdisk Skill 独立维护；网盘无头命令优先读取环境变量 BAIDU_NETDISK_ACCESS_TOKEN，并自动兼容本机历史凭据。</span>
            </SettingsRow>
          </SettingsCard>
        </div>
      );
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

  return (
    <div className="studio-settings-shell">
      <nav className="studio-settings-nav" aria-label="设置分区">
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
      </main>
    </div>
  );
}
