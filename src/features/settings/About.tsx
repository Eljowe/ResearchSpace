/**
 * About panel (TASKS SETTINGS-IA, UX 12).
 *
 * Names the app, its version, the platform and the folder that holds the
 * library, all read from `app_info`. Browser mode answers `app_info` from the
 * IPC registry's fixture, so the panel has an answer to show there too; only a
 * failing call falls back to a plain sentence.
 *
 * No database schema version is listed: `app_info` returns only
 * `version`/`platform`/`dataDir`, and the only schema version on the wire today
 * is `backup_restore`'s result. Reading it would need a restore or a new Rust
 * command, neither of which belongs in this task.
 */

import { useCallback, useEffect, useState, type JSX } from 'react';
import { messageFor } from '../../lib/errors';
import type { AppInfo } from '../../services/contracts';
import { appInfo, isTauriRuntime } from '../../services/ipc';

type InfoState =
  | { status: 'loading' }
  | { status: 'ready'; info: AppInfo }
  | { status: 'failed'; message: string };

/** Browser mode never reaches Rust, so a failure there is named plainly. */
function failureText(failure: unknown): string {
  return isTauriRuntime() ? messageFor(failure) : 'App details need the desktop app.';
}

export default function About(): JSX.Element {
  const [state, setState] = useState<InfoState>({ status: 'loading' });

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      setState({ status: 'ready', info: await appInfo() });
    } catch (failure) {
      setState({ status: 'failed', message: failureText(failure) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="settings" style={{ marginTop: 14 }}>
      <section className="card settings__card" aria-labelledby="settings-about-heading">
        <h2 className="settings__card-title" id="settings-about-heading">
          About
        </h2>
        <p className="settings__card-sub">
          Papers, briefs and notes stay in this folder. No telemetry.
        </p>

        {state.status === 'loading' ? (
          <p className="key-meta" role="status">
            Reading app details…
          </p>
        ) : null}

        {state.status === 'failed' ? (
          <div role="alert" style={{ marginTop: 12 }}>
            <p className="field__hint">{state.message}</p>
            <button
              type="button"
              className="btn btn--sm"
              style={{ marginTop: 8 }}
              onClick={() => void load()}
            >
              Retry
            </button>
          </div>
        ) : null}

        {state.status === 'ready' ? (
          <dl className="settings-about__rows">
            <div className="settings-about__row">
              <dt className="settings-about__label">App</dt>
              <dd className="settings-about__value">researchSpace</dd>
            </div>
            <div className="settings-about__row">
              <dt className="settings-about__label">Version</dt>
              <dd className="settings-about__value mono">{state.info.version}</dd>
            </div>
            <div className="settings-about__row">
              <dt className="settings-about__label">Platform</dt>
              <dd className="settings-about__value">{state.info.platform}</dd>
            </div>
            <div className="settings-about__row">
              <dt className="settings-about__label">Data folder</dt>
              <dd className="settings-about__value mono">{state.info.dataDir}</dd>
            </div>
          </dl>
        ) : null}

        <p className="settings__footnote">Tauri 2, React 19, SQLite (bundled, FTS5) and pdf.js.</p>
      </section>
    </div>
  );
}
