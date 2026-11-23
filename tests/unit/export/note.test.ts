/**
 * Note export model and run service (TASKS M3-07).
 *
 * Table-free where the rule is a shape (marker, locator, blockquote) and
 * table-driven for the slug cases. The fixture note cites three library
 * sources, one with an inline locator, one repeated inside a blockquote
 * attribution, and one hand-typed key that is not in the library.
 */

import { describe, expect, it } from 'vitest';
import { exportNote, noteSlug, type NoteExportSource } from '../../../src/lib/export/note';
import { runNoteExport, type ExportFileSink } from '../../../src/services/export';

const sources: NoteExportSource[] = [
  {
    id: 's-okafor',
    citeKey: 'okafor2024sparse',
    title: 'Sparse Routing in Transformer Language Models',
    authors: ['Mira Okafor'],
    year: 2024,
  },
  {
    id: 's-vaswani',
    citeKey: 'vaswani2017attention',
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani'],
    year: 2017,
  },
  {
    id: 's-ioannidis',
    citeKey: 'ioannidis2005why',
    title: 'Why Most Published Research Findings Are False',
    authors: ['John P. A. Ioannidis'],
    year: 2005,
  },
];

const NOTE_BODY = [
  '# Chapter 3 - Attention',
  '',
  'The Transformer replaces recurrence with self-attention [@vaswani2017attention].',
  'Sparse routing keeps the cost flat [@okafor2024sparse].',
  '',
  '> "We employ a mixture-of-experts layer."',
  '> -- Vaswani et al., p. 4 [@vaswani2017attention, p. 4]',
  '',
  'The strongest counter-claim is well known [@ioannidis2005why, pp. 12-14], and one',
  'marker was typed by hand [@ghost2020missing, p. 3].',
].join('\n');

const note = { title: 'Chapter 3 - Attention', body: NOTE_BODY };

function referencesOf(markdown: string): string {
  const start = markdown.indexOf('## References');
  return start === -1 ? '' : markdown.slice(start);
}

describe('exportNote', () => {
  it('keeps every citation marker exactly as typed', async () => {
    const { markdown } = await exportNote(note, sources);

    expect(markdown).toContain('self-attention [@vaswani2017attention].');
    expect(markdown).toContain('cost flat [@okafor2024sparse].');
    expect(markdown).toContain('[@ioannidis2005why, pp. 12-14]');
    expect(markdown).toContain('[@ghost2020missing, p. 3]');
  });

  it('leaves the page-locator blockquote and its attribution untouched', async () => {
    const { markdown } = await exportNote(note, sources);

    expect(markdown).toContain(
      '> "We employ a mixture-of-experts layer."\n> -- Vaswani et al., p. 4 [@vaswani2017attention, p. 4]',
    );
    expect(markdown).toContain('> -- Vaswani et al., p. 4');
  });

  it('appends one APA reference line per found source, sorted per APA order', async () => {
    const markdown = (await exportNote(note, sources)).markdown;
    const references = referencesOf(markdown);

    expect(references.startsWith('## References')).toBe(true);
    expect(markdown.match(/^## References$/gm)).toHaveLength(1);

    const entryLines = references.split('\n').filter((line) => line.trim().length > 0);
    expect(entryLines).toHaveLength(4);
    expect(entryLines[0]).toBe('## References');

    expect(references).toContain('Ioannidis, J. P. A. (2005).');
    expect(references).toContain('Okafor, M. (2024).');
    expect(references).toContain('Vaswani, A. (2017).');

    const ioannidis = references.indexOf('Ioannidis, J. P. A. (2005).');
    const okafor = references.indexOf('Okafor, M. (2024).');
    const vaswani = references.indexOf('Vaswani, A. (2017).');
    expect(ioannidis).toBeLessThan(okafor);
    expect(okafor).toBeLessThan(vaswani);
  });

  it('leaves an unknown key out of the reference list', async () => {
    const { markdown } = await exportNote(note, sources);

    expect(markdown).toContain('[@ghost2020missing, p. 3]');
    expect(referencesOf(markdown)).not.toContain('ghost2020missing');
  });

  it('writes a cited-only BibTeX with each source key and no unknown entry', async () => {
    const { bibtex } = await exportNote(note, sources);

    expect(bibtex.match(/^@/gm)).toHaveLength(3);
    expect(bibtex).toContain('@article{ioannidis2005why,');
    expect(bibtex).toContain('@article{okafor2024sparse,');
    expect(bibtex).toContain('@article{vaswani2017attention,');
    expect(bibtex).not.toContain('ghost2020missing');
    expect(bibtex).toContain('title = {{Attention Is All You Need}}');
  });

  it('sorts BibTeX entries by key for stable diffs', async () => {
    const { bibtex } = await exportNote(note, sources);

    const ioannidis = bibtex.indexOf('{ioannidis2005why,');
    const okafor = bibtex.indexOf('{okafor2024sparse,');
    const vaswani = bibtex.indexOf('{vaswani2017attention,');
    expect(ioannidis).toBeLessThan(okafor);
    expect(okafor).toBeLessThan(vaswani);
  });

  it('reports cited keys in body order and unknown keys as missing', async () => {
    const { citedKeys, missingKeys } = await exportNote(note, sources);

    expect(citedKeys).toEqual([
      'vaswani2017attention',
      'okafor2024sparse',
      'ioannidis2005why',
      'ghost2020missing',
    ]);
    expect(missingKeys).toEqual(['ghost2020missing']);
  });

  it('warns about an unknown key without dropping the note text', async () => {
    const result = await exportNote({ title: 'Typed', body: 'Only [@ghost2020missing].' }, sources);

    expect(result.markdown).toBe('Only [@ghost2020missing].\n');
    expect(result.markdown).not.toContain('## References');
    expect(result.bibtex).toBe('');
    expect(result.missingKeys).toEqual(['ghost2020missing']);
  });

  it('omits the references section and the bib when the note cites nothing', async () => {
    const result = await exportNote({ title: 'Plain', body: 'Plain prose only.' }, sources);

    expect(result.markdown).toBe('Plain prose only.\n');
    expect(result.markdown).not.toContain('## References');
    expect(result.bibtex).toBe('');
    expect(result.citedKeys).toEqual([]);
    expect(result.missingKeys).toEqual([]);
  });

  it('exports an empty note as empty strings', async () => {
    const result = await exportNote({ title: '', body: '' }, sources);

    expect(result.markdown).toBe('');
    expect(result.bibtex).toBe('');
    expect(result.citedKeys).toEqual([]);
    expect(result.missingKeys).toEqual([]);
  });

  it('is byte-identical across calls', async () => {
    expect(await exportNote(note, sources)).toEqual(await exportNote(note, sources));
  });

  it('separates the body from the heading with exactly one blank line', async () => {
    const markdown = (
      await exportNote({ title: 'T', body: 'Cites [@okafor2024sparse].\n\n' }, sources)
    ).markdown;

    expect(markdown).toContain('\n\n## References\n\n');
    expect(markdown).not.toContain('\n\n\n## References');
  });

  it('honours a custom references heading', async () => {
    const markdown = (await exportNote(note, sources, { referencesHeading: 'Works cited' }))
      .markdown;

    expect(markdown).toContain('## Works cited\n\n');
    expect(markdown).not.toContain('## References');
  });

  it('deduplicates a key cited more than once', async () => {
    const result = await exportNote(
      { title: 'Twice', body: '[@vaswani2017attention] and [@vaswani2017attention, p. 2].' },
      sources,
    );

    expect(result.citedKeys).toEqual(['vaswani2017attention']);
    expect(result.missingKeys).toEqual([]);
    expect(result.bibtex.match(/^@/gm)).toHaveLength(1);
    expect(referencesOf(result.markdown).match(/Vaswani, A\. \(2017\)\./g)).toHaveLength(1);
  });
});

describe('noteSlug', () => {
  it.each([
    ['Chapter 3 - Attention', 'chapter-3-attention'],
    ['A/B: test?', 'a-b-test'],
    ['Étude — Méthodes', 'etude-methodes'],
    ['', 'untitled'],
    ['   ', 'untitled'],
    ['x'.repeat(80), 'x'.repeat(60)],
  ])('turns %j into %j', (title, expected) => {
    expect(noteSlug(title)).toBe(expected);
  });
});

describe('runNoteExport', () => {
  interface Saved {
    fileName: string;
    text: string;
  }

  function recordingSink(failOn?: string): { sink: ExportFileSink; saved: Saved[] } {
    const saved: Saved[] = [];
    return {
      sink: {
        async saveText(fileName: string, text: string): Promise<void> {
          if (fileName === failOn) throw new Error('disk full');
          saved.push({ fileName, text });
        },
      },
      saved,
    };
  }

  it('saves the Markdown and the cited-only bib under one note slug', async () => {
    const { sink, saved } = recordingSink();
    await runNoteExport({ note, sources }, sink);

    expect(saved.map((entry) => entry.fileName)).toEqual([
      'note-chapter-3-attention.md',
      'note-chapter-3-attention.bib',
    ]);
    expect(saved[0]?.text).toContain('[@vaswani2017attention, p. 4]');
    expect(saved[0]?.text).toContain('## References');
    expect(saved[1]?.text).toContain('@article{vaswani2017attention,');
    expect(saved[1]?.text).not.toContain('ghost2020missing');
  });

  it('reports both file sizes and the counts the strip shows', async () => {
    const { sink, saved } = recordingSink();
    const result = await runNoteExport({ note, sources }, sink);

    expect(result.count).toBe(3);
    expect(result.missingKeys).toEqual(['ghost2020missing']);
    expect(result.markdown.fileName).toBe('note-chapter-3-attention.md');
    expect(result.bibtex.fileName).toBe('note-chapter-3-attention.bib');
    expect(result.markdown.byteSize).toBe(new TextEncoder().encode(saved[0]?.text ?? '').length);
    expect(result.bibtex.byteSize).toBe(new TextEncoder().encode(saved[1]?.text ?? '').length);
    expect(result.markdown.byteSize).toBeGreaterThan(0);
    expect(result.bibtex.byteSize).toBeGreaterThan(0);
  });

  it('surfaces a sink failure instead of pretending the files were written', async () => {
    const { sink, saved } = recordingSink('note-chapter-3-attention.md');

    await expect(runNoteExport({ note, sources }, sink)).rejects.toThrow('disk full');
    expect(saved).toEqual([]);
  });
});
