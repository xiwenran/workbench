import type { VisualPreset } from "../lib/presets.js";

export function VisualPresetPicker(props: {
  preset: VisualPreset;
  onChange: (preset: VisualPreset) => void;
}) {
  const presetOptions: Array<{ id: VisualPreset; title: string; description: string }> = [
    {
      id: "editorial",
      title: "推荐，像杂志封面",
      description: "适合正式内容、文章封面和质感较好的品牌图。"
    },
    {
      id: "social",
      title: "适合社交分享",
      description: "颜色更亮，画面更活泼，适合小红书和社交媒体。"
    },
    {
      id: "clean",
      title: "简洁清爽",
      description: "更克制、更干净，适合知识型内容和信息整理。"
    },
    {
      id: "dramatic",
      title: "视觉冲击更强",
      description: "更有戏剧感，适合需要强调氛围和情绪的封面。"
    }
  ];

  return (
    <div className="preset-grid">
      {presetOptions.map((option) => (
        <button
          key={option.id}
          type="button"
          className={`preset-card ${props.preset === option.id ? "active" : ""}`}
          onClick={() => props.onChange(option.id)}
        >
          <strong>{option.title}</strong>
          <span>{option.description}</span>
        </button>
      ))}
    </div>
  );
}
