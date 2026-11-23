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
 * `dialogStack` and `useEscapeToClose` are the one wiring the dialogs share.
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

export function createModalStack(): ModalStack {
  const closers: ModalCloser[] = [];

  return {
    push(close) {
      closers.push(close);
      return () => {
        const index = closers.lastIndexOf(close);
        if (index >= 0) closers.splice(index, 1);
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
      close();
      return true;
    },
  };
}

/** The application's one dialog stack; module state on purpose, LIFO by design. */
export const dialogStack: ModalStack = createModalStack();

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
