import type { ReactNode } from "react";

export type SettingsTone = "ok" | "warn" | "off";

/** 设置页统一卡片：标题与说明在上，状态行、表单行、操作行按固定顺序排列。 */
export function SettingsCard({ title, description, label, children }: { title: string; description?: ReactNode; label?: string; children: ReactNode }) {
  return <section className="sc settings-service-card" aria-label={label ?? title}>
    <header className="sc__head"><h4>{title}</h4>{description && <p>{description}</p>}</header>
    {children}
  </section>;
}

/** 当前状态一行：圆点颜色表示可用、需处理或未配置。 */
export function SettingsStatus({ tone, children }: { tone: SettingsTone; children: ReactNode }) {
  return <p className={`sc__status sc__status--${tone}`} role="status"><span className="sc__status-dot" aria-hidden="true" />{children}</p>;
}

/** 一行设置：左侧名称与提示，右侧控件；窄窗口自动上下排列。 */
export function SettingsRow({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <div className="sc-row"><div className="sc-row__text"><span className="sc-row__label">{label}</span>{hint && <small>{hint}</small>}</div><div className="sc-row__control">{children}</div></div>;
}

/** 立即生效的开关选项；保留原生复选框语义与键盘操作。 */
export function SettingsSwitch({ label, hint, checked, disabled, onChange }: { label: string; hint?: ReactNode; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return <label className="sc-row sc-row--switch"><span className="sc-row__text"><span className="sc-row__label">{label}</span>{hint && <small>{hint}</small>}</span><span className="sc-switch"><input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} /><span className="sc-switch__track" aria-hidden="true" /></span></label>;
}

/** 操作按钮组：主要操作在前，次要操作随后，危险操作靠右。 */
export function SettingsActions({ children }: { children: ReactNode }) {
  return <div className="sc__actions">{children}</div>;
}

/** 低频说明收进折叠项，默认收起。 */
export function SettingsFold({ summary, children }: { summary: string; children: ReactNode }) {
  return <details className="sc__fold"><summary>{summary}</summary><div className="sc__fold-body">{children}</div></details>;
}
