import { useRef, useState } from "react";
import { getNativeBridge } from "../lib/native-bridge.js";

export function WorkbenchFileField({ label, ariaLabel, buttonText, selection, hint, accept, multiple, directory, disabled, compact, defaultPath, onFiles, onPickedPath }: {
  label?: string; ariaLabel?: string; buttonText: string; selection?: string; hint?: string;
  accept?: string; multiple?: boolean; directory?: boolean; disabled?: boolean; compact?: boolean;
  defaultPath?: string;
  onFiles: (files: File[]) => void;
  onPickedPath?: (directory: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState("");
  const shownSelection = selection ?? picked;
  async function open() {
    const bridge = getNativeBridge();
    if (bridge?.selectInput) {
      const image = !accept || /image|png|jpe?g|webp|bmp|tiff?/i.test(accept);
      const result = await bridge.selectInput({ mode: directory ? "directory" : "files", title: buttonText, defaultPath, accept, multiple, maxBytes: image && !/\.(ppt|pptx|pptm|doc|docx|docm|mp4|mov|m4v|avi|mkv|webm|mp3|wav|m4a)/i.test(accept ?? "") ? 20 * 1024 * 1024 : 512 * 1024 * 1024 });
      if (!result?.files.length) return;
      if (result.directory) onPickedPath?.(result.directory);
      const files = result.files.map(entry => {
        const file = new File([entry.data], entry.name);
        Object.defineProperty(file, "webkitRelativePath", { value: entry.relativePath });
        return file;
      });
      setPicked(directory ? result.directory?.split(/[\\/]/).filter(Boolean).pop() || files[0]!.name : files.length > 1 ? `${files.length} 个文件` : files[0]!.name);
      onFiles(files);
      return;
    }
    picker.current?.click();
  }
  return <div className={compact ? "wb-file wb-file--compact" : "wb-file"}>
    {label && !compact && <span className="wb-file__label">{label}</span>}
    <input ref={picker} aria-label={ariaLabel ?? label ?? buttonText} type="file" accept={accept} multiple={multiple} {...(directory ? { webkitdirectory: "", directory: "" } : {})} hidden disabled={disabled} onChange={event => { const files = Array.from(event.target.files ?? []); if (files.length) { setPicked(directory ? files[0]!.webkitRelativePath.split("/")[0] || files[0]!.name : files.length > 1 ? `${files.length} 个文件` : files[0]!.name); onFiles(files); } event.target.value = ""; }} />
    <div className="wb-file__row">
      <button type="button" className="wb-file__button" disabled={disabled} onClick={() => void open()}>{buttonText}</button>
      {shownSelection && <span className="wb-file__selection" title={shownSelection}>{shownSelection}</span>}
    </div>
    {hint && <p className="wb-file__hint">{hint}</p>}
  </div>;
}

export const collageColorPresets = [
  ["#FFFFFF", "纯白"], ["#F5F5F7", "浅灰"], ["#FAF6EF", "米白"], ["#E8F5EC", "浅绿"],
  ["#E8F0FA", "浅蓝"], ["#FBECEF", "浅粉"], ["#3A3A3C", "深灰"], ["#000000", "纯黑"],
] as const;

export function WorkbenchColorField({ label, value, presets = collageColorPresets, disabled, onChange }: {
  label: string; value: string; presets?: readonly (readonly [string, string])[]; disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const current = value.toUpperCase();
  return <div className="wb-color">
    <span className="wb-color__label">{label}</span>
    <div className="wb-color__swatches">
      {presets.map(([color, name]) => <button type="button" key={color} className="wb-color__swatch" aria-label={name} aria-pressed={current === color.toUpperCase()} title={name} disabled={disabled} style={{ background: color }} onClick={() => onChange(color)} />)}
      <button type="button" className="wb-color__swatch wb-color__swatch--custom" aria-label="自定义颜色" title="自定义颜色" disabled={disabled} style={{ background: current }} onClick={() => picker.current?.click()}>+</button>
    </div>
    <input ref={picker} aria-label={label} type="color" hidden value={value} disabled={disabled} onChange={event => onChange(event.target.value)} />
    <span className="wb-color__value">{current}</span>
  </div>;
}
