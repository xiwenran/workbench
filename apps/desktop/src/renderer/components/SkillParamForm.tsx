import type { ChangeEvent } from "react";

import type { SkillParamSchema } from "../../../../../packages/core/src/skill-param-schema.js";

interface Props {
  schema: SkillParamSchema;
  values: Record<string, string | number | boolean>;
  onChange: (values: Record<string, string | number | boolean>) => void;
}

function inferTextMaxLength(param: SkillParamSchema["params"][number]) {
  const source = `${param.key} ${param.label} ${param.placeholder ?? ""}`.toLowerCase();

  if (/title|标题/.test(source)) {
    return 80;
  }

  if (/summary|摘要|简介|概述|description|desc/.test(source)) {
    return 300;
  }

  return 50000;
}

function isVisible(
  values: Record<string, string | number | boolean>,
  showWhen: SkillParamSchema["params"][number]["showWhen"]
) {
  if (!showWhen) {
    return true;
  }

  return values[showWhen.key] === showWhen.equals;
}

export function SkillParamForm({ schema, values, onChange }: Props) {
  function updateValue(key: string, value: string | number | boolean) {
    onChange({
      ...values,
      [key]: value
    });
  }

  function renderField(param: SkillParamSchema["params"][number]) {
    const value = values[param.key] ?? param.default ?? (param.type === "toggle" ? false : "");

    if (param.type === "textarea") {
      return (
        <textarea
          id={param.key}
          className="field-input"
          placeholder={param.placeholder}
          value={String(value)}
          maxLength={inferTextMaxLength(param)}
          onChange={(event) => updateValue(param.key, event.target.value)}
        />
      );
    }

    if (param.type === "select") {
      return (
        <select
          id={param.key}
          className="field-input"
          value={String(value)}
          onChange={(event) => updateValue(param.key, event.target.value)}
        >
          <option value="">请选择</option>
          {(param.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      );
    }

    if (param.type === "toggle") {
      return (
        <label className="checkbox-row" htmlFor={param.key}>
          <input
            id={param.key}
            type="checkbox"
            checked={Boolean(value)}
            onChange={(event) => updateValue(param.key, event.target.checked)}
          />
          <span>{param.label}</span>
        </label>
      );
    }

    const inputType = param.type === "number" ? "number" : "text";

    return (
      <input
        id={param.key}
        className="field-input"
        type={inputType}
        placeholder={param.placeholder}
        value={String(value)}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          updateValue(
            param.key,
            param.type === "number" ? Number(event.target.value) : event.target.value
          );
        }}
      />
    );
  }

  return (
    <div className="form-grid">
      {schema.params.map((param) => {
        if (!isVisible(values, param.showWhen)) {
          return null;
        }

        return (
          <div className="field-block" key={param.key}>
            {param.type === "toggle" ? (
              renderField(param)
            ) : (
              <>
                <label className="field-label" htmlFor={param.key}>
                  {param.label}
                </label>
                {renderField(param)}
              </>
            )}
            {param.help ? <div className="field-help">{param.help}</div> : null}
          </div>
        );
      })}
    </div>
  );
}
