# 05 — Save Editor Inline ES3 Password Prompt UI & 5-Locale Parity

## Epic
PRD: Unity Easy Save 3 (ES3) Codec, Local Key Extractor & Manual Key Fallback

## Status
done

## Blocked by
- `04` — Save Editor Auto-Key Resolution Cache & Verify-Before-Commit IPC

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve `.save-editor-large-file-state`, `.save-editor-error-box`, keyboard shortcuts (`Ctrl+F`), and existing virtualized table behavior. Reuse `TooltipProvider` (`data-tooltip`) where tooltips appear.

- [x] 1. **ES3 Key Recovery Error Parser & Inline Prompt UI (`SaveEditorContent.tsx`)**:
  - **Files:** **[NEW]** [`src/shared/es3-key-error.ts`](file:///d:/Projects/YumeShelf/src/shared/es3-key-error.ts), **[MODIFY]** [`src/renderer/save-editor/SaveEditorApp.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/SaveEditorApp.tsx), **[MODIFY]** [`src/renderer/save-editor/components/sidebar/SaveEditorSidebar.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/sidebar/SaveEditorSidebar.tsx), **[MODIFY]** [`src/renderer/save-editor/components/SaveEditorContent.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorContent.tsx), **[MODIFY]** [`src/renderer/save-editor/components/sidebar/SaveFileList.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/sidebar/SaveFileList.tsx), **[MODIFY]** [`src/styles/save-editor.css`](file:///d:/Projects/YumeShelf/src/styles/save-editor.css)
  - Add pure parser `parseEs3KeyError(errorMessage)` returning `'required' | 'invalid' | null` matching structured `[ES3_KEY_REQUIRED]` / `[ES3_KEY_INVALID]` error markers from `save-editor:load-data`.
  - Widen `SaveEditorContentProps.onRetryLoad` (`SaveEditorContent.tsx`), `retryRequest` (`SaveEditorApp.tsx`, `SaveEditorSidebar.tsx`, and `SaveFileListProps.retryRequest` in `SaveFileList.tsx`), and `handleRetryLoad` (`SaveEditorApp.tsx`) to `{ readonly fileName: string; readonly requestId: number; readonly allowLargeSaves?: boolean; readonly password?: string }` (spreading `...(options?.password !== undefined ? { password: options.password } : {})` into `setRetryRequest`).
  - In `SaveFileList.tsx`, widen `handleSelectSlot`'s `options` type to `{ forceDiscard?: boolean; allowLargeSaves?: boolean; password?: string }`, forward `password` from `props.retryRequest` in the `retryRequest` `useEffect`, explicitly destructure `password` from `options` (`const { forceDiscard: _forceDiscard, allowLargeSaves, password, ...loadOptions } = options ?? {};`) and pass `password` nested inside `options` (`...(Object.keys(nestedOptions).length > 0 ? { options: nestedOptions } : {})`, NOT at the top level of `loadSaveData`), while keeping `dispatch.setFileLoaded(res, allowLargeSaves ? { allowLargeSaves: true } : undefined)` free of `password`.
  - Track an in-flight ES3 unlock ref `es3UnlockPendingRef` scoped to `string | null` (storing `fileStatus.fileName` on submit) and synchronize focus inside a `useEffect([fileStatus, activeFileName])` in `SaveEditorContent.tsx` across the `'error' -> 'loading' -> 'loaded'` (or `'error' -> 'loading' -> 'error'`) transition:
    ```ts
    useEffect(() => {
      const pendingFile = es3UnlockPendingRef.current;
      if (!pendingFile) return;
      if (fileStatus.state === 'idle' || activeFileName !== pendingFile) {
        es3UnlockPendingRef.current = null;
        return;
      }
      if (fileStatus.state === 'loaded') {
        es3UnlockPendingRef.current = null;
        contentRef.current?.focus();
        return;
      }
      if (fileStatus.state === 'error') {
        es3UnlockPendingRef.current = null;
        if (parseEs3KeyError(fileStatus.errorMessage) === 'invalid') {
          passwordInputRef.current?.focus();
        } else {
          contentRef.current?.focus();
        }
      }
    }, [fileStatus, activeFileName]);
    ```
    so `contentRef.current?.focus()` (using existing `tabIndex={-1}` on `contentRef`) is called both when `fileStatus.state` settles to `'loaded'` for the matching file and when it settles to `'error'` with a non-invalid error (such as `PARSE_FAILED`, `DECOMPRESSION_FAILED`, or `ES3_KEY_REQUIRED` after `'loading'` unmounts the recovery DOM), preventing focus from dropping to `document.body`, while refocusing the password `<input>` if it settles back to `'error'` with `'invalid'`. Also reset local `es3Password` (`setEs3Password('')`) inside the `fileStatus.state === 'loaded'` branch of the `useEffect` (clearing manually entered passwords from component memory on unlock) and whenever `activeFileName` changes (alongside `isComposingRef.current = false`), and retain `allowLargeSaves: true` per `fileName` across the active retry sequence if a save file is both `> 64 MB` (`SAVE_TOO_LARGE`) and encrypted (`ES3_KEY_REQUIRED`).
  - Match `SAVE_TOO_LARGE`'s `'loading'` branch (`if (fileStatus.state === 'loading')` rendering `<div className="loading">`) and track local `isSubmittingEs3Key` in the shared `handleUnlockSubmit` handler (invoked by both `Unlock` `onClick` and non-IME `Enter` `onKeyDown`, with an early return `if (isSubmittingEs3Key || isClearingEs3Key) return;`, and cleared in `useEffect` whenever `fileStatus.state !== 'loading'` or `fileStatus` changes).
  - When `fileStatus.state === 'error'` matches `parseEs3KeyError`, render a centered recovery state (`.save-editor-es3-key-state` matching `.save-editor-large-file-state` layout) containing:
    - Password `<input type="password">` with `aria-label={strings.save_editor_es3_key_placeholder || 'Enter ES3 save password'}` (tracking `isComposingRef` via `onCompositionStart` / `onCompositionEnd` alongside `e.nativeEvent.isComposing || e.keyCode === 229` on `Enter`, matching `SaveFieldInputs.tsx`), inline validation/invalid-key error banner (`.save-editor-es3-key-error` with `role="alert"` scoped to `.save-editor-es3-key-error` when `kind === 'invalid'`, not on the outer `.save-editor-es3-key-state` container), and fluid sizing (`min-width: 0`, responsive max-width).
    - Primary `Unlock` submit button (`aria-disabled={isSubmittingEs3Key || isClearingEs3Key}` pending guard).
    - Secondary `Clear saved key` button when `kind === 'invalid'` guarded by `isClearingEs3Key` (`aria-disabled`), maintaining a live ref `const latestFileStatusRef = useRef(fileStatus); latestFileStatusRef.current = fileStatus;` and capturing `const targetFileName = fileStatus.fileName;` before `await`, importing `sanitizeUserPaths` from `../../../shared/path-sanitizer` and wrapping `await electronAPI.clearSaveEs3Password(gameKey)` in `try { const res = await ...; if (res && res.ok === false) { console.warn('[SaveEditorContent] Failed to clear saved ES3 password:', { gameKey: sanitizeUserPaths(gameKey), error: sanitizeUserPaths(res.error) }); } } catch (err) { console.warn('[SaveEditorContent] Failed to clear saved ES3 password:', { gameKey: sanitizeUserPaths(gameKey), error: sanitizeUserPaths(err instanceof Error ? err.message : String(err)) }); } finally { setIsClearingEs3Key(false); }` (so both `{ ok: false }` and rejected IPC calls are logged safely and cannot leave `Clear saved key` stuck `aria-disabled="true"`), and guarding focus restoration after `await` strictly against the live ref rather than the render-time closure (`if (passwordInputRef.current?.isConnected && latestFileStatusRef.current.state === 'error' && latestFileStatusRef.current.fileName === targetFileName) { passwordInputRef.current.focus(); }`, preventing focus loss to `document.body` and cross-file focus theft).
  - Define the `.save-editor-es3-key-*` CSS rules in `src/styles/save-editor.css` alongside `.save-editor-large-file-state` (without mutating `.save-editor-large-file-state` or `.save-editor-error-box`) so `.save-editor-es3-key-state` contains vertical overflow inside `.save-editor-content { overflow: hidden }`, shrinks cleanly on narrow desktop widths (`min-width: 0`), and styles `[aria-disabled="true"]` and `:focus-visible` on both `Unlock` and `Clear saved key` buttons:
    ```css
    .save-editor-es3-key-state {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: safe center;
        text-align: center;
        gap: 14px;
        padding: 32px 24px;
        width: 100%;
        min-width: 0;
        max-width: 440px;
        max-height: 100%;
        overflow-y: auto;
        scrollbar-gutter: stable;
        box-sizing: border-box;
        margin: 0 auto;
    }

    .save-editor-es3-key-title {
        font-size: 1rem;
        font-weight: 600;
        color: var(--text-main, #ffffff);
    }

    .save-editor-es3-key-desc {
        margin: 0;
        font-size: 0.86rem;
        line-height: 1.5;
        color: var(--text-muted, #9ca3af);
    }

    .save-editor-es3-key-error {
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
        padding: 8px 12px;
        border-radius: 6px;
        background: rgba(239, 68, 68, 0.12);
        border: 1px solid rgba(239, 68, 68, 0.35);
        color: #ef4444;
        font-size: 0.82rem;
        overflow-wrap: anywhere;
    }

    .save-editor-es3-key-input {
        width: 100%;
        min-width: 0;
        box-sizing: border-box;
        padding: 8px 12px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.05);
        border: 1px solid rgba(255, 255, 255, 0.14);
        color: var(--text-main, #ffffff);
        font-size: 0.88rem;
    }

    .save-editor-es3-key-input:focus-visible {
        outline: 2px solid var(--accent, #0078d4);
        outline-offset: 1px;
    }

    .save-editor-es3-key-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 8px;
        width: 100%;
        min-width: 0;
    }

    .save-editor-es3-key-actions button:focus-visible {
        outline: 2px solid var(--accent, #0078d4);
        outline-offset: 2px;
    }

    .save-editor-es3-key-actions button[aria-disabled="true"] {
        opacity: 0.5;
        cursor: not-allowed;
        pointer-events: none;
    }
    ```
- [x] 2. **5-Locale Localization Parity**:
  - **Files:** **[MODIFY]** [`src/locales/builtins/en.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), **[MODIFY]** [`src/locales/builtins/ja.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), **[MODIFY]** [`src/locales/builtins/zh.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), **[MODIFY]** [`language-packs/packs/vi.json`](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json), **[MODIFY]** [`language-packs/templates/en.sample.json`](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json), **[MODIFY]** [`src/renderer/i18n/locale-strings.ts`](file:///d:/Projects/YumeShelf/src/renderer/i18n/locale-strings.ts)
  - Add and type `save_editor_es3_key_title`, `save_editor_es3_key_desc`, `save_editor_es3_key_invalid`, `save_editor_es3_key_placeholder`, `save_editor_es3_key_unlock`, and `save_editor_es3_key_clear` across all 5 language JSON files with zero missing keys.
- [x] 3. **UI, IME, Integration Round-Trip Tests & Docs**:
  - **Files:** **[MODIFY]** [`src/renderer/save-editor/components/SaveEditorContent.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorContent.test.tsx), **[MODIFY]** [`src/renderer/save-editor/components/sidebar/SaveFileList.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/sidebar/SaveFileList.test.tsx), **[MODIFY]** [`src/renderer/save-editor/__tests__/save-editor-integration.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/__tests__/save-editor-integration.test.tsx), **[MODIFY]** [`src/renderer/components/modals/SettingsModal.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/SettingsModal.test.tsx), **[MODIFY]** [`packages/yume-engine/README.md`](file:///d:/Projects/YumeShelf/packages/yume-engine/README.md), **[MODIFY]** [`CHANGELOG.md`](file:///d:/Projects/YumeShelf/CHANGELOG.md)
  - Verify `ES3_KEY_REQUIRED` renders inline password prompt, `Enter` with IME guard (`isComposing: true` and `fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })`) does NOT call `onRetryLoad`, non-IME `Enter` submits `password`, `aria-disabled="true"` is set on the `Unlock` button on submit (before `fileStatus.state` transitions to `'loading'`) and re-enables (`aria-disabled="false"`) after an `'invalid'` retry settles back to `'error'`, switching `fileStatus.fileName` clears the typed password input and resets `es3UnlockPendingRef` without calling `contentRef.current?.focus()`, `ES3_KEY_INVALID` displays localized error message and enables `Clear saved key`, clicking `Clear saved key` with a deferred `clearSaveEs3Password` promise sets `aria-disabled="true"` on `Clear saved key` until resolved and does not throw or refocus if `SaveEditorContent` switches to another `fileName` (including switching from `Save1.es3` `[ES3_KEY_INVALID]` to `Save2.es3` `[ES3_KEY_INVALID]` before the promise resolves, asserting `expect(document.activeElement).not.toBe(passwordInput)`) or unmounts before resolution, both `{ ok: false, error: '...' }` and a rejected `clearSaveEs3Password` promise log a sanitized `console.warn` (asserted with `vi.spyOn(console, 'warn')` restored in `afterEach`/`finally`), reset `isClearingEs3Key` (`aria-disabled="false"`), and do not trigger an unhandled rejection, and valid unlock loads fields into virtualized rows and saves edits cleanly.
  - Assert `document.activeElement` focus continuity in `SaveEditorContent.test.tsx`: (a) `'invalid'` retry settling to `'error'` refocuses the password `<input>`, (b) clicking `Clear saved key` calls `clearSaveEs3Password(gameKey)` and refocuses the password `<input>` (not `document.body`), (c) valid unlock settling to `'loaded'` transfers focus to `contentRef`, and (d) submitting an ES3 password from `.save-editor-es3-key-state` (`'error' -> 'loading'`) when `fileStatus` settles to `'error'` with a non-ES3 error (e.g. `PARSE_FAILED`) clears `es3UnlockPendingRef` and moves `document.activeElement` to `contentRef` rather than dropping to `document.body`. Also add a unit test covering `SAVE_TOO_LARGE` -> `Proceed anyway` -> `[ES3_KEY_REQUIRED]` -> `Unlock` verifying `allowLargeSaves: true` is retained alongside `password` in `onRetryLoad`.
  - Assert in `SaveFileList.test.tsx` that `loadSaveData` receives `{ gameKey, fileName, options: { password } }` (nested under `options`, not top-level) and `setFileLoaded` does not receive `password`.
  - Update `createMockElectronAPI` in `save-editor-integration.test.tsx` and `SettingsModal.test.tsx` for `clearSaveEs3Password`, and assert locale key parity across `en`, `ja`, `zh`, `vi`, and `en.sample.json`.
  - Update the Unity `.es3` coverage row in `packages/yume-engine/README.md` and document Epic 12 under `## [2.3.3] - working` in `CHANGELOG.md`.
- [x] 4. **Terminal Cutover Build/Test Verification & Real-Runtime UI Smoke Check (`!NC`)**:
  - **Files:** **[NEW]** [`scripts/smoke-save-editor-es3-ui.mjs`](file:///d:/Projects/YumeShelf/scripts/smoke-save-editor-es3-ui.mjs)
  - Execute full cross-layer build and test verification: `npm run test:engine && npm test && npm run build:preload && npm run build:vite`.
  - Add a deterministic real-runtime Electron smoke script strictly outside `tests/*.test.js` at `scripts/smoke-save-editor-es3-ui.mjs` (never under `tests/*.test.js`), resolving the Electron binary cross-platform via `createRequire(import.meta.url)('electron')`, spawning via `spawn` with argument arrays and `{ shell: false, windowsHide: true }` (passing `--ozone-platform=headless --no-sandbox` when `process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY`), enforcing live `stdout`/`stderr` `maxBufferBytes` clamping plus a bounded timeout with two-stage `SIGTERM` -> `.unref()` grace timer -> `SIGKILL` cleanup and removing any generated temporary preload/harness directory inside `try/finally`, and launching the harness `BrowserWindow` with `webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: <mockPreloadPath> }` (routing the mock IPC stub through `contextBridge` while keeping production CSP headers active) to verify `.save-editor-es3-key-state` layout, computed styles, and zero console/CSP errors on `[ES3_KEY_REQUIRED]` and `[ES3_KEY_INVALID]`.

## Acceptance Criteria
- [x] `[ES3_KEY_REQUIRED]` and `[ES3_KEY_INVALID]` render the inline password recovery prompt rather than the raw error box (with explicit `aria-label` on `<input type="password">` and `role="alert"` scoped to `.save-editor-es3-key-error`), with `document.activeElement` focus continuity, `es3UnlockPendingRef` file-switch isolation, `es3Password` reset on `'loaded'` unlock and file switch, `isSubmittingEs3Key`/`isClearingEs3Key` `aria-disabled` guards, and `latestFileStatusRef` + `passwordInputRef.current?.isConnected` check verified on `'invalid'` retry, `Clear saved key` (including `Save1.es3` -> `Save2.es3` cross-file race), non-ES3 error settlement (`contentRef`), and valid unlock (`contentRef`).
- [x] Given a Save Editor window displaying `.save-editor-es3-key-state` (`[ES3_KEY_INVALID]`) resized to a narrow or short desktop viewport, when `Unlock` or `Clear saved key` is pending (`aria-disabled="true"`), `.save-editor-es3-key-state` scrolls internally without clipping action buttons, `.save-editor-es3-key-input` stays within container bounds (`min-width: 0`), and pending buttons display disabled opacity/cursor styles.
- [x] Submitting via button click or `Enter` (guarded against IME composition including `isComposingRef`, `isComposing: true`, and `keyCode: 229`) forwards `{ gameKey, fileName, options: { password } }` (retaining `allowLargeSaves: true` when preceded by `SAVE_TOO_LARGE` -> `Proceed anyway`) to `loadSaveData` (without forwarding `password` to `setFileLoaded`) and displays fields on success.
- [x] All 6 `save_editor_es3_key_*` locale keys exist with matching structure across `src/locales/builtins/en.json`, `ja.json`, `zh.json`, `language-packs/packs/vi.json`, and `language-packs/templates/en.sample.json`.
- [x] Real-runtime Electron smoke script `scripts/smoke-save-editor-es3-ui.mjs` confirms `.save-editor-es3-key-state` renders cleanly under `contextIsolation: true, sandbox: true` with zero console/CSP errors on `[ES3_KEY_REQUIRED]` and `[ES3_KEY_INVALID]`.
- [x] Execute full-stack verification command: `npm run test:engine && npm test && npm run build:preload && npm run build:vite && node scripts/smoke-save-editor-es3-ui.mjs && npm run typecheck`.

## Verification Command
```bash
npm run test:engine && npm test && npm run build:preload && npm run build:vite && node scripts/smoke-save-editor-es3-ui.mjs && npm run typecheck
```
