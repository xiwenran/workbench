import { useEffect, useMemo, useState } from "react";

import type { BootstrapState } from "../../shared/contracts.js";
import {
  defaultImageProviderLabel,
  isProjectMissing,
  MISSING_PROJECT_HINT,
  toFileUrl
} from "../../lib/helpers.js";
import { getWorkbenchApi } from "../../lib/workbench-api.js";

type AspectRatio = "1:1" | "3:2" | "2:3";

export interface AiImageModuleProps {
  bootstrap: BootstrapState | null;
  selectedProjectId: string;
  onShowToast: (message: string) => void;
  onError: (message: string) => void;
  onBusyChange: (label: string) => void;
}

const ASPECT_RATIOS: Array<{ value: AspectRatio; label: string }> = [
  { value: "1:1", label: "1:1 方图" },
  { value: "3:2", label: "3:2 横图" },
  { value: "2:3", label: "2:3 竖图" }
];

/** 独立 prompt 出图，不读取或展示项目文章内容；项目只用于保存到 visuals/。 */
export function AiImageModule(props: AiImageModuleProps) {
  const [prompt, setPrompt] = useState("");
  const [count, setCount] = useState(1);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>("1:1");
  const [providerId, setProviderId] = useState("");
  const [imagePaths, setImagePaths] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);

  const providers = props.bootstrap?.settings.imageProviders ?? [];
  const resolvedProviderId = providerId || providers[0]?.id || "";
  const project = props.bootstrap?.projects.find((item) => item.id === props.selectedProjectId);
  const projectMissing = isProjectMissing(props.bootstrap, props.selectedProjectId);
  const canGenerate = Boolean(
    props.selectedProjectId && !projectMissing && resolvedProviderId && prompt.trim() && !generating
  );
  const providerOptions = useMemo(
    () => providers.map((item, index) => ({
      id: item.id,
      label: defaultImageProviderLabel(item, index)
    })),
    [providers]
  );

  useEffect(() => {
    setImagePaths([]);
  }, [props.selectedProjectId]);

  function clear() {
    if (generating) return;
    setPrompt("");
    setCount(1);
    setAspectRatio("1:1");
    setImagePaths([]);
  }

  async function generate() {
    if (!canGenerate) return;
    setGenerating(true);
    props.onBusyChange("图片生成中，通常需要 15-60 秒...");
    try {
      const result = await getWorkbenchApi().generateAiImages({
        projectId: props.selectedProjectId,
        prompt: prompt.trim(),
        providerId: resolvedProviderId,
        count,
        aspectRatio
      });
      // 只有服务端确认图片真实写入后，才更新右侧结果画布。
      setImagePaths(result.imagePaths);
      props.onShowToast(`已生成 ${result.imagePaths.length} 张图片`);
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setGenerating(false);
      props.onBusyChange("");
    }
  }

  return (
    <div className="cc-shell ai-image-shell">
      <aside className="cc-paramcol ai-image-params">
        <div className="cc-paramcol__settings ai-image-params__body">
          <div className="cc-stage__section-head">
            <div>
              <h3>图片描述</h3>
              <p>描述你想直接生成的画面，不会读取项目里的文章内容。</p>
            </div>
          </div>
          <label className="cc-params__field-label">
            Prompt（必填）
            <textarea
              className="cc-params__extra-input"
              value={prompt}
              rows={8}
              maxLength={1000}
              placeholder="例如：雨后上海梧桐街道，电影感，柔和自然光"
              onChange={(event) => setPrompt(event.target.value)}
              disabled={generating}
            />
          </label>
          <label className="cc-params__field-label">
            出图服务
            <select
              value={resolvedProviderId}
              onChange={(event) => setProviderId(event.target.value)}
              disabled={generating || !providers.length}
            >
              {!providers.length && <option value="">请先配置出图服务</option>}
              {providerOptions.map((provider) => (
                <option key={provider.id} value={provider.id}>{provider.label}</option>
              ))}
            </select>
          </label>
          <div className="ai-image-params__row">
            <label className="cc-params__field-label">
              数量
              <select
                value={count}
                onChange={(event) => setCount(Number(event.target.value))}
                disabled={generating}
              >
                {[1, 2, 3, 4].map((value) => <option key={value} value={value}>{value} 张</option>)}
              </select>
            </label>
            <label className="cc-params__field-label">
              画幅比例
              <select
                value={aspectRatio}
                onChange={(event) => setAspectRatio(event.target.value as AspectRatio)}
                disabled={generating}
              >
                {ASPECT_RATIOS.map((ratio) => <option key={ratio.value} value={ratio.value}>{ratio.label}</option>)}
              </select>
            </label>
          </div>
        </div>
      </aside>

      <main className="cc-stage">
        <div className="cc-stage__header">
          <div className="cc-stage__header-main">
            <span className="cc-stage__tool-icon">🤖</span>
            <span className="cc-stage__tool-name">AI 出图</span>
          </div>
          <span className="cc-stage__project">当前项目：{project?.name || "未选择"}</span>
        </div>
        <div className="cc-stage__canvas">
          <div className="cc-preview-canvas">
            {imagePaths.length > 1 ? (
              <div className="cc-multi-grid fade-in" aria-label="生成结果">
                {imagePaths.map((imagePath, index) => (
                  <div key={imagePath} className="cc-multi-cell">
                    <img src={toFileUrl(imagePath)} alt={`生成图片 ${index + 1}`} />
                    <span className="cc-multi-label">{index + 1}</span>
                  </div>
                ))}
              </div>
            ) : imagePaths[0] ? (
              <div className="cc-art-frame fade-in">
                <img src={toFileUrl(imagePaths[0])} alt="生成图片" />
              </div>
            ) : (
              <div className="cc-preview-placeholder">
                <span className="cc-preview-placeholder__icon">🤖</span>
                <p className="cc-preview-placeholder__title">生成后显示在这里</p>
                <p className="cc-preview-placeholder__desc">写一句图片描述，随手生成一张图。</p>
              </div>
            )}
          </div>
        </div>
        <section className="cc-stage__action-bar">
          <div className="cc-stage__action-bar-main">
            <div className="cc-params__actions">
              <button className="studio-btn-primary-lg" disabled={!canGenerate} onClick={() => void generate()}>
                {generating ? "生成中…" : "开始生成"}
              </button>
              <div className="cc-params__secondary">
                <button className="studio-btn-ghost-sm" disabled={generating} onClick={clear}>清空</button>
              </div>
            </div>
            {!providers.length && <p className="cc-params__hint">需要先在「设置」里配置出图服务</p>}
            {!props.selectedProjectId && <p className="cc-params__hint">需要先选择一个项目</p>}
            {props.selectedProjectId && projectMissing && <p className="cc-params__hint">{MISSING_PROJECT_HINT}</p>}
          </div>
        </section>
      </main>
    </div>
  );
}
