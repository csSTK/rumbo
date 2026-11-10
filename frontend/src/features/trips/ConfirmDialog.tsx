import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import "./create-trip-sheet.css";

interface Props {
  title: string;
  message: string;
  /** Label of the destructive button. */
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Bottom sheet that asks before a destructive action; Cancel has focus so Enter never deletes. */
export function ConfirmDialog({ title, message, confirmLabel, onConfirm, onCancel }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return createPortal(
    <div className="sheet-backdrop" onClick={onCancel}>
      <div
        className="sheet"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-title" className="sheet__title">
          {title}
        </h2>
        <p id="confirm-message" className="sheet__text">
          {message}
        </p>
        <div className="sheet__actions">
          <button
            ref={cancelRef}
            type="button"
            className="sheet__button sheet__button--quiet"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button type="button" className="sheet__button sheet__button--danger" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
