import { useId, useState, type FormEvent } from 'react';
import { describeError } from '../../lib/errors';
import { setSourceTags } from '../../services/tags';
import {
  TAG_DUPLICATE_MESSAGE,
  TAG_LIMIT_MESSAGE,
  TAG_TOO_LONG_MESSAGE,
  addTag,
  removeTag,
} from './tagModel';

export interface TagEditorProps {
  sourceId: string;
  /** Tags of the selected row; the page remounts this editor per source. */
  initialTags: readonly string[];
  /** The uncommitted add-field text restored after a deselection. */
  initialDraft?: string;
  /** Called on every keystroke, so the page can keep the text across a deselection. */
  onDraftChange?: (draft: string) => void;
  /** Called after a successful save so the library rows can refresh. */
  onSaved?: (sourceId: string, tags: string[]) => void;
}

type Feedback = { tone: 'notice' | 'error'; message: string } | null;

/**
 * Tag chips plus an add field for one source.
 *
 * Enter commits a tag; each chip carries its own remove button. The rules come
 * from `tagModel.ts` — a duplicate says "already tagged" inline instead of
 * saving, and a full list reports the 50-tag limit. A failed save restores the
 * previous list and shows the command's message.
 */
export default function TagEditor({
  sourceId,
  initialTags,
  initialDraft,
  onDraftChange,
  onSaved,
}: TagEditorProps) {
  const fieldId = useId();
  const [tags, setTags] = useState<string[]>(() => [...initialTags]);
  const [draft, setDraft] = useState(initialDraft ?? '');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const updateDraft = (value: string): void => {
    setDraft(value);
    onDraftChange?.(value);
  };

  const persist = async (next: string[], previous: string[]): Promise<void> => {
    setSaving(true);
    setTags(next);
    try {
      const saved = await setSourceTags(sourceId, next);
      setTags(saved.tags);
      setFeedback(null);
      onSaved?.(sourceId, saved.tags);
    } catch (error) {
      setTags(previous);
      setFeedback({
        tone: 'error',
        message: `Tags were not saved. ${describeError(error)}`,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (saving) return;

    const result = addTag(tags, draft);

    if (result.outcome === 'empty') {
      setFeedback(null);
      return;
    }
    if (result.outcome === 'duplicate') {
      setFeedback({ tone: 'notice', message: TAG_DUPLICATE_MESSAGE });
      return;
    }
    if (result.outcome === 'limit') {
      setFeedback({ tone: 'error', message: TAG_LIMIT_MESSAGE });
      return;
    }
    if (result.outcome === 'too-long') {
      setFeedback({ tone: 'error', message: TAG_TOO_LONG_MESSAGE });
      return;
    }

    setDraft('');
    onDraftChange?.('');
    void persist(result.tags, tags);
  };

  const handleRemove = (tag: string): void => {
    if (saving) return;
    setFeedback(null);
    void persist(removeTag(tags, tag), tags);
  };

  return (
    <section aria-labelledby={`${fieldId}-heading`} style={{ display: 'grid', gap: 8 }}>
      <h2 className="settings__card-title" id={`${fieldId}-heading`}>
        Tags
      </h2>

      {tags.length === 0 ? (
        <p className="field__hint">No tags yet. Add one below to group this paper.</p>
      ) : (
        <ul
          className="tag-row"
          aria-label={`Tags for this paper (${tags.length})`}
          style={{ listStyle: 'none', margin: 0, padding: 0 }}
        >
          {tags.map((tag) => (
            <li key={tag}>
              <span className="chip chip--static">
                {tag}
                <button
                  type="button"
                  className="btn btn--ghost btn--sm tag-chip__remove"
                  aria-label={`Remove tag ${tag}`}
                  onClick={() => handleRemove(tag)}
                  disabled={saving}
                >
                  ×
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <form className="form-row" onSubmit={handleSubmit}>
        <label className="field__label" htmlFor={`${fieldId}-input`} style={{ flex: '0 0 auto' }}>
          Add tag
        </label>
        <input
          id={`${fieldId}-input`}
          className="input"
          value={draft}
          onChange={(event) => updateDraft(event.target.value)}
          placeholder="e.g. methods"
          autoComplete="off"
          disabled={saving}
          aria-describedby={`${fieldId}-hint`}
          style={{ flex: '1 1 120px', minWidth: 0 }}
        />
        <button
          type="submit"
          className="btn btn--sm"
          disabled={saving || draft.trim().length === 0}
        >
          {saving ? 'Saving…' : 'Add'}
        </button>
      </form>

      <p className="field__hint" id={`${fieldId}-hint`}>
        Press Enter to add. Tags are matched case-insensitively.
      </p>

      {feedback === null ? null : (
        <p
          className="field__hint"
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          style={feedback.tone === 'error' ? { color: 'var(--warning)' } : undefined}
        >
          {feedback.message}
        </p>
      )}
    </section>
  );
}
