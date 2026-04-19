import type { ChangeEvent } from "react";

import type { SkillCatalog } from "../../../../../packages/core/src/skill-catalog-types.js";
import { VisualOptionPicker } from "./VisualOptionPicker.js";

export interface VisualCatalogFormProps {
  catalog: SkillCatalog;
  values: Record<string, string>;
  aspectRatio: string;
  screenshotBase?: string;
  onValueChange: (key: string, value: string) => void;
  onAspectRatioChange: (value: string) => void;
  disabled?: boolean;
  errors?: Record<string, string>;
}

export function VisualCatalogForm({
  catalog,
  values,
  aspectRatio,
  screenshotBase,
  onValueChange,
  onAspectRatioChange,
  disabled,
  errors
}: VisualCatalogFormProps) {
  function handleSelect(key: string) {
    return (event: ChangeEvent<HTMLSelectElement>) => {
      onValueChange(key, event.target.value);
    };
  }

  return (
    <div className="form-grid visual-catalog-form">
      {catalog.dimensions.map((dim) => {
        const rawValue = values[dim.key] ?? dim.default ?? "";
        const hasError = Boolean(
          (errors && errors[dim.key]) || (dim.required && !rawValue)
        );
        const errorText =
          errors?.[dim.key] ?? (dim.required && !rawValue ? "请选择一项" : "");

        return (
          <div className="field-block" key={dim.key}>
            <label className="field-label" htmlFor={`catalog-${dim.key}`}>
              {dim.label}
              {dim.required ? <span className="field-required"> *</span> : null}
            </label>
            {dim.screenshotDir && screenshotBase ? (
              <VisualOptionPicker
                options={dim.options}
                value={rawValue}
                screenshotBase={screenshotBase}
                screenshotDir={dim.screenshotDir}
                disabled={disabled}
                onChange={(value) => onValueChange(dim.key, value)}
              />
            ) : (
              <select
                id={`catalog-${dim.key}`}
                className={`field-input${hasError ? " has-error" : ""}`}
                value={rawValue}
                disabled={disabled}
                onChange={handleSelect(dim.key)}
                style={hasError ? { borderColor: "#d9534f" } : undefined}
              >
                <option value="">请选择</option>
                {dim.options.map((opt) => (
                  <option
                    key={opt.value}
                    value={opt.value}
                    title={opt.description ?? opt.referenceFile ?? ""}
                  >
                    {opt.label}
                  </option>
                ))}
              </select>
            )}
            {hasError && errorText ? (
              <div className="field-help" style={{ color: "#d9534f" }}>
                {errorText}
              </div>
            ) : null}
          </div>
        );
      })}

      <div className="field-block">
        <label className="field-label" htmlFor="catalog-aspect-ratio">
          画幅比例
        </label>
        <select
          id="catalog-aspect-ratio"
          className="field-input"
          value={aspectRatio}
          disabled={disabled}
          onChange={(event) => onAspectRatioChange(event.target.value)}
        >
          {catalog.aspectRatios.map((ar) => (
            <option key={ar.value} value={ar.value}>
              {ar.label}
            </option>
          ))}
        </select>
      </div>

      {catalog.multiImage && !catalog.multiImageSpec?.countKey ? (
        <div className="field-block field-block-hint">
          <div className="field-help">
            {catalog.multiImageSpec?.description ?? "将按文章章节自动生成"}
          </div>
        </div>
      ) : null}
    </div>
  );
}
