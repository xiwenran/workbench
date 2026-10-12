import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type SelectChoice = { value: string; label: string; disabled?: boolean; description?: string };
export function WorkbenchSelect({ label, value, options, disabled, onChange, title }: {
  label: string; value: string; options: SelectChoice[]; disabled?: boolean; title?: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]:not(:disabled), button:not(:disabled)')?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const selected = options.find((option) => option.value === value);
  return <>
    <button ref={trigger} className="workbench-select" type="button" value={value} aria-label={label} aria-haspopup="dialog" aria-expanded={open} disabled={disabled} title={title ?? label} onClick={() => setOpen(true)}>
      <span>{selected?.label ?? "尚未取得"}</span><span aria-hidden="true">⌄</span>
    </button>
    {open && createPortal(<div className="workbench-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
      <section ref={dialog} role="dialog" aria-modal="true" aria-label={`选择${label}`} className="workbench-choice" onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); setOpen(false); return; }
        const buttons = [...(dialog.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus(); }
        if (event.key === "Tab" && buttons.length) {
          if (event.shiftKey && index === 0) { event.preventDefault(); buttons.at(-1)?.focus(); }
          else if (!event.shiftKey && index === buttons.length - 1) { event.preventDefault(); buttons[0]?.focus(); }
        }
      }}>
        <header><h2>{label}</h2><button type="button" aria-label="关闭选择" onClick={() => setOpen(false)}>×</button></header>
        <div role="listbox" aria-label={label}>{options.map((option) => <button type="button" className="workbench-choice__option" key={option.value} role="option" data-value={option.value} aria-selected={option.value === value} disabled={option.disabled} onClick={() => { if (option.disabled) return; onChange(option.value); setOpen(false); }}>
          <span>{option.label}{option.description && <small>{option.description}</small>}</span><span aria-hidden="true">{option.value === value ? "✓" : ""}</span>
        </button>)}</div>
      </section>
    </div>, document.body)}
  </>;
}
