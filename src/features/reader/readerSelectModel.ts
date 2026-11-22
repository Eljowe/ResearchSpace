/**
 * Pure model for the reader chooser: the papers it lists and the search over
 * them.
 *
 * `ReaderSelect` normalises the desktop list rows and the browser repository
 * into `ReaderPaper`, then this module answers one question: which papers match
 * what the user typed. Title, first author and year are the searchable fields;
 * every comparison is case-insensitive.
 */

export interface ReaderPaper {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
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
