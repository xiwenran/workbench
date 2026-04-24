import { useState } from "react";
import type { WorkbenchSkill, SkillRunProgress } from "../../../shared/contracts.js";
import type { ProjectRecord } from "../../../../../../packages/core/src/index.js";

interface SkillsModuleProps {
  skills: WorkbenchSkill[];
  projects: ProjectRecord[];
  selectedProjectId: string | null;
  runningSkillId: string | null;
  skillProgress: SkillRunProgress[];
  onSyncSkills: () => void;
  onRunSkill: (skillId: string, projectId: string) => void;
  isSyncing: boolean;
  lastSyncedAt: string | null;
}

const STEP_TYPE_LABELS: Record<string, string> = {
  enhance: "AI 优化",
  translate: "翻译",
  visual: "生成图片",
  export: "导出",
};

const CATEGORY_LABELS: Record<string, string> = {
  content: "内容",
  visual: "视觉",
  export: "导出",
  workflow: "工作流",
};

export default function SkillsModule(props: SkillsModuleProps) {
  const {
    skills,
    projects,
    selectedProjectId,
    runningSkillId,
    skillProgress,
    onSyncSkills,
    onRunSkill,
    isSyncing,
    lastSyncedAt,
  } = props;

  const [activeSkillId, setActiveSkillId] = useState<string | null>(
    skills.length > 0 ? skills[0].id : null
  );
  const [chosenProjectId, setChosenProjectId] = useState<string>(
    selectedProjectId ?? projects[0]?.id ?? ""
  );

  const activeSkill = skills.find((s) => s.id === activeSkillId) ?? null;
  const isRunning = runningSkillId !== null;
  const activeProgress = skillProgress.filter((p) => p.skillId === activeSkillId);

  function getStepStatus(stepIndex: number): "pending" | "running" | "done" | "failed" {
    const entry = activeProgress.find((p) => p.stepIndex === stepIndex);
    if (!entry) return "pending";
    return entry.status as "pending" | "running" | "done" | "failed";
  }

  function handleRun() {
    if (!activeSkill || !chosenProjectId || isRunning) return;
    onRunSkill(activeSkill.id, chosenProjectId);
  }

  const currentRunning = skillProgress.find((p) => p.status === "running");
  const completedCount = skillProgress.filter((p) => p.status === "done").length;
  const hasFailed = skillProgress.some((p) => p.status === "failed");

  return (
    <div className="studio-skills-shell skills-layout">
      {/* 左侧：技能列表 */}
      <aside className="studio-skills-sidebar skills-sidebar">
        <div className="studio-skills-sidebar__head skills-sidebar-header">
          <span className="studio-skills-sidebar__title skills-sidebar-title">技能库</span>
          <button
            className="studio-skills-sync skills-sync-btn"
            onClick={onSyncSkills}
            disabled={isSyncing}
            title="从 GitHub 同步技能"
          >
            {isSyncing ? (
              <span className="studio-skills-spin skills-spin">↻</span>
            ) : (
              "↻"
            )}
          </button>
        </div>

        {lastSyncedAt && (
          <div className="studio-skills-sync-time skills-sync-time">上次同步 {lastSyncedAt}</div>
        )}

        {skills.length === 0 ? (
          <div className="studio-skills-empty skills-empty-hint">
            <div className="studio-skills-empty__icon skills-empty-icon">⚡</div>
            <div className="studio-skills-empty__title">暂无技能</div>
            <div className="studio-skills-empty__sub skills-empty-sub">
              在「设置」里填写 GitHub 技能库地址，然后点击同步按钮拉取技能。
            </div>
          </div>
        ) : (
          <div className="studio-skills-list skills-list">
            {skills.map((skill) => (
              <div
                key={skill.id}
                className={`studio-skills-card skill-card${activeSkillId === skill.id ? " is-active skill-card-active" : ""}`}
                onClick={() => setActiveSkillId(skill.id)}
              >
                <div className="studio-skills-card__icon skill-card-icon">{skill.icon ?? "⚡"}</div>
                <div className="studio-skills-card__body skill-card-body">
                  <div className="studio-skills-card__name skill-card-name">{skill.name}</div>
                  {skill.description && (
                    <div className="studio-skills-card__desc skill-card-desc">{skill.description}</div>
                  )}
                  {skill.category && (
                    <span className="studio-skills-card__badge skill-category-badge">
                      {CATEGORY_LABELS[skill.category] ?? skill.category}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </aside>

      {/* 右侧：详情 + 运行面板 */}
      <section className="studio-skills-main skills-main">
        {!activeSkill ? (
          <div className="studio-skills-empty-center module-empty-center">
            <div className="studio-skills-empty-center__icon" style={{ fontSize: 36, marginBottom: 12 }}>⚡</div>
            <div className="studio-skills-empty-center__title module-empty-title">选择一个技能</div>
            <div className="studio-skills-empty-center__sub module-empty-sub">
              从左侧选择技能，然后选择项目运行整条工作流。
            </div>
          </div>
        ) : (
          <>
            {/* 技能标题 */}
            <div className="studio-skills-detail-header skills-detail-header">
              <span className="studio-skills-detail-header__icon skills-detail-icon">{activeSkill.icon ?? "⚡"}</span>
              <div>
                <div className="studio-skills-detail-header__name skills-detail-name">{activeSkill.name}</div>
                {activeSkill.description && (
                  <div className="studio-skills-detail-header__desc skills-detail-desc">{activeSkill.description}</div>
                )}
              </div>
            </div>

            {/* 步骤列表 */}
            <div className="studio-skills-section skill-step-section">
              <div className="studio-skills-section__title skill-step-section-title">执行步骤</div>
              <div className="studio-skills-steps skill-step-list">
                {activeSkill.steps.map((step, i) => {
                  const status = runningSkillId === activeSkill.id
                    ? getStepStatus(i)
                    : "pending";
                  return (
                    <div key={i} className={`studio-skills-step skill-step-item is-${status} skill-step-${status}`}>
                      <div className="studio-skills-step__num skill-step-num">
                        {status === "done" ? "✓" :
                         status === "failed" ? "✗" :
                         status === "running" ? <span className="studio-skills-spin skills-spin">●</span> :
                         i + 1}
                      </div>
                      <div className="studio-skills-step__info skill-step-info">
                        <span className="studio-skills-step__badge skill-step-type-badge">
                          {STEP_TYPE_LABELS[step.type] ?? step.type}
                        </span>
                        {step.type === "enhance" && (
                          <span className="studio-skills-step__param skill-step-param">
                            {step.mode === "polish" ? "润色" : step.mode === "summarize" ? "提炼摘要" : "扩展内容"}
                          </span>
                        )}
                        {step.type === "translate" && (
                          <span className="studio-skills-step__param skill-step-param">→ {step.targetLanguage}</span>
                        )}
                        {step.type === "visual" && (
                          <span className="studio-skills-step__param skill-step-param">
                            {step.kind === "cover" ? "封面图" :
                             step.kind === "xhs" ? "小红书图" :
                             step.kind === "infographic" ? "信息图" :
                             step.kind === "illustrator" ? "文章插图" :
                             step.kind === "comic" ? "漫画" : step.kind}
                          </span>
                        )}
                        {step.type === "export" && (
                          <span className="studio-skills-step__param skill-step-param">
                            {step.format === "html" ? "网页" : "幻灯片"}
                          </span>
                        )}
                        {status === "failed" && (() => {
                          const p = activeProgress.find((x) => x.stepIndex === i);
                          return p?.error ? (
                            <span className="studio-skills-step__error skill-step-error">{p.error}</span>
                          ) : null;
                        })()}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 运行进度条 */}
            {runningSkillId === activeSkill.id && (
              <div className="studio-skills-progress skill-run-progress">
                <div className="studio-skills-progress__bar skill-run-progress-bar">
                  <div
                    className="studio-skills-progress__fill skill-run-progress-fill"
                    style={{
                      width: `${activeSkill.steps.length > 0
                        ? Math.round((completedCount / activeSkill.steps.length) * 100)
                        : 0}%`,
                    }}
                  />
                </div>
                <div className="studio-skills-progress__label skill-run-progress-label">
                  {hasFailed
                    ? "执行失败"
                    : currentRunning
                    ? `正在执行：${currentRunning.stepName}`
                    : completedCount === activeSkill.steps.length
                    ? "✓ 全部完成"
                    : "准备中…"}
                </div>
              </div>
            )}

            {/* 选择项目 + 运行按钮 */}
            <div className="studio-skills-run skill-run-panel">
              <div className="studio-skills-run__label skill-run-panel-label">选择项目</div>
              {projects.length === 0 ? (
                <div className="studio-skills-run__empty skill-run-no-project">
                  请先在「内容库」创建一个项目
                </div>
              ) : (
                <select
                  className="studio-skills-run__select skill-project-select"
                  value={chosenProjectId}
                  onChange={(e) => setChosenProjectId(e.target.value)}
                  disabled={isRunning}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              )}
              <button
                className="studio-skills-run__btn primary-button skill-run-btn"
                onClick={handleRun}
                disabled={isRunning || !chosenProjectId || projects.length === 0}
              >
                {runningSkillId === activeSkill.id ? "运行中…" : "▶ 运行技能"}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
