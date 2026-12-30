import type { Dispatch, SetStateAction } from "react";
import type { AppSettings } from "@core/types.js";
import type { BootstrapState } from "../shared/contracts.js";
import { SettingsCard, SettingsRow } from "./SettingsKit.js";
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
            <SettingsRow label="数据与默认导出目录">
              <div className="sc-row__inline-field">
                <input
                  aria-label="数据与默认导出目录"
                  value={props.settingsDraft.projectRoot}
                  onChange={event =>
                    props.onSettingsChange(current => ({ ...current, projectRoot: event.target.value }))
                  }
                  placeholder="~/Documents/内容工作台"
                />
                <button
                  type="button"
                  className="ghost-button"
                  onClick={() => void props.onPickProjectDirectory()}
                >
                  选择文件夹
                </button>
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
                <SettingsRow label="运行状态">
                  <span className="zf-tag is-warn" role="status">尚未读取，请重新打开工作台</span>
                </SettingsRow>
              ) : (() => {
                const nodeMissing = !props.bootstrap.environment.tools.node.installed && runtimeComponents?.snapshot?.mode !== "light";
                const chromeMissing = !props.bootstrap.environment.tools.chrome.installed;
                const allOk = !nodeMissing && !chromeMissing;
                return (
                  <>
                    <SettingsRow label="运行状态">
                      <span className={`zf-tag ${allOk ? "is-ok" : "is-warn"}`} role="status">
                        {allOk ? "当前运行环境正常" : "部分组件未就绪"}
                      </span>
                    </SettingsRow>
                    <SettingsRow label="随包 Node.js">
                      <span className={`sc-row__value${nodeMissing ? " sc-row__value--warn" : ""}`} role={nodeMissing ? "alert" : undefined}>
                        {nodeMissing ? "未就绪，请重新安装工作台" : "已就绪"}
                      </span>
                    </SettingsRow>
                    <SettingsRow label="系统浏览器">
                      <span className={`sc-row__value${chromeMissing ? " sc-row__value--warn" : ""}`} role={chromeMissing ? "alert" : undefined}>
                        {chromeMissing ? "未检测到 Chrome，请安装后重启" : "已就绪"}
                      </span>
                    </SettingsRow>
                  </>
                );
              })()}
            </SettingsCard>
          </>
        )}
      </div>
    </div>
  );
}
