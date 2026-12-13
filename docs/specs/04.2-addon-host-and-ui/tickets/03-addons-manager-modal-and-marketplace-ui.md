# 03 - Unified `AddonsManagerModal` Shell, Marketplace & All Installed Views

## Epic
PRD: Electron Add-on Host Integration, Persistence & Unified UI (Epic 04.2)

## Status
planned

## Blocked by
- `02` - Main Process Add-on Host Adapter, Guarded Auto-Update & IPC Controller

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Sanitized External-Link Guard Verification on `MarkdownLite`**:
  - **Files:**
    - **[MODIFY]** [MarkdownLite.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/MarkdownLite.tsx) (verify/extend if needed for third-party README/Changelog markdown blocks without raw HTML injection)
    - **[MODIFY]** [MarkdownLite.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/MarkdownLite.test.tsx)
  - Enforce strict `https:`/`http:` URL scheme allowlist (blocking `javascript:`, `file:`, `data:`, `shell:`) and zero raw HTML injection (strictly React JSX elements; no `dangerouslySetInnerHTML`) for third-party add-on descriptions, READMEs, and Changelogs.
- [ ] 2. **Unified `AddonsManagerModal` Sidebar Shell, `Marketplace` & `All Installed Add-ons` Views:**
  - **Files:**
    - **[NEW]** [AddonsManagerModal.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.tsx)
    - **[NEW]** [AddonRequestView.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonRequestView.tsx)
    - **[NEW]** [useAddonsManager.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useAddonsManager.ts)
    - **[NEW]** [AddonsManagerModal.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.test.tsx)
    - **[MODIFY]** [OverlayProvider.tsx](file:///d:/Projects/YumeShelf/src/renderer/providers/OverlayProvider.tsx) & [OverlayProvider.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/providers/OverlayProvider.test.tsx) (extend `ModalType`, `ModalPayloadMap`, `ActiveModalEntry`, and `OpenModalFn` for `'addons-manager'`)
    - **[MODIFY]** [ui-runtime-state.ts](file:///d:/Projects/YumeShelf/src/renderer/state/ui-runtime-state.ts) & [ui-runtime-state.test.ts](file:///d:/Projects/YumeShelf/src/renderer/state/ui-runtime-state.test.ts) (extend `isDomainGroupProperty` at `ui-runtime-state.ts:329` to `'favorite' in patch || 'addons' in patch` so `store.updateGame(gameKey, { addons })` updates top-level `game.addons`, `primaryInstance.addons`, and all `instances` entries atomically)
    - **[MODIFY]** [Header.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/Header.tsx), [Header.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/Header.test.tsx) & [App.tsx](file:///d:/Projects/YumeShelf/src/renderer/App.tsx)
    - **[NEW]** [addons.css](file:///d:/Projects/YumeShelf/src/styles/addons.css) & **[MODIFY]** [style.css](file:///d:/Projects/YumeShelf/src/style.css) (import `src/styles/addons.css` in `src/style.css` after `settings.css` and before `responsive.css`)
    - **[MODIFY]** [en.json](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), [ja.json](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), [zh.json](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), [vi.json](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json), [en.sample.json](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json)
  - Extend `OverlayProvider.tsx`:
    ```ts
    // ModalType: | 'addons-manager'
    // ModalPayloadMap: 'addons-manager': { gameKey?: string; initialTab?: 'marketplace' | 'game' | 'installed' } | undefined;
    // ActiveModalEntry: | { readonly type: 'addons-manager'; readonly payload?: ModalPayloadMap['addons-manager'] }
    // OpenModalFn: ModalPayloadMap[T] extends undefined ? [type: T] : undefined extends ModalPayloadMap[T] ? [type: T, payload?: ModalPayloadMap[T]] : [type: T, payload: ModalPayloadMap[T]]
    ```
  - Isolate IPC fetching (`addons:list-catalog(gameKey?)` returning `{ addons, lastSyncedAt, offline }`, installed state, and mutation locking) and `LibraryStoreContext` (`ObservableUiRuntimeStore`) synchronization in `useAddonsManager.ts` with async fetch state modeled as a discriminated union (`idle | loading | ready | error`) and separate monotonic request generation counters (`catalogSeqRef` and `gameSeqRef`) for `listCatalog(gameKey)` and `listForGame(gameKey)` checking `if (seq !== seqRef.current) return;` across `try`, `catch`, and `finally` before mutating hook state, and split `Request Add-on for a Tool` + `Sent Requests` into `AddonRequestView.tsx`. In `useAddonsManager.ts` and `AddonRequestView.tsx`, wrap every IPC mutation (`install`, `uninstall`, `update`, `importLocalArchive`, `setPinned`, `setAutoUpdate`, `setGameAddonConfig`, `removeGameAddonConfig`, and `sentRequests` `create`/`updateIssueUrl`/`delete`) in `try/catch`, log sanitized context via `console.error(..., { error: sanitizeUserPaths(...), stack: ... })`, clear any per-item pending lock in `finally`, and surface user-visible error feedback via `showToast(...)` (or inline error banner). Read `const store = useContext(LibraryStoreContext);` null-safely (`store?.getSnapshot().allGames`), serialize per-`(gameKey, addonId)` config mutations via a per-key promise chain reading the latest snapshot inside the critical section (never across `await`), call `store?.updateGame(gameKey, { addons: updatedAddons })` on `setGameAddonConfig`/`removeGameAddonConfig`, and on `uninstall` iterate `store?.getSnapshot().allGames` checking both top-level `entry.addons` and `entry.instances` to call `store.updateGame(targetKey, { addons: nextAddons })`. Renderer code MUST use `import type` only from `@yumeshelf/addons` / `@yumeshelf/engine` (zero runtime imports; engine compatibility is evaluated in the main process via IPC). In `AddonsManagerModal.test.tsx`, wrap tests in `<LibraryStateProvider store={store}>`, restore `vi.spyOn(console, 'error')` in `afterEach`/`try/finally`, ban `as unknown as ElectronAPI` / `as any` casts on `addons:*` mock methods (type `addons:*` mocks against `Pick<ElectronAPI, ...>` returning `GameAddonConfig[]` fixtures), assert out-of-order `listCatalog`/`listForGame` promise resolution, assert IPC mutation rejection error handling (with a home-directory path in the rejected error asserting `<USER_DIR>` scrubbing, cleared pending state, and error feedback), assert `store.getSnapshot().allGames` prunes `addonId` across top-level and `instances` on `uninstall`, assert deferred-promise serialization for concurrent toggle + settings save on the same `(gameKey, addonId)`, and use `vi.useFakeTimers()` (with `afterEach(() => vi.useRealTimers())` and `await vi.advanceTimersByTimeAsync(...)` or `vi.useFakeTimers({ shouldAdvanceTime: true })` for async `@testing-library/react` transitions) for debounced search, skeleton loading, and toast/progress timers.
  - Build left vertical sidebar inside the shared `<Modal modalType="addons-manager" isOpen={isOpen} onClose={onClose} panelClassName="addons-modal-panel">` primitive (`src/renderer/components/modals/Modal.tsx`, inheriting `OverlayProvider` Escape coordination, IME-guarded Escape, Tab focus trapping, and unmount focus return to the invoking trigger) supporting `Marketplace`, optional `<Game Name>` slot, `All Installed Add-ons`, and dynamic `<Addon Name>` detail tab slot (`selectedAddonId` state slot exposed in Ticket 03 and mounted to `AddonDetailView` in Ticket 04). When `uninstall` removes a locally imported add-on (not in the Marketplace catalog) while `<Addon Name>` is open, clear `selectedAddonId`, switch to `gameKey ? 'game' : 'installed'`, and focus the corresponding sidebar tab button ref (`gameTabRef.current?.focus()` or `installedTabRef.current?.focus()`) inside `queueMicrotask` so focus does not drop to `document.body`.
  - **Desktop Layout & Scroll Containment (`src/styles/addons.css`):** Import `src/styles/addons.css` in `src/style.css` after `settings.css` and before `responsive.css`, reusing verified tokens from `src/styles/theme.css` (`--card-bg`, `--border-color`, `--text-main`, `--text-sub`, `--hover-bg`) and enforcing `min-width: 0`, `min-height: 0`, `flex-shrink: 0`, and `scrollbar-gutter: stable`:
    ```css
    .addons-modal-panel {
      width: min(960px, 92vw);
      max-width: 960px;
      height: min(640px, 84vh);
      max-height: calc(100vh - 48px);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .addons-modal-shell {
      display: flex;
      flex: 1 1 auto;
      min-height: 0;
      min-width: 0;
    }
    .addons-sidebar {
      width: 220px;
      flex-shrink: 0;
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-right: 1px solid var(--border-color);
      background: var(--card-bg);
    }
    .addons-sidebar-nav {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      scrollbar-gutter: stable;
    }
    .addons-sidebar-footer {
      flex-shrink: 0;
      border-top: 1px solid var(--border-color);
    }
    .addons-content-pane {
      flex: 1 1 0%;
      min-width: 0;
      min-height: 0;
      overflow-y: auto;
      scrollbar-gutter: stable;
    }
    .addons-row {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .addons-row-meta {
      flex: 1 1 0%;
      min-width: 0;
    }
    .addons-row-title,
    .addons-sidebar-tab-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .addons-row-url {
      overflow-wrap: anywhere;
    }
    .addons-row-actions {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    ```
  - **Interaction, Focus Retention & IME Guards:**
    - **Parent Target Filtering (ban `stopPropagation()`):** In `All Installed Add-ons` (`AddonsManagerModal.tsx`), coordinate clickable add-on rows containing nested checkboxes and action buttons (`Update`, `Pin`, `Uninstall`) strictly via parent target filtering (banning `event.stopPropagation()` and `event.stopImmediatePropagation()`, and never calling `event.preventDefault()` on native `<input type="checkbox">`):
      ```tsx
      const INTERACTIVE_ROW_SELECTOR =
        'button, a, input, select, textarea, [role="button"], [data-interactive]';

      const handleRowClick = (e: React.MouseEvent<HTMLElement>, addonId: string) => {
        if ((e.target as Element).closest(INTERACTIVE_ROW_SELECTOR)) return;
        onSelectAddon(addonId);
      };
      ```
    - **Synchronous Focus Handoff on Dynamic List Deletion:** In `All Installed Add-ons` (`AddonsManagerModal.tsx`) and `Sent Requests` (`AddonRequestView.tsx`), key all list rows by immutable entity ID (`key={addon.id}` / `key={request.id}`) and maintain a lightweight `Map<string, HTMLButtonElement>` ref map + `emptyFallbackRef` (`tabIndex={-1}`). On row removal (`Uninstall` or `Delete`), capture `const neighbor = items[index + 1] ?? items[index - 1]` before mutation and transfer focus in `queueMicrotask` after the item is removed (banning `setTimeout` + `document.querySelector` focus hacks):
      ```tsx
      const actionBtnRefs = useRef(new Map<string, HTMLButtonElement>());
      const emptyFallbackRef = useRef<HTMLDivElement | null>(null);

      const handleRemoveItem = async (index: number, id: string) => {
        const neighbor = items[index + 1] ?? items[index - 1];
        const removed = await onRemove(id);
        if (!removed) return;
        queueMicrotask(() => {
          if (neighbor) {
            actionBtnRefs.current.get(neighbor.id)?.focus();
          } else {
            emptyFallbackRef.current?.focus();
          }
        });
      };
      ```
    - **`aria-disabled` Focus Retention on In-Flight Async Action Buttons:** For focused buttons initiating async IPC mutations (`Install`, `Update`, `Uninstall`, `Import Local Archive`, `Submit Request`), block duplicate activations via a pending state guard and `aria-disabled={isPending}` rather than native HTML `disabled={isPending}` (preventing Chromium/Electron from blurring `document.activeElement` to `document.body`):
      ```tsx
      const handleAsyncClick = async () => {
        if (isPending) return;
        await runMutation();
      };

      <button
        type="button"
        aria-disabled={isPending}
        onClick={() => void handleAsyncClick()}
      >
        {isPending ? strings.addons_saving : strings.addons_save}
      </button>
      ```
    - **IME Composition Guards & Transient-Empty Reset Grace:** Guard all `Enter` / `Escape` `keydown` handlers on text inputs (`Marketplace` search, `AddonRequestView` form & inline `issueUrl` edit) against active IME composition (`if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) return;`). On the `Marketplace` search input, track `isComposingRef` and apply a cancellable `EMPTY_RESET_GRACE_MS = 50` grace timer before resetting filtered catalog state on input-driven `value.trim() === ''`, re-checking on `compositionend` if still empty and clearing the timer on unmount, while keeping explicit Clear button and non-composing `Escape` immediate:
      ```tsx
      const EMPTY_RESET_GRACE_MS = 50;
      const isComposingRef = useRef(false);
      const emptyGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

      const clearEmptyGrace = () => {
        if (emptyGraceTimerRef.current !== null) {
          clearTimeout(emptyGraceTimerRef.current);
          emptyGraceTimerRef.current = null;
        }
      };
      useEffect(() => clearEmptyGrace, []);
      ```
  - **`Marketplace` tab:** Pre-filters by launching game's engine when opened from a game (with 1-click clear chip), name/author search, engine filter, skeleton loading, offline cache banner, `minAppVersion` lock notice, quantitative install progress (`0–100%` percentage from `addons:install` progress events alongside the progress bar), and "Import Local Archive".
  - **`All Installed Add-ons` tab:** Ordered by `installedAt` ascending (earliest -> latest), displaying `New Version Available` badge, Update, global Pin, and Uninstall; clicking a row outside its interactive descendants opens `<Addon Name>` via Parent Target Filtering.
  - **Bottom Sidebar `Request Add-on for a Tool` & `Sent Requests`:** Render a bottom-pinned `Request Add-on for a Tool` button opening a form with fields in this exact order:
    1. `Tool Name` (required text input)
    2. `Link` (required `https:`/`http:`-validated URL input)
    3. `Target Game Engine(s)` (optional free-text input, no forced tags; may pre-fill from the launching game's detected engine when opened from a game context menu)
    4. `Description` (textarea capped at `<= 1500` chars for OS/browser URL length safety)
    5. Optional triage questions preceded by helper copy `"Please answer any of these if possible, you can leave anything you don't know unanswered:"` (each row renders the question on the left and a compact 2-button `[ Yes ] [ No ]` toggle pair on the right, both unselected by default = `Unknown`, clicking the active button again deselects back to `Unknown`; serialized into the GitHub Issue Markdown body as `Yes` / `No` / `Unknown`; authoritative English source copy for `en.json` and issue body):
       - `You are this tool's developer and will work with us on Github Issue.`
       - `This tool's source code is publicly available.`
       - `This tool is generally downloadable using well-known APIs (e.g., Github Release) without restriction.`
       - `This tool is paywalled.`
    Submitting opens the pre-filled GitHub Issue draft (`https://github.com/yumeshelf/addon-registry/issues/new?labels=addon-request&title=Add-on Request for <Tool Name>&body=...`) via IPC/`shell.openExternal` and saves a local record (`{ id, toolName, toolUrl, createdAt, searchIssueUrl, issueUrl? }`). Provide a `Sent Requests` sub-view listing persisted requests with **Find on GitHub** (`issues?q=is:issue+in:title+<toolName>`), manual `issueUrl` attach/edit, and delete.
  - Maintain 5-file locale parity (`en.json`, `ja.json`, `zh.json`, `vi.json`, `en.sample.json` verified by `locale-strings.test.ts`) with zero hardcoded English strings.

## Acceptance Criteria
- [ ] `OverlayProvider` supports `openModal('addons-manager', payload?)`, `AddonsManagerModal` opens from Header or game context menu, and `All Installed Add-ons` lists entries oldest-to-newest with update badges.
- [ ] `AddonsManagerModal.test.tsx` verifies `Marketplace` name/author search, engine pre-filter + 1-click clear chip, offline cache banner (`offline: true`), `minAppVersion` lock notice, quantitative install progress (`0–100%`), out-of-order `listCatalog`/`listForGame` async response guards (`catalogSeqRef`/`gameSeqRef`), IPC mutation error isolation (`console.error` with `<USER_DIR>` scrubbing, pending lock cleanup, error feedback), `ObservableUiRuntimeStore` `uninstall` pruning + local-only `selectedAddonId` focus return, per-`(gameKey, addonId)` deferred-promise serialization, and "Import Local Archive"; `ui-runtime-state.test.ts` asserts multi-instance `updateGame(gameKey, { addons })` propagation.
- [ ] `AddonsManagerModal.test.tsx` verifies Parent Target Filtering on `All Installed Add-ons` rows (activating a nested checkbox or `Pin`/`Update`/`Uninstall` button executes the child action without opening `<Addon Name>` AND a `document`-level `click` listener still receives the bubbled event; clicking the row outside interactive descendants opens `<Addon Name>`).
- [ ] `AddonsManagerModal.test.tsx` verifies synchronous `queueMicrotask` focus handoff on dynamic row removal in `All Installed Add-ons` (`Uninstall`) and `Sent Requests` (`Delete`): removing row `k` transfers `document.activeElement` to row `k + 1` (or `k - 1`, or the empty-state container when the last row is removed) without dropping focus to `document.body`.
- [ ] `AddonsManagerModal.test.tsx` verifies `aria-disabled` focus retention on in-flight async action buttons (`Install`/`Update`/`Submit Request`): while the IPC promise is pending, the button sets `aria-disabled="true"` (not native `disabled`), retains `document.activeElement`, ignores duplicate clicks, and resets `aria-disabled="false"` in `finally`.
- [ ] `AddonsManagerModal.test.tsx` verifies IME composition guards (pressing `Enter` or `Escape` during active `compositionstart` or `keyCode === 229` in `Marketplace` search or `AddonRequestView` inputs does not fire submission/clear/dismiss) and `Marketplace` search `EMPTY_RESET_GRACE_MS = 50` grace timer (a transient `change("")` followed within `15ms` by `compositionstart` and non-empty input does not flash/reset the filtered view; remaining empty past `50ms` or clicking Clear resets the filter).
- [ ] `src/styles/addons.css` is imported in `src/style.css` (after `settings.css`, before `responsive.css`) and applies `min-width: 0` truncation on `.addons-row-meta` / `.addons-row-title` with `flex-shrink: 0` on `.addons-row-actions`, plus `min-height: 0; overflow-y: auto; scrollbar-gutter: stable` on `.addons-sidebar-nav` and `.addons-content-pane` so long game names/URLs never push action buttons off-panel or clip `.addons-sidebar-footer`.
- [ ] `Request Add-on for a Tool` validates `Link` (`https:`/`http:`) and `Description` length (`<= 1500`), renders 4 optional `[ Yes ] [ No ]` triage toggles (`aria-pressed="false"` initially, `"true"` on click, `"false"` on re-click to deselect back to `Unknown`) serializing `Yes`/`No`/`Unknown` into the GitHub Issue Markdown body, opens the pre-filled GitHub Issue URL, and persists entries viewable/editable/deletable in `Sent Requests`; `AddonsManagerModal.test.tsx` explicitly asserts that invalid `Link` (`javascript:`, `ftp:`, empty) or `Description > 1500` chars displays validation feedback without invoking submit IPC or `shell.openExternal`.
- [ ] `MarkdownLite.test.tsx` explicitly asserts blocking of `file:`, `shell:`, `javascript:`, `data:`, and case/whitespace-variant URIs (verifying `onOpenExternalUrl` is not called on blocked links), and all 5 locale files (`en`, `ja`, `zh`, `vi`, `en.sample`) contain matching i18n keys.
- [ ] Execute automated verification command: `npm run typecheck && npm run test:vitest`

## Verification Command
```bash
npm run typecheck && npm run test:vitest
```
