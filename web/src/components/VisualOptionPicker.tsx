import { useState } from "react";

import type { SkillCatalogOption } from "@core/skill-catalog-types.js";

function OptionThumb({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;

  return (
    <img
      className="visual-option-thumb"
      src={src}
      alt=""
      onError={() => setFailed(true)}
    />
  );
}

export function VisualOptionPicker(props: {
  options: SkillCatalogOption[];
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="visual-option-picker">
      {props.options.map((opt) => {
        const imgSrc = opt.previewUrl;
        const isActive = opt.value === props.value;

        return (
          <button
            key={opt.value}
            type="button"
            disabled={props.disabled}
            className={`visual-option-card${isActive ? " active" : ""}`}
            onClick={() => props.onChange(opt.value)}
            title={opt.description ?? opt.label}
          >
            {imgSrc && <OptionThumb src={imgSrc} />}
            <span className="visual-option-label">{opt.label}{imgSrc ? " · 版式示意" : ""}</span>
          </button>
        );
      })}
    </div>
  );
}
