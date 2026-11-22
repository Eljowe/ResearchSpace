import { describe, expect, it } from 'vitest';
import { NOTE_TITLE_MAX_LENGTH } from '../../../src/services/contracts';
import {
  appendCiteMarker,
  citeMarker,
  citeNoteBody,
  citeNoteTitle,
  CITE_NOTE_LIMIT,
  recentCiteNotes,
} from '../../../src/features/reader/citeModel';

describe('citeMarker', () => {
  it.each([
    ['a bare key', 'okafor2024sparse', null, '[@okafor2024sparse]'],
    ['a page typed as a number', 'okafor2024sparse', '12', '[@okafor2024sparse, p. 12]'],
    ['a styled page', 'okafor2024sparse', 'p. 4', '[@okafor2024sparse, p. 4]'],
    ['a page range', 'okafor2024sparse', 'pp. 12-14', '[@okafor2024sparse, pp. 12-14]'],
    ['free text', 'okafor2024sparse', ' Section 3 ', '[@okafor2024sparse, Section 3]'],
    ['a blank locator', 'okafor2024sparse', '   ', '[@okafor2024sparse]'],
  ])('joins %s', (_label, citeKey, locator, expected) => {
    expect(citeMarker(citeKey, locator)).toBe(expected);
  });
});

describe('citeNoteTitle', () => {
  it('names the note after the paper', () => {
    expect(citeNoteTitle('  Sparse Routing  ')).toBe('Quote from Sparse Routing');
  });

  it('falls back to honest copy for a blank title', () => {
    expect(citeNoteTitle('   ')).toBe('Quote from this paper');
  });

  it('clamps a long title to the stored cap with an ellipsis', () => {
    const title = citeNoteTitle('x'.repeat(NOTE_TITLE_MAX_LENGTH * 2));
    expect(title.length).toBeLessThanOrEqual(NOTE_TITLE_MAX_LENGTH);
    expect(title.endsWith('…')).toBe(true);
  });
});

describe('citeNoteBody', () => {
  it('keeps the quote and the marker in one body', () => {
    expect(
      citeNoteBody({
        quote: '  Routing is stable.  ',
        citeKey: 'okafor2024sparse',
        locator: '12',
      }),
    ).toBe('> Routing is stable.\n\n[@okafor2024sparse, p. 12]');
  });
});

describe('appendCiteMarker', () => {
  it('appends the marker after existing text with one blank line', () => {
    expect(appendCiteMarker('Existing note.  \n\n', 'okafor2024sparse', '12')).toBe(
      'Existing note.\n\n[@okafor2024sparse, p. 12]',
    );
  });

  it('returns just the marker for an empty body', () => {
    expect(appendCiteMarker('   ', 'okafor2024sparse', null)).toBe('[@okafor2024sparse]');
  });

  it('does not duplicate a marker the body already carries', () => {
    const body = 'Note.\n\n[@okafor2024sparse, p. 12]';
    expect(appendCiteMarker(body, 'okafor2024sparse', 'p. 12')).toBe(body);
  });
});

describe('recentCiteNotes', () => {
  const notes = Array.from({ length: 12 }, (_, index) => ({ id: `note-${index}` }));

  it('keeps at most the composer limit', () => {
    expect(recentCiteNotes(notes)).toHaveLength(CITE_NOTE_LIMIT);
    expect(recentCiteNotes(notes)[0]?.id).toBe('note-0');
  });

  it('honours a smaller limit', () => {
    expect(recentCiteNotes(notes, 2).map((note) => note.id)).toEqual(['note-0', 'note-1']);
  });

  it('never returns more than the cap', () => {
    expect(recentCiteNotes(notes, 50)).toHaveLength(CITE_NOTE_LIMIT);
  });

  it('returns none for a negative limit', () => {
    expect(recentCiteNotes(notes, -1)).toEqual([]);
  });
});
