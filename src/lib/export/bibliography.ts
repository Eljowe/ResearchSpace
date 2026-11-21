import { Cite, plugins } from '@citation-js/core';
import '@citation-js/plugin-bibtex';
import '@citation-js/plugin-csl';

import type { CslItem } from '../csl/types';
import { toCitationJsInput } from './csl';
import chicagoAuthorDateStyle from './csl-styles/chicago-author-date.csl?raw';
import chicagoNotesStyle from './csl-styles/chicago-notes-bibliography.csl?raw';
import ieeeStyle from './csl-styles/ieee.csl?raw';

export type StyleId = 'apa' | 'chicago-author-date' | 'chicago-notes' | 'ieee' | 'vancouver';

const TEMPLATES: Record<StyleId, string> = {
  apa: 'apa',
  'chicago-author-date': 'chicago-author-date',
  'chicago-notes': 'chicago-notes',
  ieee: 'ieee',
  vancouver: 'vancouver',
};

// plugin-csl ships only APA, Vancouver and Harvard; the other three styles are
// bundled from citation-style-language/styles (CC BY-SA 3.0) and registered once.
const cslConfig = plugins.config.get('@csl');
cslConfig.templates.add('chicago-author-date', chicagoAuthorDateStyle);
cslConfig.templates.add('chicago-notes', chicagoNotesStyle);
cslConfig.templates.add('ieee', ieeeStyle);

function normalizeLines(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join('\n')
    .trimEnd();
}

/** Render every item in one list, one entry per item, in the style's own sort order. */
export function renderBibliography(items: CslItem[], style: StyleId): string {
  if (items.length === 0) return '';

  const bibliography = new Cite(items.map(toCitationJsInput)).format('bibliography', {
    format: 'text',
    template: TEMPLATES[style],
    lang: 'en-US',
  });
  return normalizeLines(bibliography);
}
