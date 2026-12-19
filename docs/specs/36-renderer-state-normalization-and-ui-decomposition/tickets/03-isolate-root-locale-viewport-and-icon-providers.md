# 03 — Isolate Root `LocaleProvider`, `ViewportProvider`, and Bounded `IconCacheProvider`

## Epic
PRD: Renderer State Normalization, Client Preferences Unification, and View Module Decomposition

## Status
planned

## Blocked by
- `01` — Normalize `UiRuntimeState` Entity Lookups, Fix `SaveEditorStore` Structural Sharing, and Remove Renderer `any` / Semver Duplication

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Root `ElectronApiContext` & Bounded-LRU `IconCacheProvider` (Eliminating Leaf `window.electronAPI` Coupling)**:
  - **Target Area / Seam:** Renderer root providers, `GameIcon`, `GameCard`, `SaveEditorContent`, and `UpdatesReviewModal` (TBD post-`!REC`)
  - Replace module-global unbounded `iconUrlCache` and direct `window.electronAPI` calls in `GameIcon`, `GameCard` (also removing dead `LibraryStoreContext` subscription and unused `isBetaExposed` prop), `SaveEditorContent`, and `UpdatesReviewModal` (enforcing `http:`/`https:` validation before fallback `window.open`) with an injectable root `ElectronApiProvider` and bounded-LRU `IconCacheProvider` that invalidates entries on library refresh.
- [ ] 2. **Root `ViewportProvider`, Instance-Scoped `LocaleProvider` & Declarative Focus/Overlay Seams**:
  - **Target Area / Seam:** `useSubmenuDirection`, `locale-strings`, `LanguagePackModal`, `SettingsModal`, `SearchBar`, and `TooltipProvider` (TBD post-`!REC`)
  - Replace $2N$ per-card `window.resize` listeners in `useSubmenuDirection` with a single passive root `ViewportProvider`; replace permanent module-global listeners and mutable singletons in `locale-strings` with an unmount-safe `LocaleProvider` (unifying language-change persistence through one action instead of manual `new CustomEvent` construction in modals); and replace imperative CSS-class DOM queries (`document.querySelector('.dropdown-menu.show')`, `document.querySelectorAll('.game-card[data-game-key]')`) with shared overlay/focus registration seams.
- [ ] 3. **Provider Isolation, LRU Eviction & Zero-Global-Leak Tests**:
  - **Target Area / Seam:** Renderer provider, `GameCard`, `GameIcon`, `TooltipProvider`, and `locale-strings` Vitest suites (TBD post-`!REC`)
  - Assert rendering $N$ `GameCard` instances attaches at most `1` `window.resize` listener via `ViewportProvider`, `IconCacheProvider` evicts least-recently-used base64 icons past capacity and clears on rescan without cross-test leakage, and `GameCard` tests inject mock adapters via props/context without mutating `Object.defineProperty(window, 'electronAPI', ...)`.

## Acceptance Criteria
- [ ] Leaf presentational views no longer access `window.electronAPI` directly or allocate unbounded module-global caches.
- [ ] Global `window.resize` and language-change listeners are isolated inside root providers with deterministic unmount cleanup, and imperative CSS-selector DOM queries in `TooltipProvider` and `SearchBar` are eliminated.
- [ ] Execute automated verification command: strict TypeScript typecheck, Vite build, and renderer Vitest suites pass.

## Verification Command
```bash
npm run typecheck && npm run build:vite && npm run test:vitest
```
