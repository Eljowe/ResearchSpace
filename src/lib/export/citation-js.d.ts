/**
 * Minimal declaration for the untyped citation-js packages this app uses.
 * Only the surface exercised by `src/lib/export` is declared.
 */

declare module '@citation-js/core' {
  export interface CitationJsFormatOptions {
    format?: 'text' | 'html';
    template?: string;
    lang?: string;
    entry?: string | string[];
    nosort?: boolean;
    asEntryArray?: boolean;
  }

  export class Cite {
    constructor(data?: unknown);
    format(format: 'bibliography' | 'citation', options?: CitationJsFormatOptions): string;
  }

  export const plugins: {
    config: {
      get(name: '@csl'): {
        templates: { add(name: string, template: string): void };
      };
    };
  };
}

declare module '@citation-js/plugin-csl';
declare module '@citation-js/plugin-bibtex';
