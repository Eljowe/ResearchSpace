/**
 * The stack of open modal surfaces.
 *
 * Every dialog used to own a window-level Escape listener, so a DuplicateDialog
 * opened from ImportDialog closed both on one press. Instead each dialog joins
 * this stack: Escape reaches the listener of every open dialog, but only the
 * topmost entry may act, and closing it lets focus fall back to the dialog
 * underneath (each dialog restores the element that was focused when it
 * mounted).
 *
 * `createModalStack` is pure and generic so its ordering logic is unit tested;
 * `dialogStack` and `useEscapeToClose` are the Escape wiring every dialog shares.
 * The module also owns the stack's 0-to-1 and 1-to-0 open transitions
 * (`subscribeDialogOpen`, reported by `reportDialogOpen`) and
 * `useCloseOnDialogOpen`, which a popover uses to close when a dialog opens
 * above it.
 */

import { useEffect, useRef } from 'react';

export type ModalCloser = () => void;

export interface ModalStack {
  /** Adds a closer; the returned release is safe to call more than once. */
  push(close: ModalCloser): () => void;
  /** The closer of the most recently opened surface, if any. */
  top(): ModalCloser | undefined;
  size(): number;
  /** Closes and removes only the topmost surface; false when empty. */
  closeTop(): boolean;
}

export function createModalStack(onOpenChange?: (open: boolean) => void): ModalStack {
  const closers: ModalCloser[] = [];

  return {
    push(close) {
      closers.push(close);
      if (closers.length === 1) onOpenChange?.(true);
      return () => {
        const index = closers.lastIndexOf(close);
        if (index >= 0) {
          closers.splice(index, 1);
          if (closers.length === 0) onOpenChange?.(false);
        }
      };
    },
    top() {
      return closers[closers.length - 1];
    },
    size() {
      return closers.length;
    },
    closeTop() {
      const close = closers[closers.length - 1];
      if (close === undefined) return false;
      closers.pop();
      if (closers.length === 0) onOpenChange?.(false);
      close();
      return true;
    },
  };
}

type DialogOpenListener = (open: boolean) => void;

const dialogOpenListeners = new Set<DialogOpenListener>();
let dialogOpen = false;

/**
 * Reports 0-to-1 and 1-to-0 transitions of the dialog stack. A popover (the
 * project chip, model menu, add-to-project menu) subscribes while it is open,
 * so a dialog that appears above it — a drag-and-drop import, for instance —
 * closes the popover instead of leaving it stranded behind the backdrop.
 */
export function subscribeDialogOpen(listener: DialogOpenListener): () => void {
  dialogOpenListeners.add(listener);
  return () => {
    dialogOpenListeners.delete(listener);
  };
}

function reportDialogOpen(open: boolean): void {
  if (open === dialogOpen) return;
  dialogOpen = open;
  for (const listener of [...dialogOpenListeners]) {
    try {
      listener(open);
    } catch {
      // A subscriber is a display concern; the stack has already changed.
    }
  }
}

/** The application's one dialog stack; module state on purpose, LIFO by design. */
export const dialogStack: ModalStack = createModalStack(reportDialogOpen);

/**
 * Closes an open popover the moment a dialog opens above it. Subscribes only
 * while the popover is open, so a closed menu costs nothing.
 */
export function useCloseOnDialogOpen(open: boolean, close: ModalCloser): void {
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!open) return undefined;
    return subscribeDialogOpen((dialogOpened) => {
      if (dialogOpened) closeRef.current();
    });
  }, [open]);
}

/**
 * Closes this dialog on Escape only while it is the topmost surface, and
 * releases its slot on unmount.
 */
export function useEscapeToClose(onClose: ModalCloser): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const closer: ModalCloser = () => closeRef.current();
    const release = dialogStack.push(closer);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      // An inner dialog owns the press; this one stays open beneath it.
      if (dialogStack.top() !== closer) return;
      event.preventDefault();
      dialogStack.closeTop();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);
}
