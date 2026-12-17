---
bump: patch
---

- Restore frameless floating duplicate stack overlay layout and resolve CSS cascade and dropdown clipping regressions introduced in PR #310.
- Consolidate `.stack-overlay-*` styles in `src/styles/modals.css` with proper card-menu stacking (`z-index`), `overflow: visible` panel container, drag-safe empty-area dismissal, and reduced-motion gating.
