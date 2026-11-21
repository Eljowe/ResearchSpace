# Anchor labels

Hand-checked reference ranges for the ten-paper anchor fixture set. The resolve
eval (`tests/evals/resolve.eval.ts`) compares what the resolver finds for a
quote against the range recorded here; everything in `docs/EVALS.md` section 3
is measured from these files.

Status: the directory holds only this README and `schema.json`. The corpus is
downloaded by `npm run fixtures:fetch` (see `tests/fixtures/manifest.json`), and
labels are generated and frozen by the label pass that follows it. No paper has
a label file yet.

## What a label file is

One JSON file per paper at `tests/fixtures/labels/<paperId>.json`, for example
`E01.json`, where `paperId` is the `id` of the entry in
`tests/fixtures/manifest.json` and the PDF is `tests/fixtures/pdfs/<paperId>.pdf`.

A label is a claim quote plus the original character range it must resolve to:

- `quote` - verbatim text from the paper, as it appears in the extracted text.
- `page` - 1-based page the quote starts on.
- `charStart` / `charEnd` - inclusive/exclusive offsets into the concatenated
  document text produced by the extractor named in `extractor`.
- `expect` - what the resolver must report: `found` (exact match), `fuzzy`
  (match above the similarity threshold, for quotes with folded ligatures,
  joined hyphenation or minor whitespace differences), `not-found` (a negative
  example that must not resolve at all).
- `section`, `labeler`, `checked`, `note` - provenance for review.

`charStart` and `charEnd` are the same fields `docs/EVALS.md` section 2 calls
`charStart`/`charEnd`; an earlier task brief called them `origStart`/`origEnd`.
`docs/EVALS.md` wins, and `schema.json` is the single source of truth: name them
`charStart` and `charEnd`. `expect` is not in EVALS.md and is not a range: it
records the resolution outcome the label exists to pin down, so a quote that
must resolve fuzzily does not silently become an exact-match expectation.

## Rule: ranges are recorded, never hand-typed

Character offsets are read out of the extractor output, not typed from reading
the PDF. A hand-typed offset is off by one or more characters and the eval then
measures the typo instead of the resolver.

1. Extract the paper with the pinned extractor and keep `text.json`.
2. Select the supporting sentence in the text layer (or search `text.json`) and
   let `scripts/label-range.ts` print the page and the original
   `charStart`/`charEnd`. Paste those numbers into the label file; do not edit
   them by hand.
3. Record only quotes that one contiguous passage supports. Split a claim that
   needs two passages, or replace it with another sample.
4. Render the overlay in the reader and confirm the box covers exactly the
   intended words, first and last.
5. A second person checks 10% of the labels, including every `charEnd`; record
   the reviewer by setting `checked: true`. Freeze the file and commit it.

Offsets are tied to the extractor version in `extractor`. Re-extracting with a
different pdf.js version invalidates every label in the directory: the harness
recomputes offsets from `quote` when the hash of `text.json` changes, flags the
labels that moved, and the labels are re-frozen in one reviewed commit rather
than being regenerated silently. Changing a frozen label requires a note in the
PR.

Labels are not regenerated when prompts or models change. They describe the
text, not a brief.

## Shape and validation

`schema.json` (JSON Schema 2020-12) is the contract; parse label files against
it before use rather than trusting their shape. Files are ASCII-only, 2-space
indented JSON with a trailing newline, so a range change is a one-line diff.

```json
{
  "paperId": "E01",
  "extractor": "pdfjs@5.4",
  "generator": "scripts/label-range.ts@0.1",
  "frozenAt": "2026-11-21T10:00:00.000Z",
  "claims": [
    {
      "id": "E01-c01",
      "section": "3.2 Multi-Head Attention",
      "quote": "We found it beneficial to linearly project the queries, keys and values h times with different, learned linear projections",
      "page": 4,
      "charStart": 18234,
      "charEnd": 18357,
      "expect": "found",
      "labeler": "J",
      "checked": true
    }
  ]
}
```

The example above is illustrative, not a recorded label: no offsets in this
directory may be copied from it. `docs/EVALS.md` section 2 fixes the sampling
(20 claims per paper: 8 results, 6 method, 4 claim/limitation, 2 random) and the
review procedure; section boundaries, which the section eval uses, are labelled
in the same files or in a sibling file defined by that task.
