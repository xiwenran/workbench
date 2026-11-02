import React, { useEffect, useRef, type CSSProperties } from "react";
import { motionReduced } from "../lib/motion.js";

/**
 * 工作台小助手标记：蓝紫圆球加两道白色竖眼，移植自 Grox 的 GrokFace。
 * busy（思考、输出、执行工具中）：轻跳、左右张望、眨眼，眼睛跟随指针几像素；
 * idle：偶尔眨眼；still：历史记录，完全静止。
 * 系统或应用开启减少动态时不播放动画、不跟随指针。没有入场动画，重新渲染不会重放。
 */
export type WorkbenchMarkMood = "idle" | "busy" | "still";

export function WorkbenchMark({ size = 16, mood = "still", className = "", title }: { size?: number; mood?: WorkbenchMarkMood; className?: string; title?: string }) {
  const gazeRef = useRef<HTMLSpanElement | null>(null);
  const follow = mood === "busy";
  useEffect(() => {
    const el = gazeRef.current;
    if (!el || !follow) return;
    return gazeTracker.register(el, size);
  }, [follow, size]);
  return <span className={`workbench-mark workbench-mark--${mood}${className ? ` ${className}` : ""}`} style={{ "--mark-size": `${size}px` } as CSSProperties}
    data-mood={mood} role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
    <span ref={gazeRef} className="workbench-mark__gaze"><span className="workbench-mark__eyes"><span className="workbench-mark__eye" /><span className="workbench-mark__eye" /></span></span>
  </span>;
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

/** 全部标记共用一个指针监听和一帧刷新；没有忙碌标记时撤掉监听。 */
const gazeTracker = (() => {
  type Target = { el: HTMLElement; size: number; x: number; y: number };
  const targets = new Set<Target>();
  let pointer: { x: number; y: number } | null = null;
  let frame = 0;
  let listening = false;
  const schedule = () => { if (!frame && typeof window !== "undefined") frame = window.requestAnimationFrame(tick); };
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
        if (r.width > 0) goal = markGazeOffset(t.size, r.left + r.width / 2, r.top + r.height / 2, pointer.x, pointer.y);
      }
      const nx = still ? goal.x : t.x + (goal.x - t.x) * GAZE_EASE;
      const ny = still ? goal.y : t.y + (goal.y - t.y) * GAZE_EASE;
      if (Math.abs(goal.x - nx) > 0.02 || Math.abs(goal.y - ny) > 0.02) moving = true;
      t.x = Math.abs(goal.x - nx) <= 0.02 ? goal.x : nx;
      t.y = Math.abs(goal.y - ny) <= 0.02 ? goal.y : ny;
      t.el.style.transform = t.x || t.y ? `translate(${t.x.toFixed(2)}px, ${t.y.toFixed(2)}px)` : "";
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
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
  }
  return {
    register(el: HTMLElement, size: number) {
      const target: Target = { el, size, x: 0, y: 0 };
      targets.add(target); start(); schedule();
      return () => { targets.delete(target); el.style.transform = ""; if (!targets.size) stop(); };
    }
  };
})();
