import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
export function WorkbenchModal({ label, children, onClose, compact = false, confirmation = false }: { label: string; children: ReactNode; onClose: () => void; compact?: boolean; confirmation?: boolean }) {
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    (root.current?.querySelector<HTMLElement>('[data-modal-initial-focus]') ??
      root.current?.querySelector<HTMLElement>('button, input, textarea, select, [tabindex="0"]'))?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return createPortal(<div className="workbench-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section ref={root} className={`workbench-modal${confirmation ? " workbench-modal--confirmation" : compact ? " workbench-modal--compact" : ""}`} role="dialog" aria-modal="true" aria-label={label} onKeyDown={(event) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
    if (event.key === "Tab") {
      const fields = [...(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])];
      if (event.shiftKey && document.activeElement === fields[0]) { event.preventDefault(); fields.at(-1)?.focus(); }
      else if (!event.shiftKey && document.activeElement === fields.at(-1)) { event.preventDefault(); fields[0]?.focus(); }
    }
  }}><header><h2>{label}</h2><button type="button" aria-label="关闭弹窗" onClick={onClose}>×</button></header>{children}</section></div>, document.body);
}
