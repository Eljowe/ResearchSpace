/**
 * Export dialog model and run service (TASKS M5-05).
 *
 * Table-driven over the four scopes: what each resolves to, what the dialog
 * counts, and what the file contains. Duplicate derive keys are preserved as-is
 * (collision policy is M5-02); the tests only prove they are counted and written.
 */

import { describe, expect, it } from 'vitest';
import type { Note, Source } from '../../../src/lib/db/types';
import {
  buildExport,
  buildExportFromCsl,
  countFor,
  countForCsl,
  cslRowToExportItem,
  exportFileName,
  FORMAT_OPTIONS,
  formatLabel,
  resolveCslItems,
  resolveItems,
  sourceFromRow,
  sourceToExportItem,
  type ExportFormat,
  type ExportScope,
} from '../../../src/features/export/exportModel';
import type { CslSourceRow, SourceListRow } from '../../../src/services/contracts';
import { ExportError, runExport } from '../../../src/services/export';

function source(
  id: string,
  author: string,
  title: string,
  year: number,
  venue = 'Transactions on Testing',
): Source {
  return {
    id,
    title,
    authors: author.length > 0 ? [author] : [],
    year,
    venue,
    status: 'read',
    tags: [],
    kind: 'pdf',
    addedAt: '2026-01-01T00:00:00.000Z',
  };
}

const sources: Source[] = [
  source('s1', 'Mira Okafor', 'Sparse Routing in Transformer Language Models', 2024),
  source('s2', 'Ashish Vaswani', 'Attention Is All You Need', 2017),
  source(
    's3',
    'Patrick Lewis',
    'Retrieval-Augmented Generation for Knowledge-Intensive Tasks',
    2020,
  ),
  source('s4', 'Alon Halevy', 'The Unreasonable Effectiveness of Data', 2009),
];

function note(id: string, body: string): Note {
  return {
    id,
    title: id,
    body,
    sourceIds: [],
    tags: [],
    updatedAt: '2026-11-20T10:00:00.000Z',
  };
}

const notes: Note[] = [
  note('n1', 'Routing [@okafor2024sparse] and attention [@vaswani2017attention].'),
  note('n2', 'Retrieval first [@lewis2020retrievalaugmented], then [@vaswani2017attention].'),
];

const library: ExportScope = { kind: 'library' };

describe('scope counts', () => {
  it.each<{ label: string; scope: ExportScope; expected: number }>([
    { label: 'whole library', scope: library, expected: 4 },
    { label: 'one-row selection', scope: { kind: 'selection', ids: ['s2'] }, expected: 1 },
    {
      label: 'selection with unknown ids',
      scope: { kind: 'selection', ids: ['s2', 'nope'] },
      expected: 1,
    },
    { label: 'empty selection', scope: { kind: 'selection', ids: [] }, expected: 0 },
    { label: 'collection', scope: { kind: 'collection', ids: ['s1', 's4'] }, expected: 2 },
    { label: 'one cited note', scope: { kind: 'cited', noteIds: ['n1'] }, expected: 2 },
    {
      label: 'two notes, shared keys',
      scope: { kind: 'cited', noteIds: ['n1', 'n2'] },
      expected: 3,
    },
    { label: 'unknown note id', scope: { kind: 'cited', noteIds: ['missing'] }, expected: 0 },
  ])('counts $label', ({ scope, expected }) => {
    expect(countFor(scope, sources, notes)).toBe(expected);
    expect(buildExport(scope, sources, notes, 'apa').count).toBe(expected);
    expect(resolveItems(scope, sources, notes)).toHaveLength(expected);
  });

  it('excludes sources no note cites from the cited-only scope', () => {
    const items = resolveItems({ kind: 'cited', noteIds: ['n1', 'n2'] }, sources, notes);
    expect(items.map((item) => item.id)).toEqual(['s1', 's2', 's3']);
    expect(items.some((item) => item.id === 's4')).toBe(false);
  });

  it('unions keys across notes without duplicating a source', () => {
    const items = resolveItems({ kind: 'cited', noteIds: ['n1', 'n2'] }, sources, notes);
    expect(items.map((item) => item['citation-key'])).toEqual([
      'okafor2024sparse',
      'vaswani2017attention',
      'lewis2020retrievalaugmented',
    ]);
  });

  it('reports cited keys that match no source as skipped', () => {
    const withMiss = [note('n3', 'Known [@okafor2024sparse], unknown [@ghost2099x].')];

    const built = buildExport({ kind: 'cited', noteIds: ['n3'] }, sources, withMiss, 'bibtex');

    expect(built.count).toBe(1);
    expect(built.skipped).toBe(1);
    expect(built.text).toContain('{okafor2024sparse,');
  });

  it('never drops an item for the library or selection scope', () => {
    expect(buildExport(library, sources, notes, 'bibtex').skipped).toBe(0);
    expect(buildExport({ kind: 'selection', ids: ['s1'] }, sources, notes, 'ris').skipped).toBe(0);
  });
});

describe('scope resolution', () => {
  it('derives the same cite key the notes screen uses', () => {
    expect(sourceToExportItem(sources[0]!)['citation-key']).toBe('okafor2024sparse');
    expect(sourceToExportItem(sources[1]!)['citation-key']).toBe('vaswani2017attention');
    expect(sourceToExportItem(sources[2]!)['citation-key']).toBe('lewis2020retrievalaugmented');
  });

  it('maps a source row to a CSL item in repository order', () => {
    const [first] = resolveItems(library, sources, notes);

    expect(first).toMatchObject({
      id: 's1',
      type: 'article-journal',
      title: 'Sparse Routing in Transformer Language Models',
      author: [{ family: 'Okafor', given: 'Mira' }],
      issued: { 'date-parts': [[2024]] },
      'container-title': 'Transactions on Testing',
    });
  });

  it('keeps duplicate derived keys instead of deduping them (M5-02 owns policy)', () => {
    const twin = source('s5', 'Mira Okafor', 'Sparse Routing in Transformer Language Models', 2024);
    const built = buildExport(library, [...sources, twin], notes, 'bibtex');

    expect(built.count).toBe(5);
    expect(built.text.match(/\{okafor2024sparse,/g)).toHaveLength(2);
  });

  it('counts a collection once per paper and ignores unknown ids', () => {
    const scope: ExportScope = { kind: 'collection', ids: ['s1', 's1', 'missing', 's4'] };

    expect(countFor(scope, sources, notes)).toBe(2);
    expect(resolveItems(scope, sources, notes).map((item) => item.id)).toEqual(['s1', 's4']);
  });

  it('builds the same count it showed for the collection scope', () => {
    const scope: ExportScope = { kind: 'collection', ids: ['s2', 's3'] };

    expect(countFor(scope, sources, notes)).toBe(2);
    expect(buildExport(scope, sources, notes, 'apa').count).toBe(2);
  });
});

describe('sourceFromRow', () => {
  const row: SourceListRow = {
    id: 'src-9',
    title: 'A Paper',
    authors: 'Okafor, Mira; Vaswani, Ashish',
    year: 2024,
    container: 'Transactions on Testing',
    readingStatus: 'skimming',
    citeKey: 'okafor2024paper',
    tags: ['ml'],
    metadataIncomplete: false,
    addedAt: '2026-01-02T03:04:05.000Z',
  };

  it('maps a desktop list row onto the export source shape', () => {
    expect(sourceFromRow(row)).toEqual({
      id: 'src-9',
      title: 'A Paper',
      authors: ['Okafor, Mira', 'Vaswani, Ashish'],
      year: 2024,
      venue: 'Transactions on Testing',
      status: 'reading',
      tags: ['ml'],
      kind: 'pdf',
      addedAt: '2026-01-02T03:04:05.000Z',
      doi: null,
    });
  });

  it('leaves a missing container as an empty venue and the DOI empty', () => {
    const mapped = sourceFromRow({ ...row, container: null, authors: '' });

    expect(mapped.venue).toBe('');
    expect(mapped.authors).toEqual([]);
    expect(mapped.doi).toBeNull();
  });

  it.each<{ status: SourceListRow['readingStatus']; expected: Source['status'] }>([
    { status: 'unread', expected: 'queued' },
    { status: 'skimming', expected: 'reading' },
    { status: 'read', expected: 'read' },
  ])('maps the $status reading status to $expected', ({ status, expected }) => {
    expect(sourceFromRow({ ...row, readingStatus: status }).status).toBe(expected);
  });
});

describe('format routing', () => {
  const styleFormats: ExportFormat[] = [
    'apa',
    'chicago-author-date',
    'chicago-notes',
    'ieee',
    'vancouver',
  ];

  it.each(styleFormats)('renders %s through the bibliography renderer', (format) => {
    const built = buildExport(library, sources, notes, format);

    expect(built.text.length).toBeGreaterThan(0);
    expect(built.text).not.toContain('@article{');
    expect(built.text).toContain('Okafor');
  });

  it('renders BibTeX with the stored keys', () => {
    const built = buildExport(library, sources, notes, 'bibtex');

    expect(built.text).toContain('@article{okafor2024sparse,');
    expect(built.text).toContain('@article{vaswani2017attention,');
  });

  it('renders RIS with typed records and terminators', () => {
    const built = buildExport(library, sources, notes, 'ris');

    expect(built.text).toContain('TY  - JOUR');
    expect(built.text.match(/ER  - /g)).toHaveLength(4);
  });

  it('returns an empty document for an empty scope', () => {
    const built = buildExport({ kind: 'selection', ids: [] }, sources, notes, 'bibtex');

    expect(built).toEqual({ text: '', count: 0, skipped: 0 });
  });

  it('lists every supported format with a label and extension', () => {
    expect(FORMAT_OPTIONS).toHaveLength(7);
    expect(FORMAT_OPTIONS.map((option) => option.id)).toEqual([
      'apa',
      'chicago-author-date',
      'chicago-notes',
      'ieee',
      'vancouver',
      'bibtex',
      'ris',
    ]);
    expect(formatLabel('ieee')).toBe('IEEE');
    expect(formatLabel('bibtex')).toBe('BibTeX');
  });

  it.each<{ format: ExportFormat; expected: string }>([
    { format: 'apa', expected: 'library-2026-11-21.txt' },
    { format: 'bibtex', expected: 'library-2026-11-21.bib' },
    { format: 'ris', expected: 'library-2026-11-21.ris' },
  ])('names a $format file by slug and date', ({ format, expected }) => {
    expect(exportFileName(format, new Date('2026-11-21T10:00:00.000Z'))).toBe(expected);
  });
});

describe('desktop export from stored CSL', () => {
  /**
   * The full live library as `sources_csl_list` returns it, in the same order as
   * the source fixture above. `s1` carries the full stored record so fidelity
   * can be asserted field by field.
   */
  function cslRow(sourceId: string, citeKey: string, csl: Record<string, unknown>): CslSourceRow {
    return { sourceId, citeKey, csl };
  }

  const firstName = { family: 'Okafor', given: 'Mira' };

  const rows: CslSourceRow[] = [
    cslRow('s1', 'okafor2024sparse', {
      id: 'ignored-csl-id',
      type: 'article-journal',
      title: 'Sparse Routing in Transformer Language Models',
      author: [firstName],
      issued: { 'date-parts': [[2024]] },
      'container-title': 'Transactions on Testing',
      volume: '7',
      issue: '2',
      page: '12-18',
      publisher: 'ACM',
      DOI: '10.1000/xyz123',
      URL: 'https://example.test/sparse-routing',
      abstract: 'A stored abstract that the list row never carries.',
    }),
    cslRow('s2', 'vaswani2017attention', {
      type: 'article-journal',
      title: 'Attention Is All You Need',
      author: [{ family: 'Vaswani', given: 'Ashish' }],
      issued: { 'date-parts': [[2017]] },
      'container-title': 'Transactions on Testing',
    }),
    cslRow('s3', 'lewis2020retrievalaugmented', {
      type: 'article-journal',
      title: 'Retrieval-Augmented Generation for Knowledge-Intensive Tasks',
      author: [{ family: 'Lewis', given: 'Patrick' }],
      issued: { 'date-parts': [[2020]] },
      'container-title': 'Transactions on Testing',
    }),
    cslRow('s4', 'halevy2009unreasonable', {
      type: 'article-journal',
      title: 'The Unreasonable Effectiveness of Data',
      author: [{ family: 'Halevy', given: 'Alon' }],
      issued: { 'date-parts': [[2009]] },
      'container-title': 'Transactions on Testing',
    }),
  ];

  /** What the screen filter leaves visible: s2 and s3 are filtered out. */
  const filteredSources = sources.filter((source) => source.id === 's1' || source.id === 's4');

  it('exports every live source for the library scope, not the filtered rows', () => {
    expect(resolveItems({ kind: 'library' }, filteredSources, notes)).toHaveLength(2);
    expect(countFor({ kind: 'library' }, filteredSources, notes)).toBe(2);

    expect(countForCsl({ kind: 'library' }, rows, notes)).toBe(4);
    expect(buildExportFromCsl({ kind: 'library' }, rows, notes, 'apa').count).toBe(4);
    expect(resolveCslItems({ kind: 'library' }, rows, notes).map((item) => item.id)).toEqual([
      's1',
      's2',
      's3',
      's4',
    ]);
  });

  it('includes a cited source the current filter hides', () => {
    const cited = { kind: 'cited' as const, noteIds: ['n1'] };

    // n1 cites s1 and s2; the filtered view only has s1.
    expect(countFor(cited, filteredSources, notes)).toBe(1);
    expect(countForCsl(cited, rows, notes)).toBe(2);
    expect(resolveCslItems(cited, rows, notes).map((item) => item.id)).toEqual(['s1', 's2']);
  });

  it('includes collection members that the current filter hides', () => {
    const collection = { kind: 'collection' as const, ids: ['s1', 's2', 's3'] };

    expect(countFor(collection, filteredSources, notes)).toBe(1);
    expect(countForCsl(collection, rows, notes)).toBe(3);
    expect(resolveCslItems(collection, rows, notes).map((item) => item.id)).toEqual([
      's1',
      's2',
      's3',
    ]);
  });

  it('includes a selected id the current filter hides', () => {
    const selection = { kind: 'selection' as const, ids: ['s2', 's3'] };

    expect(countFor(selection, filteredSources, notes)).toBe(0);
    expect(countForCsl(selection, rows, notes)).toBe(2);
  });

  it('keeps the count and the built document equal for every scope', () => {
    const scopes: ExportScope[] = [
      { kind: 'library' },
      { kind: 'selection', ids: ['s2', 's3'] },
      { kind: 'collection', ids: ['s1', 's4'] },
      { kind: 'cited', noteIds: ['n1', 'n2'] },
    ];

    for (const scope of scopes) {
      expect(buildExportFromCsl(scope, rows, notes, 'bibtex').count).toBe(
        countForCsl(scope, rows, notes),
      );
    }
  });

  it('preserves the full stored record and the stored cite key', () => {
    const item = cslRowToExportItem(rows[0]!);
    // `abstract` is outside the minimal CslItem subset but still stored.
    const raw = item as unknown as Record<string, unknown>;

    expect(item).toMatchObject({
      id: 's1',
      'citation-key': 'okafor2024sparse',
      type: 'article-journal',
      title: 'Sparse Routing in Transformer Language Models',
      'container-title': 'Transactions on Testing',
      volume: '7',
      issue: '2',
      page: '12-18',
      publisher: 'ACM',
      DOI: '10.1000/xyz123',
      URL: 'https://example.test/sparse-routing',
    });
    expect(raw.abstract).toBe('A stored abstract that the list row never carries.');
  });

  it('renders DOI, pages, volume and publisher into BibTeX', () => {
    const built = buildExportFromCsl({ kind: 'selection', ids: ['s1'] }, rows, notes, 'bibtex');

    expect(built.text).toContain('@article{okafor2024sparse,');
    expect(built.text).toContain('volume = {7},');
    expect(built.text).toContain('number = {2},');
    expect(built.text).toContain('pages = {12--18},');
    expect(built.text).toContain('publisher = {ACM},');
    expect(built.text).toContain('doi = {10.1000/xyz123},');
    expect(built.text).toContain('url = {https://example.test/sparse-routing},');
  });

  it('exports a null-record row under its stored key instead of dropping it', () => {
    const empty = [cslRow('s9', 'anon2099untitled', {})];
    const item = cslRowToExportItem(empty[0]!);

    expect(item).toMatchObject({
      id: 's9',
      'citation-key': 'anon2099untitled',
      type: 'other',
    });
    expect(buildExportFromCsl({ kind: 'library' }, empty, notes, 'bibtex').count).toBe(1);
  });
});

describe('runExport', () => {
  const now = new Date('2026-11-21T10:00:00.000Z');

  function recordingSink(): {
    writes: Array<{ fileName: string; text: string }>;
    saveText: (fileName: string, text: string) => Promise<void>;
  } {
    const writes: Array<{ fileName: string; text: string }> = [];
    return {
      writes,
      async saveText(fileName, text) {
        writes.push({ fileName, text });
      },
    };
  }

  it('builds the whole document before handing it to the sink', async () => {
    const sink = recordingSink();

    const result = await runExport({ scope: library, sources, notes, format: 'bibtex' }, sink, now);

    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0]?.text).toBe(buildExport(library, sources, notes, 'bibtex').text);
    expect(result).toEqual({
      fileName: 'library-2026-11-21.bib',
      format: 'bibtex',
      formatLabel: 'BibTeX',
      count: 4,
      skipped: 0,
      byteSize: new TextEncoder().encode(sink.writes[0]?.text ?? '').length,
    });
  });

  it('fails with E_EXPORT and writes nothing when the scope is empty', async () => {
    const sink = recordingSink();

    await expect(
      runExport(
        { scope: { kind: 'selection', ids: [] }, sources, notes, format: 'apa' },
        sink,
        now,
      ),
    ).rejects.toBeInstanceOf(ExportError);

    expect(sink.writes).toHaveLength(0);
  });
});
