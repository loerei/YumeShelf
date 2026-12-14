# 02 — Migrate `game.runInBackground` (v3 -> v4) & Decommission Legacy C++ Injector

## Epic
PRD: Chromium/NW.js Background Runner Add-on & Legacy C++ Injector Cleanup (Epic 19)

## Status
planned

## Blocked by
- `01` — Stage `background-chromium` Add-on Manifest, Registry Entry & Launch-Args Tests

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Schema v3 -> v4 Migration (`game.runInBackground` -> `game.addons`)**:
  - **Files:**
    - **[MODIFY]** [`src/main/library-state/migrations.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.ts)
    - **[MODIFY]** [`src/main/library-state/actions.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts)
    - **[MODIFY]** [`src/main/library-state/continuity.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/continuity.ts)
    - **[MODIFY]** [`src/main/library-state/loader.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/loader.ts)
  - Increment `CURRENT_SCHEMA_VERSION` from `3` to `4` in `migrations.ts` and register `4: migrationM3to4` in `BASELINE_MIGRATIONS`.
  - Add `migrationM3to4` iterating over all records in `db.games` and `db.archivedGames`:
    ```ts
    const CHROMIUM_BACKGROUND_ADDON_ID = 'background-chromium';
    const CHROMIUM_BACKGROUND_COMPATIBILITY: EngineCompatibilityRules = [
      { tag: 'RPGM', variants: ['mv', 'mz'] },
      'HTML'
    ];
    ```
    - If `record.runInBackground === true` and `matchesEngineCompatibility(mapStoredEngineToCompatibilityInput(record.engine), CHROMIUM_BACKGROUND_COMPATIBILITY)` is `true`, merge `{ addonId: 'background-chromium', enabled: true }` into `record.addons` via `normalizeGameAddons` unless an entry with `addonId === 'background-chromium'` already exists (preserve existing entry/settings untouched).
    - If `record.runInBackground === true` on an incompatible or unknown engine (e.g., Unity, RPG Maker VX Ace, Unknown), do NOT add `background-chromium`.
    - Delete `record.runInBackground` unconditionally on every record.
  - Remove `runInBackground` from `StoredGameRecord`. In `mergeCanonicalGameRecord` and the 3 canonicalization merge blocks in `migrations.ts`, preserve `runInBackground: true` ONLY when `Boolean(existing.runInBackground || record.runInBackground)` is true (otherwise `delete merged.runInBackground` — never write `runInBackground: false`) so multi-step v0/v1/v2 -> v4 upgrades carry `true` into `migrationM3to4` while post-v4 `canonicalizeLibraryDatabase` calls never re-introduce `runInBackground`.
  - Remove `toggleRunInBackground` and all `runInBackground` references from `actions.ts`, `continuity.ts`, and `loader.ts`.

- [ ] 2. **Delete Legacy C++ Injector & Remove Main/Preload/IPC Wiring**:
  - **Files:**
    - **[DELETE]** [`native/background-injector/`](file:///d:/Projects/YumeShelf/native/background-injector) (`build.js`, `injector.cpp`, `payload.cpp`, and `build/` artifacts)
    - **[MODIFY]** [`src/main/playtime-session-manager/injector.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager/injector.ts)
    - **[MODIFY]** [`src/main/playtime-session-manager.ts`](file:///d:/Projects/YumeShelf/src/main/playtime-session-manager.ts)
    - **[MODIFY]** [`src/main/ipc/controllers/library.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/library.controller.ts)
    - **[MODIFY]** [`src/preload.ts`](file:///d:/Projects/YumeShelf/src/preload.ts)
    - **[MODIFY]** [`src/preload.js`](file:///d:/Projects/YumeShelf/src/preload.js)
    - **[MODIFY]** [`src/shared/types/game.ts`](file:///d:/Projects/YumeShelf/src/shared/types/game.ts)
    - **[MODIFY]** [`src/shared/types/ipc.d.ts`](file:///d:/Projects/YumeShelf/src/shared/types/ipc.d.ts)
  - Delete the entire `native/background-injector/` directory.
  - In `src/main/playtime-session-manager/injector.ts`, remove `InjectDllOptions`, `injectRunInBackgroundDll`, and now-unused imports (`execFile`, `path`, `sanitizeUserPaths`, `extractSanitizedCauseChain`); preserve `isPidAlive`, `SpawnHelperOptions`, and `spawnHelper`.
  - In `src/main/playtime-session-manager.ts`, remove the `injectRunInBackgroundDll` import/invocation and the `runInBackground` parameter from `launchTrackedGame(gameKey, exePath, launchParams?)`.
  - In `src/main/ipc/controllers/library.controller.ts`, remove the `toggle-run-in-background` IPC handler and stop destructuring/passing `runInBackground` in `launch-yume`.
  - Remove `toggleRunInBackground` from `src/preload.ts` AND directly from tracked `src/preload.js` (note: `pnpm run build:preload` emits `dist/preload.js`, not `src/preload.js`, so update both), remove `runInBackground?: boolean` from `src/shared/types/game.ts`, and remove `toggleRunInBackground` + `launchYume`'s `runInBackground` field from `src/shared/types/ipc.d.ts`.

- [ ] 3. **Remove Legacy `Run in Background` UI Toggle & Locale Keys**:
  - **Files:**
    - **[MODIFY]** [`src/renderer/components/GameCard.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.tsx)
    - **[MODIFY]** [`src/renderer/hooks/useLibraryActions.ts`](file:///d:/Projects/YumeShelf/src/renderer/hooks/useLibraryActions.ts)
    - **[MODIFY]** [`src/locales/builtins/en.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json)
    - **[MODIFY]** [`src/locales/builtins/ja.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json)
    - **[MODIFY]** [`src/locales/builtins/zh.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json)
    - **[MODIFY]** [`language-packs/packs/vi.json`](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json)
    - **[MODIFY]** [`language-packs/templates/en.sample.json`](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json)
  - Remove `'toggle-bg'` from `GameCardAction` and remove the `.dropdown-item.action-background-run` `menuitemcheckbox` button from `GameCard.tsx`, preserving all other context menu items (including `GameCardAddonsSubmenu`) unchanged.
  - Remove the `case 'toggle-bg':` branch and `runInBackground` forwarding in `launchYume` from `useLibraryActions.ts`.
  - Remove the unused `action_background_run` key from all 5 locale files (`en.json`, `ja.json`, `zh.json`, `vi.json`, `en.sample.json`).

- [ ] 4. **Migration & Regression Test Suite Updates**:
  - **Files:**
    - **[MODIFY]** [`src/main/library-state/migrations.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.test.ts)
    - **[MODIFY]** [`src/main/library-state/actions-logical-group.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions-logical-group.test.ts)
    - **[MODIFY]** [`src/main/library-state/actions-playtime.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions-playtime.test.ts)
    - **[MODIFY]** [`src/main/library-state/actions-addons.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions-addons.test.ts)
    - **[MODIFY]** [`src/main/library-state/actions-manual-game.test.ts`](file:///d:/Projects/YumeShelf/src/main/library-state/actions-manual-game.test.ts)
    - **[MODIFY]** [`tests/playtime-session-manager.test.js`](file:///d:/Projects/YumeShelf/tests/playtime-session-manager.test.js)
    - **[MODIFY]** [`src/renderer/App.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/App.test.tsx)
    - **[MODIFY]** [`src/renderer/components/Header.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/Header.test.tsx)
    - **[MODIFY]** [`src/renderer/components/modals/SettingsModal.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsModal.test.tsx)
    - **[MODIFY]** [`src/renderer/entrypoint-cutover.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/entrypoint-cutover.test.tsx)
    - **[MODIFY]** [`src/renderer/hooks/useLibraryActions.test.ts`](file:///d:/Projects/YumeShelf/src/renderer/hooks/useLibraryActions.test.ts)
  - Add v3 -> v4 migration tests in `migrations.test.ts` verifying:
    1. `runInBackground: true` on `RPG Maker MV`, `RPG Maker MZ`, and `HTML / WebGL` adds `{ addonId: 'background-chromium', enabled: true }` to `addons` and deletes `runInBackground`.
    2. `runInBackground: true` on `Unity`, `RPG Maker VX Ace`, or `Unknown` deletes `runInBackground` without adding `background-chromium`.
    3. Existing `addons` entry for `background-chromium` (e.g., `enabled: false`) is preserved without duplication.
    4. `archivedGames` records are migrated identically, and multi-step `v1 -> v4` upgrade preserves `runInBackground: true` through canonicalization into `background-chromium`.
  - Update hardcoded `schemaVersion: 3` fixtures/assertions in `migrations.test.ts`, `actions-logical-group.test.ts`, and `actions-playtime.test.ts` to `CURRENT_SCHEMA_VERSION` (`4`) where current-version behavior is expected.
  - Remove legacy `toggleRunInBackground` / `runInBackground` / `injectRunInBackgroundDll` assertions from the remaining test files while keeping `isTransientSessionReadError`, `toggleAutoTranslate`, and all other existing behavioral tests intact.

## Acceptance Criteria
- [ ] `native/background-injector/` is deleted and zero references to `native/background-injector`, `injectRunInBackgroundDll`, `toggleRunInBackground`, `toggle-run-in-background`, `action_background_run`, or `runInBackground` remain in tracked source, locales, or tests (excluding historical migration input fixtures in `migrations.test.ts` / `migrations.ts`).
- [ ] `isPidAlive` and `spawnHelper` in `src/main/playtime-session-manager/injector.ts` remain intact and functional.
- [ ] Schema v3 -> v4 migration converts `runInBackground: true` on compatible engines to `background-chromium` in `game.addons` without duplicating existing entries, strips `runInBackground` from incompatible engines, and handles `archivedGames`.
- [ ] `GameCard.tsx` no longer renders the legacy `action-background-run` item while preserving all remaining menu items and `GameCardAddonsSubmenu`.
- [ ] Execute automated verification command: `pnpm run build:preload && pnpm run build:main && pnpm run typecheck && pnpm run test:unit`.

## Verification Command
```bash
pnpm run build:preload && pnpm run build:main && pnpm run typecheck && pnpm run test:unit
```
