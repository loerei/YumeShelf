# 05 — Settings `Save Editor` Tab UI (Provider, BYOK, Test Connection & Cache)

## Epic
PRD: Save Editor Translation Overhaul

## Status
completed

## Blocked by
- `04` — IPC Progress Streaming, Thin Controller Cutover & Save Editor UI Simplification

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Add a dedicated `Save Editor` section/tab in `SettingsModal.tsx` following the existing glassmorphism settings layout and scroll-spy section architecture, relocating `autoAllowLargeSaves` from `SettingsSystemTab.tsx`, and exposing provider selection, BYOK credential forms, `Test Connection`, and translation cache management.

- [x] 1. **New `SettingsSaveEditorTab.tsx` Component**:
  - **Files:**
    - **[NEW]** [`src/renderer/components/modals/SettingsSaveEditorTab.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsSaveEditorTab.tsx)
    - **[MODIFY]** [`src/styles/settings.css`](file:///d:/Projects/YumeShelf/src/styles/settings.css)
  - Reuse verified Settings layout classes (`.settings-tab-panel`, `.setting-item`, `.setting-label-with-info`, `.setting-control-zone`, `.primary-btn`, `.secondary-btn`, `SettingInfoTooltip`) with responsive fluid CSS (`rem`, `%`, flexbox/grid; zero hardcoded layout `px`).
  - Controls inside `id="settings-panel-save-editor"` (`role="tabpanel"`, `aria-labelledby="settings-tab-save-editor"`):
    1. **Relocated Large Saves Toggle:** `Always Allow Large Saves (>64 MB)` (`id="auto-allow-large-saves-select"`) preserving existing labels (`strings.setting_auto_allow_large_saves_label`, `strings.setting_auto_allow_large_saves_info`) and `onUpdateDisplayConfig({ autoAllowLargeSaves })` contract.
    2. **Translation Provider Selector:** `<select id="save-editor-translation-provider-select">` with options: `Default (Google Translate - Free)`, `Azure Translator (BYOK)`, `DeepL (BYOK)`, `OpenAI-Compatible (BYOK / Local LLM)`.
    3. **Session-Only Keyring Warning Banner:** Shown whenever `configStatus.persistenceMode === 'session-memory'` and a BYOK provider is selected, clearly stating that OS secure storage is unavailable so entered API keys are kept in memory for the current session only and not saved to disk.
    4. **Conditional BYOK Provider Forms (only fields for the selected provider render):**
       - **Azure:** Password input for Subscription Key (shows masked placeholder when `configured.azure === true`, never hydrates plaintext key; `Clear Key` action when configured) + Region text input + optional Custom Endpoint input.
       - **DeepL:** Password input for API Key (`configured.deepl` indicator + `Clear Key`) + Tier selector (`Auto-detect (:fx)`, `Free`, `Pro`).
       - **OpenAI-Compatible:** Base URL text input (hint showing `https://...` or `http://localhost:11434/v1` for Ollama/LM Studio) + Model text input + optional Password input for API Key (`configured.openai` indicator + `Clear Key`).
    5. **Actions Row & 4-State Error Recovery (`idle` | `submitting` | `success` | `error`):**
       - `Save` button: persists via `updateTranslationConfig`. On `success`, clear local `apiKey` draft so plaintext is not held in React state unnecessarily (also clear unsubmitted `apiKey` draft and displayed `testResult` when `isOpen` becomes `false` or when the user switches the selected provider dropdown). On `Save` failure (rejected promise or validation error), render an inline `role="alert"` error message, keep `Save` mounted for retry, and **preserve** the user's unsaved draft fields (never clear local `apiKey` draft in `finally`).
       - `Test Connection` button: calls `testTranslationProvider` with current draft values guarded by a monotonic sequence ref `testSeqRef.current` so a slow probe from a prior provider cannot overwrite a newly selected provider's state, showing inline success + latency ms or sanitized typed error message.
       - If BYOK text fields (Region, Custom Endpoint, Base URL, Model) are wrapped in a `<form onSubmit>` or attach an `Enter` `onKeyDown` handler, guard submission with `e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current` so CJK/Vietnamese IME confirmation does not prematurely submit.
    6. **Translation Cache Section:** Displays cached entry count from `getTranslationCacheStats()` and a `Clear Cache` button with inline two-step confirmation (`Confirm` / `Cancel`) invoking `clearTranslationCache()`, refreshing stats, and showing a toast notification. On `Clear Cache` failure (rejected promise or `{ ok: false, error }`), display an inline `role="alert"` error message (or error toast) and reset `isClearingCache` in `finally` so the user can retry.
    7. **Focus Retention & Ref-Based Handoff:**
       - Guard in-flight async buttons (`Save`, `Test Connection`, `Clear Key`, and `Confirm` Clear Cache) using pending state + `aria-disabled={isPending}` instead of native HTML `disabled`, so activating a focused button via keyboard never blurs `document.activeElement` to `document.body`.
       - Implement deterministic ref-based focus handoff for conditional button unmounts (`clearCacheBtnRef`, `confirmClearCacheBtnRef`, `apiKeyInputRef`):
         ```tsx
         const clearCacheBtnRef = useRef<HTMLButtonElement | null>(null);
         const confirmClearCacheBtnRef = useRef<HTMLButtonElement | null>(null);
         const apiKeyInputRef = useRef<HTMLInputElement | null>(null);

         const handleOpenClearConfirm = () => {
           setConfirmingClearCache(true);
           queueMicrotask(() => confirmClearCacheBtnRef.current?.focus());
         };

         const handleCancelClearConfirm = () => {
           setConfirmingClearCache(false);
           queueMicrotask(() => clearCacheBtnRef.current?.focus());
         };

         const handleClearKey = async () => {
           if (isSaving) return;
           // ... persist clearKey via updateTranslationConfig ...
           // After configured[provider] becomes false and Clear Key unmounts:
           queueMicrotask(() => apiKeyInputRef.current?.focus());
         };
         ```
         Restore focus to `clearCacheBtnRef.current` via `queueMicrotask` after `Confirm` Clear Cache finishes and unmounts the inline confirmation pair.
    8. **Overflow-Safe Tokenized CSS (`src/styles/settings.css`):**
       - Add grounded, tokenized CSS rules using verified existing tokens (`--field-bg`, `--border-color`, `--text-main`, `--text-sub`, `--accent`, `--hover-bg`) with `min-width: 0` and `overflow-wrap: anywhere` so long custom endpoint URLs or sanitized error messages never cause horizontal overflow inside `.settings-panel` (`min(820px, 90vw)`):
         ```css
         .settings-save-editor-input-row {
           display: flex;
           align-items: center;
           gap: 0.5rem;
           flex: 1 1 auto;
           min-width: 0;
         }
         .settings-save-editor-input {
           flex: 1 1 auto;
           min-width: 0;
           height: 2.625rem;
           padding: 0.5rem 0.75rem;
           background: var(--field-bg);
           color: var(--text-main);
           border: 1px solid var(--border-color);
           border-radius: 6px;
           font-family: inherit;
           font-size: 0.875rem;
           box-sizing: border-box;
         }
         .settings-save-editor-input:focus {
           outline: none;
           border-color: var(--accent);
         }
         .settings-save-editor-banner,
         .settings-save-editor-feedback {
           min-width: 0;
           overflow-wrap: anywhere;
           padding: 0.625rem 0.75rem;
           border-radius: 6px;
           border: 1px solid var(--border-color);
           background: var(--field-bg);
           color: var(--text-main);
           font-size: 0.8125rem;
           line-height: 1.4;
         }
         .settings-save-editor-actions {
           display: flex;
           align-items: center;
           gap: 0.5rem;
           flex-wrap: wrap;
         }
         .settings-save-editor-actions [aria-disabled="true"],
         .settings-save-editor-input-row [aria-disabled="true"] {
           opacity: 0.6;
           pointer-events: none;
         }
         ```

- [x] 2. **Wire `Save Editor` Tab into `SettingsModal.tsx` & Trim `SettingsSystemTab.tsx`**:
  - **Files:**
    - **[MODIFY]** [`src/renderer/components/modals/SettingsModal.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsModal.tsx)
    - **[MODIFY]** [`src/renderer/components/modals/SettingsSystemTab.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsSystemTab.tsx)
  - Add `'save-editor'` to `SettingsTabId`, `SETTINGS_TABS` (placed cleanly between `library` and `system`), and `sectionRefs.current`, and explicitly map `'save-editor'` to `strings.settings_tab_save_editor || 'Save Editor'` in the sidebar tab label lookup (avoiding any fallthrough to `'About'`).
  - Render `<section ref={...} className="settings-section-block">` with `<h3 className="settings-section-heading">{strings.settings_tab_save_editor || 'Save Editor'}</h3>` and `<SettingsSaveEditorTab ... />`, matching the exact separator pattern of sibling tabs.
  - Hydrate `getTranslationConfig()` and `getTranslationCacheStats()` when `isOpen` becomes `true` (with unmount/closed cancellation guard).
  - Remove `autoAllowLargeSaves` control and unused props from [`SettingsSystemTab.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsSystemTab.tsx) (1-to-1 relocation to `SettingsSaveEditorTab.tsx`).

- [x] 3. **Built-in & Template i18n Strings (100% Key Parity)**:
  - **Files:**
    - **[MODIFY]** [`src/locales/builtins/en.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json)
    - **[MODIFY]** [`src/locales/builtins/ja.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json)
    - **[MODIFY]** [`src/locales/builtins/zh.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json)
    - **[MODIFY]** [`language-packs/packs/vi.json`](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json)
    - **[MODIFY]** [`language-packs/templates/en.sample.json`](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json)
  - Add all new `settings_tab_save_editor` and `setting_save_editor_*` localization keys (provider labels, field labels, session-memory keyring warning, Test Connection states, Clear Cache confirmation, error messages) with 100% key parity across all 5 locale files (`save_editor_translate_progress` and `save_editor_rate_limited` were already added in Ticket 04).

- [x] 4. **UI & Integration Tests**:
  - **Files:**
    - **[MODIFY]** [`src/renderer/components/modals/SettingsModal.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsModal.test.tsx)
    - **[NEW]** [`src/renderer/components/modals/SettingsSaveEditorTab.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsSaveEditorTab.test.tsx)
  - Verify: `autoAllowLargeSaves` toggle still updates `updateLibraryConfig({ autoAllowLargeSaves: true })` from its new tab; switching providers reveals only relevant fields; configured key status shows masked state without exposing plaintext; `persistenceMode: 'session-memory'` renders the Linux keyring warning; `Test Connection` renders latency on success and typed error on failure; `Save` and `Clear Cache` error branches render inline `role="alert"` feedback and preserve draft `apiKey` on `Save` failure; async buttons (`Save`, `Test Connection`, `Clear Key`, `Confirm`) use `aria-disabled="true"` (never native `disabled`) and retain focus; `Clear Cache` <-> `Confirm`/`Cancel` and `Clear Key` -> API key input transfer focus via refs without dropping to `document.body`; `Clear Cache` requires confirmation and invokes `clearTranslationCache()`. Require `createMockElectronAPI` in `SettingsModal.test.tsx` and `SettingsSaveEditorTab.test.tsx` to type its mocked methods against `ElectronAPI` (`satisfies Partial<ElectronAPI>` on the base mock object with explicit typed defaults for `onTranslateProgress`, `getTranslationConfig`, `updateTranslationConfig`, `testTranslationProvider`, `getTranslationCacheStats`, and `clearTranslationCache`) rather than casting an untyped literal with `as unknown as ElectronAPI`.

- [x] 5. **Terminal Cutover Build, Dependency & Runtime Smoke Verification**:
  - Execute the full terminal verification chain (`npm run test:translator && npm run build:preload && npm run build:main && npm run build:vite && npm run verify:deps && npm run typecheck && npm run test:unit`) to verify production bundling, packaged `@yumeshelf/translator` dependency resolution, and full unit/integration test parity.
  - Execute a real-runtime Electron/Chromium smoke check (run as a transient `.scratch/` verification script, not committed to `scripts/`) verifying `SettingsModal` (`#settings-panel-save-editor`) and `SaveEditorSearchBar` render with zero CSP/console errors and non-zero computed layout styles, modeled after [`scripts/smoke-save-editor-es3-ui.mjs`](file:///d:/Projects/YumeShelf/scripts/smoke-save-editor-es3-ui.mjs): expose complete typed `electronAPI` stubs in the smoke preload matching Ticket 04's [`src/shared/types/ipc.d.ts`](file:///d:/Projects/YumeShelf/src/shared/types/ipc.d.ts) contract (including `getTranslationConfig`, `getTranslationCacheStats`, and `onTranslateProgress`), use explicit DOM/computed-style wait polling (no static `sleep`), and enforce a bounded timeout with `try/finally` cleanup of the child Electron process and temp directory.

## Acceptance Criteria
- [x] `SettingsModal.tsx` displays a `Save Editor` sidebar navigation item and scroll-spy section containing `autoAllowLargeSaves`, translation provider settings, and cache management.
- [x] Existing `autoAllowLargeSaves` behavior (`updateLibraryConfig({ autoAllowLargeSaves })`) works identically after relocation from `SettingsSystemTab.tsx`.
- [x] BYOK key inputs never pre-fill plaintext keys from Main, clear input state after saving, and display the session-only warning when `persistenceMode === 'session-memory'`.
- [x] Given keyboard focus is on `Save` or `Test Connection`, when the async IPC call is in flight, then the button sets `aria-disabled="true"` (not native `disabled`), blocks duplicate invocations, and retains `document.activeElement`.
- [x] Given keyboard focus is on `Clear Cache`, when activated to reveal `Confirm`/`Cancel`, then focus transfers to `Confirm`; when `Cancel` is clicked or `Confirm` completes, then focus returns to `Clear Cache` without dropping to `document.body`.
- [x] Given keyboard focus is on `Clear Key` for a configured BYOK provider, when clearing succeeds and `Clear Key` unmounts, then focus transfers to the provider's API key `<input>` without dropping to `document.body`.
- [x] Given `updateTranslationConfig` rejects when clicking `Save`, when the error settles, then an inline `role="alert"` error message is rendered, the user's draft `apiKey`/endpoint inputs are preserved, and `Save` remains interactive for retry.
- [x] Given `clearTranslationCache` returns `{ ok: false, error }` or rejects, when `Confirm` settles, then an error message is shown and `Clear Cache` returns to a recoverable state.
- [x] `src/renderer/i18n/locale-strings.test.ts` passes with 100% key parity across `en.json`, `ja.json`, `zh.json`, `vi.json`, and `en.sample.json` (including `settings_tab_save_editor` and `setting_save_editor_*`).
- [x] Production bundles (`build:preload`, `build:main`, `build:vite`), `verify:deps`, `test:translator`, `typecheck`, `test:unit`, and the real-runtime Electron/Chromium smoke check (`#settings-panel-save-editor` and `SaveEditorSearchBar` zero CSP/console errors, non-zero computed layout styles) pass cleanly.
- [x] Execute automated verification command: `npx vitest run src/renderer/components/modals/SettingsModal.test.tsx src/renderer/components/modals/SettingsSaveEditorTab.test.tsx && npm run test:translator && npm run build:preload && npm run build:main && npm run build:vite && npm run verify:deps && npm run typecheck && npm run test:unit`.

## Verification Command
```bash
npx vitest run src/renderer/components/modals/SettingsModal.test.tsx src/renderer/components/modals/SettingsSaveEditorTab.test.tsx && npm run test:translator && npm run build:preload && npm run build:main && npm run build:vite && npm run verify:deps && npm run typecheck && npm run test:unit
```
