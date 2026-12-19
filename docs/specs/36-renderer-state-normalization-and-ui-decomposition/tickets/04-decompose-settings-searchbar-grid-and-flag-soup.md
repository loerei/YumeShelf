# 04 — Decompose `SettingsModal`, `SaveEditorSearchBar`, and `LibraryGrid` Orchestrators With Discriminated Unions

## Epic
PRD: Renderer State Normalization, Client Preferences Unification, and View Module Decomposition

## Status
planned

## Blocked by
- `01` — Normalize `UiRuntimeState` Entity Lookups, Fix `SaveEditorStore` Structural Sharing, and Remove Renderer `any` / Semver Duplication
- `02` — Unify `UiPreferencesStore`, Standalone `save-editor.tsx` Migration, and Pure Mascot State Separation
- `03` — Isolate Root `LocaleProvider`, `ViewportProvider`, and Bounded `IconCacheProvider`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Per-Tab Settings Controllers, Dead `DefaultLibraryPathsList` Removal & Narrow Tab Slot Props**:
  - **Target Area / Seam:** `SettingsModal`, `SettingsLibraryTab`, `SettingsSaveEditorTab`, and `useBergamotModels` (TBD post-`!REC`)
  - Delete unreferenced `DefaultLibraryPathsList` dead code in `SettingsLibraryTab`, extract independent domain hooks/controllers per settings tab (library paths + category CRUD with injectable `rescanWatchdogMs`, save-editor translation config/test/cache), shrinking `SettingsLibraryTabProps` from 53 drilled props down to cohesive domain controller/slot props while preserving 100% of existing settings DOM structure, focus recovery, and i18n bindings.
- [ ] 2. **Headless `SaveTranslationJobController`, Unified Save Reload & Deduplicated `LibraryGrid` Favorite Action**:
  - **Target Area / Seam:** `SaveEditorSearchBar`, `SaveFileList`, `LibraryGrid`, and `useLibraryActions` (TBD post-`!REC`)
  - Extract batch translation lifecycle, progress subscription, cancellation, and staleness/rate-limit watchdogs (with injectable `watchdogTimeoutMs` / `rateLimitTimeoutMs` parameters) out of `SaveEditorSearchBar` into a dedicated `useSaveTranslationJob` controller, unify `SaveEditorSearchBar` disk reload with `SaveFileList`'s full loader (preserving progress events and large-save/ES3 options), and delete duplicated optimistic `toggleFavorite` rollback logic from `LibraryGrid` in favor of `useLibraryActions`.
- [ ] 3. **Replace Remaining Async Multi-Boolean Flag Soup With Discriminated Unions**:
  - **Target Area / Seam:** Category CRUD, Save Editor translation settings/toolbar, Save Editor sidebar folder state, Bergamot model actions, `LanguagePackModal`, and `AppErrorBoundary` (TBD post-`!REC`)
  - Model mutually exclusive async workflows (`idle | loading/submitting | success | error` with co-located `error` / `data` payloads) via Discriminated Unions so stale error banners and impossible multi-flag states become unrepresentable at compile time.
- [ ] 4. **Isolated Controller & UI Regression Tests**:
  - **Target Area / Seam:** Settings tabs, `SaveTranslationJobController`, `SaveEditorSearchBar`, and `LibraryGrid` Vitest suites (TBD post-`!REC`)
  - Test `SaveTranslationJobController` watchdog/rate-limit transitions directly with millisecond timeouts, test per-tab settings controllers without 50-method mock fixtures, and keep all existing `SettingsModal`, `SaveEditorSearchBar`, and `LibraryGrid` integration assertions green.

## Acceptance Criteria
- [ ] `DefaultLibraryPathsList` dead code is removed, `SettingsModal` delegates tab state to per-domain controllers (eliminating 53-prop drilling into `SettingsLibraryTab`), `SaveEditorSearchBar` delegates batch translation and disk reload to dedicated controllers with injectable watchdog thresholds, and `LibraryGrid` shares one canonical `toggleFavorite` action with `useLibraryActions`.
- [ ] Multi-boolean async lifecycle flags across Settings, Bergamot, Language Pack, `AppErrorBoundary`, and Save Editor toolbar/sidebar are replaced by exhaustive Discriminated Unions.
- [ ] Execute automated verification command: strict TypeScript typecheck, Vite build, and full Vitest suite pass.

## Verification Command
```bash
npm run typecheck && npm run build:vite && npm run test:vitest
```
