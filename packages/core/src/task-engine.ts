import { randomUUID } from "node:crypto";

import type { TaskDefinition, TaskRecord, TaskResult } from "./types.js";

export class TaskEngine {
  #tasks: TaskRecord[] = [];
  #tail: Promise<void> = Promise.resolve();

  enqueue(definition: TaskDefinition): Promise<TaskRecord> {
    const record: TaskRecord = {
      id: randomUUID(),
      type: definition.type,
      title: definition.title,
      status: "queued",
      summary: "",
      artifacts: []
    };
    this.#tasks.push(record);

    const runTask = async (): Promise<TaskRecord> => {
      record.status = "running";
      record.startedAt = new Date().toISOString();

      try {
        const result = await definition.run();
        this.#applyResult(record, result);
      } catch (error) {
        record.status = "failed";
        record.error = error instanceof Error ? error.message : String(error);
        record.finishedAt = new Date().toISOString();
      }

      return record;
    };

    const taskPromise = this.#tail.then(runTask);
    this.#tail = taskPromise.then(() => undefined, () => undefined);
    return taskPromise;
  }

  getTasks() {
    return [...this.#tasks];
  }

  #applyResult(record: TaskRecord, result: TaskResult) {
    record.status = "completed";
    record.summary = result.summary;
    record.artifacts = result.artifacts;
    record.finishedAt = new Date().toISOString();
  }
}
