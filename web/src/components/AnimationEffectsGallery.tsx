import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import catalogData from "../data/animation-effects-catalog.json";
import { WorkbenchModal } from "./WorkbenchModal.js";

type Effect = {
  id: string; pack: string; no: string; width: number; height: number; cycle: number;
  name: Record<string, string>; meaning: Record<string, string>; summary: Record<string, string>;
  use: Record<string, string>; spec: Record<string, string[]>; tags: string[];
};
type Pack = { pack: string; title: Record<string, string> };
const catalog = catalogData as { elements: Effect[]; packs: Pack[]; count: number };
type MotionPack = { cells: Array<(ctx: CanvasRenderingContext2D, width: number, height: number, time: number) => void> };
declare global { interface Window { MotionPrompt?: { packs: Record<string, MotionPack> } } }

let loadPromise: Promise<void> | null = null;
function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("动画示例文件加载失败"));
    document.head.appendChild(script);
  });
}
function loadEffects(): Promise<void> {
  if (!loadPromise) loadPromise = loadScript("/animation-effects/runtime.js")
    .then(() => Promise.all(catalog.packs.map((pack) => loadScript(`/animation-effects/packs/${pack.pack}/pack.js`))).then(() => {}))
    .catch((error) => { loadPromise = null; throw error; });
  return loadPromise;
}

function EffectCanvas({ effect, ready }: { effect: Effect; ready: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!ready) return;
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    const cell = window.MotionPrompt?.packs[effect.pack]?.cells[Number(effect.no) - 1];
    if (!canvas || !context || !cell) return;
    let visible = false;
    let frame = 0;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    const paint = (now: number) => {
      if (!visible) return;
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.save();
      try { cell(context, effect.width, effect.height, reduced ? effect.cycle * 0.4 : ((now - start) / 1000) % effect.cycle); }
      catch { /* A broken upstream example leaves its card empty; other cards keep running. */ }
      context.restore();
      if (!reduced) frame = requestAnimationFrame(paint);
    };
    const observer = new IntersectionObserver((entries) => {
      visible = Boolean(entries[0]?.isIntersecting);
      cancelAnimationFrame(frame);
      if (visible) frame = requestAnimationFrame(paint);
    }, { threshold: 0.05 });
    observer.observe(canvas);
    return () => { visible = false; cancelAnimationFrame(frame); observer.disconnect(); };
  }, [effect, ready]);
  return <canvas ref={canvasRef} width={effect.width} height={effect.height} aria-label={`${effect.name["zh-Hans"]}动态预览`} />;
}

export function AnimationEffectsGallery({ onChoose }: { onChoose: (effect: Effect) => void }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [pack, setPack] = useState("all");
  const [detail, setDetail] = useState<Effect | null>(null);
  const galleryRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [cardWidth, setCardWidth] = useState(230);
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const measure = () => {
      const width = node.clientWidth;
      const rows = galleryRef.current?.closest(".third-party-skills")?.querySelector(".conversation__empty") && window.innerHeight >= 850 ? 3 : 2;
      const preferred = Math.max(1, Math.min(7, Math.floor((width + 10) / 190)));
      const rowHeight = (node.clientHeight - 18) / rows;
      const maxWidthForTwoRows = Math.max(96, (rowHeight - 52) * 539 / 208);
      const neededForHeight = Math.ceil((width + 6) / (maxWidthForTwoRows + 10));
      const columns = Math.min(7, Math.max(preferred, neededForHeight));
      const next = Math.max(96, Math.floor((width - 4 - (columns - 1) * 10) / columns));
      setCardWidth((current) => current === next ? current : next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => { let active = true; void loadEffects().then(() => { if (active) setReady(true); }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); }); return () => { active = false; }; }, []);
  useEffect(() => { if (scrollRef.current) scrollRef.current.scrollLeft = 0; }, [pack, query]);
  useEffect(() => {
    const node = scrollRef.current;
    const gallery = galleryRef.current;
    if (!node || !gallery) return;
    const wheel = (event: globalThis.WheelEvent) => {
      if (node.scrollWidth <= node.clientWidth) return;
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      node.scrollLeft += delta;
      event.preventDefault();
    };
    gallery.addEventListener("wheel", wheel, { passive: false });
    return () => gallery.removeEventListener("wheel", wheel);
  }, []);
  const filtered = useMemo(() => catalog.elements.filter((effect) => {
    if (pack !== "all" && effect.pack !== pack) return false;
    const term = query.trim().toLocaleLowerCase();
    return !term || [effect.id, effect.name["zh-Hans"], effect.name.en, effect.meaning["zh-Hans"], ...effect.tags].some((value) => value?.toLocaleLowerCase().includes(term));
  }), [pack, query]);
  return <section ref={galleryRef} className="animation-gallery" aria-label="动画效果图库">
    <header className="animation-gallery__header"><div><h2>效果图库</h2><p>来源：Motion Prompt · Shohei Ohtaki · MIT</p></div><span>{filtered.length} / {catalog.count}</span></header>
    <div className="animation-gallery__tools"><div className="animation-gallery__packs" role="group" aria-label="效果分类"><button className={pack === "all" ? "is-active" : ""} onClick={() => setPack("all")}>全部</button>{catalog.packs.map((item) => <button key={item.pack} className={pack === item.pack ? "is-active" : ""} onClick={() => setPack(item.pack)}>{item.title["zh-Hans"]}</button>)}</div><input type="search" aria-label="搜索动画效果" placeholder="搜索名称或编号" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
    {error && <p role="alert">{error}。请重新打开页面。</p>}
    <div ref={scrollRef} className="animation-gallery__scroll" tabIndex={0} aria-label="效果卡片，可用鼠标滚轮或方向键浏览">
      <div className="animation-gallery__cards" style={{ gridAutoColumns: `${cardWidth}px` }}>{filtered.map((effect) => <button type="button" className="animation-gallery__card" key={effect.id} onClick={() => setDetail(effect)}><span className="animation-gallery__canvas"><EffectCanvas effect={effect} ready={ready} /></span><span className="animation-gallery__card-text"><strong>#{effect.id}　{effect.name["zh-Hans"]}</strong><small>{effect.meaning["zh-Hans"]}</small></span></button>)}</div>
      {!filtered.length && <p className="animation-gallery__empty">没有匹配的效果，试试其他名称或编号。</p>}
    </div>
    {detail && <WorkbenchModal label={`#${detail.id} ${detail.name["zh-Hans"]}`} onClose={() => setDetail(null)}><div className="animation-gallery__detail"><div className="animation-gallery__detail-canvas"><EffectCanvas effect={detail} ready={ready} /></div><p>{detail.summary["zh-Hans"]}</p><p><strong>适用场景：</strong>{detail.use["zh-Hans"]}</p><details><summary>查看实现规格</summary><ul>{detail.spec["zh-Hans"].map((line, index) => <li key={index}>{line}</li>)}</ul></details><button type="button" className="primary-button" onClick={() => { onChoose(detail); setDetail(null); }}>选用 #{detail.id}</button></div></WorkbenchModal>}
  </section>;
}
