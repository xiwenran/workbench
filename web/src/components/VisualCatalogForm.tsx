import type { SkillCatalog } from "@core/skill-catalog-types.js";
import { VisualOptionPicker } from "./VisualOptionPicker.js";
import { WorkbenchSelect } from "./WorkbenchSelect.js";

export interface VisualCatalogFormProps {
  catalog: SkillCatalog;
  values: Record<string, string>;
  aspectRatio: string;
  onValueChange: (key: string, value: string) => void;
  onAspectRatioChange: (value: string) => void;
  disabled?: boolean;
  errors?: Record<string, string>;
}

export function VisualCatalogForm({
  catalog,
  values,
  aspectRatio,
  onValueChange,
  onAspectRatioChange,
  disabled,
  errors
}: VisualCatalogFormProps) {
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
            {dim.options.some((option) => option.previewUrl) ? (
              <VisualOptionPicker
                options={dim.options}
                value={rawValue}
                disabled={disabled}
                onChange={(value) => onValueChange(dim.key, value)}
              />
            ) : (
              <WorkbenchSelect
                label={dim.label}
                value={rawValue}
                disabled={disabled}
                options={[
                  { value: "", label: "请选择" },
                  ...dim.options.map((opt) => ({
                    value: opt.value,
                    label: opt.label,
                    description: opt.description,
                  })),
                ]}
                onChange={(next) => onValueChange(dim.key, next)}
              />
            )}
            {hasError && errorText ? (
              <div className="field-help field-help--error">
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
        <WorkbenchSelect
          label="画幅比例"
          value={aspectRatio}
          disabled={disabled}
          options={catalog.aspectRatios.map((ar) => ({
            value: ar.value,
            label: ar.label,
          }))}
          onChange={onAspectRatioChange}
        />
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
