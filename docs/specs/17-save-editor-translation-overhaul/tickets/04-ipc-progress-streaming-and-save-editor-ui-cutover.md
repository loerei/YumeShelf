# 04 — IPC Progress Streaming, Thin Controller Cutover & Save Editor UI Simplification

## Epic
PRD: Save Editor Translation Overhaul

## Status
planned

## Blocked by
- `03` — Main Process Orchestrator, Batched LRU Cache & `safeStorage` Secret Store

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Replace the 420-line inline Google GTX translation implementation in `SaveEditorIpcController` with thin delegation to `SaveEditorTranslationOrchestrator`, add incremental IPC progress streaming, and simplify `SaveEditorSearchBar.tsx` so the Renderer delegates chunking, pacing, and cache persistence to Main while preserving initial intended UXUI.

- [x] 1. **Preload & Shared IPC Type Contracts**:
  - **Files:**
    - **[MODIFY]** [`src/preload.ts`](file:///d:/Projects/YumeShelf/src/preload.ts)
    - **[MODIFY]** [`src/shared/types/game.ts`](file:///d:/Projects/YumeShelf/src/shared/types/game.ts)
    - **[MODIFY]** [`src/shared/types/ipc.d.ts`](file:///d:/Projects/YumeShelf/src/shared/types/ipc.d.ts)
  - Reference `SaveEditorTranslationConfig` via type-only import from `@yumeshelf/translator/types` in [`src/shared/types/game.ts`](file:///d:/Projects/YumeShelf/src/shared/types/game.ts) so `LibraryConfig` stays synchronized with Main and `@yumeshelf/translator`.
  - Add typed `ElectronAPI` methods, DTOs (`SaveEditorTranslationConfigStatus` as `{ config: SaveEditorTranslationConfig; persistenceMode: 'os-keychain' | 'session-memory'; configured: Record<'azure' | 'deepl' | 'openai', boolean> }` and `TestSaveEditorTranslationResult` as `{ ok: true; latencyMs: number } | { ok: false; errorCode: TranslationErrorCode; message: string }`), and preload bindings:
    - `onTranslateProgress: (callback: (payload: SaveEditorTranslateProgressPayload) => void) => () => void` subscribing to `'save-editor:translate-progress'` (`{ jobId: string; completed: number; total: number; status: 'translating' | 'rate-limited' | 'complete'; partialTranslations?: Record<string, string>; retryAfterMs?: number }`).
    - `getTranslationConfig: () => Promise<SaveEditorTranslationConfigStatus>` (`'save-editor:get-translation-config'`).
    - `updateTranslationConfig: (payload: UpdateSaveEditorTranslationConfigPayload) => Promise<SaveEditorTranslationConfigStatus>` (`'save-editor:update-translation-config'`).
    - `testTranslationProvider: (payload?: TestSaveEditorTranslationPayload) => Promise<TestSaveEditorTranslationResult>` (`'save-editor:test-translation-provider'`).
    - `getTranslationCacheStats: (lang?: string) => Promise<TranslationCacheStats>` (`'save-editor:get-translation-cache-stats'`).
    - `clearTranslationCache: (lang?: string) => Promise<{ ok: boolean; clearedEntries?: number; error?: string }>` (`'save-editor:clear-translation-cache'`).
  - Keep existing `translateBatch`, `cancelTranslateBatch`, `loadTranslations`, `saveTranslations` signatures backward-compatible.

- [x] 2. **Thin `SaveEditorIpcController` Cutover**:
  - **Files:**
    - **[MODIFY]** [`src/main/ipc/controllers/save-editor.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.ts)
  - Replace the inline `fetchWithRetry`, `runBoundedFallback`, GTX URL builder, and `1500`-byte chunker inside `save-editor:translate-batch` with thin ingress validation + delegation to `saveEditorTranslationOrchestrator.translateBatch(...)`:
    - Validate `texts` array (DoS ingress bounds: max `10_000` items, each item string <= `500` chars), BCP-47 `targetLang`, `jobId` (non-empty string `<= 128` chars in both `save-editor:translate-batch` and `save-editor:cancel-translate`), and `timeoutMs` (default provider-aware / up to `600_000ms` overall job cap).
    - Bind `AbortController` to `this.activeTranslations` and `event.sender.once('destroyed', onDestroyed)`. Inside `SaveEditorIpcController`'s existing `before-quit` listener, iterate and abort all controllers in `this.activeTranslations` so active translation fetches and backoff timers terminate immediately on app quit rather than waiting for window destruction.
    - Forward `onProgress` callbacks to `event.sender.send('save-editor:translate-progress', { jobId, ...progress })` guarded by `!event?.sender?.isDestroyed?.()`.
    - Register the 5 new config/test/cache IPC handlers with strict ingress validation and sanitized error logging:
      - Validate optional `lang` on `save-editor:get-translation-cache-stats` and `save-editor:clear-translation-cache` against `BCP47_REGEX` when `lang !== undefined` (matching `save-editor:load-translations` and `save-editor:save-translations`).
      - Validate `save-editor:update-translation-config` (non-null plain object) and `save-editor:test-translation-provider` (`payload === undefined` permitted for probing saved config; non-null plain object when `payload !== undefined`), bounding `apiKey` when `apiKey !== undefined` (`typeof === 'string'`, `<= 2048` chars, no `[\0\r\n]`), `model`/`region` (`<= 256` chars), normalizing empty/whitespace-only optional `azure.endpoint` and `deepl.endpoint` strings to `undefined`, and validating any non-empty `openai.baseUrl`, `azure.endpoint`, or `deepl.endpoint` via `validateEndpointUrl` from `@yumeshelf/translator` before persisting or probing.
      - In `save-editor:update-translation-config` and `save-editor:test-translation-provider`, apply `redactSecrets` (using any submitted draft `apiKey` in the request payload) to logged error messages and `extractSanitizedCauseChain(err)` outputs before writing to `console.error` or `this.logBuffer`.

- [x] 3. **Save Editor UI Simplification (`SaveEditorSearchBar.tsx`)**:
  - **Files:**
    - **[MODIFY]** [`src/renderer/save-editor/components/SaveEditorSearchBar.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorSearchBar.tsx)
    - **[MODIFY]** [`src/locales/builtins/en.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json)
    - **[MODIFY]** [`src/locales/builtins/ja.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json)
    - **[MODIFY]** [`src/locales/builtins/zh.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json)
    - **[MODIFY]** [`language-packs/packs/vi.json`](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json)
    - **[MODIFY]** [`language-packs/templates/en.sample.json`](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json)
  - Add `save_editor_translate_progress` (`"{current} / {total}"`) and `save_editor_rate_limited` (`"Rate limited, retrying..."`) with 100% key parity across all 5 locale files (`en.json`, `ja.json`, `zh.json`, `vi.json`, `en.sample.json`) so `DefaultLocaleStrings` / `LocaleStrings` types them strictly as `string` for `SaveEditorSearchBar.tsx` and `npm run typecheck` passes in isolation.
  - Replace renderer-side GTX chunking (`MAX_ENCODED_BYTES = 1500`, `MAX_BATCH_CHARS = 2000`), renderer-side `600ms` inter-batch loop, and per-batch `saveTranslations` calls with a single `translateBatch(translatableLabels, liveLang, { jobId, ...(jobTimeoutMs !== undefined ? { timeoutMs: jobTimeoutMs } : {}) })` call, preserving initial intended UXUI:
    - Filter `uniqueLabels` to `label.length <= 500` (and slice/chunk at `10_000` max items) before invoking `translateBatch(...)` so a single oversized save field label does not cause `SaveEditorIpcController` to reject the entire batch.
    - Preserve the existing brownfield notice (`strings.save_editor_no_translatable || 'No translatable labels (oversized fields skipped)'`) when `uniqueLabels.length > 0` and either `translatableLabels.length === 0` or—guarded by `!controller.signal.aborted` and `liveStatusPost.state === 'loaded' && liveStatusPost.dto.fileName === targetFileName`—`translateBatch` returns `{}` because all items exceeded the active provider's `limits.maxItemLength` (e.g. `300` chars for `GoogleGtxProvider`).
    - Decouple the Renderer's inactivity watchdog (`watchdogTimeoutMs = 30_000`, reset on every `onTranslateProgress` / `'rate-limited'` heartbeat) from Main's overall job deadline: add optional `jobTimeoutMs?: number` (omitting `timeoutMs` when unset so Main applies its `600_000ms` overall job cap) and never pass `watchdogTimeoutMs` as `translateBatch`'s `timeoutMs`. When the inactivity watchdog expires, invoke `cancelActiveTranslationJob()` (dispatching `currentApi.cancelTranslateBatch({ jobId })` before clearing `activeJobIdRef.current`, ensuring `cancelActiveTranslationJob()` remains idempotent so subsequent cleanup in `finally` or unmount is a safe no-op) alongside `controller.abort(...)` so Main aborts the in-flight job immediately instead of running until the `600_000ms` cap:
      ```ts
      localWatchdogId = setTimeout(() => {
        localTimedOut = true;
        isWatchdogTimeoutRef.current = true;
        cancelActiveTranslationJob();
        controller.abort(
          new Error('Translation watchdog timeout: inactivity threshold exceeded')
        );
      }, timeoutWindowMs);
      ```
    - Keep mount-time `loadTranslations(currentLang)` hydration and slot-switching cache retention in `SaveEditorStore` untouched.
    - Immediately initialize `translationProgress` to `{ current: 0, total: translatableLabels.length }` and reset `isRateLimited` to `false` **before** awaiting `currentApi.translateBatch(...)` so `.translate-cancel-btn` and quantitative progress render within `<100ms` even if chunk 0 is slow, rate-limited, or stalled for `>2s`.
    - Replace the batch-unit label (`strings.save_editor_batch_progress || 'Batch {current} of {total}'`) when rendering item-count progress (`payload.completed` / `payload.total`) with an item-progress format (`strings.save_editor_translate_progress || '{current} / {total}'`) and render a dedicated rate-limit waiting indicator (`strings.save_editor_rate_limited || 'Rate limited, retrying...'`) when `isRateLimited` is `true` (updating `isRateLimited` back to `false` on `'translating'` / `'complete'` and clearing in `finally`):
      ```tsx
      const [isRateLimited, setIsRateLimited] = useState(false);

      // Immediately before invoking currentApi.translateBatch(...):
      setIsRateLimited(false);
      setTranslationProgress({ current: 0, total: translatableLabels.length });

      // Inside onTranslateProgress listener (after jobId check):
      setTranslationProgress({ current: payload.completed, total: payload.total });
      setIsRateLimited(payload.status === 'rate-limited');

      // Inside render (.translation-progress-container):
      {isTranslating && translationProgress && (
        <>
          <span className="translation-progress-text">
            {isRateLimited
              ? strings.save_editor_rate_limited || 'Rate limited, retrying...'
              : (strings.save_editor_translate_progress || '{current} / {total}')
                  .replace('{current}', String(translationProgress.current))
                  .replace('{total}', String(translationProgress.total))}
          </span>
          <button
            ref={cancelBtnRef}
            type="button"
            className="translate-cancel-btn"
            aria-label={strings.save_editor_cancel_translate_aria || 'Cancel translation'}
            onClick={handleCancel}
          >
            {strings.save_editor_cancel || 'Cancel'}
          </button>
        </>
      )}
      ```
    - Subscribe to `currentApi.onTranslateProgress` (filtering strictly by `payload.jobId === activeJobIdRef.current`, cleaning up listener in `finally` and on unmount):
      - Dispatch `dispatch.setTranslations(payload.partialTranslations)` incrementally as chunks arrive so visible rows update live.
      - Update `translationProgress` (`{ current: payload.completed, total: payload.total }`) and `isRateLimited` (`payload.status === 'rate-limited'`).
      - Reset the inactivity watchdog timer on every progress/rate-limit heartbeat (guarding `payload.retryAfterMs` with `Number.isFinite(payload.retryAfterMs)` and clamping to `[0, 60_000]` before extending the watchdog window when rate-limited so valid `Retry-After` waits do not falsely abort the job).
    - Bound `activeJobIdRef.current` length by truncating `fileName` (e.g., `initialStatus.dto.fileName.slice(0, 80)`) before composing `${truncatedFileName}_${Date.now()}_${++jobCounterRef.current}` so `jobId` never exceeds `SaveEditorIpcController`'s `<= 128`-character ingress bound on long save filenames.
    - Preserve exact focus restoration (`restoreFocusToTranslateTriggerIfOwned`), file-switch cancellation (`useEffect` on `activeFileName`), and error banner rendering, and remove obsolete GTX-era `batchSize` and `interBatchDelayMs` props from `SaveEditorSearchBarProps`.

- [x] 4. **Updated Controller & SearchBar Contract Tests**:
  - **Files:**
    - **[MODIFY]** [`src/main/ipc/controllers/save-editor.controller.test.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.test.ts)
    - **[MODIFY]** [`src/renderer/save-editor/components/SaveEditorSearchBar.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorSearchBar.test.tsx)
    - **[MODIFY]** [`src/renderer/save-editor/__tests__/save-editor-integration.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/__tests__/save-editor-integration.test.tsx)
  - Port and expand existing tests to verify:
    - In `save-editor.controller.test.ts`:
      - All 5 new IPC handlers (`save-editor:get-translation-config`, `save-editor:update-translation-config`, `save-editor:test-translation-provider`, `save-editor:get-translation-cache-stats`, `save-editor:clear-translation-cache`): happy paths, invalid ingress rejection (non-object payload, invalid `provider`, invalid `lang`, oversized/malformed `apiKey`, invalid endpoint URL), and verification that `apiKey` / `secret` / `token` values never appear in `console.error` or `controller.getLogEntries()` / `controller.getLogBuffer()` when `updateConfig` or `testProvider` throws.
      - Brownfield `save-editor:translate-batch` & `save-editor:cancel-translate` contract parity (ported to the orchestrator seam): `invalid-texts-array`, `invalid-target-lang`, `batch-query-too-large` (`> 10_000` items or item `> 500` chars per `INTENTIONALLY_CHANGED` bounds), dual-format `{ texts, targetLang }` payload, `DANGEROUS_KEYS` (`__proto__`, `constructor`, `prototype`) stripping, `jobId` (`<= 128` chars) bounds, duplicate `jobId` replacement aborting `job1` while keeping `job2` cancellable, `event.sender.once('destroyed')` listener cleanup (`listenerCount('destroyed') === 0`), window-destroy abort, and unknown `jobId` returning `{ cancelled: false }`.
    - In `SaveEditorSearchBar.test.tsx`: single `translateBatch` invocation for large label sets (>100 strings), immediate pre-chunk `0 / N` progress and `.translate-cancel-btn` rendering before the first `onTranslateProgress` event arrives, rate-limited indicator rendering (`strings.save_editor_rate_limited || 'Rate limited, retrying...'`) while keeping `.translate-cancel-btn` mounted and returning to `{completed} / {total}` when `'translating'` resumes, oversized-label handling asserting both (a) `'X'.repeat(501)` is skipped client-side without calling `translateBatch` (while valid labels in the same save still translate, and all-`>500` shows `'No translatable labels (oversized fields skipped)'`) and (b) `'X'.repeat(305)` when `translateBatch` resolves `{}` also shows `'No translatable labels (oversized fields skipped)'`, decoupling of `watchdogTimeoutMs` (`30000`) from `translateBatch` `timeoutMs` (`jobTimeoutMs` / Main `600_000ms` cap), incremental `save-editor:translate-progress` delivery, progressive UI store updates, watchdog reset on progress & `rate-limited` heartbeats, negative test emitting `onTranslateProgress` with a mismatched/stale `jobId` while a job is active (asserting neither store mutation nor inactivity watchdog reset so the stalled active job still times out at `watchdogTimeoutMs` and calls `electronAPI.cancelTranslateBatch` once with `{ jobId }`), explicit assertion that watchdog expiration on a stalled job invokes `electronAPI.cancelTranslateBatch({ jobId })` once so Main aborts immediately, and cancellation mid-stream.
    - In `save-editor-integration.test.tsx`: update Step 6 (lines 541–562) to assert 1 `translateBatch` call, incremental `onTranslateProgress` streaming updates, and 0 `saveTranslations` calls.
    - In both `SaveEditorSearchBar.test.tsx` and `save-editor-integration.test.tsx`, type `createMockElectronAPI` against `ElectronAPI` (`satisfies Partial<ElectronAPI>` on the base mock object with explicit typed defaults for `onTranslateProgress`, `getTranslationConfig`, `updateTranslationConfig`, `testTranslationProvider`, `getTranslationCacheStats`, and `clearTranslationCache`) rather than casting an untyped literal with `as unknown as ElectronAPI`.

## Acceptance Criteria
- [x] `save-editor.controller.ts` contains zero hardcoded `translate.googleapis.com` URLs, zero inline retry loops, and delegates translation execution entirely to `SaveEditorTranslationOrchestrator` (`saveEditorTranslationOrchestrator`).
- [x] `SaveEditorSearchBar.tsx` filters `> 500`-char labels client-side before invoking `translateBatch` (while `SaveEditorIpcController` enforces `<= 500`-char / `<= 10_000`-item DoS ingress bounds) and preserves the `save_editor_no_translatable` notice when all labels are oversized or `translateBatch` returns `{}` for an active loaded slot.
- [x] `SaveEditorSearchBar.tsx` sends untranslated unique labels (`<= 500` chars) in one `translateBatch` call without choking `timeoutMs` to `watchdogTimeoutMs` (`30_000ms`), and updates translations progressively via `onTranslateProgress` without calling `saveTranslations` per batch.
- [x] Given a loaded save file with untranslated labels, when the user clicks Translate and `translateBatch` has not yet emitted its first `onTranslateProgress` event, then `.translation-progress-text` (`0 / N`) and `.translate-cancel-btn` render immediately before the first IPC progress event arrives.
- [x] Given an active translation job receiving `onTranslateProgress` with `status: 'rate-limited'`, when rendered, then `.translation-progress-text` displays the rate-limited waiting indicator while keeping `.translate-cancel-btn` mounted, and returns to `{completed} / {total}` when `status: 'translating'` resumes.
- [x] Watchdog timer resets on every matching `jobId` progress or `'rate-limited'` heartbeat and still aborts stalled jobs when no progress arrives within the inactivity threshold, invoking `electronAPI.cancelTranslateBatch({ jobId })` once so Main aborts the in-flight `SaveEditorTranslationOrchestrator` job immediately instead of running until the `600_000ms` cap.
- [x] Switching save slots continues to reuse hydrated cached translations with zero network calls for already-translated labels.
- [x] `src/renderer/i18n/locale-strings.test.ts` passes with 100% key parity across `en.json`, `ja.json`, `zh.json`, `vi.json`, and `en.sample.json` (including `save_editor_translate_progress` and `save_editor_rate_limited`).
- [x] `npm run build:preload && npm run build:main` and targeted Vitest suites pass with zero regressions.
- [x] Execute automated verification command: `npm run build:preload && npm run build:main && npx vitest run src/main/ipc/controllers/save-editor.controller.test.ts src/renderer/save-editor/components/SaveEditorSearchBar.test.tsx src/renderer/save-editor/__tests__/save-editor-integration.test.tsx src/renderer/i18n/locale-strings.test.ts && npm run typecheck`.

## Verification Command
```bash
npm run build:preload && npm run build:main && npx vitest run src/main/ipc/controllers/save-editor.controller.test.ts src/renderer/save-editor/components/SaveEditorSearchBar.test.tsx src/renderer/save-editor/__tests__/save-editor-integration.test.tsx src/renderer/i18n/locale-strings.test.ts && npm run typecheck
```
