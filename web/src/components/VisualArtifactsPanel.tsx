import { toFileUrl } from "../lib/helpers.js";

export interface VisualHistoryItem {
  imagePaths: string[];
  kind: string;
  timestamp: number;
}

export function VisualArtifactsPanel(props: {
  history: VisualHistoryItem[];
  activeTimestamp: number | null;
  onSelect: (item: VisualHistoryItem) => void;
}) {
  if (props.history.length === 0) {
    return (
      <div className="artifacts-panel artifacts-panel-empty">
        <span className="artifacts-panel-hint">
          生成后
          <br />
          显示在
          <br />
          这里
        </span>
      </div>
    );
  }

  const reversed = [...props.history].reverse();

  return (
    <div className="artifacts-panel">
      {reversed.map((item) => {
        const thumbPath = item.imagePaths[0];
        const isActive = item.timestamp === props.activeTimestamp;
        return (
          <button
            key={item.timestamp}
            className={`artifacts-thumb${isActive ? " active" : ""}`}
            onClick={() => props.onSelect(item)}
            title={new Date(item.timestamp).toLocaleTimeString("zh-CN")}
          >
            {thumbPath ? (
              <img src={toFileUrl(thumbPath)} alt="生成产物" />
            ) : (
              <span className="artifacts-thumb-placeholder">🖼</span>
            )}
            {item.imagePaths.length > 1 && (
              <span className="artifacts-thumb-count">×{item.imagePaths.length}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
