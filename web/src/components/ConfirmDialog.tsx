import { useEffect, useState } from "react";
import { WorkbenchModal } from "./WorkbenchModal.js";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** danger: 确认按钮用警示色（红），用于不可逆或高风险操作 */
  variant?: "default" | "danger";
  confirmText?: string;
  busy?: boolean;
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
  busy = false,
  onConfirm,
  onCancel
}: ConfirmDialogProps) {
  const [typedText, setTypedText] = useState("");

  useEffect(() => {
    if (!open) return;
    setTypedText("");
  }, [open, confirmText]);

  if (!open) {
    return null;
  }

  const close = () => { if (!busy) onCancel(); };
  return <WorkbenchModal confirmation label={title} onClose={close}>
    <p className="studio-confirm-dialog__message">{message}</p>
    {confirmText && <label className="studio-confirm-dialog__verify">输入「{confirmText}」确认
      <input data-modal-initial-focus value={typedText} onInput={(event) => setTypedText(event.currentTarget.value)} autoComplete="off" />
    </label>}
    <footer className="workbench-modal__actions">
      <button type="button" className="ghost-button" data-modal-initial-focus={confirmText ? undefined : true} disabled={busy} onClick={close}>{cancelLabel}</button>
      <button type="button" className={variant === "danger" ? "primary-button sc__danger" : "primary-button"}
        disabled={busy || Boolean(confirmText) && typedText !== confirmText}
        onClick={() => { if (!busy && (!confirmText || typedText === confirmText)) onConfirm(); }}>{confirmLabel}</button>
    </footer>
  </WorkbenchModal>;
}
