import { useState, type ReactNode } from "react";
import { WorkbenchModal } from "./WorkbenchModal.js";

export interface PreviewImage { src: string; name: string }

export function ImagePreview({ images, initialIndex = 0, onClose, renderActions }: { images: PreviewImage[]; initialIndex?: number; onClose: () => void; renderActions?: (index: number) => ReactNode }) {
  const [index, setIndex] = useState(initialIndex);
  const [failed, setFailed] = useState(false);
  const image = images[index];
  function move(step: number) { setIndex(value => (value + step + images.length) % images.length); setFailed(false); }
  return <WorkbenchModal label="图片预览" onClose={onClose}>
    <div className="image-preview" onKeyDown={event => {
      if (images.length > 1 && ["ArrowLeft", "ArrowRight"].includes(event.key)) { event.preventDefault(); move(event.key === "ArrowLeft" ? -1 : 1); }
    }}>
      <div className="image-preview__canvas">{image && !failed ? <img key={image.src} src={image.src} alt={image.name} onError={() => setFailed(true)} /> : <p role="alert">图片无法读取，原文件可能已移动或不可访问。</p>}</div>
      <div className="image-preview__controls"><button type="button" className="ghost-button" disabled={images.length < 2} onClick={() => move(-1)}>上一张</button><span>{image?.name}（{index + 1}/{images.length}）</span><button type="button" className="ghost-button" disabled={images.length < 2} onClick={() => move(1)}>下一张</button></div>
      {renderActions?.(index)}
    </div>
  </WorkbenchModal>;
}

export function ImageThumbnails({ images }: { images: PreviewImage[] }) {
  const [index, setIndex] = useState<number | null>(null);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  return <>
    <div className="image-thumbnails">{images.map((image, i) => <button type="button" key={`${image.src}:${i}`} aria-label={`预览图片 ${image.name}`} onClick={() => setIndex(i)}>
      {failed.has(image.src)
        ? <span className="image-thumbnails__unavailable">图片暂不可预览</span>
        : <img src={image.src} alt={image.name} loading="lazy" onError={() => setFailed(current => new Set(current).add(image.src))} />}
    </button>)}</div>
    {index !== null && <ImagePreview images={images} initialIndex={index} onClose={() => setIndex(null)} />}
  </>;
}
