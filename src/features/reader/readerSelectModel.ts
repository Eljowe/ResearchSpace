/**
 * Pure model for the reader chooser: the papers it lists, the scope copy and
 * the search over them.
 *
 * `ReaderSelect` normalises list rows into `ReaderPaper`, then this module
 * answers which papers match what the user typed, which papers are not in the
 * active project yet, and the sentences that name the current scope. Title,
 * first author and year are the searchable fields; every comparison is
 * case-insensitive.
 */

import type { SourceListRow } from '../../services/contracts';

export interface ReaderPaper {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
}

/** One `sources_list` row as the chooser shows it. */
export function paperFromRow(row: SourceListRow): ReaderPaper {
  return {
    id: row.id,
    title: row.title,
    authors: row.authors.split('; ').filter((part) => part.length > 0),
    year: row.year,
  };
}

/** "Ashish Vaswani, Noam Shazeer", or "..., et al." past two authors. */
export function authorLine(authors: readonly string[]): string {
  if (authors.length === 0) return 'Unknown authors';
  if (authors.length <= 2) return authors.join(', ');
  return `${authors[0]}, ${authors[1]} et al.`;
}

/** The line under the chooser's heading for the current scope. */
export function chooserSubtitle(projectName: string | null): string {
  const name = projectName?.trim() ?? '';
  if (name.length === 0) return 'Showing every paper. Choose a project to narrow this list.';
  return `Papers in ${name}. Import one, or add one you already have.`;
}

/** The empty state when the active project has no papers. */
export function emptyProjectMessage(projectName: string): string {
  const name = projectName.trim();
  return name.length === 0 ? 'No papers in this project yet.' : `No papers in ${name} yet.`;
}

/**
 * Papers that are not members of the project, in input order. Duplicates in
 * the input stay duplicated and nothing is mutated.
 */
export function papersNotInProject<T extends { id: string }>(
  papers: readonly T[],
  memberIds: ReadonlySet<string>,
): T[] {
  return papers.filter((paper) => !memberIds.has(paper.id));
}

/**
 * Papers whose title, first author or year contains the query. A blank query
 * keeps the whole list, and the input order is preserved.
 */
export function filterReaderPapers(papers: readonly ReaderPaper[], query: string): ReaderPaper[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...papers];

  return papers.filter((paper) => {
    const firstAuthor = paper.authors[0] ?? '';
    const year = paper.year === null ? '' : String(paper.year);
    return (
      paper.title.toLowerCase().includes(needle) ||
      firstAuthor.toLowerCase().includes(needle) ||
      year.includes(needle)
    );
  });
}
