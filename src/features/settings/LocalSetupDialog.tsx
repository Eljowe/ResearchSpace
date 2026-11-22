/**
 * Confirmation shown before any local download starts.
 *
 * The Settings card and this dialog split the work: the card knows the stages
 * and starts the actions, while this dialog explains the one-time download with
 * the same size helpers the card uses, so the copy cannot drift from the facts.
 * Nothing is downloaded unless "Start setup" is pressed.
 */

import {
  useEffect,
  useId,
  useRef,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { approxModelDownloadBytes, approxSetupDiskGb, formatBytes } from './localSetupModel';

export interface LocalSetupDialogProps {
  /** The model the setup pulls. */
  model: string;
  /** True when the pinned runtime is downloaded too (the first setup). */
  includesRuntime: boolean;
  /** The pinned runtime archive size for this platform, in bytes. */
  runtimeArchiveBytes: number;
  onConfirm: () => void;
  onClose: () => void;
}

// Mirrors DuplicateDialog: same backdrop, panel, width and scrolling.
const dialogStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 14,
  width: 'min(560px, 100%)',
  maxHeight: 'calc(100vh - 48px)',
  padding: '18px 20px 16px',
  overflowY: 'auto' as const,
  border: '1px solid var(--line-strong)',
  borderRadius: 'var(--radius-lg)',
  background: 'var(--panel)',
  boxShadow: 'var(--shadow-card)',
};

const backdropStyle = {
  position: 'fixed' as const,
  inset: 0,
  zIndex: 60,
  display: 'grid',
  placeItems: 'center',
  padding: 24,
  overflowY: 'auto' as const,
  background: 'rgba(4, 6, 9, 0.62)',
};

export default function LocalSetupDialog({
  model,
  includesRuntime,
  runtimeArchiveBytes,
  onConfirm,
  onClose,
}: LocalSetupDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const baseId = useId();
  const titleId = `local-setup-title-${baseId}`;
  const bodyId = `local-setup-body-${baseId}`;

  const runtimeSize = formatBytes(runtimeArchiveBytes);
  const modelBytes = approxModelDownloadBytes(model);
  const diskGb = approxSetupDiskGb(model, runtimeArchiveBytes);

  // Focus lands on Start so Enter confirms; focus returns to the trigger on close.
  useEffect(() => {
    const previous = document.activeElement;
    startRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab') return;

    const root = dialogRef.current;
    if (root === null) return;

    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.offsetParent !== null || element === document.activeElement);

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (first === undefined || last === undefined) return;

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div style={backdropStyle}>
      <div
        ref={dialogRef}
        style={dialogStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
      >
        <h2 style={{ marginTop: 2, fontSize: 16, fontWeight: 640 }} id={titleId}>
          {includesRuntime ? 'Set up the local model?' : `Download ${model}?`}
        </h2>

        <div id={bodyId} style={{ display: 'grid', gap: 10 }}>
          <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 6 }}>
            {includesRuntime ? (
              <li>The Ollama runtime, about {runtimeSize}, downloaded once from GitHub.</li>
            ) : null}
            <li>
              {modelBytes === null ? (
                <>
                  The model <span className="mono">{model}</span>, downloaded once from the Ollama
                  registry; its size depends on the variant, and a 4B model is about 2.5 GB.
                </>
              ) : (
                <>
                  The model <span className="mono">{model}</span>, about {formatBytes(modelBytes)},
                  downloaded once from the Ollama registry.
                </>
              )}
            </li>
            <li>Then the app starts a private server on this computer and uses it for briefs.</li>
          </ol>

          <p className="field__hint" style={{ margin: 0 }}>
            This is one-time setup: no separate Ollama install and no API key, and the runtime is
            not bundled with the installer.
          </p>
          <p className="field__hint" style={{ margin: 0 }}>
            {diskGb === null
              ? 'Keep about 7 GB free; a larger model needs more. It takes a few minutes on a normal connection.'
              : `Keep about ${diskGb} GB free. It takes a few minutes on a normal connection.`}
          </p>
          <p className="field__hint" style={{ margin: 0 }}>
            Paper text never leaves this computer. You can cancel either download and start setup
            again to resume it; files live under the app’s local data folder.
          </p>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn--sm" onClick={onClose}>
            Not now
          </button>
          <button
            ref={startRef}
            type="button"
            className="btn btn--primary btn--sm"
            onClick={onConfirm}
          >
            Start setup
          </button>
        </div>
      </div>
    </div>
  );
}
