# Recorded HTTP fixtures

These files are the network responses behind the M1-01 metadata tests. They are
committed so the Rust tests run offline and deterministically.

- Recorded on 2026-11-21 with `node scripts/record-metadata.ts`.
- The verifier must not edit them by hand; re-run the script with `--force`
  (or `--force=<file>`) to refresh a record. A second run without a force
  flag is a no-op.
- Crossref payloads were pretty-printed and escaped to ASCII; arXiv XML keeps
  its original shape and uses numeric character references for non-ASCII text.

| File | Source | What it is | Licence |
|---|---|---|---|
| `crossref-10.1371-journal.pmed.0020124.json` | <https://api.crossref.org/works/10.1371/journal.pmed.0020124> | Crossref work record for DOI 10.1371/journal.pmed.0020124 (Ioannidis, "Why Most Published Research Findings Are False", PLOS Medicine 2(8): e124, 2005). | Crossref metadata is CC0 (https://www.crossref.org/documentation/metadata-user-licence/). |
| `crossref-10.1371-journal.pone.0026780.json` | <https://api.crossref.org/works/10.1371/journal.pone.0026780> | Crossref work record for DOI 10.1371/journal.pone.0026780. | Crossref metadata is CC0 (https://www.crossref.org/documentation/metadata-user-licence/). |
| `crossref-10.1038-nature14539.json` | <https://api.crossref.org/works/10.1038/nature14539> | Crossref work record for DOI 10.1038/nature14539 (LeCun, Bengio and Hinton, "Deep learning", Nature 521, 2015). | Crossref metadata is CC0 (https://www.crossref.org/documentation/metadata-user-licence/). |
| `arxiv-1706.03762.xml` | <https://export.arxiv.org/api/query?id_list=1706.03762> | arXiv Atom entry for 1706.03762 ("Attention Is All You Need"). | arXiv metadata is distributed under the arXiv API terms of use (https://info.arxiv.org/help/api/tou.html); the record is used here as a test fixture. |
| `arxiv-1512.03385.xml` | <https://export.arxiv.org/api/query?id_list=1512.03385> | arXiv Atom entry for 1512.03385 ("Deep Residual Learning for Image Recognition"). | arXiv metadata is distributed under the arXiv API terms of use (https://info.arxiv.org/help/api/tou.html); the record is used here as a test fixture. |

Crossref metadata is CC0. arXiv metadata is used under the arXiv API terms of
use: the records are bibliographic metadata, not the papers themselves.
