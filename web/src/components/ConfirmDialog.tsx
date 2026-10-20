import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** danger: 确认按钮用警示色（红），用于不可逆或高风险操作 */
  variant?: "default" | "danger";
  confirmText?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  variant = "default",
  confirmText,
  onConfirm,
  onCancel
}: ConfirmDialogProps) {
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const confirmInputRef = useRef<HTMLInputElement>(null);
  const [typedText, setTypedText] = useState("");

  useEffect(() => {
    if (!open) return;
    setTypedText("");
    if (confirmText) confirmInputRef.current?.focus();
    else confirmBtnRef.current?.focus();
  }, [open, confirmText]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open) {
    return null;
  }

  return createPortal(
    <div className="studio-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="studio-confirm-title">
      <div className="studio-confirm-dialog__backdrop" onClick={onCancel} />
      <div className="studio-confirm-dialog__panel">
        <h3 id="studio-confirm-title" className="studio-confirm-dialog__title">
          {title}
        </h3>
        <p className="studio-confirm-dialog__message">{message}</p>
        {confirmText && <label className="studio-confirm-dialog__verify">输入「{confirmText}」确认
          <input ref={confirmInputRef} value={typedText} onInput={(event) => setTypedText(event.currentTarget.value)} autoComplete="off" />
        </label>}
        <div className="studio-confirm-dialog__actions">
          <button type="button" className="studio-btn-outline" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            disabled={Boolean(confirmText) && typedText !== confirmText}
            className={variant === "danger" ? "studio-btn-danger-lg" : "studio-btn-primary-lg"}
            onClick={() => { if (!confirmText || typedText === confirmText) onConfirm(); }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
