import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { SkillCatalog, SkillQuickPreset } from "@core/skill-catalog-types.js";
import type { AppSettings } from "@core/types.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";

function initialDimensions(catalog: SkillCatalog): Record<string, string> {
  return Object.fromEntries(catalog.dimensions.map((dimension) => [
    dimension.key,
    dimension.default ?? dimension.options[0]?.value ?? ""
  ]));
}

export function PresetManager(props: {
  settingsDraft: AppSettings;
  onSettingsChange: Dispatch<SetStateAction<AppSettings>>;
}) {
  const [catalogs, setCatalogs] = useState<SkillCatalog[]>([]);
  const [loadError, setLoadError] = useState("");
  const [selectedSkill, setSelectedSkill] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [dimensions, setDimensions] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");

  useEffect(() => {
    let active = true;
    void getWorkbenchApi().listVisualCatalogs().then((next) => {
      if (!active) return;
      setCatalogs(next);
      setSelectedSkill((current) => current || next[0]?.skillName || "");
      setLoadError("");
    }).catch((cause: unknown) => {
      if (active) setLoadError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { active = false; };
  }, []);

  const catalog = catalogs.find((item) => item.skillName === selectedSkill);
  const prefs = catalog ? props.settingsDraft.visualPresetPrefs?.[catalog.skillName] : undefined;
  const hidden = new Set(prefs?.hiddenBuiltinIds ?? []);
  const customPresets = prefs?.customPresets ?? [];

  function updatePrefs(update: (current: NonNullable<typeof prefs>) => NonNullable<typeof prefs>) {
    if (!catalog) return;
    props.onSettingsChange((current) => {
      const previous = current.visualPresetPrefs?.[catalog.skillName] ?? { hiddenBuiltinIds: [], customPresets: [] };
      return {
        ...current,
        visualPresetPrefs: {
          ...current.visualPresetPrefs,
          [catalog.skillName]: update(previous)
        }
      };
    });
  }

  function beginNew() {
    if (!catalog) return;
    setEditingId("");
    setName("");
    setDescription("");
    setDimensions(initialDimensions(catalog));
    setFormError("");
  }

  function beginEdit(preset: SkillQuickPreset) {
    if (!catalog) return;
    setEditingId(preset.id);
    setName(preset.label);
    setDescription(preset.description ?? "");
    setDimensions({ ...initialDimensions(catalog), ...preset.dimensions });
    setFormError("");
  }

  function saveCustom() {
    if (!catalog) return;
    const label = name.trim();
    if (!label) { setFormError("请填写模板名称。"); return; }
    const invalid = catalog.dimensions.find((dimension) =>
      dimensions[dimension.key] && !dimension.options.some((option) => option.value === dimensions[dimension.key])
    );
    if (invalid) { setFormError(`「${invalid.label}」的选项已失效，请重新选择。`); return; }
    const required = catalog.dimensions.find((dimension) => dimension.required && !dimensions[dimension.key]);
    if (required) { setFormError(`请选择「${required.label}」。`); return; }
    const validDimensions = Object.fromEntries(catalog.dimensions
      .filter((dimension) => dimensions[dimension.key])
      .map((dimension) => [dimension.key, dimensions[dimension.key]! ]));
    const preset: SkillQuickPreset = {
      id: editingId || `custom-${crypto.randomUUID()}`,
      label,
      description: description.trim() || undefined,
      dimensions: validDimensions
    };
    updatePrefs((current) => ({
      ...current,
      customPresets: editingId
        ? current.customPresets.map((item) => item.id === editingId ? preset : item)
        : [...current.customPresets, preset]
    }));
    setEditingId(null);
    setFormError("");
  }

  return (
    <div className="preset-manager">
      <div className="preset-manager__intro">
        <div>
          <h4>我的模板</h4>
          <p className="muted">隐藏暂时不用的内置模板，或保存自己的常用组合。保存设置后生效。</p>
        </div>
        <button type="button" className="ghost-button" onClick={beginNew} disabled={!catalog}>添加自建模板</button>
      </div>
      {loadError ? <p role="alert" className="preset-manager__error">模板列表加载失败：{loadError}</p> : null}
      {catalog ? (
        <>
          <label className="field-label preset-manager__selector">
            内容类型
            <select value={selectedSkill} onChange={(event) => { setSelectedSkill(event.target.value); setEditingId(null); }}>
              {catalogs.map((item) => <option key={item.skillName} value={item.skillName}>{item.displayName}</option>)}
            </select>
          </label>
          <div className="preset-manager__section-title">内置模板 <span>{catalog.quickPresets.length - hidden.size} 个显示中</span></div>
          <div className="preset-manager__list">
            {catalog.quickPresets.map((preset) => {
              const isHidden = hidden.has(preset.id);
              return (
                <div key={preset.id} className={`preset-manager__item${isHidden ? " is-hidden" : ""}`}>
                  <div><strong>{preset.label}</strong><small>{preset.description || "内置模板"}</small></div>
                  <button type="button" className="ghost-button" onClick={() => updatePrefs((current) => ({
                    ...current,
                    hiddenBuiltinIds: isHidden
                      ? current.hiddenBuiltinIds.filter((id) => id !== preset.id)
                      : [...current.hiddenBuiltinIds, preset.id]
                  }))}>{isHidden ? "恢复显示" : "隐藏"}</button>
                </div>
              );
            })}
          </div>
          <div className="preset-manager__section-title">自建模板 <span>{customPresets.length} 个</span></div>
          <div className="preset-manager__list">
            {customPresets.length ? customPresets.map((preset) => (
              <div key={preset.id} className="preset-manager__item">
                <div><strong>{preset.label}</strong><small>{preset.description || "自建模板"}</small></div>
                <div className="preset-manager__item-actions">
                  <button type="button" className="ghost-button" onClick={() => beginEdit(preset)}>编辑</button>
                  <button type="button" className="ghost-button" onClick={() => {
                    updatePrefs((current) => ({ ...current, customPresets: current.customPresets.filter((item) => item.id !== preset.id) }));
                    if (editingId === preset.id) setEditingId(null);
                  }}>删除</button>
                </div>
              </div>
            )) : <p className="muted">还没有自建模板。</p>}
          </div>
          {editingId !== null ? (
            <div className="preset-manager__form">
              <h5>{editingId ? "编辑自建模板" : "添加自建模板"}</h5>
              <label className="field-label">名称<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
              <label className="field-label">用途说明（选填）<input value={description} maxLength={100} onChange={(event) => setDescription(event.target.value)} /></label>
              <div className="preset-manager__fields">
                {catalog.dimensions.map((dimension) => (
                  <label className="field-label" key={dimension.key}>
                    {dimension.label}
                    <select value={dimensions[dimension.key] ?? ""} onChange={(event) => setDimensions((current) => ({ ...current, [dimension.key]: event.target.value }))}>
                      {!dimension.required ? <option value="">默认</option> : null}
                      {dimension.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  </label>
                ))}
              </div>
              {formError ? <p role="alert" className="preset-manager__error">{formError}</p> : null}
              <div className="preset-manager__form-actions">
                <button type="button" className="ghost-button" onClick={() => setEditingId(null)}>取消</button>
                <button type="button" className="primary-button" onClick={saveCustom}>保存模板</button>
              </div>
            </div>
          ) : null}
        </>
      ) : !loadError ? <p className="muted">正在加载模板…</p> : null}
    </div>
  );
}
