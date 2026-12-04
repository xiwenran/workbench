import React, { useEffect, useRef, type CSSProperties } from "react";
import { motionReduced } from "../lib/motion.js";

/**
 * 工作台小助手标记：蓝紫圆球加两道白色竖眼，移植自 Grox 的 GrokFace。
 * busy（思考、输出、执行工具中）：轻跳、左右张望、眨眼，眼睛跟随指针几像素；
 * idle（最新一轮回复等可互动位置）：偶尔眨眼，眼睛同样跟随指针；still：较早的历史记录，完全静止。
 * 系统或应用开启减少动态时不播放动画、不跟随指针。没有入场动画，重新渲染不会重放。
 */
export type WorkbenchMarkMood = "idle" | "busy" | "still";

export function WorkbenchMark({ size = 16, mood = "still", className = "", title }: { size?: number; mood?: WorkbenchMarkMood; className?: string; title?: string }) {
  const gazeRef = useRef<HTMLSpanElement | null>(null);
  const follow = mood !== "still";
  useEffect(() => {
    const el = gazeRef.current;
    if (!el || !follow) return;
    return gazeTracker.register(el, size);
  }, [follow, size]);
  return <span className={`workbench-mark workbench-mark--${mood}${className ? ` ${className}` : ""}`} style={{ "--mark-size": `${size}px` } as CSSProperties}
    data-mood={mood} role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
    <span ref={gazeRef} className="workbench-mark__gaze"><span className="workbench-mark__eyes"><span className="workbench-mark__eye" /><span className="workbench-mark__eye" /></span></span>
    <span className="workbench-mark__sparkle" aria-hidden="true" />
  </span>;
}

/**
 * 空状态吉祥物：同步桌面图标方案 A 的深石墨微立体圆球、柔和左上高光、纯白竖眼与右上翡翠绿星芒。
 * 平时轻轻上下浮动并偶尔眨眼；默认眼睛跟随指针向四周看（空状态一直处于可互动的 idle）。
 * 没有指针、系统或应用开启减少动态时眼睛回到正中并静止。样式见 ConversationTimeline.css。
 */
export function WorkbenchMascot({ className = "", size = MASCOT_SIZE, follow = true }: { className?: string; size?: number; follow?: boolean }) {
  const gazeRef = useRef<SVGGElement | null>(null);
  useEffect(() => {
    const el = gazeRef.current;
    if (!el || !follow) return;
    return gazeTracker.register(el, mascotGazeOffset);
  }, [follow]);
  return <span className={`workbench-mascot${className ? ` ${className}` : ""}`} style={{ "--mascot-size": `${size}px` } as CSSProperties} data-follow={follow ? "pointer" : undefined} aria-hidden="true">
    <svg viewBox="0 0 100 100" focusable="false">
      <defs>
        <radialGradient id="wbMascotGraphite" cx="34%" cy="28%" r="68%" fx="32%" fy="24%">
          <stop offset="0%" stopColor="#5A5A62" />
          <stop offset="35%" stopColor="#313136" />
          <stop offset="75%" stopColor="#1D1D20" />
          <stop offset="100%" stopColor="#121214" />
        </radialGradient>
        <linearGradient id="wbMascotSparkle" x1="25%" y1="15%" x2="78%" y2="88%">
          <stop offset="0%" stopColor="#2BE382" />
          <stop offset="55%" stopColor="#07C160" />
          <stop offset="100%" stopColor="#049B4B" />
        </linearGradient>
      </defs>
      <circle className="workbench-mascot__body" cx="50" cy="52" r="46" />
      <path className="workbench-mascot__shine" d="M7.93 53.47A42.1 42.1 0 0 1 51.47 9.93A48 48 0 0 0 7.93 53.47Z" />
      <g ref={gazeRef} className="workbench-mascot__gaze">
        {MASCOT_EYES.map((eye) => <rect key={eye.cx} className="workbench-mascot__eye" x={eye.cx - eye.rx} y={eye.cy - eye.half - eye.rx} width={eye.rx * 2} height={(eye.half + eye.rx) * 2} rx={eye.rx} />)}
      </g>
      <path className="workbench-mascot__sparkle" d="M89 3 Q91.2 13 101 15 Q91.2 17 89 27 Q86.8 17 77 15 Q86.8 13 89 3 Z" />
    </svg>
  </span>;
}

/** 空状态吉祥物默认显示尺寸（px）。 */
export const MASCOT_SIZE = 120;
const MASCOT_BALL = { cx: 50, cy: 52, r: 46 };
/**
 * 两只竖直椭圆眼（画布 100 单位）：宽 10、高 28，中心间距 24，位于球心上方 6 单位，比例参照 WorkbenchMark（眼宽 0.1、眼高 0.3、间距 0.14 倍尺寸）略放大。
 * half 为胶囊直线段一半长度，rx 为圆头半径。
 */
export const MASCOT_EYES = [
  { cx: 38, cy: 46, half: 9, rx: 5 },
  { cx: 62, cy: 46, half: 9, rx: 5 }
] as const;
/** 视线参数（画布单位，120px 显示时 1 单位≈1.2px）：正视在原位，朝指针方向最多偏 RANGE，再收进圆球留 EDGE 边距。 */
export const MASCOT_GAZE_NEUTRAL = { x: 0, y: 0 };
export const MASCOT_GAZE_RANGE = { x: 16, y: 13 };
const MASCOT_GAZE_EDGE = 5;

/** 眼睛整体平移 (x, y) 后是否仍完整留在圆球内。 */
export function mascotEyesInside(x: number, y: number): boolean {
  const limit = MASCOT_BALL.r - MASCOT_GAZE_EDGE;
  return MASCOT_EYES.every((eye) => [1, -1].every((sign) => {
    const ex = eye.cx + x, ey = eye.cy + y + sign * eye.half;
    return Math.hypot(ex - MASCOT_BALL.cx, ey - MASCOT_BALL.cy) + eye.rx <= limit + 1e-9;
  }));
}

/** 吉祥物中心在 (cx, cy)、指针在 (px, py) 时眼睛的偏移（画布单位），保证两只眼不越出圆球。 */
export function mascotGazeOffset(cx: number, cy: number, px: number, py: number): { x: number; y: number } {
  const dx = px - cx, dy = py - cy, dist = Math.hypot(dx, dy);
  const reach = dist < 0.5 ? 0 : Math.min(1, dist / GAZE_REACH_PX);
  const ux = dist < 0.5 ? 0 : dx / dist, uy = dist < 0.5 ? 0 : dy / dist;
  const goal = { x: MASCOT_GAZE_NEUTRAL.x + ux * reach * MASCOT_GAZE_RANGE.x, y: MASCOT_GAZE_NEUTRAL.y + uy * reach * MASCOT_GAZE_RANGE.y };
  if (mascotEyesInside(goal.x, goal.y)) return goal;
  // 从正视位置沿目标方向二分，找到仍在球内的最远点。
  let lo = 0, hi = 1;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (mascotEyesInside(MASCOT_GAZE_NEUTRAL.x + (goal.x - MASCOT_GAZE_NEUTRAL.x) * mid, MASCOT_GAZE_NEUTRAL.y + (goal.y - MASCOT_GAZE_NEUTRAL.y) * mid)) lo = mid; else hi = mid;
  }
  return { x: MASCOT_GAZE_NEUTRAL.x + (goal.x - MASCOT_GAZE_NEUTRAL.x) * lo, y: MASCOT_GAZE_NEUTRAL.y + (goal.y - MASCOT_GAZE_NEUTRAL.y) * lo };
}

/** 眼睛最多偏离中心的距离（按标记尺寸计）。 */
export const MARK_GAZE_MAX_X = 0.12;
export const MARK_GAZE_MAX_Y = 0.08;
const GAZE_REACH_PX = 240;
const GAZE_EASE = 0.16;

/** 中心在 (cx, cy)、尺寸为 size 的标记，指针位于 (px, py) 时眼睛的偏移，限制在椭圆内。 */
export function markGazeOffset(size: number, cx: number, cy: number, px: number, py: number): { x: number; y: number } {
  const dx = px - cx, dy = py - cy, dist = Math.hypot(dx, dy);
  if (dist < 0.5) return { x: 0, y: 0 };
  const reach = Math.min(1, dist / GAZE_REACH_PX);
  return { x: (dx / dist) * reach * size * MARK_GAZE_MAX_X, y: (dy / dist) * reach * size * MARK_GAZE_MAX_Y };
}

type GazeElement = HTMLElement | SVGGElement;
type GazeOffset = (cx: number, cy: number, px: number, py: number) => { x: number; y: number };

/**
 * 全部标记与吉祥物共用一个指针监听和一帧刷新；没有跟随目标时撤掉监听。
 * HTML 标记的偏移单位是 px；SVG 视线层（吉祥物）的偏移单位是所在 SVG 的画布单位。
 */
const gazeTracker = (() => {
  type Target = { el: GazeElement; offset: GazeOffset; x: number; y: number };
  const targets = new Set<Target>();
  let pointer: { x: number; y: number } | null = null;
  let frame = 0;
  let listening = false;
  const schedule = () => { if (!frame && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") frame = window.requestAnimationFrame(tick); };
  const onMove = (event: PointerEvent) => { pointer = { x: event.clientX, y: event.clientY }; schedule(); };
  const onLeave = () => { pointer = null; schedule(); };
  function tick() {
    frame = 0;
    const still = motionReduced();
    let moving = false;
    for (const t of targets) {
      let goal = { x: 0, y: 0 };
      if (pointer && !still) {
        const r = (t.el.parentElement ?? t.el).getBoundingClientRect();
        if (r.width > 0) goal = t.offset(r.left + r.width / 2, r.top + r.height / 2, pointer.x, pointer.y);
      }
      const nx = still ? goal.x : t.x + (goal.x - t.x) * GAZE_EASE;
      const ny = still ? goal.y : t.y + (goal.y - t.y) * GAZE_EASE;
      if (Math.abs(goal.x - nx) > 0.02 || Math.abs(goal.y - ny) > 0.02) moving = true;
      t.x = Math.abs(goal.x - nx) <= 0.02 ? goal.x : nx;
      t.y = Math.abs(goal.y - ny) <= 0.02 ? goal.y : ny;
      t.el.style.transform = t.x || t.y ? `translate3d(${t.x.toFixed(2)}px, ${t.y.toFixed(2)}px, 0)` : "";
    }
    if (moving) schedule();
  }
  function start() {
    if (listening || typeof window === "undefined") return;
    listening = true;
    window.addEventListener("pointermove", onMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    window.addEventListener("blur", onLeave);
  }
  function stop() {
    if (!listening) return;
    listening = false;
    window.removeEventListener("pointermove", onMove);
    document.documentElement.removeEventListener("pointerleave", onLeave);
    window.removeEventListener("blur", onLeave);
    if (frame && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frame);
    frame = 0;
  }
  return {
    register(el: GazeElement, sizeOrOffset: number | GazeOffset) {
      const offset: GazeOffset = typeof sizeOrOffset === "number" ? (cx, cy, px, py) => markGazeOffset(sizeOrOffset, cx, cy, px, py) : sizeOrOffset;
      const target: Target = { el, offset, x: 0, y: 0 };
      targets.add(target); start(); schedule();
      return () => { targets.delete(target); el.style.transform = ""; if (!targets.size) stop(); };
    }
  };
})();
