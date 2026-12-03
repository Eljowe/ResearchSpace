import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { CslItem } from '../../lib/csl/types';
import { deriveColumns, formatAuthorText, parseAuthorText } from '../../lib/csl/derive';
import { errorLike, errorMessage } from '../../lib/errors';
import type { SourceMetadata } from '../../services/contracts';
import { updateSourceMetadata } from '../../services/sources';
import { draftBase, metadataFormKey } from './draftModel';

/** The form's five fields, as the page keeps them while the paper is deselected. */
export interface MetadataDraft {
  title: string;
  authorsText: string;
  yearText: string;
  container: string;
  doi: string;
}

export interface MetadataFormProps {
  sourceId: string;
  /** Current CSL for the selected source; the page remounts this form per row. */
  initialCsl: CslItem;
  /** `sources.metadata_incomplete` for the selected row. */
  metadataIncomplete: boolean;
  /**
   * Unsaved fields restored when the paper is selected again. The page drops it
   * when the saved metadata moved since the draft began.
   */
  initialDraft?: MetadataDraft;
  /** Called on every edit, with the base the form was mounted against. */
  onDraftChange?: (draft: MetadataDraft, base: string) => void;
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

/** The initial fields for a CSL record: the same derivation the table uses. */
export function draftFromCsl(csl: CslItem): MetadataDraft {
  const columns = deriveColumns(csl);
  return {
    title: csl.title ?? '',
    authorsText: formatAuthorText(csl),
    yearText: columns.year === null ? '' : String(columns.year),
    container: csl['container-title'] ?? '',
    doi: csl.DOI ?? '',
  };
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
  initialDraft,
  onDraftChange,
  onSaved,
}: MetadataFormProps) {
  const fieldId = useId();
  const [draft, setDraft] = useState<MetadataDraft>(() => initialDraft ?? draftFromCsl(initialCsl));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [state, setState] = useState<SaveState>({ status: 'idle' });

  // The page's map outlives this form; the ref keeps the latest callback without
  // re-creating the field handlers on every parent render.
  const draftChangeRef = useRef(onDraftChange);
  draftChangeRef.current = onDraftChange;

  // Pin the draft to the saved CSL this form was opened with. The page keeps the
  // form mounted while only the saved data changes, so reading the base later
  // would re-base these older fields onto the newer save.
  const currentKey = metadataFormKey(sourceId, initialCsl);
  const latestCsl = useRef(initialCsl);
  latestCsl.current = initialCsl;
  const sessionRef = useRef({ key: currentKey, base: draftBase(initialCsl) });

  useEffect(() => {
    if (currentKey === sessionRef.current.key) return;
    // The saved data moved underneath the form: take the new fields and drop
    // the old draft rather than handing it back later over the newer record.
    sessionRef.current = { key: currentKey, base: draftBase(latestCsl.current) };
    // `cslFromSource` has no DOI/URL column, so a freshly derived draft cannot
    // represent one the user just saved; keep the form's DOI rather than
    // blanking it over a save whose own refresh moved the CSL.
    setDraft((previous) => {
      const next = draftFromCsl(latestCsl.current);
      return next.doi.length === 0 ? { ...next, doi: previous.doi } : next;
    });
    setFieldErrors({});
  }, [currentKey]);

  const update = (patch: Partial<MetadataDraft>): void => {
    const next = { ...draft, ...patch };
    setDraft(next);
    draftChangeRef.current?.(next, sessionRef.current.base);
  };

  const { title, authorsText, yearText, container, doi } = draft;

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
          onChange={(event) => update({ title: event.target.value })}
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
          onChange={(event) => update({ authorsText: event.target.value })}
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
          onChange={(event) => update({ yearText: event.target.value })}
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
          onChange={(event) => update({ container: event.target.value })}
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
          onChange={(event) => update({ doi: event.target.value })}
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
