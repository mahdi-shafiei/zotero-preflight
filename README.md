# Paper Reconciler (Zotero Plugin)

A Zotero plugin foundation that combines:

- multi-preprint workflow support (arXiv, bioRxiv, medRxiv, ChemRxiv, OSF, SSRN) with metadata enrichment hooks and PDF URL generation
- duplicate detection and reconciliation primitives (fingerprinting, scoring, grouping, merge plans)

## Architecture

- `plugin/core/` — pure, testable domain logic (runtime-agnostic)
- `plugin/modules/` — Zotero adapters wrapping core logic
- `plugin/bootstrap.js` — plugin lifecycle and reconciliation orchestration
- `tests/` — Node test suite for core behavior

## Development

```bash
npm test
```

## Implemented Milestones

1. ✅ arXiv/Crossref fetcher interfaces in `plugin/core/arxiv.js`.
2. ✅ merge-plan generation and apply logic in `plugin/core/duplicates.js`.
3. ✅ preview + confirm merge UI flow skeleton in `plugin/bootstrap.js` + `plugin/modules/duplicates.js`.

## Next Milestones

1. Replace placeholder resolver endpoints with production arXiv/Crossref adapters and retries.
2. Persist accepted merge plans to Zotero transactions (field updates + child attachment migration).
3. Add preference-controlled scoring weights and threshold tuning UI.
