import type { TaskRecord } from "@core/types.js";
import { getWorkbenchApi } from "../lib/workbench-api.js";

export function TaskCenter(props: { tasks: TaskRecord[] }) {
  if (props.tasks.length === 0) {
    return ;
  }

  return (
    <div className="task-list">
      {[...props.tasks].reverse().map((task) => (
        <article key={task.id} className="task-card">
          <div className="task-head">
            <span className={`status-pill ${task.status}`}>{task.status}</span>
            <strong>{task.title}</strong>
          </div>
          <p>{task.summary || task.error || "等待任务输出"}</p>
          {task.artifacts.length > 0 ? (
            <div className="artifact-list">
              {task.artifacts.map((artifact) => (
                <button
                  key={`${task.id}-${artifact.path}`}
                  className="artifact-chip"
                  onClick={() => void getWorkbenchApi().revealPath(artifact.path)}
                >
                  {artifact.label}
                </button>
              ))}
            </div>
          ) : null}
        </article>
      ))}
    </div>
  );
}
