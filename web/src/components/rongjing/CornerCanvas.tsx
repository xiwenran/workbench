import { useRef } from "react";
export function CornerCanvas({ background, points, onChange, disabled = false }: { background?: { previewUrl: string; width: number; height: number }; points: number[][]; onChange: (points: number[][]) => void; disabled?: boolean }) {
  const drag = useRef<number | null>(null);
  if (!background) return <div className="rj-canvas rj-canvas--empty">← 点击左侧按钮加载背景图片</div>;
  function position(event: React.PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = Math.min(rect.width / background!.width, rect.height / background!.height);
    return [Math.max(0, Math.min(background!.width - 1, (event.clientX - rect.left - (rect.width - background!.width * scale) / 2) / scale)), Math.max(0, Math.min(background!.height - 1, (event.clientY - rect.top - (rect.height - background!.height * scale) / 2) / scale))];
  }
  return <div className="rj-canvas"><svg aria-label="模板角点画布" role="img" viewBox={`0 0 ${background.width} ${background.height}`} style={{ aspectRatio: `${background.width}/${background.height}` }} onContextMenu={event => { event.preventDefault(); if (!disabled) onChange(points.slice(0, -1)); }} onPointerDown={event => {
    if (disabled || event.button !== 0) return;
    const point = position(event), rect = event.currentTarget.getBoundingClientRect();
    const scale = Math.min(rect.width / background.width, rect.height / background.height);
    const left = rect.left + (rect.width - background.width * scale) / 2;
    const top = rect.top + (rect.height - background.height * scale) / 2;
    if (event.clientX < left || event.clientX > left + background.width * scale || event.clientY < top || event.clientY > top + background.height * scale) return;
    const nearest = points.findIndex(value => Math.hypot((value[0]! - point[0]!) * scale, (value[1]! - point[1]!) * scale) < 18);
    if (nearest >= 0) { drag.current = nearest; event.currentTarget.setPointerCapture?.(event.pointerId); }
    else if (points.length < 4) onChange([...points, point]);
  }} onPointerMove={event => { if (drag.current !== null && !disabled) onChange(points.map((point, index) => index === drag.current ? position(event) : point)); }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
    <image href={background.previewUrl} width={background.width} height={background.height} />
    <polyline points={points.map(point => point.join(",")).join(" ") + (points.length === 4 ? ` ${points[0]!.join(",")}` : "")} fill="none" stroke="#07C160" strokeWidth={Math.max(2, background.width / 450)} />
    {points.map((point, index) => <g key={index}><circle cx={point[0]} cy={point[1]} r={background.width / 100} fill={["#FA5151", "#07C160", "#4080ff", "#ffcc00"][index]} stroke="white" strokeWidth={background.width / 700} /><text x={point[0]} y={point[1]! - background.width / 60} fill="white" textAnchor="middle" fontSize={background.width / 50}>{["TL", "TR", "BR", "BL"][index]}</text></g>)}
  </svg></div>;
}
