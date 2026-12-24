import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, ReactNode } from "react";

export type SelectChoice = { value: string; label: string; disabled?: boolean; description?: string; group?: string };
export const SHORT_POPUP_EVENT = "workbench:short-popup";
export type ShortPopupRequest = { trigger: HTMLElement | null; restoreFocus: boolean };
export function requestShortPopup(trigger: HTMLElement | null, restoreFocus = true) {
  document.dispatchEvent(new window.CustomEvent<ShortPopupRequest>(SHORT_POPUP_EVENT, { detail: { trigger, restoreFocus } }));
}
export function WorkbenchSelect({ label, value, options, disabled, onChange, onOpen, title, displayLabel, footer, variant, icon }: {
  label: string; value: string; options: SelectChoice[]; disabled?: boolean; title?: string;
  onChange: (value: string) => void;
  onOpen?: () => void;
  displayLabel?: string; footer?: ReactNode;
  variant?: "toolbar"; icon?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const restoreFocus = useRef(true);
  const [position, setPosition] = useState<CSSProperties>({ left: 0, top: 0, width: 280, maxHeight: 360 });
  function place() {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(variant === "toolbar" ? 300 : 340, window.innerWidth - 24);
    const above = rect.top > window.innerHeight - rect.bottom;
    setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)), ...(above ? { bottom: window.innerHeight - rect.top + 8, top: "auto" } : { top: rect.bottom + 8, bottom: "auto" }), width, maxHeight: Math.max(80, Math.min(360, above ? rect.top - 20 : window.innerHeight - rect.bottom - 20)) });
  }
  useEffect(() => {
    const coordinate = (event: Event) => {
      const next = (event as CustomEvent<ShortPopupRequest>).detail;
      if (next.trigger === trigger.current) return;
      restoreFocus.current = next.trigger === null && next.restoreFocus;
      setOpen(false);
    };
    document.addEventListener(SHORT_POPUP_EVENT, coordinate);
    return () => document.removeEventListener(SHORT_POPUP_EVENT, coordinate);
  }, []);
  useEffect(() => {
    if (!open) return;
    (dialog.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]:not(:disabled), button:not(:disabled)') ?? dialog.current)?.focus({ preventScroll: true });
    const close = () => requestShortPopup(null);
    const scroll = (event: Event) => { if (!dialog.current?.contains(event.target as Node)) close(); };
    const outside = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (dialog.current?.contains(target) || trigger.current?.contains(target)) return;
      requestShortPopup(null, !target?.closest?.("button,input,textarea,select,summary,a,[tabindex]"));
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", scroll, true);
    document.addEventListener("mousedown", outside);
    return () => {
      window.removeEventListener("resize", close); window.removeEventListener("scroll", scroll, true); document.removeEventListener("mousedown", outside);
      if (restoreFocus.current && trigger.current?.isConnected) {
        const closedParent = trigger.current.closest("details:not([open])");
        (closedParent?.querySelector<HTMLElement>("summary") ?? trigger.current).focus({ preventScroll: true });
      }
    };
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const selected = options.find((option) => option.value === value);
  return <>
    <button ref={trigger} className={`workbench-select${variant === "toolbar" ? " workbench-select--toolbar" : ""}`} type="button" value={value} aria-label={label} aria-haspopup="dialog" aria-expanded={open} disabled={disabled} title={title ?? label} onClick={(event) => {
      event.preventDefault();
      if (open) { requestShortPopup(null); return; }
      onOpen?.(); place(); requestShortPopup(trigger.current, false); restoreFocus.current = true; setOpen(true);
    }}>
      {icon && <span className="workbench-select__icon" aria-hidden="true">{icon}</span>}<span className="workbench-select__label">{displayLabel ?? selected?.label ?? (options.length ? "请选择" : "暂无可选项")}</span><svg className="workbench-select__chevron" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
    </button>
    {open && createPortal(<div className="workbench-choice-backdrop">
      <section ref={dialog} role="dialog" tabIndex={-1} aria-label={`选择${label}`} className={`workbench-choice workbench-choice--anchored${variant === "toolbar" ? " workbench-choice--toolbar" : ""}`} style={position} onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); requestShortPopup(null); return; }
        const buttons = [...(dialog.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus(); }
        if (event.key === "Tab" && buttons.length) {
          if (event.shiftKey && index === 0) { event.preventDefault(); buttons.at(-1)?.focus(); }
          else if (!event.shiftKey && index === buttons.length - 1) { event.preventDefault(); buttons[0]?.focus(); }
        }
      }}>
        <div role="listbox" aria-label={label}>{options.map((option, index) => <Fragment key={option.value}>{option.group && option.group !== options[index - 1]?.group && <div className="workbench-choice__group" role="presentation">{option.group}</div>}<button type="button" className="workbench-choice__option" role="option" data-value={option.value} aria-selected={option.value === value} disabled={option.disabled} onClick={() => { if (option.disabled) return; onChange(option.value); requestShortPopup(null); }}>
          <span>{option.label}{option.description && <small>{option.description}</small>}</span><span aria-hidden="true">{option.value === value ? "✓" : ""}</span>
        </button></Fragment>)}</div>
        {footer && <div className="workbench-choice__footer">{footer}</div>}
      </section>
    </div>, document.body)}
  </>;
}
