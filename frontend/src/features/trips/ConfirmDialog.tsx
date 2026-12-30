import { useRef, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import { useDialogFocus } from "../../shared/ui/useDialogFocus";
import "./create-trip-sheet.css";

interface Props {
  title: string;
  message: string;
  /** Label of the destructive button. */
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** Extra content between the message and the buttons. */
  children?: ReactNode;
  /** Keeps the destructive button disabled, e.g. while a check is still running. */
  confirmDisabled?: boolean;
  /** Lets the caller move focus back to Cancel after an inner action. */
  cancelRef?: RefObject<HTMLButtonElement | null>;
}

/** Bottom sheet that asks before a destructive action; Cancel has focus so Enter never deletes. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  onConfirm,
  onCancel,
  children,
  confirmDisabled,
  cancelRef: externalCancelRef,
}: Props) {
  const { t } = useTranslation("trips");
  const ownCancelRef = useRef<HTMLButtonElement>(null);
  const cancelRef = externalCancelRef ?? ownCancelRef;

  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, { onClose: onCancel, initialFocus: cancelRef });

  return createPortal(
    <div className="sheet-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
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
        {/* Live: the text can change while the dialog is open (a check arrives, the data moved on). */}
        <p id="confirm-message" className="sheet__text" aria-live="polite" aria-atomic="true">
          {message}
        </p>
        {children}
        <div className="sheet__actions">
          <button
            ref={cancelRef}
            type="button"
            className="sheet__button sheet__button--quiet"
            onClick={onCancel}
          >
            {t("confirm.cancel")}
          </button>
          <button
            type="button"
            className="sheet__button sheet__button--danger"
            disabled={confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
