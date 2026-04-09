import { toFileUrl } from "../../../lib/helpers.js";

export function ArtifactCard(props: {
  label: string;
  type: "image" | "html" | "text";
  path: string;
  onReveal?: () => void;
}) {
  return (
    <div className="artifact-card">
      <p className="artifact-card-label">{props.label}</p>
      {props.type === "image" && props.path ? (
        <div className="artifact-thumb">
          <img src={toFileUrl(props.path)} alt={props.label} />
        </div>
      ) : props.type === "html" && props.path ? (
        <iframe title={props.label} src={toFileUrl(props.path)} className="artifact-frame" />
      ) : (
        <p className="artifact-empty">暂无内容</p>
      )}
      {props.onReveal && props.path ? (
        <button className="ghost-button" onClick={props.onReveal}>
          在 Finder 打开
        </button>
      ) : null}
    </div>
  );
}
