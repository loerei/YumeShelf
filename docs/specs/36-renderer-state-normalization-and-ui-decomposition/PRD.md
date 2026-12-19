# PRD: Renderer State Normalization, Client Preferences Unification, and View Module Decomposition

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `HORIZON`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`

## Problem Statement
Although the React 19 renderer (`src/renderer/**`, `src/save-editor.tsx`) maintains zero `@ts-ignore` suppressions and strong test coverage, rapid feature growth across library views, add-ons, mascot interactions, and the Save Editor has accumulated four structural bottlenecks:
1. **Denormalized Recursive `GameEntry` State & Broken `SaveEditorStore` Structural Sharing:**
   - The primary runtime UI store holds a flat array of recursive `GameEntry` trees (`instances[]`, `primaryInstance`) across five overlapping identifier formats, spending hundreds of lines manually synchronizing nested mutations while keeping its index map private—forcing six external hooks and modals into repeated $O(N \times M)$ linear scans.
   - `SaveEditorStore` clones `new Set(dirtyKeys)` and `{ ...modifiedFields }` on every unrelated search, tab, filter, or progress snapshot update (triggering unnecessary `useSyncExternalStore` re-renders) and linearly scans the full `dto.fields` array ($O(F)$) for pinned-field checks instead of reading its `pristineFieldsById` map ($O(P)$).
2. **Fragmented `localStorage` Schemas, Triplicated Mascot State & Unmigrated Standalone Save Editor Boot:**
   - Versioned-envelope parsing and `*_corrupt_*` quarantine logic are copy-pasted across multiple modules while other client keys lack versioned envelopes altogether; standalone Save Editor startup omits `migrateUiPreferences`; mascot domain logic entangles static `.mp3` bundler imports, pure state transitions, `localStorage` side effects, and WebAudio playback in one file; and standalone mascot state/persistence is triplicated across provider, widget, and settings modal modules.
3. **Leaf `window.electronAPI` Coupling, Unbounded Global Icon Cache & $2N$ Per-Card `window` Listeners:**
   - Presentational leaf views invoke global `window.electronAPI` directly, cache base64 icon data URLs in an unbounded module-global `Map` without LRU eviction or rescan invalidation, attach $2N$ `window.resize` listeners across $N$ rendered game cards, rely on permanent module-singleton `window` listeners for localization, and execute imperative CSS-selector `document.querySelector` lookups.
4. **Multi-Concern Orchestration Monoliths, 53-Prop Drilling, Dead View Code & Boolean Flag Soup:**
   - `SettingsModal` coordinates seven independent domains in ~1,370 lines and drills 53 props (including 6 mutable DOM ref maps) into `SettingsLibraryTab` (which also retains ~95 lines of dead path-list UI); `SaveEditorSearchBar` embeds a batch-translation watchdog/retry job controller with hardcoded `30s`/`120s` timers and duplicate reload logic inside a search input toolbar; `LibraryGrid` duplicates optimistic `toggleFavorite` rollback logic from `useLibraryActions`; and legacy settings/translation views model mutually exclusive async lifecycles with multi-boolean flag soup.

## Solution
Normalize renderer state stores, centralize client-side preferences and root infrastructure providers, and decompose monolithic UI orchestrators while preserving 100% of existing visual layout, keyboard focus flows, and UXUI:
1. Normalize `UiRuntimeState` entity storage (`byId` + `allIds` + public $O(1)$ `resolveGameByKey` selector across canonical aliases), eliminate all external $O(N \times M)$ linear game scans, preserve `SaveEditorStore` `dirtyKeys`/`modifiedFields` reference identity across non-edit updates, switch pinned-field selectors to $O(1)$ `pristineFieldsById` lookups, remove the 4 remaining renderer `any` occurrences, and reuse `@yumeshelf/addons` `compareSemver` instead of local `compareSemverLite`.
2. Consolidate all client-only UI `localStorage` keys into a single typed `UiPreferencesStore` with shared versioned-envelope validation and monotonic quarantine, run `migrateUiPreferences` on standalone Save Editor boot, split pure mascot state-machine transitions from WebAudio and storage adapters, and eliminate duplicated standalone mascot state in `MascotWidget` and `SettingsModal`.
3. Introduce root `LocaleProvider`, `ViewportProvider`, and bounded-LRU `IconCacheProvider` (with rescan invalidation and injected `ElectronAPI` context), removing direct `window.electronAPI` calls and dead store subscriptions from leaf views, validating external fallback URLs (`http:`/`https:`), and replacing $2N$ per-card `window.resize` listeners and imperative global DOM queries with declarative context/ref seams.
4. Decompose `SettingsModal` into per-tab domain controllers (eliminating 53-prop drilling into `SettingsLibraryTab` and deleting dead `DefaultLibraryPathsList`, with injectable rescan watchdog thresholds), extract a headless `SaveTranslationJobController` (with injectable watchdog thresholds) and unified reload action out of `SaveEditorSearchBar`, deduplicate `LibraryGrid` optimistic `toggleFavorite` into `useLibraryActions`, and replace remaining multi-boolean async flag soup with Discriminated Unions.

## User Stories
1. As a player browsing a 500+ game library or searching a 30,000-variable RPG Maker save, I want $O(1)$ entity/pinned-field lookups, bounded base64 icon memory, single root resize listeners, and zero redundant dirty-set re-renders on every keystroke.
2. As a player opening the standalone Save Editor window, I want migrated theme, locale, and pinned-field preferences loaded consistently through the same versioned client storage layer as the main launcher window.
3. As a frontend maintainer modifying a single Settings tab or Save Editor toolbar feature, I want isolated domain controllers and pure presentational views testable through narrow public interfaces without 50-method global `window.electronAPI` mocks or 53-prop drills.

## Implementation Decisions
- **Normalized Store Contract:** `ObservableUiRuntimeStore` maintains normalized logical game and instance tables internally, exposing $O(1)$ `getGameByKey(key)` / `byId` selectors so entity mutations update a single canonical record while derived projections preserve existing view contracts.
- **Structural Sharing Invariant (`SaveEditorStore`):** `dirtyKeys` and `modifiedFields` references only change when field edits, resets, or save commits actually mutate dirty state; search, tab, filter, collapse, translation, and load-progress updates reuse existing references.
- **Root Infrastructure Providers:** `ViewportProvider` owns a single passive `window.resize` listener; `LocaleProvider` owns language state and custom-event/storage synchronization with clean unmount teardown; `IconCacheProvider` owns a bounded LRU icon cache invalidated on library refresh.
- **Discriminated Union Lifecycles:** Replace detached `isLoading` + `isError` + `errorMessage` boolean combinations in Settings, Bergamot, Language Pack, Error Boundary, and Save Editor views with explicit Discriminated Unions.

## Upstream Assumptions
> *(Required under `!FUT` / `Spec Depth: HORIZON`; reconcile via `!REC` after upstream PRDs land)*
- `@yumeshelf/engine/save-patch` (`PRD 30`), `@yumeshelf/translator/bergamot-manifest` (`PRD 31`), `@yumeshelf/i18n` (`PRD 32`), `@yumeshelf/library/identity` (`PRD 33`), and reconciled shared IPC DTOs + structured IPC error envelopes + backend `LibraryConfig` update-mode fields (`PRD 35`) are landed on the target baseline.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Internal state normalization, React provider hierarchy, hook decomposition, bounded LRU eviction on cached base64 game icons, and `http:`/`https:` scheme validation on fallback `window.open` calls. Zero changes to intended visual styling, keyboard navigation, DOM accessibility roles, or persisted user preferences.

## Testing Decisions
- **Behavioral Store & View Tests:** Test `UiRuntimeState` $O(1)$ multi-alias resolution and single-source mutation sync, `SaveEditorStore` reference stability (`Object.is`) on search/tab updates, `UiPreferencesStore` versioned quarantine and standalone `save-editor.tsx` migration execution, `IconCacheProvider` LRU eviction + rescan invalidation without mutating global `window.electronAPI`, `ViewportProvider` single `window.resize` registration across $N$ cards, and `SaveTranslationJobController` watchdog transitions with millisecond test thresholds.

## Out of Scope
- Virtual Nested Folders & Dual Workspace UI (`PRD 03`), which builds directly atop this normalized renderer store and decomposed grid/settings foundation (run `!REC` on `PRD 03` after `PRD 36` lands).

## Tickets
- `01` — Normalize `UiRuntimeState` Entity Lookups, Fix `SaveEditorStore` Structural Sharing, and Remove Renderer `any` / Semver Duplication (`tickets/01-normalize-renderer-stores-and-structural-sharing.md`)
- `02` — Unify `UiPreferencesStore`, Standalone `save-editor.tsx` Migration, and Pure Mascot State Separation (`tickets/02-unify-client-preferences-and-mascot-separation.md`)
- `03` — Isolate Root `LocaleProvider`, `ViewportProvider`, and Bounded `IconCacheProvider` (`tickets/03-isolate-root-locale-viewport-and-icon-providers.md`)
- `04` — Decompose `SettingsModal`, `SaveEditorSearchBar`, and `LibraryGrid` Orchestrators With Discriminated Unions (`tickets/04-decompose-settings-searchbar-grid-and-flag-soup.md`)
