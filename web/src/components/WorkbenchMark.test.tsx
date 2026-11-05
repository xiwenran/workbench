import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { WorkbenchMark, WorkbenchMascot, MARK_GAZE_MAX_X, MARK_GAZE_MAX_Y, MASCOT_GAZE_NEUTRAL, MASCOT_SIZE, markGazeOffset, mascotEyesInside, mascotGazeOffset } from "./WorkbenchMark.js";

const render = (node: React.ReactElement) => parseHTML(`<div>${renderToStaticMarkup(node)}</div>`).document;

test("小助手标记为圆形球体：视线层包住两只眼睛，不再带微笑", () => {
  const doc = render(<WorkbenchMark size={22} mood="busy" />);
  const mark = doc.querySelector(".workbench-mark")!;
  assert.equal(mark.getAttribute("data-mood"), "busy");
  assert.match(mark.getAttribute("style") ?? "", /--mark-size:\s*22px/);
  assert.equal(mark.querySelectorAll(".workbench-mark__gaze > .workbench-mark__eyes > .workbench-mark__eye").length, 2);
  assert.equal(mark.querySelector(".workbench-mark__smile"), null);
  assert.equal(mark.getAttribute("aria-hidden"), "true");
  for (const mood of ["idle", "still"] as const) {
    const other = render(<WorkbenchMark size={22} mood={mood} />).querySelector(".workbench-mark")!;
    assert.equal(other.getAttribute("data-mood"), mood);
    assert.equal(other.querySelectorAll(".workbench-mark__gaze .workbench-mark__eye").length, 2, "idle 与 still 同样带视线层，idle 时跟随指针");
  }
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

test("空状态吉祥物沿用图标的圆球和高光，两只眼睛，不带星芒，装饰性隐藏", () => {
  const doc = render(<WorkbenchMascot />);
  const mascot = doc.querySelector(".workbench-mascot")!;
  assert.equal(mascot.getAttribute("aria-hidden"), "true");
  assert.equal(mascot.querySelectorAll("svg .workbench-mascot__body").length, 1);
  assert.equal(mascot.querySelectorAll("svg .workbench-mascot__shine").length, 1);
  assert.equal(mascot.querySelectorAll("svg .workbench-mascot__eye").length, 2);
});

test("空状态吉祥物默认跟随指针：两只眼包在可平移的视线层里，尺寸放大到 112–128px", () => {
  const mascot = render(<WorkbenchMascot />).querySelector(".workbench-mascot")!;
  assert.equal(mascot.getAttribute("data-follow"), "pointer");
  assert.ok(MASCOT_SIZE >= 112 && MASCOT_SIZE <= 128);
  assert.match(mascot.getAttribute("style") ?? "", new RegExp(`--mascot-size:\\s*${MASCOT_SIZE}px`));
  const gaze = mascot.querySelector("svg .workbench-mascot__gaze")!;
  assert.equal(gaze.tagName.toLowerCase(), "g");
  assert.equal(gaze.getAttribute("transform"), null, "视线层不能自带 transform 属性，否则会被指针偏移覆盖");
  assert.equal(gaze.querySelectorAll(".workbench-mascot__eye").length, 2);
  assert.equal(mascot.querySelector(".workbench-mascot__gaze .workbench-mascot__body"), null);
  assert.equal(mascot.querySelector(".workbench-mascot__gaze .workbench-mascot__shine"), null);
  const eyes = [...gaze.querySelectorAll("rect.workbench-mascot__eye")];
  for (const eye of eyes) {
    assert.ok(Number(eye.getAttribute("height")) > Number(eye.getAttribute("width")) * 2, "眼睛是竖直椭圆");
    assert.equal(eye.closest("[transform]"), null, "眼睛不倾斜");
  }
  const centers = eyes.map((eye) => Number(eye.getAttribute("x")) + Number(eye.getAttribute("width")) / 2);
  assert.ok(Math.abs(centers[0] + centers[1] - 100) < 1e-9, "两眼左右对称");
  assert.ok(Number(eyes[0].getAttribute("y")) + Number(eyes[0].getAttribute("height")) / 2 < 52, "眼睛在球心上方");
  const still = render(<WorkbenchMascot follow={false} size={96} />).querySelector(".workbench-mascot")!;
  assert.equal(still.getAttribute("data-follow"), null);
  assert.match(still.getAttribute("style") ?? "", /--mascot-size:\s*96px/);
});

test("吉祥物视线向四周看：方向随指针变化，偏移明显且两只眼始终留在圆球内", () => {
  const at = (dx: number, dy: number) => mascotGazeOffset(0, 0, dx * 1000, dy * 1000);
  assert.deepEqual(mascotGazeOffset(10, 10, 10, 10), MASCOT_GAZE_NEUTRAL);
  const left = at(-1, 0), right = at(1, 0), up = at(0, -1), down = at(0, 1);
  assert.ok(right.x - left.x >= 20, "左右看的跨度至少 20 个画布单位");
  assert.ok(down.y - up.y >= 16, "上下看的跨度至少 16 个画布单位");
  assert.ok(left.x < MASCOT_GAZE_NEUTRAL.x && right.x > MASCOT_GAZE_NEUTRAL.x);
  assert.ok(up.y < MASCOT_GAZE_NEUTRAL.y && down.y > MASCOT_GAZE_NEUTRAL.y);
  for (let a = 0; a < 360; a += 15) {
    const o = at(Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180));
    assert.ok(mascotEyesInside(o.x, o.y), `角度 ${a}° 时眼睛越出圆球`);
  }
  assert.ok(mascotEyesInside(0, 0), "正视（无指针、减少动态）眼睛在球内");
  assert.ok(Math.abs(left.x + right.x) < 1e-9 && Math.abs(up.y + down.y) < 1e-9, "正视居中，左右、上下对称");
  const near = mascotGazeOffset(0, 0, -24, 0);
  assert.ok(near.x > left.x && near.x < MASCOT_GAZE_NEUTRAL.x, "指针靠近时偏移较小，远处时到达上限");
});
