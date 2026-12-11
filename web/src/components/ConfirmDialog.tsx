'use client';

import React, { useEffect, useId, useRef } from 'react';

function isPointerOutside(e: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect();
  return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
}

function useNativeModalDialog(
  ref: React.RefObject<HTMLDialogElement | null>,
  open: boolean,
  onDismiss: (returnValue: string) => void,
  lightDismiss = true
) {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const closingFromPropRef = useRef(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.returnValue = '';
        dialog.showModal();
      }
    } else if (dialog.open) {
      closingFromPropRef.current = true;
      dialog.returnValue = '';
      dialog.close();
      closingFromPropRef.current = false;
    }
  }, [ref, open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    const handleClose = () => {
      const val = dialog.returnValue;
      dialog.returnValue = '';
      if (closingFromPropRef.current) return;
      dismissRef.current(val);
    };

    dialog.addEventListener('close', handleClose);

    if (lightDismiss && typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = isPointerOutside(e, dialog);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (pressedOutside && isPointerOutside(e, dialog)) {
          dialog.returnValue = '';
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      return () => {
        dialog.removeEventListener('close', handleClose);
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
    };
  }, [ref, lightDismiss]);
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
  children?: React.ReactNode;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = 'تأكيد',
  cancelLabel = 'إلغاء',
  destructive = true,
  busy = false,
  onConfirm,
  onCancel,
  children
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const descId = useId();

  useNativeModalDialog(dialogRef, open, (val) => {
    if (val === 'confirm') {
      void onConfirm();
    } else {
      onCancel();
    }
  });

  const closedByProps = { closedby: 'any' } as Record<string, string>;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      className="w-full max-w-md"
      {...closedByProps}
    >
      <div className="of-card p-6 space-y-4 shadow-2xl" dir="rtl">
        <div className="space-y-1.5">
          <h2 id={titleId} className="text-base font-extrabold text-[var(--ink)]">
            {title}
          </h2>
          {description && (
            <p id={descId} className="text-xs leading-relaxed text-[var(--muted)]">
              {description}
            </p>
          )}
        </div>
        {children}
        <form method="dialog" className="flex justify-end gap-2 pt-1">
          <button
            type="submit"
            value="cancel"
            autoFocus={destructive}
            disabled={busy}
            className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-xs font-bold text-[var(--ink)] hover:bg-[var(--surface-alt)] disabled:opacity-60"
          >
            {cancelLabel}
          </button>
          <button
            type="submit"
            value="confirm"
            autoFocus={!destructive}
            disabled={busy}
            className={`rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-60 ${
              destructive ? 'bg-rose-600 hover:bg-rose-700' : 'bg-[#0C5CA4] hover:bg-[#094a85]'
            }`}
          >
            {busy ? 'جارٍ التنفيذ...' : confirmLabel}
          </button>
        </form>
      </div>
    </dialog>
  );
}

export interface ModalDialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  maxWidthClass?: string;
  children: React.ReactNode;
}

export function ModalDialog({
  open,
  title,
  onClose,
  maxWidthClass = 'max-w-lg',
  children
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  useNativeModalDialog(dialogRef, open, () => {
    onClose();
  });

  const closedByProps = { closedby: 'any' } as Record<string, string>;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className={`w-full ${maxWidthClass}`}
      {...closedByProps}
    >
      <div className="of-card w-full p-6 space-y-4 shadow-2xl max-h-[88dvh] overflow-y-auto" dir="rtl">
        <div className="flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-lg font-extrabold text-[var(--ink)]">
            {title}
          </h2>
          <form method="dialog">
            <button
              type="submit"
              value="close"
              aria-label="إغلاق النافذة"
              className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-bold hover:bg-[var(--surface-alt)]"
            >
              إغلاق ✕
            </button>
          </form>
        </div>
        {open ? children : null}
      </div>
    </dialog>
  );
}
