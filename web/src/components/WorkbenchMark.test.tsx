import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { WorkbenchMark, MARK_GAZE_MAX_X, MARK_GAZE_MAX_Y, markGazeOffset } from "./WorkbenchMark.js";

const render = (node: React.ReactElement) => parseHTML(`<div>${renderToStaticMarkup(node)}</div>`).document;

test("小助手标记为圆形球体：视线层包住两只眼睛，不再带微笑", () => {
  const doc = render(<WorkbenchMark size={22} mood="busy" />);
  const mark = doc.querySelector(".workbench-mark")!;
  assert.equal(mark.getAttribute("data-mood"), "busy");
  assert.match(mark.getAttribute("style") ?? "", /--mark-size:\s*22px/);
  assert.equal(mark.querySelectorAll(".workbench-mark__gaze > .workbench-mark__eyes > .workbench-mark__eye").length, 2);
  assert.equal(mark.querySelector(".workbench-mark__smile"), null);
  assert.equal(mark.getAttribute("aria-hidden"), "true");
});

test("视线朝向指针并按标记尺寸限幅，指针在中心时回正", () => {
  const right = markGazeOffset(40, 100, 100, 600, 100);
  assert.ok(right.x > 0);
  assert.ok(Math.abs(right.y) < 1e-9);
  const upLeft = markGazeOffset(40, 100, 100, 0, 0);
  assert.ok(upLeft.x < 0 && upLeft.y < 0);
  assert.ok(Math.abs(markGazeOffset(40, 0, 0, 10_000, 0).x - 40 * MARK_GAZE_MAX_X) < 1e-9);
  assert.ok(Math.abs(markGazeOffset(40, 0, 0, 0, 10_000).y - 40 * MARK_GAZE_MAX_Y) < 1e-9);
  assert.deepEqual(markGazeOffset(40, 50, 50, 50, 50), { x: 0, y: 0 });
});
