# 04 - `<Game Name>` Tab, `<Addon Name>` Detail/Settings View & 3-Tier Pinned Menu

## Epic
PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

## Status
planned

## Blocked by
- `02` - Main Process Add-on Host Adapter, Guarded Auto-Update & IPC Controller
- `03` - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked. Preserve existing `GameCard` context menu items (`autoTranslate`, `runInBackground`, etc.).

- [ ] 1. **`<Game Name>` Tab inside `AddonsManagerModal` (Prism-Style)**:
  - **Files:**
    - **[NEW]** [AddonsGameTab.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsGameTab.tsx)
    - **[MODIFY]** [AddonsManagerModal.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.tsx) (also mounts `AddonDetailView` into `selectedAddonId` slot)
    - **[NEW]** [AddonsGameTab.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsGameTab.test.tsx)
  - Render compatible installed add-ons for the selected game from main-process `addons:list-for-game(gameKey)` (`EngineCompatibilityResult`: `'exact' | 'partial-unverified' | 'incompatible'`, with `'partial-unverified'` warning badge when game `arch`/`variant` is unknown; zero runtime `@yumeshelf/engine` imports in renderer), enable/disable checkboxes (invoking `useAddonsManager` callback which reads `existing` from the latest `ObservableUiRuntimeStore` snapshot inside its serialized critical section and passes `{ addonId, enabled: nextEnabled, ...(existing?.settings ? { settings: existing.settings } : {}) }` so toggling never erases saved `settings`), global Pin toggle, running-game lock with tooltip, and opt-in `"Show incompatible / all add-ons"` override for `Unknown`/misdetected games.
  - Clicking an add-on row outside its checkbox/buttons opens `<Addon Name>` in the sidebar via **Parent Target Filtering** (banning `event.stopPropagation()` / `event.stopImmediatePropagation()`, and never calling `event.preventDefault()` on native `<input type="checkbox">`):
    ```tsx
    const INTERACTIVE_ROW_SELECTOR =
      'button, a, input, select, textarea, [role="button"], [data-interactive]';

    const handleRowClick = (e: React.MouseEvent<HTMLElement>, addonId: string) => {
      if ((e.target as Element).closest(INTERACTIVE_ROW_SELECTOR)) return;
      onSelectAddon(addonId);
    };
    ```
- [ ] 2. **`<Addon Name>` Detail, Declarative Settings & Changelog Tab (Windhawk / VS Code Style)**:
  - **Files:**
    - **[NEW]** [AddonDetailView.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonDetailView.tsx)
    - **[NEW]** [AddonSettingsForm.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonSettingsForm.tsx)
    - **[NEW]** [AddonDetailView.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonDetailView.test.tsx)
  - Header: default/category add-on icon (or CSP-safe raster `data:image/png|jpeg|webp` only; never `data:image/svg+xml` or remote `https:` icon URLs), name, version, author, validated `readmeUrl` external link when present (omitted when absent; `AddonManifestBase` has no `iconUrl`/`repoUrl`/`homepageUrl`), Install/Update/Uninstall (displaying quantitative `0–100%` install progress alongside the progress bar), global Pin toggle, and `Auto Update` checkbox.
  - For focused buttons initiating async IPC mutations in `AddonDetailView.tsx` and `AddonSettingsForm.tsx` (`Install`, `Update`, `Uninstall`, `Save Settings`, `Retry` doc fetch), block duplicate activations via a pending state guard and `aria-disabled={isPending}` rather than native HTML `disabled={isPending}` so Chromium/Electron retains `document.activeElement` throughout execution and resets `aria-disabled="false"` in `finally`. Guard all `Enter` / `Escape` `keydown` handlers on `AddonSettingsForm.tsx` text inputs against active IME composition (`if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) return;`).
  - Sub-tabs (declarative only, zero arbitrary add-on HTML/JS): `Details` (sanitized `MarkdownLite` with `onOpenExternalUrl={window.electronAPI?.openExternalUrl}`), `Settings` (when opened without a `gameKey` context, render a disabled/empty-context state prompting game selection; otherwise auto-rendered switches/selects/inputs from `configSchema` + `Raw JSON` toggle enforcing plain object + `isSafeRecordKey` + finite `string | number | boolean` validation, invoking `useAddonsManager` save callback which preserves `existing?.enabled ?? false` inside its serialized critical section), and `Changelog` (sanitized `MarkdownLite` with `onOpenExternalUrl={window.electronAPI?.openExternalUrl}`). Include a `docReloadCount` state counter in the `addons:get-doc(addonId, 'readme' | 'changelog')` `useEffect` dependency array with `let cancelled = false`, wrapping the async fetch in `try/catch/finally` so switching `selectedAddonId`/tabs never renders stale content and any rejection when `!cancelled` logs `console.error('[AddonDetailView] Failed to load addon doc:', { addonId: sanitizeUserPaths(addonId), docType, error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)) })`, transitions `docState` to `{ status: 'error', error: ... }` (clearing loading state), and renders a localized error message with a `<button type="button">` Retry control that increments `docReloadCount`.
- [ ] 3. **Compact 3-Tier `Add-ons` Submenu on `GameCard`:**
  - **Files:**
    - **[MODIFY]** [GameCard.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.tsx)
    - **[NEW]** [GameCardAddonsSubmenu.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCardAddonsSubmenu.tsx)
    - **[MODIFY]** [useLibraryActions.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useLibraryActions.ts) & [useLibraryActions.test.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useLibraryActions.test.ts)
    - **[MODIFY]** [GameCard.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.test.tsx)
    - **[MODIFY]** [en.json](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), [ja.json](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), [zh.json](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), [vi.json](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json), [en.sample.json](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json)
  - Tier 1: `Add-ons` -> Tier 2: `Manage Add-ons` (opens `<Game Name>` tab) and `Pinned Add-ons` flyout -> Tier 3: checkboxes for globally pinned add-ons compatible with this game (locked while active; compact empty state if none pinned).
  - Keep `GameCardAddonsSubmenu.tsx` strictly presentational (props + callbacks only; zero direct `window.electronAPI` or `useOverlay()` imports). In `GameCard.tsx`, fetch `window.electronAPI.listAddonsForGame(gameKey)` **only** when `isMenuOpen` is `true` (inside the existing `if (!isMenuOpen) return;` `useEffect` pattern with a `let cancelled = false` cleanup flag), never on `GameCard` mount. Initialize pinned add-ons state as `null` (or track `isLoadingPinnedAddons: boolean`) when `isMenuOpen` triggers the fetch so `GameCardAddonsSubmenu.tsx` distinguishes in-flight loading from the compact empty state until the lazy fetch settles; when `isMenuOpen` is `true` and `!gameKey || typeof api?.listAddonsForGame !== 'function'`, immediately set `pinnedAddons` to `[]` and `isLoadingPinnedAddons` to `false`, and on IPC rejection (`.catch((err) => ...)`) when `!cancelled`, log via `sanitizeUserPaths` (imported from `../../shared/path-sanitizer`) before clearing `isLoadingPinnedAddons` (`false`) and setting `pinnedAddons` to `[]`:
    ```ts
    console.warn('[GameCard] Failed to load pinned addons:', {
      gameKey: sanitizeUserPaths(gameKey),
      error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
    });
    ```
    Add `'manage-addons'` and `'toggle-addon'` to `GameCardMenuAction` (and optional `addonId?: string; enabled?: boolean` to `GameCardMenuPayload`) in `GameCard.tsx`, and handle them in `useLibraryActions.ts` (`openModal('addons-manager', { gameKey, initialTab: 'game' })` and `case 'toggle-addon'` reading `existing = currentGame?.addons?.find((a) => a.addonId === addonId)` from `store.getSnapshot().allGames`, calling `electronAPI.setGameAddonConfig(key, { addonId, enabled: nextEnabled, ...(existing?.settings ? { settings: existing.settings } : {}) })`, updating `store.updateGame(key, { addons: updatedAddons })` on success, and in `catch (err)` logging via existing `sanitizeUserPaths` and `formatErr` before calling `showToast(...)` while preserving focus on `menuBtnRef.current` via `GameCard.handleMenuSelect`):
    ```ts
    console.error(
      `[AppShell] Failed to toggle addon "${sanitizeUserPaths(addonId)}" for gameKey "${sanitizeUserPaths(key)}":`,
      formatErr(err)
    );
    ```
    In `AddonsGameTab.test.tsx`, `AddonDetailView.test.tsx`, `GameCard.test.tsx`, and `useLibraryActions.test.ts`, wrap renderer component tests in `<LibraryStateProvider store={store}>`, restore `vi.spyOn(console, ...)` in `afterEach`/`try/finally`, ban `as unknown as ElectronAPI` / `as any` casts on `addons:*` mock methods, and require `addons:*` test mocks to be typed against `Pick<ElectronAPI, ...>` returning `GameAddonConfig[]` fixtures.

## Acceptance Criteria
- [ ] `GameCard` context menu fetches `listAddonsForGame` lazily only when `isMenuOpen` is `true` (with `cancelled` guard and loading-vs-empty distinction) and renders `Add-ons` -> `Manage Add-ons` / `Pinned Add-ons` -> pinned checkboxes without dumping unpinned add-ons, preserving all existing menu items; `GameCard.test.tsx` updates the `.dropdown-item.has-submenu` count assertion from `2` to `3`, asserts `listAddonsForGame` is not called on initial mount and is called only when opening the menu (typing the mock via `satisfies Pick<ElectronAPI, 'listAddonsForGame'>` and restoring `window.electronAPI` in `finally`), asserts `listAddonsForGame` rejection emits a sanitized `console.warn` (scrubbing a sample home-directory path to `<USER_DIR>`) while falling back to `[]` (restoring `vi.spyOn(console, 'warn')` in `afterEach`/`try/finally`), asserts `Pinned Add-ons` checkboxes are locked/disabled when `game.isRunning` is `true`, and verifies the compact empty state when no globally pinned compatible add-ons exist; `useLibraryActions.test.ts` asserts `'manage-addons'` calls `openModal('addons-manager', { gameKey, initialTab: 'game' })`, `'toggle-addon'` preserves `existing?.settings` when calling `electronAPI.setGameAddonConfig` and updates `store.updateGame(key, { addons: updatedAddons })` on success, and IPC rejection catches the error to emit a sanitized `console.error` alongside `showToast(...)` without mutating `store` (restoring `vi.spyOn(console, 'error')` in `afterEach`/`try/finally`).
- [ ] `AddonsGameTab.test.tsx` verifies `'partial-unverified'` warning badge, opt-in `"Show incompatible / all add-ons"` override toggle, active-game toggle locking, `settings` preservation when toggling `enabled`, and Parent Target Filtering on add-on rows (activating a nested checkbox or `Pin`/`Update`/`Uninstall` button executes the child action without opening `<Addon Name>` AND a `document`-level `click` listener still receives the bubbled event; clicking the row outside interactive descendants opens `<Addon Name>`).
- [ ] `AddonDetailView.test.tsx` verifies `aria-disabled` focus retention on in-flight async action buttons (`Install`/`Update`/`Save Settings`/`Retry`: sets `aria-disabled="true"` instead of native `disabled`, retains `document.activeElement`, ignores duplicate clicks, and resets `aria-disabled="false"` in `finally`), quantitative `0–100%` install progress display, and IME composition guards on `AddonSettingsForm` text inputs (`Enter`/`Escape` during `compositionstart` or `keyCode === 229` does not fire submission/dismiss).
- [ ] Clicking an add-on row in `<Game Name>` or `All Installed Add-ons` opens `<Addon Name>` with sanitized Details/Changelog (`onOpenExternalUrl` wired, guarded against out-of-order `getDoc` responses on rapid add-on/tab switching, plus localized error state + Retry button + sanitized `console.error` on `getDoc` rejection) and declarative `configSchema` Settings + `Raw JSON` mode (preserving `existing?.enabled` when saving `settings`); `AddonDetailView.test.tsx` verifies bidirectional form <-> `Raw JSON` sync, `enabled` preservation on settings save, empty-`gameKey` disabled Settings state, out-of-order `getDoc` resolution (deferred Add-on A resolving after Add-on B), `getAddonDoc` rejection error state + Retry re-fetch + `<USER_DIR>` scrubbing in `console.error`, CSP-safe icon filtering (`data:image/png|jpeg|webp` rendered vs `data:image/svg+xml` and `https:` rejected/fallen back), `readmeUrl` scheme validation (`https:`/`http:` allowed vs `javascript:`/`file:`/`data:` blocked), header `Install`/`Update`/`Uninstall` (including local-only `selectedAddonId` focus handoff), global `Pin` toggle, and `Auto Update` checkbox IPC payloads, and rejection of invalid JSON / schema-violating `Raw JSON` (including `__proto__`/`constructor`/`prototype` keys and `1e309`/`Infinity`) without invoking persistence IPC (rendering visible validation error feedback and keeping the input/save control mounted without evicting focus to `document.body`).
- [ ] Execute automated verification command: `npm run typecheck && npm run test:unit && npm run build:vite && npm run build:main && npm run build:preload && npm run verify:deps`

## Verification Command
```bash
npm run typecheck && npm run test:unit && npm run build:vite && npm run build:main && npm run build:preload && npm run verify:deps
```
