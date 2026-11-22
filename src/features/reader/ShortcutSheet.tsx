/**
 * The reader's `?` shortcut sheet (UX 15).
 *
 * Non-modal on purpose: it floats over the reader without a backdrop, focus
 * trap or `aria-modal`, so the panes behind it stay usable. The reader owns the
 * open state and the closing keys; this component only renders the list it gets
 * from `shortcuts.ts` and returns focus where it was when it unmounts.
 */

import { useEffect, useRef } from 'react';
import { READER_SHORTCUTS } from './shortcuts';
import './shortcut-sheet.css';

export interface ShortcutSheetProps {
  onClose: () => void;
}

export function ShortcutSheet({ onClose }: ShortcutSheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement;
    // Move focus into the sheet so its Close button is one Tab away, then put
    // it back on the claim row or field the user came from.
    panelRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus();
    };
  }, []);

  return (
    <div className="shortcut-sheet">
      <div
        ref={panelRef}
        className="shortcut-sheet__panel"
        role="dialog"
        aria-labelledby="shortcut-sheet-title"
        tabIndex={-1}
      >
        <div className="shortcut-sheet__head">
          <h2 id="shortcut-sheet-title" className="shortcut-sheet__title">
            Keyboard shortcuts
          </h2>
          <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
            Close
          </button>
        </div>

        <dl className="shortcut-sheet__list">
          {READER_SHORTCUTS.map((shortcut) => (
            <div className="shortcut-sheet__row" key={shortcut.keys}>
              <dt className="shortcut-sheet__keys">{shortcut.keys}</dt>
              <dd className="shortcut-sheet__action">{shortcut.action}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
