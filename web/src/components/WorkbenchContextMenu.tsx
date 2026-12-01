import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type ContextMenuAction = { id: string; label: string; disabled?: boolean; separatorBefore?: boolean };
export function WorkbenchContextMenu({ anchor, actions, onSelect, onClose, trigger }: {
  anchor: { x: number; y: number }; actions: ContextMenuAction[]; onSelect: (id: string) => void; onClose: () => void;
  trigger?: HTMLElement | null;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(anchor);
  const close = useRef(onClose); close.current = onClose;
  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const box = root.current?.getBoundingClientRect();
    if (box) setPosition({ x: Math.max(8, Math.min(anchor.x, window.innerWidth - box.width - 8)), y: Math.max(8, Math.min(anchor.y, window.innerHeight - box.height - 8)) });
    root.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, [anchor.x, anchor.y]);
  useEffect(() => {
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node) && !trigger?.contains(event.target as Node)) close.current(); };
    const dismiss = () => close.current();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("contextmenu", outside, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true); document.removeEventListener("contextmenu", outside, true);
      window.removeEventListener("resize", dismiss); window.removeEventListener("scroll", dismiss, true);
    };
  }, [trigger]);
  return createPortal(<div ref={root} role="menu" aria-label="会话操作" className="workbench-context-menu" style={{ left: position.x, top: position.y }} onKeyDown={(event) => {
    if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); onClose(); return; }
    const buttons = [...(root.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault(); const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
  }}>{actions.map(action => <div key={action.id}>
    {action.separatorBefore && <div role="separator" className="workbench-context-menu__separator" />}
    <button type="button" role="menuitem" disabled={action.disabled} onClick={() => { if (!action.disabled) { onClose(); onSelect(action.id); } }}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {action.id === "rename" ? <><path d="m4 16 12-12 4 4-12 12H4zM14 6l4 4" /></> : action.id === "pin" ? <><path d="m8 3 8 0-1 7 3 3H6l3-3zM12 13v8" /></> : action.id === "fork" ? <><circle cx="6" cy="5" r="2"/><circle cx="18" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10M18 7c0 5-12 2-12 7"/></> : action.id === "archive" ? <><rect x="4" y="4" width="16" height="4" rx="1"/><path d="M5 8v12h14V8M10 12h4"/></> : action.id === "review" ? <><path d="M5 3h10l4 4v14H5zM15 3v5h4M8 14l2 2 5-5"/></> : <><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></>}
      </svg><span>{action.label}</span>
    </button>
  </div>)}</div>, document.body);
}
