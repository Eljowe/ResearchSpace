import { describe, expect, it } from 'vitest';
import {
  BASE_DOCUMENT_TITLE,
  documentTitleFor,
  namedDocumentTitle,
} from '../../../src/app/documentTitle';

interface Case {
  name: string;
  pathname: string;
  search?: string;
  expected: string;
}

const BASE = BASE_DOCUMENT_TITLE;

/** Every route in `src/app/router.tsx` plus the fallbacks and search states. */
const CASES: readonly Case[] = [
  { name: 'the library root', pathname: '/', expected: `Library — ${BASE}` },
  { name: 'the library alias', pathname: '/library', expected: `Library — ${BASE}` },
  { name: 'the open reader', pathname: '/reader', expected: `Reader — ${BASE}` },
  {
    name: 'the reader for one paper',
    pathname: '/reader/0192f0aa-0000-7000-8000-000000000001',
    expected: `Reader — ${BASE}`,
  },
  { name: 'the board', pathname: '/board', expected: `Board — ${BASE}` },
  { name: 'notes', pathname: '/notes', expected: `Notes — ${BASE}` },
  { name: 'settings', pathname: '/settings', expected: `Settings — ${BASE}` },
  {
    name: 'settings with a trailing slash',
    pathname: '/settings/',
    expected: `Settings — ${BASE}`,
  },
  { name: 'search without a query', pathname: '/search', expected: `Search — ${BASE}` },
  {
    name: 'search with a blank query',
    pathname: '/search',
    search: '?q=',
    expected: `Search — ${BASE}`,
  },
  {
    name: 'search with a query',
    pathname: '/search',
    search: '?q=attention%20is%20all%20you%20need',
    expected: `Search: attention is all you need — ${BASE}`,
  },
  {
    name: 'search with the leading ? omitted',
    pathname: '/search',
    search: 'q=transformers',
    expected: `Search: transformers — ${BASE}`,
  },
  {
    name: 'an unknown path',
    pathname: '/not-a-screen',
    expected: `Page not found — ${BASE}`,
  },
  {
    name: 'a path that only shares a route prefix',
    pathname: '/readers',
    expected: `Page not found — ${BASE}`,
  },
  { name: 'the base title before a pathname exists', pathname: '', expected: BASE },
  { name: 'the base title on the splash window', pathname: '/splash', expected: BASE },
];

describe('documentTitleFor', () => {
  for (const testCase of CASES) {
    it(`names ${testCase.name}`, () => {
      expect(documentTitleFor({ pathname: testCase.pathname, search: testCase.search })).toBe(
        testCase.expected,
      );
    });
  }
});

interface NamedCase {
  name: string;
  /** Candidates in priority order, as the reader and notes pass them. */
  names: (string | null | undefined)[];
  fallback: string;
  expected: string;
}

/** The per-document title: the first usable name, else the surface label. */
const NAMED_CASES: readonly NamedCase[] = [
  {
    name: 'the open paper',
    names: ['Attention is all you need'],
    fallback: 'Reader',
    expected: `Attention is all you need — ${BASE}`,
  },
  {
    name: 'the open note',
    names: ['Methods notes'],
    fallback: 'Notes',
    expected: `Methods notes — ${BASE}`,
  },
  {
    name: 'a name with surrounding whitespace',
    names: ['  Sparse attention  '],
    fallback: 'Reader',
    expected: `Sparse attention — ${BASE}`,
  },
  {
    name: 'the file name when the paper has no title',
    names: ['   ', 'stored-paper.pdf'],
    fallback: 'Reader',
    expected: `stored-paper.pdf — ${BASE}`,
  },
  {
    name: 'the file name after an absent title',
    names: [null, 'stored-paper.pdf'],
    fallback: 'Reader',
    expected: `stored-paper.pdf — ${BASE}`,
  },
  {
    name: 'the section label when every candidate is blank',
    names: ['', '  '],
    fallback: 'Notes',
    expected: `Notes — ${BASE}`,
  },
  {
    name: 'the section label when no document is open',
    names: [null],
    fallback: 'Notes',
    expected: `Notes — ${BASE}`,
  },
  {
    name: 'the section label with no candidates',
    names: [],
    fallback: 'Reader',
    expected: `Reader — ${BASE}`,
  },
];

describe('namedDocumentTitle', () => {
  for (const testCase of NAMED_CASES) {
    it(`names ${testCase.name}`, () => {
      expect(namedDocumentTitle(testCase.names, testCase.fallback)).toBe(testCase.expected);
    });
  }
});
