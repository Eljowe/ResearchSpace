/**
 * Notes feature data access.
 *
 * The citation picker needs the real library, not the demo seed: the desktop
 * shell owns `sources.cite_key`, while the browser repository has no such
 * column and derives the key with the same `noteRefSourceFor` helper the
 * note-ref store uses. Keeping the two mappings together means the picker, the
 * unknown-key warning and the exported `.bib` all agree on one key.
 */

import { repository } from '../../db/memory';
import { noteRefSourceFor, noteRefSourcesFor } from '../../lib/anchor/noteRef';
import type { Source } from '../../lib/db/types';
import type { SourceListRow } from '../../services/contracts';
import { isTauriRuntime } from '../../services/ipc';
import { listSources } from '../../services/sources';
import type { CitationSource } from './citationPickerModel';

const AUTHOR_SEPARATOR = '; ';

function authorsFromRow(value: string): string[] {
  return value
    .split(AUTHOR_SEPARATOR)
    .map((author) => author.trim())
    .filter((author) => author.length > 0);
}

/**
 * Desktop row -> picker source. `row.citeKey` is the stored `sources.cite_key`;
 * it is never re-derived here.
 */
export function citationSourceFromRow(row: SourceListRow): CitationSource {
  return {
    id: row.id,
    citeKey: row.citeKey,
    title: row.title,
    authors: authorsFromRow(row.authors),
    year: row.year,
  };
}

/**
 * Browser source -> picker source. The repository stores no cite key, so the
 * canonical derivation used by `services/noteRefs` supplies it; `citeKey` lets
 * a caller pass the collection-aware key from `noteRefSourcesFor`.
 */
export function citationSourceFromSource(
  source: Source,
  citeKey: string = noteRefSourceFor(source).citeKey,
): CitationSource {
  return {
    id: source.id,
    citeKey,
    title: source.title,
    authors: [...source.authors],
    year: source.year,
  };
}

/**
 * Every library paper in the picker's shape.
 *
 * Desktop: `sources_list`, with the stored cite key.
 * Browser: the shared in-memory repository, which is the only library there is.
 */
export async function loadCitationSources(): Promise<CitationSource[]> {
  if (!isTauriRuntime()) {
    const sources = repository.listSources();
    const keys = noteRefSourcesFor(sources);
    return sources.map((source, index) => citationSourceFromSource(source, keys[index]?.citeKey));
  }

  const rows = await listSources();
  return rows.map(citationSourceFromRow);
}
