/**
 * Where pdf.js fetches its decoder modules from (M0-06).
 *
 * `scripts/sync-pdfjs-assets.mjs` copies `node_modules/pdfjs-dist/wasm/` to
 * `public/pdfjs/wasm/` (gitignored) before dev and build, so the same relative
 * path is the directory the bundle serves. It must stay an absolute
 * same-origin path with a trailing slash: pdf.js concatenates file names onto
 * it and rejects a value without the slash.
 *
 * pdf.js fetches these files at render time, not at load time, so a missing
 * directory does not fail the import. It silently drops any page image it
 * cannot decode — JPX, JBIG2 and CCITT-G4 all need WASM in pdf.js 5 — and the
 * page shows blank above its invisible OCR text layer.
 */
export const PDFJS_WASM_URL = '/pdfjs/wasm/';
