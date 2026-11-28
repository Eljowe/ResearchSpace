/**
 * The one set of `getDocument` parameters every PDF open uses (SEC-01).
 *
 * GHSA-hq66-cqwq-w95j (pdfjs-dist >= 5.6.83, < 6.2.108) executes the
 * JavaScript a malicious PDF embeds: pdf.js defaults `enableScripting` to true,
 * so an opened document runs attacker-controlled script in the renderer, where
 * `llm_key_get` can hand out raw API keys. The reader's path (`render.ts`)
 * spelled its own options and only got `wasmUrl`, so it was the one open no
 * earlier review could see was different.
 *
 * Every call site goes through this helper, so a new one cannot forget the two
 * hard-off switches. `isEvalSupported: false` keeps the font/CMap compiler off
 * `eval`; `enableScripting: false` is the switch the advisory names, and it
 * stays explicit even though 6.2.108 patches the default. Neither has an
 * override: options are spread from a caller value only for the decoder
 * directory.
 *
 * The `data` buffer is passed by identity, not copied: pdf.js transfers it to
 * its worker, and `countPdfPages` does its own copy first.
 */

export interface PdfDocumentOptions {
  readonly data: Uint8Array;
  /** pdf.js verbosity: 0 keeps warnings out of the app's log; errors still throw. */
  readonly verbosity: 0;
  /** Disable eval-based font/CMap compilation (pdf.js builds that still honour it). */
  readonly isEvalSupported: false;
  /** Never run a PDF's embedded JavaScript in the renderer. */
  readonly enableScripting: false;
  /**
   * Directory pdf.js fetches its decoder modules from. Only image and colour
   * decoding uses it, so extraction reads text without it; a caller that also
   * renders (the reader) must point it at the served copy.
   */
  readonly wasmUrl?: string;
}

export interface PdfDocumentOptionOverrides {
  readonly wasmUrl?: string;
}

export function pdfDocumentOptions(
  data: Uint8Array,
  overrides: PdfDocumentOptionOverrides = {},
): PdfDocumentOptions {
  return {
    data,
    verbosity: 0,
    isEvalSupported: false,
    enableScripting: false,
    ...(overrides.wasmUrl === undefined ? {} : { wasmUrl: overrides.wasmUrl }),
  };
}
