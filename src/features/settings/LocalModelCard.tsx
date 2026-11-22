/**
 * Settings card: the local model setup (Ollama) behind the Local provider.
 *
 * The desktop shell installs a portable Ollama runtime, starts it, and pulls the
 * selected model. Every step is asynchronous in Rust, so this card polls the
 * three reads once a second only while work is in flight, and stops otherwise.
 * Nothing is bundled with the installer: the first setup downloads the runtime
 * archive for this platform (about 180 MB on macOS, 1.5-1.6 GB on Windows and
 * Linux) and the model (about 2.5 GB) once.
 *
 * `localSetupModel.ts` owns the ordering rules; this file only renders the
 * resulting stage and starts actions. A browser shows that local models need
 * the desktop app instead of calling a downloader that does not exist.
 */

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  LocalModelState,
  LocalRuntimeState,
  LocalServiceStatus,
} from '../../services/contracts';
import { isTauriRuntime } from '../../services/ipc';
import {
  cancelLocalModelPull,
  cancelLocalRuntime,
  getLocalModelState,
  getLocalRuntimeState,
  getLocalServiceStatus,
  installLocalRuntime,
  pullLocalModel,
  startLocalService,
} from '../../services/localRuntime';
import {
  approxModelDownloadBytes,
  archiveBytesFor,
  formatBytes,
  localSetupStage,
  progressPercent,
  setupErrorMessage,
} from './localSetupModel';
import LocalSetupDialog from './LocalSetupDialog';

interface LocalModelCardProps {
  /** The model tag the next run would call; the field value or the default. */
  model: string;
  /**
   * Reports the tags the local service lists after each successful read, so the
   * model selector above updates after a pull. Pass a stable callback.
   */
  onInstalledModels?: (models: readonly string[]) => void;
}

interface ProgressBarProps {
  label: string;
  completed: number;
  total: number;
}

/** An accessible bar with the byte counts in `aria-valuetext`. */
function ProgressBar({ label, completed, total }: ProgressBarProps): JSX.Element {
  const percent = progressPercent(completed, total);
  const valueText = `${formatBytes(completed)} of ${formatBytes(total)} (${percent}%)`;

  return (
    <div style={{ marginTop: 6 }}>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={valueText}
        style={{
          height: 6,
          overflow: 'hidden',
          borderRadius: 3,
          background: 'var(--line)',
        }}
      >
        <div
          style={{
            width: `${percent}%`,
            height: '100%',
            background: 'var(--accent)',
            transition: 'width 250ms ease',
          }}
        />
      </div>
      <p className="key-meta" style={{ marginTop: 4 }}>
        {valueText}
      </p>
    </div>
  );
}

export default function LocalModelCard({
  model,
  onInstalledModels,
}: LocalModelCardProps): JSX.Element {
  const browser = !isTauriRuntime();

  const [runtime, setRuntime] = useState<LocalRuntimeState | null>(null);
  const [service, setService] = useState<LocalServiceStatus | null>(null);
  const [modelState, setModelState] = useState<LocalModelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [confirming, setConfirming] = useState<null | 'setup' | 'pull'>(null);

  const startInFlight = useRef(false);
  const autoStartedVersion = useRef<string | null>(null);
  /** The model tag one "Set up local model" click is setting up, if any. */
  const setupIntent = useRef<string | null>(null);
  /** The tag this intent already auto-pulled, so the effect cannot loop. */
  const autoPulled = useRef<string | null>(null);

  /**
   * Reads all three states. They settle independently: one failed probe keeps
   * the state it had and reports the error, so a transient failure never wipes
   * a visible stage.
   */
  const refresh = useCallback(async () => {
    const [runtimeResult, serviceResult, modelResult] = await Promise.allSettled([
      getLocalRuntimeState(),
      getLocalServiceStatus(),
      getLocalModelState(),
    ]);

    if (runtimeResult.status === 'fulfilled') setRuntime(runtimeResult.value);
    if (modelResult.status === 'fulfilled') setModelState(modelResult.value);
    if (serviceResult.status === 'fulfilled') {
      setService(serviceResult.value);
      onInstalledModels?.(serviceResult.value.models);
    } else {
      setError(setupErrorMessage(serviceResult.reason));
    }
  }, [onInstalledModels]);

  const install = useCallback(async () => {
    setError(null);
    try {
      setRuntime(await installLocalRuntime());
    } catch (failure) {
      setError(setupErrorMessage(failure));
    }
    await refresh();
  }, [refresh]);

  /** One click: install the runtime, start it, then pull this model. */
  const startSetup = useCallback(() => {
    setupIntent.current = model;
    autoPulled.current = null;
    void install();
  }, [install, model]);

  const cancelInstall = useCallback(async () => {
    setupIntent.current = null;
    setError(null);
    try {
      setRuntime(await cancelLocalRuntime());
    } catch (failure) {
      setError(setupErrorMessage(failure));
    }
    await refresh();
  }, [refresh]);

  const pull = useCallback(async () => {
    setError(null);
    try {
      setModelState(await pullLocalModel(model));
    } catch (failure) {
      setError(setupErrorMessage(failure));
    }
    await refresh();
  }, [model, refresh]);

  const cancelPull = useCallback(async () => {
    setupIntent.current = null;
    setError(null);
    try {
      setModelState(await cancelLocalModelPull());
    } catch (failure) {
      setError(setupErrorMessage(failure));
    }
    await refresh();
  }, [refresh]);

  /** Starting can take about 30 s while the server warms up; never duplicate it. */
  const start = useCallback(async () => {
    if (startInFlight.current) return;
    startInFlight.current = true;
    setStarting(true);
    setError(null);
    try {
      setService(await startLocalService());
    } catch (failure) {
      setError(setupErrorMessage(failure));
    } finally {
      startInFlight.current = false;
      setStarting(false);
      await refresh();
    }
  }, [refresh]);

  const stage = localSetupStage({ browser, runtime, service, modelState, model });

  /** The shown size for this model, or null when the card should not guess one. */
  const modelSize = approxModelDownloadBytes(model);
  const modelSizeText = modelSize === null ? null : formatBytes(modelSize);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const pollActive =
    starting ||
    runtime?.phase === 'downloading' ||
    runtime?.phase === 'extracting' ||
    modelState?.phase === 'pulling';

  // Poll only while a download, unpack, pull or start is in flight; idle keeps
  // no timer alive.
  useEffect(() => {
    if (!pollActive) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [pollActive, refresh]);

  // Once the runtime is ready, try to start the server without a click. The
  // guard is per runtime version, so a failed start stays manual.
  useEffect(() => {
    if (stage.stage !== 'start-service') return;
    const version = runtime?.version ?? 'unversioned';
    if (autoStartedVersion.current === version) return;
    autoStartedVersion.current = version;
    void start();
  }, [stage.stage, runtime?.version, start]);

  const stageModel = stage.stage === 'pull-model' ? stage.model : null;

  // Finishing a "Set up local model" click: the runtime is installed and the
  // server is up, so pull the model the click was for. Never a different tag,
  // and never twice for the same intent.
  useEffect(() => {
    if (stageModel === null) return;
    if (setupIntent.current !== stageModel) return;
    if (autoPulled.current === stageModel) return;
    autoPulled.current = stageModel;
    void pull();
  }, [stageModel, pull]);

  // Ready ends the intent; a cancelled install or pull cleared it already. A
  // later "Download model" click is then a plain, user-started pull.
  useEffect(() => {
    if (stage.stage === 'ready') setupIntent.current = null;
  }, [stage.stage]);

  /** The sensible retry for the failed stage. */
  function retrySetup(): void {
    if (runtime?.phase === 'failed') {
      void install();
      return;
    }
    if (modelState?.phase === 'failed' && modelState.model === model) {
      void pull();
      return;
    }
    void start();
  }

  /** Close the dialog, then start the download it was confirming. */
  function confirmStart(): void {
    const action = confirming;
    setConfirming(null);
    if (action === 'setup') startSetup();
    else if (action === 'pull') void pull();
  }

  const modeText =
    stage.stage === 'ready'
      ? stage.mode === 'external'
        ? 'your installed Ollama'
        : "the app's private Ollama"
      : '';

  return (
    <section className="card settings__card" aria-labelledby="local-model-heading">
      <h2 className="settings__card-title" id="local-model-heading">
        Local model (Ollama)
      </h2>
      <p className="settings__card-sub">
        Runs on this machine. No key, and no text leaves the computer.
      </p>

      {stage.stage === 'loading' ? (
        <p className="key-meta" role="status" style={{ marginTop: 12 }}>
          Checking the local model setup…
        </p>
      ) : null}

      {stage.stage === 'unsupported' ? (
        <p className="key-meta" role="status" style={{ marginTop: 12 }}>
          Local models need the desktop app.
        </p>
      ) : null}

      {stage.stage === 'install-runtime' ? (
        <div style={{ marginTop: 12 }}>
          <p className="field__hint">
            One action downloads the runtime and the model, then starts a private server. Nothing is
            bundled with the installer and there is no separate Ollama install or key.
          </p>
          <div className="form-row" style={{ marginTop: 12 }}>
            <button type="button" className="btn btn--sm" onClick={() => setConfirming('setup')}>
              Set up local model
            </button>
          </div>
        </div>
      ) : null}

      {stage.stage === 'installing-runtime' ? (
        <div style={{ marginTop: 12 }}>
          <p className="key-meta" role="status" style={{ marginTop: 0 }}>
            {stage.phase === 'extracting' ? 'Unpacking it' : 'Downloading the runtime'}
          </p>
          <ProgressBar
            label={
              stage.phase === 'extracting' ? 'Unpacking the runtime' : 'Downloading the runtime'
            }
            completed={stage.completed}
            total={stage.total}
          />
          <div className="form-row" style={{ marginTop: 10 }}>
            <button type="button" className="btn btn--sm" onClick={() => void cancelInstall()}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {stage.stage === 'start-service' ? (
        <div style={{ marginTop: 12 }}>
          <p className="key-meta" role="status" style={{ marginTop: 0 }}>
            {starting
              ? 'Starting the local model server…'
              : 'The runtime is ready. Start the local model server to continue.'}
          </p>
          <div className="form-row" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => void start()}
              disabled={starting}
            >
              Start server
            </button>
          </div>
        </div>
      ) : null}

      {stage.stage === 'pull-model' ? (
        <div style={{ marginTop: 12 }}>
          <p className="field__hint">
            <span className="mono">{stage.model}</span> is not installed yet. The download is
            {modelSizeText === null
              ? ' stored under the app\u2019s local data folder; a 4B model is about 2.5 GB.'
              : ` about ${modelSizeText} and is stored under the app\u2019s local data folder.`}{' '}
            If it stops, retrying the download is the only way to resume it.
          </p>
          <div className="form-row" style={{ marginTop: 12 }}>
            <button type="button" className="btn btn--sm" onClick={() => setConfirming('pull')}>
              {modelSizeText === null
                ? `Download ${stage.model}`
                : `Download ${stage.model} (about ${modelSizeText})`}
            </button>
          </div>
        </div>
      ) : null}

      {stage.stage === 'pulling-model' ? (
        <div style={{ marginTop: 12 }}>
          <p className="key-meta" role="status" style={{ marginTop: 0 }}>
            Downloading <span className="mono">{stage.model}</span>
          </p>
          <ProgressBar
            label={`Downloading ${stage.model}`}
            completed={stage.completed}
            total={stage.total}
          />
          <div className="form-row" style={{ marginTop: 10 }}>
            <button type="button" className="btn btn--sm" onClick={() => void cancelPull()}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {stage.stage === 'ready' ? (
        <div style={{ marginTop: 12 }}>
          <p className="key-meta" role="status" style={{ marginTop: 0 }}>
            Ready — <span className="mono">{stage.model}</span> via{' '}
            <span className="mono">{stage.endpoint}</span>
          </p>
          <p className="key-meta">
            Served by {modeText}
            {stage.version !== undefined ? ` (${stage.version})` : ''}.
          </p>
          <p className="key-meta">
            Installed models:{' '}
            {service !== null && service.models.length > 0
              ? service.models.join(', ')
              : 'none yet.'}
          </p>
          <div className="form-row" style={{ marginTop: 10 }}>
            <button type="button" className="btn btn--sm" onClick={() => void refresh()}>
              Check again
            </button>
          </div>
        </div>
      ) : null}

      {stage.stage === 'failed' ? (
        <div style={{ marginTop: 12 }}>
          <p className="key-meta" role="alert" style={{ marginTop: 0 }}>
            {stage.message}
          </p>
          <div className="form-row" style={{ marginTop: 10 }}>
            <button type="button" className="btn btn--sm" onClick={retrySetup}>
              Try again
            </button>
          </div>
        </div>
      ) : null}

      {stage.stage === 'cancelled' ? (
        <div style={{ marginTop: 12 }}>
          <p className="key-meta" role="status" style={{ marginTop: 0 }}>
            Setup stopped. Start it again when you are ready.
          </p>
          <div className="form-row" style={{ marginTop: 10 }}>
            <button type="button" className="btn btn--sm" onClick={() => setConfirming('setup')}>
              Start over
            </button>
          </div>
        </div>
      ) : null}

      {error !== null ? (
        <div className="form-row" style={{ marginTop: 10, alignItems: 'flex-start', gap: 12 }}>
          <p
            className="key-meta"
            role="alert"
            style={{ marginTop: 0, flex: 1, color: 'var(--danger)' }}
          >
            {error}
          </p>
          <button type="button" className="btn btn--sm" onClick={() => void refresh()}>
            Check again
          </button>
        </div>
      ) : null}

      {confirming !== null ? (
        <LocalSetupDialog
          model={model}
          includesRuntime={confirming === 'setup'}
          runtimeArchiveBytes={archiveBytesFor(runtime)}
          onConfirm={confirmStart}
          onClose={() => setConfirming(null)}
        />
      ) : null}
    </section>
  );
}
