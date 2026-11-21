/**
 * Library inspector backlinks (TASKS M3-08).
 *
 * Lists the notes whose `note_refs` rows point at the selected paper. The list
 * is source-side only: the notes screen owns the per-note view. A click opens
 * `/notes?note=<id>`, which NotesPage preselects.
 */

import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { IpcError, type BacklinkRowRecord } from '../../services/contracts';
import { backlinksForSource } from '../../services/noteRefs';

type PanelState = 'loading' | 'ready' | 'failed';

function errorText(caught: unknown): string {
  if (caught instanceof IpcError) return `${caught.code}: ${caught.message}`;
  if (caught instanceof Error) return `E_INTERNAL: ${caught.message}`;
  return 'E_INTERNAL: The backlinks request failed.';
}

export interface BacklinksPanelProps {
  sourceId: string;
}

export function BacklinksPanel({ sourceId }: BacklinksPanelProps) {
  const navigate = useNavigate();
  const [state, setState] = useState<PanelState>('loading');
  const [rows, setRows] = useState<BacklinkRowRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    setError(null);

    backlinksForSource(sourceId)
      .then((loaded) => {
        if (cancelled) return;
        setRows(loaded);
        setState('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setRows([]);
        setState('failed');
        setError(errorText(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [sourceId, reloadToken]);

  const retry = useCallback(() => setReloadToken((token) => token + 1), []);

  return (
    <section aria-label="Notes referencing this paper">
      <p className="field__label">Referenced by notes</p>

      {state === 'loading' ? <p className="field__hint">Loading backlinks…</p> : null}

      {state === 'failed' ? (
        <div role="alert">
          <p className="field__hint">Could not load backlinks ({error}).</p>
          <button type="button" className="btn btn--sm" onClick={retry}>
            Retry
          </button>
        </div>
      ) : null}

      {state === 'ready' && rows.length === 0 ? (
        <p className="field__hint">No notes cite this paper yet.</p>
      ) : null}

      {state === 'ready' && rows.length > 0 ? (
        <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'grid', gap: 4 }}>
          {rows.map((row) => (
            <li key={row.noteId}>
              <button
                type="button"
                onClick={() => navigate(`/notes?note=${encodeURIComponent(row.noteId)}`)}
                title={`Open ${row.noteTitle || 'the note'}`}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'baseline',
                  gap: 8,
                  width: '100%',
                  padding: '6px 8px',
                  border: '1px solid var(--line)',
                  borderRadius: 'var(--radius-sm)',
                  background: 'transparent',
                  color: 'var(--fg)',
                  font: 'inherit',
                  fontSize: 11.5,
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                <span style={{ flex: '1 1 140px', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {row.noteTitle || 'Untitled note'}
                </span>
                <span className="mono" style={{ color: 'var(--accent-strong)', fontSize: 10.5 }}>
                  {row.refCount} {row.refCount === 1 ? 'ref' : 'refs'}
                  {row.hasPassage ? ' · passage' : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
