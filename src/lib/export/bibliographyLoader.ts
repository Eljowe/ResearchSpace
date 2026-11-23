/**
 * Lazy handle on the bibliography renderer.
 *
 * `@citation-js` with its BibTeX and CSL plugins (and the three bundled CSL
 * styles) is the heaviest thing the export path pulls in, and only five of the
 * seven formats need it. A static import in `exportModel.ts` or `note.ts` would
 * put that weight in the chunk the library route loads before anyone asks for
 * an export. Importing the renderer through here keeps it in its own chunk,
 * fetched on the first bibliography export and cached for the session.
 *
 * The renderer itself stays a plain synchronous function; only finding the
 * module is asynchronous.
 */

import type { CslItem } from '../csl/types';
import type { StyleId } from './bibliography';

export type BibliographyRenderer = (items: CslItem[], style: StyleId) => string;

let renderer: Promise<BibliographyRenderer> | undefined;

/** The renderer, loading citation-js on first call and reusing it afterwards. */
export function loadBibliographyRenderer(): Promise<BibliographyRenderer> {
  renderer ??= import('./bibliography').then((module) => module.renderBibliography);
  return renderer;
}
