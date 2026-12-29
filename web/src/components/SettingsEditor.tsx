import type { Dispatch, SetStateAction } from "react";
import type { AppSettings } from "@core/types.js";
import type { BootstrapState } from "../shared/contracts.js";
import { SettingsCard, SettingsFold, SettingsRow, SettingsStatus } from "./SettingsKit.js";
import { RuntimeComponentsCard, useRuntimeComponentsContext } from "./RuntimeComponents.js";
import { UpdateSettingsCard } from "./UpdateSettingsCard.js";

export function SettingsEditor(props: {
  mode?: "all" | "general" | "about";
  bootstrap: BootstrapState | null;
  settingsDraft: AppSettings;
  onSettingsChange: Dispatch<SetStateAction<AppSettings>>;
  onPickProjectDirectory: () => Promise<void>;
}) {
  const mode = props.mode ?? "all";
  const runtimeComponents = useRuntimeComponentsContext();
  return (
    <div className="settings-editor-inner">
      <div className="settings-page-stack">
        {mode !== "about" && (
          <SettingsCard title="工作台">
            <SettingsRow label="工作台名称">
              <input
                aria-label="工作台名称"
                value={props.settingsDraft.workspaceName ?? ""}
                onChange={event =>
                  props.onSettingsChange(current => ({ ...current, workspaceName: event.target.value }))
                }
                placeholder="业务工作台"
              />
            </SettingsRow>
            <SettingsRow label="项目保存位置">
              <div className="sc-row__stack">
                <input
                  aria-label="项目保存位置"
                  value={props.settingsDraft.projectRoot}
                  onChange={event =>
                    props.onSettingsChange(current => ({ ...current, projectRoot: event.target.value }))
                  }
                  placeholder="~/Documents/内容工作台"
                />
                <div className="sc-inline">
                  <button
                    type="button"
                    className="ghost-button"
                    onClick={() => void props.onPickProjectDirectory()}
                  >
                    选择文件夹
                  </button>
                </div>
              </div>
            </SettingsRow>
          </SettingsCard>
        )}
        {mode !== "general" && (
          <>
            <UpdateSettingsCard />
            <RuntimeComponentsCard />
            <SettingsCard title="运行环境状态">
              {!props.bootstrap ? (
                <SettingsStatus tone="warn">准备情况尚未读取，请重新打开工作台。</SettingsStatus>
              ) : (
                <>
                  {!props.bootstrap.environment.tools.node.installed &&
                    runtimeComponents?.snapshot?.mode !== "light" && (
                      <p className="sc__alert" role="alert">
                        随包 Node.js 组件尚未就绪，请重新安装工作台。
                      </p>
                    )}
                  {!props.bootstrap.environment.tools.chrome.installed && (
                    <p className="sc__alert" role="alert">
                      网页操作依赖浏览器环境，请安装 Chrome 后重新打开工作台。
                    </p>
                  )}
                  {props.bootstrap.environment.tools.node.installed &&
                    props.bootstrap.environment.tools.chrome.installed && (
                      <>
                        <SettingsStatus tone="ok">当前运行环境正常</SettingsStatus>
                        <SettingsFold summary="查看环境详情">
                          <p className="sc__hint">随包运行组件与系统浏览器已就绪。</p>
                        </SettingsFold>
                      </>
                    )}
                </>
              )}
            </SettingsCard>
          </>
        )}
      </div>
    </div>
  );
}
