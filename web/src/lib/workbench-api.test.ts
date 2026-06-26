import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { workbenchApi } from "./workbench-api";

test("createProject should unwrap { project } response", async () => {
  const expectedProject = {
    id: "p-01",
    name: "示例项目",
    path: "/tmp/p01",
    status: "draft",
    primaryLanguage: "zh-CN",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    lastOpenedAt: "2026-01-01T00:00:00Z",
    groupId: null
  };

  const fetchMock = mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ project: expectedProject }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })
  );

  const project = await workbenchApi.createProject({ name: "示例项目", primaryLanguage: "zh-CN" });
  assert.equal(fetchMock.mock.calls.length, 1);
  assert.deepEqual(project, expectedProject);

  fetchMock.mock.restore();
});
