import type { SkillCatalog } from "../../../../../packages/core/src/skill-catalog-types.js";

export interface VisualQuickPresetsProps {
  catalog: SkillCatalog;
  onApply: (presetId: string, dimensions: Record<string, string>) => void;
  activePresetId?: string;
}

function summarizeDimensions(dims: Record<string, string>): string {
  const entries = Object.entries(dims);
  if (!entries.length) return "";
  return entries
    .slice(0, 2)
    .map(([, value]) => value)
    .join(" · ");
}

export function VisualQuickPresets({
  catalog,
  onApply,
  activePresetId
}: VisualQuickPresetsProps) {
  if (!catalog.quickPresets.length) return null;

  return (
    <div className="visual-quick-presets">
      <p className="section-label">快速预设</p>
      <div className="visual-quick-presets-row">
        {catalog.quickPresets.map((preset) => {
          const active = preset.id === activePresetId;
          const summary = summarizeDimensions(preset.dimensions);
          return (
            <button
              key={preset.id}
              type="button"
              className={`visual-preset-card${active ? " active" : ""}`}
              onClick={() => onApply(preset.id, preset.dimensions)}
              title={preset.description ?? preset.label}
            >
              <span className="visual-preset-title">{preset.label}</span>
              {preset.description ? (
                <span className="visual-preset-desc">{preset.description}</span>
              ) : null}
              {summary ? (
                <span className="visual-preset-summary">{summary}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
