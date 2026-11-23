/**
 * The reader's error line (UX section 16).
 *
 * A short sentence chosen from the error code comes first and the command's
 * own message follows it as a secondary paragraph, because that message is
 * often the user-facing explanation (the browser-mode PDF notice, for one).
 * Only diagnostics are folded into "Technical details": the code and any raw
 * `details` string. The `<details>` summary is the only focus stop it adds, so
 * every surface that shows a failure keeps a normal tab order.
 */

import type { ReaderErrorView } from './readerError';
import './reader-error.css';

export interface ReaderErrorNoteProps {
  error: ReaderErrorView;
  /** Layout class from the surface that owns the error (margins, width). */
  className?: string;
}

export function ReaderErrorNote({ error, className }: ReaderErrorNoteProps) {
  const classes = ['reader-error', className ?? ''].filter((name) => name.length > 0).join(' ');
  const hasTechnical = error.code !== null || error.technical !== null;

  return (
    <div className={classes} role="alert">
      <p className="reader-error__summary">{error.summary}</p>
      {error.detail === null ? null : <p className="reader-error__message">{error.detail}</p>}
      {hasTechnical ? (
        <details className="reader-error__details">
          <summary>Technical details</summary>
          {error.code === null ? null : (
            <p className="reader-error__code">
              <span className="mono">{error.code}</span>
            </p>
          )}
          {error.technical === null ? null : (
            <p className="mono reader-error__detail">{error.technical}</p>
          )}
        </details>
      ) : null}
    </div>
  );
}
