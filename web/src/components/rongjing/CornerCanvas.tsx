import { useRef } from "react";
export function CornerCanvas({ background, points, onChange, disabled = false }: { background?: { previewUrl: string; width: number; height: number }; points: number[][]; onChange: (points: number[][]) => void; disabled?: boolean }) {
  const drag = useRef<number | null>(null);
  if (!background) return <div className="rj-canvas rj-canvas--empty">先在左侧选择背景图，再依次点出屏幕的四个角</div>;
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
    {/* 黑白标注：白线压一道半透明黑底，任何照片上都看得清；角点用近黑圆点 + 白描边 + 中文方位 */}
    <polyline points={points.map(point => point.join(",")).join(" ") + (points.length === 4 ? ` ${points[0]!.join(",")}` : "")} fill="none" stroke="rgba(0,0,0,0.45)" strokeWidth={Math.max(4, background.width / 225)} strokeLinejoin="round" />
    <polyline points={points.map(point => point.join(",")).join(" ") + (points.length === 4 ? ` ${points[0]!.join(",")}` : "")} fill="none" stroke="#FFFFFF" strokeWidth={Math.max(2, background.width / 450)} strokeLinejoin="round" />
    {points.map((point, index) => <g key={index}><circle cx={point[0]} cy={point[1]} r={background.width / 100} fill="#1C1C1E" stroke="#FFFFFF" strokeWidth={background.width / 500} /><text x={point[0]} y={point[1]! - background.width / 60} fill="#FFFFFF" stroke="rgba(0,0,0,0.6)" strokeWidth={background.width / 600} paintOrder="stroke" textAnchor="middle" fontSize={background.width / 50}>{["左上", "右上", "右下", "左下"][index]}</text></g>)}
  </svg></div>;
}
