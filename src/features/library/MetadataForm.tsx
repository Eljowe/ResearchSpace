import { useId, useState, type FormEvent } from 'react';
import type { CslItem } from '../../lib/csl/types';
import { deriveColumns, formatAuthorText, parseAuthorText } from '../../lib/csl/derive';
import { errorLike, errorMessage } from '../../lib/errors';
import type { SourceMetadata } from '../../services/contracts';
import { updateSourceMetadata } from '../../services/sources';

export interface MetadataFormProps {
  sourceId: string;
  /** Current CSL for the selected source; the page remounts this form per row. */
  initialCsl: CslItem;
  /** `sources.metadata_incomplete` for the selected row. */
  metadataIncomplete: boolean;
  /** Called after a successful save so the library row can refresh. */
  onSaved?: (source: SourceMetadata) => void;
}

type SaveState =
  | { status: 'idle' }
  | { status: 'saving' }
  | { status: 'saved'; source: SourceMetadata }
  | { status: 'failed'; code: string; message: string };

interface FieldErrors {
  title?: string;
  year?: string;
}

function parseYear(value: string): { year: number | null; error: string | null } {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { year: null, error: null };
  }
  if (!/^\d{1,4}$/.test(trimmed)) {
    return { year: null, error: 'Enter a year such as 2024.' };
  }
  const year = Number.parseInt(trimmed, 10);
  if (year < 1) {
    return { year: null, error: 'The year must be positive.' };
  }
  return { year, error: null };
}

/**
 * Metadata editor for one source.
 *
 * Authors are edited as the same `Family, Given; Family, Given` string the
 * derived column shows (`src/lib/csl/derive.ts`), then parsed back into CSL
 * names. A bad year is reported inline and never sent; a failed save shows the
 * command's error code and a retry, per the app's error contract.
 */
export default function MetadataForm({
  sourceId,
  initialCsl,
  metadataIncomplete,
  onSaved,
}: MetadataFormProps) {
  const fieldId = useId();
  const initialColumns = deriveColumns(initialCsl);
  const [title, setTitle] = useState(initialCsl.title ?? '');
  const [authorsText, setAuthorsText] = useState(formatAuthorText(initialCsl));
  const [yearText, setYearText] = useState(
    initialColumns.year === null ? '' : String(initialColumns.year),
  );
  const [container, setContainer] = useState(initialCsl['container-title'] ?? '');
  const [doi, setDoi] = useState(initialCsl.DOI ?? '');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [state, setState] = useState<SaveState>({ status: 'idle' });

  const incomplete =
    state.status === 'saved' ? state.source.metadataIncomplete : metadataIncomplete;

  const buildCsl = (): CslItem | null => {
    const nextTitle = title.trim();
    const parsedYear = parseYear(yearText);
    const errors: FieldErrors = {};

    if (nextTitle.length === 0) {
      errors.title = 'A title is required.';
    }
    if (parsedYear.error !== null) {
      errors.year = parsedYear.error;
    }

    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      return null;
    }

    const next: CslItem = {
      ...initialCsl,
      id: initialCsl.id ?? sourceId,
      title: nextTitle,
      author: parseAuthorText(authorsText),
    };

    if (container.trim().length > 0) {
      next['container-title'] = container.trim();
    } else {
      delete next['container-title'];
    }

    if (doi.trim().length > 0) {
      next.DOI = doi.trim();
    } else {
      delete next.DOI;
    }

    if (parsedYear.year !== null) {
      next.issued = { 'date-parts': [[parsedYear.year]] };
    } else {
      delete next.issued;
    }

    return next;
  };

  const save = async (): Promise<void> => {
    const csl = buildCsl();
    if (csl === null) return;

    setState({ status: 'saving' });
    try {
      const saved = await updateSourceMetadata({ sourceId, csl });
      setState({ status: 'saved', source: saved });
      onSaved?.(saved);
    } catch (error) {
      const failure = errorLike(error);
      setState({
        status: 'failed',
        code: failure.code,
        message: errorMessage(failure),
      });
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void save();
  };

  const busy = state.status === 'saving';

  return (
    <section
      aria-labelledby={`${fieldId}-heading`}
      className="metadata-editor"
      style={{ display: 'grid', gap: 12 }}
    >
      <div>
        <h2 className="settings__card-title" id={`${fieldId}-heading`}>
          Edit metadata
        </h2>
        <p className="field__hint" role="status">
          {incomplete
            ? 'Incomplete: add an author, year, and venue, DOI, or URL.'
            : 'Metadata is complete for export.'}
        </p>
      </div>

      <form className="field metadata-form" onSubmit={handleSubmit} noValidate>
        <label className="field__label" htmlFor={`${fieldId}-title`}>
          Title
        </label>
        <input
          id={`${fieldId}-title`}
          className="input"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          disabled={busy}
          aria-invalid={fieldErrors.title !== undefined}
          aria-describedby={fieldErrors.title === undefined ? undefined : `${fieldId}-title-error`}
        />
        {fieldErrors.title === undefined ? null : (
          <p className="field__hint" id={`${fieldId}-title-error`} role="alert">
            {fieldErrors.title}
          </p>
        )}

        <label className="field__label" htmlFor={`${fieldId}-authors`}>
          Authors
        </label>
        <input
          id={`${fieldId}-authors`}
          className="input"
          value={authorsText}
          onChange={(event) => setAuthorsText(event.target.value)}
          placeholder="Family, Given; Family, Given"
          disabled={busy}
          aria-describedby={`${fieldId}-authors-hint`}
        />
        <p className="field__hint" id={`${fieldId}-authors-hint`}>
          Separate names with semicolons; a comma splits family from given.
        </p>

        <label className="field__label" htmlFor={`${fieldId}-year`}>
          Year
        </label>
        <input
          id={`${fieldId}-year`}
          className="input"
          value={yearText}
          onChange={(event) => setYearText(event.target.value)}
          inputMode="numeric"
          placeholder="2024"
          disabled={busy}
          aria-invalid={fieldErrors.year !== undefined}
          aria-describedby={fieldErrors.year === undefined ? undefined : `${fieldId}-year-error`}
        />
        {fieldErrors.year === undefined ? null : (
          <p className="field__hint" id={`${fieldId}-year-error`} role="alert">
            {fieldErrors.year}
          </p>
        )}

        <label className="field__label" htmlFor={`${fieldId}-container`}>
          Venue or container
        </label>
        <input
          id={`${fieldId}-container`}
          className="input"
          value={container}
          onChange={(event) => setContainer(event.target.value)}
          placeholder="Journal or conference"
          disabled={busy}
        />

        <label className="field__label" htmlFor={`${fieldId}-doi`}>
          DOI
        </label>
        <input
          id={`${fieldId}-doi`}
          className="input"
          value={doi}
          onChange={(event) => setDoi(event.target.value)}
          placeholder="10.1000/example"
          spellCheck={false}
          disabled={busy}
        />

        <div className="form-row">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save metadata'}
          </button>
        </div>
      </form>

      {state.status === 'saved' ? (
        <p className="library-notice" role="status">
          Saved. Cite key: <code>{state.source.citeKey}</code>
        </p>
      ) : null}

      {state.status === 'failed' ? (
        <div className="library-notice" role="alert">
          <p>
            Save failed ({state.code}): {state.message}
          </p>
          <button type="button" className="btn btn--sm" onClick={() => void save()} disabled={busy}>
            Retry
          </button>
        </div>
      ) : null}
    </section>
  );
}
