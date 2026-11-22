import { describe, expect, it } from 'vitest';
import { IpcError } from '../../../src/services/contracts';
import {
  importMetadata,
  lookupMetadata,
  parseBibliographicIdentifier,
  type BibliographicIdentifier,
} from '../../../src/services/metadata';

async function captureError(promise: Promise<unknown>): Promise<IpcError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IpcError) return error;
    throw error;
  }
  throw new Error('Expected the call to reject.');
}

const CSL = {
  id: '10.5555/attention',
  type: 'article-journal',
  title: 'Attention Is All You Need',
};

const ACCEPTED: Array<[string, string, BibliographicIdentifier]> = [
  ['a bare DOI', '10.1038/NATURE14539', { kind: 'doi', value: '10.1038/nature14539' }],
  ['padded input', '  10.5555/ABC  ', { kind: 'doi', value: '10.5555/abc' }],
  ['a doi: prefix', 'doi:10.5555/ABC', { kind: 'doi', value: '10.5555/abc' }],
  ['a capitalised prefix and a space', 'DOI: 10.5555/Abc', { kind: 'doi', value: '10.5555/abc' }],
  [
    'a doi.org URL',
    'https://doi.org/10.1371/journal.pone.0026780',
    { kind: 'doi', value: '10.1371/journal.pone.0026780' },
  ],
  ['a dx.doi.org URL', 'http://dx.doi.org/10.1000/ABC', { kind: 'doi', value: '10.1000/abc' }],
  ['a www.doi.org URL', 'https://www.doi.org/10.1000/ABC', { kind: 'doi', value: '10.1000/abc' }],
  [
    'a resolver URL with a query',
    'https://doi.org/10.5555/Abc?utm_campaign=share',
    { kind: 'doi', value: '10.5555/abc' },
  ],
  ['a bare arXiv id', '1706.03762', { kind: 'arxiv', value: '1706.03762' }],
  ['a versioned arXiv id', '1706.03762v7', { kind: 'arxiv', value: '1706.03762v7' }],
  ['a padded arXiv id', '  2401.12345 ', { kind: 'arxiv', value: '2401.12345' }],
  ['an old-style arXiv id', 'hep-th/9901001', { kind: 'arxiv', value: 'hep-th/9901001' }],
  ['an arxiv: prefix', 'arxiv:1706.03762', { kind: 'arxiv', value: '1706.03762' }],
  [
    'a capitalised arxiv prefix and a space',
    'arXiv: hep-th/9901001',
    { kind: 'arxiv', value: 'hep-th/9901001' },
  ],
  [
    'an arXiv abs URL',
    'https://arxiv.org/abs/1706.03762v2',
    { kind: 'arxiv', value: '1706.03762v2' },
  ],
  [
    'a www arXiv PDF URL',
    'https://www.arxiv.org/pdf/1706.03762v2.pdf',
    { kind: 'arxiv', value: '1706.03762v2' },
  ],
  [
    'an export arXiv URL with a query',
    'http://export.arxiv.org/abs/1706.03762?context=cs.LG',
    { kind: 'arxiv', value: '1706.03762' },
  ],
  [
    'an old-style arXiv URL',
    'https://arxiv.org/abs/hep-th/9901001',
    { kind: 'arxiv', value: 'hep-th/9901001' },
  ],
];

const REJECTED: Array<[string, string]> = [
  ['empty input', ''],
  ['whitespace only', '   '],
  ['unrelated text', 'metadata lookup'],
  ['a DOI with a one-digit registrant', '10.1/x'],
  ['a DOI with a ten-digit registrant', '10.1234567890/x'],
  ['a DOI with only its prefix', '10.1000/'],
  ['a DOI with whitespace in its suffix', '10.1000/two words'],
  ['a non-resolver URL', 'https://example.com/x/Y'],
  ['an arXiv id with too few digits after the dot', '1706.037'],
  ['an arXiv id with too many digits after the dot', '1706.037621'],
  ['a capitalised arXiv version suffix', '1706.03762V1'],
  ['an old-style id with six digits', 'hep-th/990100'],
  ['an uppercase old-style archive', 'HEP-TH/9901001'],
  ['a dotted old-style archive', 'math.GT/0309136'],
  ['a cited arXiv URL on another host', 'https://example.com/abs/1706.03762'],
];

describe('parseBibliographicIdentifier', () => {
  it.each(ACCEPTED)('parses %s', (_label, input, expected) => {
    expect(parseBibliographicIdentifier(input)).toEqual(expected);
  });

  it.each(REJECTED)('rejects %s', (_label, input) => {
    expect(parseBibliographicIdentifier(input)).toBeNull();
  });

  it('rejects a string longer than the command payload cap', () => {
    expect(parseBibliographicIdentifier(`10.1000/${'a'.repeat(2048)}`)).toBeNull();
  });
});

describe('lookupMetadata in a plain browser', () => {
  it('refuses a DOI lookup with a typed desktop-only error', async () => {
    const error = await captureError(lookupMetadata({ kind: 'doi', value: '10.5555/abc' }));

    expect(error.code).toBe('E_VALIDATION');
    expect(error.message).toBe('DOI lookup needs the desktop app.');
    expect(error.details).toEqual({ field: 'doi' });
  });

  it('names the arXiv field for an arXiv lookup', async () => {
    const error = await captureError(lookupMetadata({ kind: 'arxiv', value: '1706.03762' }));

    expect(error.code).toBe('E_VALIDATION');
    expect(error.details).toEqual({ field: 'arxivId' });
  });
});

describe('importMetadata in a plain browser', () => {
  it('refuses to write without the desktop shell', async () => {
    const error = await captureError(importMetadata(CSL, '10.5555/abc'));

    expect(error.code).toBe('E_VALIDATION');
    expect(error.message).toBe('Adding a paper by DOI needs the desktop app.');
  });

  it('validates the CSL record before the runtime check', async () => {
    const error = await captureError(importMetadata({ type: 'article-journal', title: '   ' }));

    expect(error.code).toBe('E_VALIDATION');
  });

  it('accepts an arXiv-only call', async () => {
    // Still desktop-only, but the payload must validate before the guard fires.
    const error = await captureError(importMetadata(CSL, undefined, '1706.03762'));

    expect(error.code).toBe('E_VALIDATION');
    expect(error.message).toBe('Adding a paper by DOI needs the desktop app.');
  });
});
