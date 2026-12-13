# 04 - Task Action Triggers, Input Popover & Credential Settings UI

## Epic
PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

## Status
planned

## Blocked by
- `02` - Generalized Add-on Credential Vault, Env Injection & Secret Redaction
- `03` - Floating Task Drawer & Play-Button Conflict Guard

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Per-Addon Credentials Section inside `AddonDetailView` `Settings` Tab & `OverlayProvider` / `App.tsx` Modal Seams**:
  - **Files:** **[NEW]** [AddonCredentialsSection.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonCredentialsSection.tsx), **[NEW]** [AddonCredentialsSection.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonCredentialsSection.test.tsx), **[MODIFY]** [AddonDetailView.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonDetailView.tsx), **[MODIFY]** [AddonDetailView.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonDetailView.test.tsx), **[MODIFY]** [AddonsManagerModal.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.tsx), **[MODIFY]** [AddonsManagerModal.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsManagerModal.test.tsx), **[MODIFY]** [OverlayProvider.tsx](file:///d:/Projects/YumeShelf/src/renderer/providers/OverlayProvider.tsx), **[MODIFY]** [OverlayProvider.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/providers/OverlayProvider.test.tsx), **[MODIFY]** [App.tsx](file:///d:/Projects/YumeShelf/src/renderer/App.tsx)
  - Render `<AddonCredentialsSection key={addonId} ... />` inside `AddonDetailView`'s existing `Settings` sub-tab whenever `manifest.credentialsSchema` is non-empty (available even when `AddonsManagerModal` is opened without a `gameKey`, since credentials are per-addon). Keying on `addonId` ensures switching `selectedAddonId` in `AddonsManagerModal` unmounts the previous add-on's credential draft inputs, pending flags, and error banners cleanly.
  - Fetch `getAddonCredentialsStatus(addonId)` on open, guard the fetch in `useEffect` (and the manual Retry handler) with a monotonic request generation counter and cleanup `cancelled` flag (`const reqId = ++fetchSeqRef.current; ... if (cancelled || reqId !== fetchSeqRef.current) return;`) so an in-flight response for a prior `addonId` or superseded retry never overwrites newer state, display `persistenceMode` badge (`os-keychain` vs `session-memory` warning), show `Configured` / `Not configured` badge per field, masked password input for entering a new value, Save button, and Clear button (never displaying or pre-filling saved secret values), implementing all 4 UI states and IME-safe `Enter` handling:
    - **Status Fetch**: `loading` (inline status message), `ready`, and `error` (inline `.addons-banner.is-error` with Retry button, mirroring `AddonDetailView.tsx`).
    - **Per-Field Save / Clear**: Non-optimistic (wait for IPC resolution before updating `configured[field.key]`); guard in-flight clicks with per-field pending state + `aria-disabled={isFieldPending}` (never native `disabled`); clear the input value ONLY on successful save (preserve user input on error so they can fix/retry); render an inline `.addons-banner.is-error` banner on rejection.
    - **IME-Safe `Enter` Guard**: Guard `Enter` keydown on credential `<input type="password">` fields against active IME composition (`e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current`) before triggering Save:
      ```tsx
      const isComposingRef = useRef(false);
      const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, key: string) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          void handleSaveField(key);
        }
      };
      ```
  - Extend `ModalPayloadMap['addons-manager']` in `OverlayProvider.tsx` with optional `focusAddonId?: string` and `initialDetailSubTab?: 'details' | 'settings' | 'changelog'` and forward both (`focusAddonId={getModalPayload('addons-manager')?.focusAddonId}`, `initialDetailSubTab={getModalPayload('addons-manager')?.initialDetailSubTab}`) to `<AddonsManagerModal>` in `App.tsx` (syncing `activeSubTab` in `AddonDetailView` when `initialSubTab` changes in addition to initial state) so missing-credential prompts deep-link straight to that add-on's `Settings` tab even if `AddonDetailView` was already mounted for the target `addonId`.
  - Register `'addon-task-input'` in `OverlayProvider.tsx` (`ModalType`, `ModalPayloadMap`, `ActiveModalEntry`) with payload:
    ```ts
    'addon-task-input': {
      readonly gameKey: string;
      readonly gameName: string;
      readonly addonId: string;
      readonly addonName: string;
      readonly action: AddonActionSpec;
      readonly credentialsSchema?: readonly AddonCredentialField[];
    };
    ```
  - Mount `<AddonTaskInputModal>` in `App.tsx` when `isModalOpen('addon-task-input')` is true, passing `fallbackFocusRef={gridContainerRef}` (mirroring `AddonsManagerModal` and `DeleteGameModal`), so both `AddonsGameTab` and `GameCardAddonsSubmenu` open it via `openModal('addon-task-input', payload)` without rendering a modal inside a leaf `GameCard` or dropdown menu. On the missing-credential deep-link, close `'addon-task-input'` before calling `openModal('addons-manager', { focusAddonId, initialDetailSubTab: 'settings' })` so `OverlayProvider` updates the stack cleanly.
  - Add unit tests in `OverlayProvider.test.tsx` verifying `openModal('addon-task-input', payload)` and `openModal('addons-manager', { focusAddonId, initialDetailSubTab: 'settings' })` preserve and clear their typed payloads cleanly, in `AddonsManagerModal.test.tsx` asserting that opening `AddonsManagerModal` with `focusAddonId` and `initialDetailSubTab="settings"` selects the targeted add-on and activates its `Settings` sub-tab (including `AddonCredentialsSection`), and two deterministic deferred-promise unit tests for stale-response and draft-bleed prevention: (a) in `AddonDetailView.test.tsx`, enter a draft password for `addonA`, rerender `AddonDetailView` with `addonId="addonB"`, and assert the password input is cleared (verifying `key={addonId}` remount) and `addonA`'s late-resolving status promise does not overwrite `addonB`'s rendered state; (b) in `AddonCredentialsSection.test.tsx`, trigger a superseded Retry or `addonId` prop change while the first `getAddonCredentialsStatus` deferred promise is pending and assert the late response is discarded by `fetchSeqRef`.

- [ ] 2. **Dynamic `AddonTaskInputModal` for Parameterized Actions**:
  - **Files:** **[NEW]** [AddonTaskInputModal.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonTaskInputModal.tsx), **[NEW]** [AddonTaskInputModal.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonTaskInputModal.test.tsx)
  - Wrap the existing `<Modal modalType="addon-task-input" isOpen={isOpen} onClose={onClose} fallbackFocusRef={fallbackFocusRef}>` primitive (`src/renderer/components/modals/Modal.tsx`), paired symmetrically with Item 1's registration of `'addon-task-input'` in `ModalType`, `ModalPayloadMap`, and `ActiveModalEntry` (`src/renderer/providers/OverlayProvider.tsx`), providing `OverlayProvider`-coordinated IME-safe `Escape` dismissal (`event.isComposing || event.keyCode === 229`) and deterministic focus return.
  - Render dynamic fields from `AddonActionSpec.inputSchema` (`string`, `number`, `boolean`, `select`) with default values, required-field validation, and Run / Cancel actions:
    - Guard `Enter` form submission in text/number `<input>` fields against active IME composition using `e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current` (covering WebKit/Chromium post-`compositionend` `Enter`).
    - Keep the Run button focusable (`aria-disabled={isSubmitting}`) with an in-flight guard; when required fields are empty or invalid on submit, display inline field-level validation messages instead of silently disabling the Run button.
    - When `runAddonTask` rejects with `TASK_GAME_ACTIVE_CONFLICT`, `TASK_QUEUE_FULL`, or `TASK_INVALID_INPUT`, keep the modal open, reset `isSubmitting` in `finally`, and display an inline `.addons-banner.is-error` message so the user can adjust inputs or retry (and on `CREDENTIAL_MISSING`, show the inline missing-credential banner with the one-click Settings deep-link).
  - If the task add-on declares required `credentialsSchema` fields that are not yet configured (checked via `getAddonCredentialsStatus` or on `CREDENTIAL_MISSING` error), show an inline banner with a one-click button that navigates directly to `AddonsManagerModal` -> `<Addon Name>` -> `Settings` tab.

- [ ] 3. **Task Action Triggers in `AddonsGameTab` & `GameCardAddonsSubmenu` (`Pinned Add-ons >>`)**:
  - **Files:** **[MODIFY]** [AddonsGameTab.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsGameTab.tsx), **[MODIFY]** [AddonsGameTab.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AddonsGameTab.test.tsx), **[MODIFY]** [GameCardAddonsSubmenu.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCardAddonsSubmenu.tsx), **[MODIFY]** [GameCard.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.tsx), **[MODIFY]** [GameCard.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.test.tsx), **[MODIFY]** [useLibraryActions.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useLibraryActions.ts), **[MODIFY]** [addons.css](file:///d:/Projects/YumeShelf/src/styles/addons.css)
  - In `AddonsGameTab.tsx`: for installed add-ons with `manifest.strategy === 'task'`, render action trigger buttons (instead of the launch-bound enable checkbox) for each declared `action` in `manifest.actions`. Guard mutating action triggers while `isGameRunning` is true or a task dispatch is in flight using `aria-disabled={isLocked || isDispatching}` with an early return in `onClick` (with `addons_game_running_lock` title) so keyboard users can still tab to the button and inspect its lock title without focus eviction. Clicking an action with `inputSchema` opens `AddonTaskInputModal`; clicking an action without `inputSchema` checks required credentials and dispatches `runAddonTask` directly.
  - In `GameCardAddonsSubmenu.tsx`: preserve the existing 2-item structure (`Manage Add-ons` and `Pinned Add-ons >>`). Inside `Pinned Add-ons >>`, render pinned `strategy: 'task'` add-ons as action trigger menu items (`role="menuitem"`) rather than checkboxes; clicking triggers the same task dispatch / `AddonTaskInputModal` flow (disabled when `isGameRunning` and `mutatesGameFiles !== false`). Ensure `GameCard.test.tsx` covers pinned `strategy: 'task'` action menu items, `isGameRunning` lock behavior for `mutatesGameFiles !== false`, and preserved checkbox behavior for launch-bound add-ons.

- [ ] 4. **5-Locale String Parity**:
  - **Files:** **[MODIFY]** [en.json](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), **[MODIFY]** [ja.json](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), **[MODIFY]** [zh.json](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), **[MODIFY]** [vi.json](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json), **[MODIFY]** [en.sample.json](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json)
  - Add localized strings for `AddonCredentialsSection`, `AddonTaskInputModal`, missing-credential deep-link banner, and task action triggers across all 5 locale files.

- [ ] 5. **Terminal Cutover Build & Real-Runtime Smoke Verification**:
  - Run full production build (`pnpm run build:preload && pnpm run build:main && pnpm run build:vite`) and perform a real-runtime Electron launch/render smoke check verifying `FloatingTaskDrawer`, `AddonCredentialsSection`, and `AddonTaskInputModal` mount cleanly without CSP/console errors and with expected computed layout styles.

## Acceptance Criteria
- [ ] Per-addon credentials can be saved, viewed as configured/unconfigured, and cleared inside `AddonDetailView`'s `Settings` tab without ever exposing plaintext values over IPC or in DOM state after save; switching `addonId` in `AddonDetailView` remounts `<AddonCredentialsSection key={addonId} />` (clearing draft password inputs) and `fetchSeqRef` discards late-resolving `getAddonCredentialsStatus` responses from a prior `addonId` or superseded Retry.
- [ ] *Given* `getAddonCredentialsStatus` rejects, *when* `AddonCredentialsSection` mounts, *then* an inline error banner with a working Retry button is rendered.
- [ ] *Given* keyboard focus is on a field's Save or Clear button in `AddonCredentialsSection`, *when* the IPC mutation is in flight, *then* the button sets `aria-disabled="true"` (retaining focus without native `disabled`), blocks duplicate submissions, preserves the draft input on error with an inline error banner, and clears the draft input + updates `Configured` only after `setAddonCredential` resolves.
- [ ] *Given* an active IME composition (`isComposing: true` or `keyCode === 229`) inside a credential input, *when* `Enter` is pressed, *then* `setAddonCredential` is NOT invoked.
- [ ] Running a task action with missing required credentials surfaces an inline prompt with one-click navigation that closes `'addon-task-input'` and opens `AddonsManagerModal` with `focusAddonId` and `initialDetailSubTab: 'settings'` active.
- [ ] Parameterized task actions open `AddonTaskInputModal` (wrapping `<Modal modalType="addon-task-input" ...>`) via `OverlayProvider` (from both `AddonsGameTab` and `GameCardAddonsSubmenu`), validate required fields, and dispatch `runAddonTask` with typed inputs; non-parameterized actions dispatch immediately.
- [ ] *Given* an active IME composition (`isComposing: true` or `keyCode === 229`) inside a string/number input in `AddonTaskInputModal`, *when* `Enter` or `Escape` is pressed, *then* neither form submission nor modal dismissal fires.
- [ ] *Given* a required field is empty or `runAddonTask` rejects with `TASK_GAME_ACTIVE_CONFLICT`, *when* the user clicks Run in `AddonTaskInputModal`, *then* the modal stays open, displays the inline validation or error message, keeps Run focusable (`aria-disabled="false"` after `finally`), and does not evict focus to `document.body`.
- [ ] `AddonsGameTab` and `GameCardAddonsSubmenu` (`Pinned Add-ons >>`) trigger `strategy: 'task'` actions while respecting `isGameRunning` locks and preserving existing checkbox behavior for launch-bound add-ons.
- [ ] All 5 locale files (`en.json`, `ja.json`, `zh.json`, `vi.json`, `en.sample.json`) have matching keys for credentials and task action UI.
- [ ] Real-runtime Electron smoke check confirms `FloatingTaskDrawer`, `AddonCredentialsSection`, and `AddonTaskInputModal` render cleanly without CSP or console errors.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm exec vitest run src/renderer/providers/OverlayProvider.test.tsx src/renderer/hooks/useLibraryActions.test.ts src/renderer/components/modals/AddonCredentialsSection.test.tsx src/renderer/components/modals/AddonTaskInputModal.test.tsx src/renderer/components/modals/AddonDetailView.test.tsx src/renderer/components/modals/AddonsManagerModal.test.tsx src/renderer/components/modals/AddonsGameTab.test.tsx src/renderer/components/GameCard.test.tsx src/renderer/i18n/locale-strings.test.ts && pnpm run build:preload && pnpm run build:main && pnpm run build:vite`.

## Verification Command
```bash
pnpm run typecheck && pnpm exec vitest run src/renderer/providers/OverlayProvider.test.tsx src/renderer/hooks/useLibraryActions.test.ts src/renderer/components/modals/AddonCredentialsSection.test.tsx src/renderer/components/modals/AddonTaskInputModal.test.tsx src/renderer/components/modals/AddonDetailView.test.tsx src/renderer/components/modals/AddonsManagerModal.test.tsx src/renderer/components/modals/AddonsGameTab.test.tsx src/renderer/components/GameCard.test.tsx src/renderer/i18n/locale-strings.test.ts && pnpm run build:preload && pnpm run build:main && pnpm run build:vite
```
