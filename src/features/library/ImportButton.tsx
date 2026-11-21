import { useId, useState, type FormEvent } from 'react';
import { UploadIcon } from '../../components/Icons';
import type { ImportResult } from '../../services/contracts';
import { importPdf, importPdfInBrowser } from '../../services/import';
import { isTauriRuntime } from '../../services/ipc';

export interface ImportButtonProps {
  /** Called after a successful import or a duplicate, so the library can refresh. */
  onImported?: (result: ImportResult) => void;
}

type ImportState =
  | { status: 'idle' }
  | { status: 'importing' }
  | { status: 'done'; message: string }
  | { status: 'failed'; message: string };

/**
 * Import control with two modes.
 *
 * The desktop shell accepts an absolute path and runs the Rust import pipeline.
 * A plain browser keeps the existing file-picker flow, backed by the in-memory
 * store; nothing is sent anywhere.
 */
export default function ImportButton({ onImported }: ImportButtonProps) {
  const pathId = useId();
  const [path, setPath] = useState('');
  const [state, setState] = useState<ImportState>({ status: 'idle' });
  const busy = state.status === 'importing';

  const succeed = (result: ImportResult): void => {
    setState({
      status: 'done',
      message:
        result.status === 'duplicate' ? 'That PDF is already in the library.' : 'PDF imported.',
    });
    onImported?.(result);
  };

  const fail = (error: unknown): void => {
    setState({
      status: 'failed',
      message: error instanceof Error ? error.message : 'The PDF could not be imported.',
    });
  };

  const handleDesktopImport = async (): Promise<void> => {
    setState({ status: 'importing' });
    try {
      succeed(await importPdf(path.trim()));
    } catch (error) {
      fail(error);
    }
  };

  const handleBrowserImport = async (): Promise<void> => {
    setState({ status: 'importing' });
    try {
      succeed(await importPdfInBrowser());
    } catch (error) {
      fail(error);
    }
  };

  const message =
    state.status === 'done' ? (
      <p className="library-notice" role="status">
        {state.message}
      </p>
    ) : state.status === 'failed' ? (
      <p className="library-notice" role="alert">
        {state.message}
      </p>
    ) : null;

  if (!isTauriRuntime()) {
    return (
      <div className="field">
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void handleBrowserImport()}
          disabled={busy}
        >
          <UploadIcon size={15} />
          {busy ? 'Reading…' : 'Import PDF'}
        </button>
        <p className="field__hint">PDFs picked in the browser stay in this session.</p>
        {message}
      </div>
    );
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void handleDesktopImport();
  };

  return (
    <form className="field" onSubmit={handleSubmit}>
      <label className="field__label" htmlFor={pathId}>
        PDF path
      </label>
      <div className="form-row">
        <input
          id={pathId}
          className="input"
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder={'C:\\Papers\\E10.pdf'}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          aria-describedby={`${pathId}-hint`}
        />
        <button
          type="submit"
          className="btn btn--primary"
          disabled={busy || path.trim().length === 0}
        >
          <UploadIcon size={15} />
          {busy ? 'Importing…' : 'Import'}
        </button>
      </div>
      <p className="field__hint" id={`${pathId}-hint`}>
        The PDF is copied into the library folder; the original stays where it is.
      </p>
      {message}
    </form>
  );
}
