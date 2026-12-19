# 01 — Normalize `UiRuntimeState` Entity Lookups, Fix `SaveEditorStore` Structural Sharing, and Remove Renderer `any` / Semver Duplication

## Epic
PRD: Renderer State Normalization, Client Preferences Unification, and View Module Decomposition

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Normalized `UiRuntimeState` Tables & Public $O(1)$ Multi-Key Lookup Selectors**:
  - **Target Area / Seam:** Renderer runtime library store and external game-lookup consumers in `App`, stack builders, library actions, and add-on modals (TBD post-`!REC`)
  - Normalize logical game and instance storage inside `UiRuntimeState` (`byId`, `instancesById`, `allIds`) and expose public $O(1)$ `getGameByKey` / selector helpers, replacing the 390-line 3-way nested sync boilerplate and eliminating repeated $O(N \times M)$ linear `.find()` scans across all external renderer callers.
- [ ] 2. **`SaveEditorStore` Reference Structural Sharing, $O(1)$ Pinned Field Lookups & Type/Semver Cleanup**:
  - **Target Area / Seam:** Save Editor external store, save view-model selectors, add-ons manager hook, IPC event binder, and shelf-tab styles (TBD post-`!REC`)
  - Preserve `dirtyKeys` and `modifiedFields` object references across non-edit store updates (`setSearchQuery`, `setActiveTab`, `setFilter`, `toggleSectionCollapse`, `setFileProgress`, `setTranslations`) so `useSyncExternalStore` subscribers do not re-render on unrelated ticks, and replace $O(F)$ `dto.fields` linear scans for pinned-tab rendering/visibility with $O(P)$ `pristineFieldsById` lookups.
  - Eliminate all remaining explicit `any` and `as unknown as number` casts in production renderer files, and replace local `compareSemverLite` in the add-ons manager hook with `compareSemver` from `@yumeshelf/addons`.
- [ ] 3. **Store Normalization, Reference-Identity & Selector Complexity Tests**:
  - **Target Area / Seam:** Renderer runtime store, Save Editor store, and add-on version comparison unit tests (TBD post-`!REC`)
  - Assert `Object.is(prev.dirtyKeys, next.dirtyKeys)` and `Object.is(prev.modifiedFields, next.modifiedFields)` remain `true` across search/tab/progress updates, verify $O(1)$ canonical entity resolution across all game/instance key forms, and verify prerelease semver parity (`1.0.0-alpha.1 < 1.0.0`).

## Acceptance Criteria
- [ ] `UiRuntimeState` exposes $O(1)$ indexed game/instance lookup selectors with single-source entity updates, and zero external renderer modules perform nested `allGames` + `instances` linear scans.
- [ ] `SaveEditorStore` preserves `dirtyKeys` and `modifiedFields` reference identity on non-edit state transitions and resolves pinned fields via `pristineFieldsById`.
- [ ] Zero explicit `any` annotations or duplicate semver comparators remain in `src/renderer/**`.
- [ ] Execute automated verification command: strict TypeScript typecheck, Vite production bundle build, and renderer Vitest suites pass.

## Verification Command
```bash
npm run typecheck && npm run build:vite && npm run test:vitest
```
