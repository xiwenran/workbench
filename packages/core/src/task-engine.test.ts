import test from "node:test";
import assert from "node:assert/strict";

import { TaskEngine } from "./task-engine.js";

test("TaskEngine runs tasks sequentially and captures artifacts", async () => {
  const engine = new TaskEngine();
  const order: string[] = [];

  const first = engine.enqueue({
    type: "transform",
    title: "First task",
    run: async () => {
      order.push("first");
      return {
        summary: "done",
        artifacts: [{ label: "normalized", path: "/tmp/normalized.md" }]
      };
    }
  });

  const second = engine.enqueue({
    type: "generate",
    title: "Second task",
    run: async () => {
      order.push("second");
      return {
        summary: "done",
        artifacts: [{ label: "cover", path: "/tmp/cover.png" }]
      };
    }
  });

  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.deepEqual(order, ["first", "second"]);
  assert.equal(firstResult.status, "completed");
  assert.equal(secondResult.artifacts[0]?.label, "cover");
  assert.equal(engine.getTasks().length, 2);
});
