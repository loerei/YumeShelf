# 01 — Scaffold `@yumeshelf/translator` Package, Core Pipeline & Google GTX Adapter

## Epic
PRD: Save Editor Translation Overhaul

## Status
done

## Blocked by
- None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Establish the standalone Electron-free workspace package `packages/yume-translator` (`@yumeshelf/translator`), wire it into root build/test/packaging scripts, and implement the deep headless `TranslationPipeline` together with the default `GoogleGtxProvider` adapter (Preparatory Refactor `S`).

- [x] 1. **Workspace Package Scaffold & Root Build/Packaging Integration**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/package.json`](file:///d:/Projects/YumeShelf/packages/yume-translator/package.json)
    - **[NEW]** [`packages/yume-translator/tsconfig.json`](file:///d:/Projects/YumeShelf/packages/yume-translator/tsconfig.json)
    - **[NEW]** [`packages/yume-translator/tsconfig.test.json`](file:///d:/Projects/YumeShelf/packages/yume-translator/tsconfig.test.json)
    - **[NEW]** [`packages/yume-translator/tsup.config.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/tsup.config.ts)
    - **[MODIFY]** [`package.json`](file:///d:/Projects/YumeShelf/package.json)
    - **[MODIFY]** [`tsconfig.json`](file:///d:/Projects/YumeShelf/tsconfig.json)
    - **[MODIFY]** [`tsconfig.main.json`](file:///d:/Projects/YumeShelf/tsconfig.main.json)
    - **[MODIFY]** [`vitest.config.ts`](file:///d:/Projects/YumeShelf/vitest.config.ts)
    - **[MODIFY]** [`vite.config.ts`](file:///d:/Projects/YumeShelf/vite.config.ts)
  - Match `packages/yume-engine` conventions: `"name": "@yumeshelf/translator"`, `"type": "module"`, `"sideEffects": false`, dual ESM/CJS exports (`.` and `./types`), zero runtime dependencies, zero Electron imports. Configure `packages/yume-translator/package.json` scripts identically to `packages/yume-engine/package.json`:
    ```json
    "build": "tsup",
    "typecheck": "tsc --noEmit && tsc --noEmit -p tsconfig.test.json",
    "test:run": "node --experimental-strip-types --test tests/**/*.test.ts",
    "test": "npm run build && npm run test:run"
    ```
    Configure `packages/yume-translator/tsup.config.ts` with `entry: ['src/index.ts', 'src/types.ts', 'src/retry.ts']` (while keeping `package.json` `"exports"` restricted to `.` and `./types`) so `tests/retry.test.ts` can import `../dist/retry.js` without widening `src/index.ts`.
  - Wire root [`package.json`](file:///d:/Projects/YumeShelf/package.json): add `"@yumeshelf/translator": "workspace:*"` to `dependencies`, add `"build:translator": "pnpm --filter @yumeshelf/translator build"`, `"test:translator": "pnpm --filter @yumeshelf/translator test"`, include `build:translator` in `build:main`, and include `"packages/yume-translator/dist/**/*"`, `"packages/yume-translator/package.json"` in `build.files`.
  - Wire TypeScript & bundler resolution identically to `@yumeshelf/engine`:
    - [`tsconfig.json`](file:///d:/Projects/YumeShelf/tsconfig.json): add `"@yumeshelf/translator/types": ["./packages/yume-translator/src/types.ts"]` and `"@yumeshelf/translator": ["./packages/yume-translator/src/index.ts"]` under `compilerOptions.paths`.
    - [`tsconfig.main.json`](file:///d:/Projects/YumeShelf/tsconfig.main.json): add `"@yumeshelf/translator": ["./packages/yume-translator/dist/index.d.ts"]` and `"@yumeshelf/translator/types": ["./packages/yume-translator/dist/types.d.ts"]` under `compilerOptions.paths`, and `{ "path": "./packages/yume-translator" }` under `references`.
    - [`vitest.config.ts`](file:///d:/Projects/YumeShelf/vitest.config.ts): add `@yumeshelf/translator/types` and `@yumeshelf/translator` to `resolve.alias` pointing to `packages/yume-translator/src/{types,index}.ts`.
    - [`vite.config.ts`](file:///d:/Projects/YumeShelf/vite.config.ts): add `@yumeshelf/translator/types` and `@yumeshelf/translator` to `resolve.alias` and extend the `ban-engine-runtime-in-renderer` Rollup check (or add a matching guard) so `packages/yume-translator/src/` cannot be bundled as runtime code in Renderer.
  - Run `pnpm install` to link `node_modules/@yumeshelf/translator` in the workspace for Node CJS/ESM runtime resolution and `scripts/verify-packaged-dependencies.js`.

- [x] 2. **Core Domain Types, Error Taxonomy & Retry/Backoff Engine**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/types.ts)
    - **[NEW]** [`packages/yume-translator/src/errors.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/errors.ts)
    - **[NEW]** [`packages/yume-translator/src/retry.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/retry.ts)
  - Define canonical contracts:
    ```ts
    export type TranslationProviderId = 'google-gtx' | 'azure' | 'deepl' | 'openai';

    export interface SaveEditorTranslationConfig {
      readonly provider: TranslationProviderId;
      readonly azure?: { readonly region: string; readonly endpoint?: string };
      readonly deepl?: { readonly tier?: 'auto' | 'free' | 'pro'; readonly endpoint?: string };
      readonly openai?: { readonly baseUrl: string; readonly model: string };
    }

    export type TranslationErrorCode =
      | 'AUTH_FAILED'
      | 'RATE_LIMITED'
      | 'QUOTA_EXCEEDED'
      | 'INVALID_ENDPOINT'
      | 'INVALID_RESPONSE'
      | 'TIMEOUT'
      | 'NETWORK_ERROR'
      | 'UPSTREAM_ERROR'
      | 'ABORTED';

    export interface ProviderBatchLimits {
      readonly maxItemsPerBatch: number;
      readonly maxCharsPerBatch: number;
      readonly maxEncodedBytesPerBatch?: number;
      readonly maxItemLength: number;
      readonly maxConcurrency: number;
      readonly interChunkDelayMs: number;
      readonly maxRetries429: number;
      readonly maxRetriesTransient: number;
    }

    export interface TranslationCache {
      getMany(targetLang: string, keys: readonly string[]): Promise<Map<string, string>>;
      setMany(targetLang: string, entries: ReadonlyMap<string, string>): Promise<void>;
    }

    export interface TranslationProgressEvent {
      readonly completed: number;
      readonly total: number;
      readonly status: 'translating' | 'rate-limited' | 'complete';
      readonly partialTranslations?: Readonly<Record<string, string>>;
      readonly retryAfterMs?: number;
    }

    export interface TranslationLogger {
      warn(message: string, context?: Readonly<Record<string, unknown>>): void;
      error(message: string, context?: Readonly<Record<string, unknown>>): void;
    }

    export interface TranslationProvider {
      readonly id: TranslationProviderId;
      readonly limits: ProviderBatchLimits;
      translateChunk(
        texts: readonly string[],
        options: {
          targetLang: string;
          signal: AbortSignal;
          deadlineMs: number;
          onRateLimit?: (retryAfterMs: number) => void;
        }
      ): Promise<string[]>;
      testConnection(options: { signal: AbortSignal; timeoutMs?: number }): Promise<{ ok: true; latencyMs: number }>;
    }

    export interface TranslationPipelineOptions {
      readonly provider: TranslationProvider;
      readonly cache?: TranslationCache;
      readonly logger?: TranslationLogger;
      readonly now?: () => number;
      readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    }

    export interface TranslateBatchOptions {
      readonly targetLang: string;
      readonly signal?: AbortSignal;
      readonly deadlineMs?: number;
      readonly timeoutMs?: number;
      readonly onProgress?: (event: TranslationProgressEvent) => void;
    }
    ```
  - `errors.ts`: Define `TranslationError` with a shared cross-realm brand symbol (`const TRANSLATION_ERROR_BRAND = Symbol.for('@yumeshelf/translator/TranslationError')`), `static [Symbol.hasInstance](instance: unknown): boolean` so `instanceof TranslationError` succeeds across dual-format ESM/CJS module graphs, and `toJSON()` + `[Symbol.for('nodejs.util.inspect.custom')]()` as defense-in-depth alongside `redactErrorCause`. Add `redactErrorCause(err: unknown, secrets: readonly string[], seen = new WeakSet<object>()): unknown` to recursively clone/sanitize `Error` instances with a `seen` cycle guard (preserving `err.name`, copying redacted string `code`, and applying secret redaction to `err.message`, `err.stack`, and nested `err.cause` up to bounded depth, stripping `Authorization`, `Ocp-Apim-Subscription-Key`, and `api-key` patterns). All files in `packages/yume-translator/src/**` MUST NOT call `console.*`, `process.stdout`, or `process.stderr` directly (routing all diagnostics exclusively through `TranslationLogger`).
  - `retry.ts`: Separate the monotonic clock (`now`, used strictly for deadlines and elapsed durations) from the wall clock (`wallNow`, used strictly for RFC 7231 HTTP-date `Retry-After` deltas) in `RetryDeps` and `parseRetryAfter`:
    ```ts
    export interface RetryDeps {
      readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
      /** Monotonic clock (ms) used strictly for deadline checks and elapsed durations. Defaults to `() => performance.now()`. */
      readonly now?: () => number;
      /** Wall-clock UTC epoch (ms) used strictly for RFC 7231 HTTP-date `Retry-After` deltas. Defaults to `Date.now`. */
      readonly wallNow?: () => number;
      readonly random?: () => number;
    }

    export function parseRetryAfter(header: string | null, wallNow: () => number = Date.now): number | null {
      if (!header) return null;
      const trimmed = header.trim();
      if (/^\d+$/.test(trimmed)) {
        return Number(trimmed) * 1000;
      }
      const parsedEpochMs = Date.parse(trimmed);
      if (!Number.isFinite(parsedEpochMs)) return null;
      return Math.max(0, parsedEpochMs - wallNow());
    }
    ```
    Compute full-jitter exponential backoff (`random(0, min(maxBackoffMs, baseMs * 2^attempt))`); enforce monotonic `now()` (`performance.now` default) deadline checks (`now() + delayMs >= deadlineMs` checked *before* invoking `onRateLimit?.(delayMs)` and sleeping, failing fast with `TranslationError('RATE_LIMITED')` or `'TIMEOUT'` when the retry cannot complete before `deadlineMs`) and cancellable sleep bound to `AbortSignal` with listener cleanup in `finally`. When `fetchWithRetry` decides to retry a `429` or `5xx` response without returning its body, explicitly call `await res.body?.cancel().catch(() => {})` before entering backoff sleep so Node's `undici` connection pool releases the underlying socket immediately rather than holding it until GC. Expose optional `perAttemptTimeoutMs?: number` (defaulting to `20_000`) and `maxResponseBytes?: number` (defaulting to `DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024`) on `fetchWithRetry` options: before launching each attempt, fail fast with `TranslationError('TIMEOUT', ...)` if `now() >= deadlineMs`, then compute `attemptTimeoutMs = Math.min(perAttemptTimeoutMs, deadlineMs - now())` and bind a per-attempt `AbortController` timeout linked to the caller's `signal`. Read the response body *inside* the attempt's `try` block before clearing the timeout timer and removing the parent `abort` listener inside `finally`, returning `{ status, headers, bodyText }` from `fetchWithRetry` via `readResponseTextBounded`:
    ```ts
    export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

    async function readResponseTextBounded(
      res: Response,
      maxBytes: number,
      signal: AbortSignal
    ): Promise<string> {
      if (!res.body) {
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
          throw new TranslationError('INVALID_RESPONSE', `Response body exceeded ${maxBytes} bytes`);
        }
        return text;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let totalBytes = 0;
      let out = '';
      const onAbort = () => {
        void reader.cancel(signal.reason).catch(() => {});
      };
      if (signal.aborted) {
        onAbort();
        signal.throwIfAborted();
      }
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        while (true) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new TranslationError('INVALID_RESPONSE', `Response body exceeded ${maxBytes} bytes`);
          }
          out += decoder.decode(value, { stream: true });
        }
        out += decoder.decode();
        return out;
      } finally {
        signal.removeEventListener('abort', onAbort);
        reader.releaseLock();
      }
    }
    ```
    Treat per-attempt header or mid-body timeouts/stream errors while the parent `signal` is not aborted and `now() < deadlineMs` as retryable (`TIMEOUT` / `NETWORK_ERROR`) up to `maxRetriesTransient`, immediately propagate `TranslationError('ABORTED')` if the parent `signal` aborts, and treat `maxResponseBytes` overflow as non-retryable `TranslationError('INVALID_RESPONSE')`.

- [x] 3. **Deep `TranslationPipeline` & `GoogleGtxProvider` Adapter**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/src/pipeline.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/pipeline.ts)
    - **[NEW]** [`packages/yume-translator/src/providers/google-gtx.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/providers/google-gtx.ts)
    - **[NEW]** [`packages/yume-translator/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/index.ts)
  - **Replaces:**
    - [`src/main/ipc/controllers/save-editor.controller.ts`](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.ts) (inline GTX translation, retry, and sanitization in `save-editor:translate-batch`, decommissioned in Ticket 04)
    - [`src/renderer/save-editor/components/SaveEditorSearchBar.tsx`](file:///d:/Projects/YumeShelf/src/renderer/save-editor/components/SaveEditorSearchBar.tsx) (client-side GTX chunking and inter-batch pacing, decommissioned in Ticket 04)
  - `TranslationPipeline` (with `NOOP_LOGGER` default when `options.logger` is omitted; wrap `this.logger.warn`/`error` invocations in defensive `try/catch` so a throwing host logger cannot abort translation jobs):
    - Validate `options.targetLang` against `/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/` at `TranslationPipeline.translateBatch` ingress (rejecting control characters, newlines, and prompt text with `TranslationError('INVALID_RESPONSE', ...)` or `TypeError` before dispatching).
    - Define a finite default batch timeout (`DEFAULT_BATCH_TIMEOUT_MS = 600_000`) when neither `options.deadlineMs` nor `options.timeoutMs` is supplied so `deadlineMs` is always finite, and route both `interChunkDelayMs` pacing between chunk dispatches and `timeoutMs` -> `deadlineMs` computation (`now() + timeoutMs`) through the injected `sleep` (defaulting to `cancellableSleep` from `retry.ts`) and `now` (defaulting to `() => performance.now()`) on `TranslationPipelineOptions`.
    - Normalizes/sanitizes input strings (NFC, collapse `\r\n` -> space, strip lone surrogates, reject prototype-polluting keys `__proto__`/`constructor`/`prototype` via `DANGEROUS_KEYS`, skip empty/oversized items per `provider.limits.maxItemLength` and also skip individual items whose `encodeURIComponent(sanitized).length > provider.limits.maxEncodedBytesPerBatch` when `maxEncodedBytesPerBatch` is defined, deduplicate identical sanitized strings within the batch). Track all colliding distinct `raw` inputs per `sanitized` key using a 1-to-N `Map<string, Set<string>>` (excluding `DANGEROUS_KEYS`):
      ```ts
      const rawVariantsBySanitized = new Map<string, Set<string>>();
      // For each input `raw`:
      let variants = rawVariantsBySanitized.get(sanitized);
      if (!variants) {
        variants = new Set<string>();
        rawVariantsBySanitized.set(sanitized, variants);
      }
      if (raw !== sanitized && !DANGEROUS_KEYS.has(raw)) {
        variants.add(raw);
      }
      ```
      When emitting `partialTranslations` (both on cache hits and after chunk translation) and constructing the final return record, populate `out[sanitized] = translated` AND for every `raw` in `rawVariantsBySanitized.get(sanitized)`, populate `out[raw] = translated`, while caching under `(targetLang, sanitized)`.
    - Queries optional `TranslationCache` first and emits cached hits immediately without network calls.
    - Partitions remaining misses into chunks respecting `provider.limits` (`maxItemsPerBatch`, `maxCharsPerBatch`, and optional `maxEncodedBytesPerBatch`).
    - Executes chunks via a bounded worker pool (`maxConcurrency`, sequential when `1`) with optional cancellable `interChunkDelayMs` between dispatches and an internal child `AbortController` (`poolAbort`) linked to `options.signal`:
      ```ts
      const poolAbort = new AbortController();
      const onParentAbort = () => poolAbort.abort(options.signal?.reason);
      if (options.signal) {
        if (options.signal.aborted) {
          poolAbort.abort(options.signal.reason);
        } else {
          options.signal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      ```
      Pass `poolAbort.signal` (never the raw `options.signal`) to every `provider.translateChunk(...)` and `interChunkDelayMs` `sleep(...)` call inside the worker pool. In each worker loop, check `if (poolAbort.signal.aborted) break;` both at the top of the loop and immediately after `await provider.translateChunk(...)` (before `cache.setMany` and `onProgress`) so a sibling worker whose HTTP response resolves on the same microtask tick as an abort does not write to cache or emit progress. Wrap chunk execution + `cache.setMany` + `onProgress` in `try/catch`; on the first caught error, record `firstError ??= err` and immediately call `poolAbort.abort(err)` so all sibling workers abort in-flight fetches and backoff sleeps. Await `await Promise.allSettled(workers)` inside `try/finally` (removing `onParentAbort` in `finally`) before rethrowing `firstError`, guaranteeing that zero sibling workers remain in-flight or invoke `cache.setMany` / `onProgress` after `translateBatch()` settles.
    - Handles `LINE_COUNT_MISMATCH` / structural drift errors from providers via recursive bisection (`[0..mid]` and `[mid..n]`, sequential) down to single-item translation instead of concurrent fan-out bursts, explicitly guarding `if (chunk.length <= 1) throw err;` as the base case so a 1-item chunk can never infinite-recurse.
    - Writes newly translated chunk entries to `TranslationCache.setMany` and invokes `onProgress` with incremental `partialTranslations`, `completed`, `total`, and `'rate-limited'` (`{ completed, total, status: 'rate-limited', retryAfterMs }`) status during `Retry-After` waits. Both `completed` and `total` count unique translatable items (not chunks) so `total` remains invariant when recursive bisection splits a chunk, and `partialTranslations` emits both `sanitized` and `raw` keys (excluding `DANGEROUS_KEYS`) matching the final return value of `translateBatch`.
  - `GoogleGtxProvider`:
    - Wraps `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=...&dt=t&q=...` with injectable `fetchFn` and optional `retryDeps` (`sleep`, `now`, `wallNow`, `random`), forwarding `options.onRateLimit` and `retryDeps` into `retry.ts`.
    - Pass `redirect: 'error'` on all `fetchFn(url, { ..., redirect: 'error' })` requests (`translateChunk` and `testConnection`). Map redirect-rejection errors (e.g., `TypeError` whose `message` or `cause` indicates a redirect, or `response.type === 'opaqueredirect'`) to non-retryable `TranslationError('INVALID_ENDPOINT', ...)` while preserving `AbortError` as `ABORTED` and other `TypeError` network failures as retryable `NETWORK_ERROR`. In `testConnection`, clear any `timeoutMs` timer inside `finally` and remove `signal` abort listeners.
    - Declares `limits`: `maxItemsPerBatch: 15`, `maxCharsPerBatch: 2000`, `maxEncodedBytesPerBatch: 1500`, `maxItemLength: 300`, `maxConcurrency: 1`, `interChunkDelayMs: 600`, `maxRetries429: 2`, `maxRetriesTransient: 2`.
    - Consumes `{ status, headers, bodyText }` returned by `fetchWithRetry` (never calling `await res.json()` / `await res.text()` after `fetchWithRetry` clears the per-attempt timer) in both `translateChunk` and `testConnection`.
    - Validates response shape (`Array.isArray(rawJson?.[0])`); when `texts.length === 1`, returns `[joinedText]` directly without splitting on `\n` (preventing spurious `INVALID_RESPONSE` failures if Google Translate inserts a newline inside a single label's translation); when `texts.length > 1`, splits on `\n` and asserts `translatedLines.length === texts.length`, throwing a typed `TranslationError('INVALID_RESPONSE', { bisectCandidate: true })` on line-count drift so `TranslationPipeline` bisects cleanly.
  - `packages/yume-translator/src/index.ts`: Export public API via explicit named exports only (no `export *`).

- [x] 4. **Headless Unit & Contract Test Suite**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/tests/retry.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/retry.test.ts)
    - **[NEW]** [`packages/yume-translator/tests/pipeline.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/pipeline.test.ts)
    - **[NEW]** [`packages/yume-translator/tests/google-gtx.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/google-gtx.test.ts)
    - **[NEW]** [`packages/yume-translator/tests/contracts.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/contracts.test.ts)
  - Cover (importing public symbols exclusively from `../dist/index.js` and `../dist/types.js` in `pipeline.test.ts`, `google-gtx.test.ts`, and `contracts.test.ts`, and from `../dist/retry.js` in `retry.test.ts`): `Retry-After` integer seconds & HTTP-date parsing (including a clock-domain separation test where `now` returns a small monotonic uptime value such as `1_000`, `wallNow` returns a UTC epoch such as `Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')`, and `Retry-After` is `'Wed, 21 Oct 2026 07:28:05 GMT'`, asserting `parseRetryAfter` returns `5_000` ms and `fetchWithRetry` succeeds within a monotonic `deadlineMs: 15_000`), per-attempt timeout retry with a deterministic hanging `fetchFn` AND a response that resolves headers immediately (`HTTP 200`) but stalls mid-body (passing small deterministic bounds such as `perAttemptTimeoutMs: 25` or `node:test` mock timers — verifying first-attempt timeout, retry count, and zero leaked timers/`AbortSignal` listeners), bounded response body ceiling (passing `maxResponseBytes: 16` with a streamed response exceeding `16` bytes, asserting reader cancellation and non-retryable `TranslationError('INVALID_RESPONSE')`), `429` bounded retry + cap exhaustion (`RATE_LIMITED`), deadline enforcement (including fail-fast when `now() + delayMs >= deadlineMs` or `now() >= deadlineMs`), `'rate-limited'` progress emission with exact concrete `retryAfterMs` literals during `429` `Retry-After` waits using injected `sleep`/`now` stubs on both `TranslationPipeline` and `GoogleGtxProvider` (so multi-chunk `interChunkDelayMs: 600` and `timeoutMs` deadline tests execute with zero real-time waits), `AbortSignal` cancellation during sleep and in-flight fetch (plus `try/finally` cleanup when `onProgress` throws), multi-worker partial-failure cancellation (`maxConcurrency: 2`: chunk 0 rejects with `AUTH_FAILED` while chunk 1 is suspended on `signal`, asserting chunk 1's `signal.aborted === true` before `translateBatch()` rejects and chunk 1 never invokes `onProgress` or `cache.setMany`), cache hit short-circuit (0 network calls), deduplication including a normalization-collision test passing `['HP\r\nMax', 'HP\nMax', 'e\u0301', 'é']` (asserting the provider receives only 2 unique sanitized strings `'HP Max'` and `'é'` while both `partialTranslations` and the final returned record contain all 4 `raw` keys plus the sanitized keys, cached under `(targetLang, sanitized)`), chunk boundary partitioning (`1500` encoded bytes for CJK strings, including skipping single items exceeding `1500` encoded bytes), recursive bisect on GTX line-count drift down to single-item resolution, dangerous key stripping (`__proto__`), `targetLang` BCP-47 rejection of newline/prompt-injection inputs, `redirect: 'error'` in `fetchFn` `RequestInit` options and non-retryable `INVALID_ENDPOINT` on redirect failure, and `testConnection()` (with timer cleanup).
  - `contracts.test.ts` (scoped to Ticket 01 exports `TranslationError`, `TranslationPipeline`, `GoogleGtxProvider` in Ticket 01, extended with `createTranslationProvider` in Ticket 02):
    - Built-artifact ESM/CJS dual-format smoke test importing `../dist/index.js` (ESM) and `createRequire(import.meta.url)('../dist/index.cjs')` (CJS), asserting `cjsErr instanceof cjs.TranslationError`, `cjsErr instanceof esm.TranslationError`, `esmErr instanceof esm.TranslationError`, and `esmErr instanceof cjs.TranslationError` (via `TRANSLATION_ERROR_BRAND`), and executing `TranslationPipeline` + `GoogleGtxProvider` from `dist/` with a mocked `fetchFn`.
    - Compile-time type contract checks (`tsc --noEmit -p tsconfig.test.json`): positive type-narrowing checks on `TranslationProgressEvent` and `SaveEditorTranslationConfig`, plus `@ts-expect-error` negative assertions for invalid `TranslationProviderId`, invalid `TranslationErrorCode`, missing `targetLang` on `TranslateBatchOptions`, and mutating `readonly` properties on `ProviderBatchLimits` / `TranslationProgressEvent`.

## Acceptance Criteria
- [x] `packages/yume-translator` builds cleanly to dual ESM/CJS (`dist/index.js`, `dist/index.cjs`, `dist/index.d.ts`), implements cross-realm `Symbol.hasInstance` on `TranslationError`, and contains zero imports of `electron`.
- [x] `packages/yume-translator/tests/contracts.test.ts` passes both `dist/` ESM/CJS runtime smoke checks and `tsconfig.test.json` `@ts-expect-error` type checks.
- [x] `GoogleGtxProvider` passes `redirect: 'error'` on `fetchFn` requests and surfaces redirect rejections as non-retryable `INVALID_ENDPOINT` (while preserving `NETWORK_ERROR` for transient network errors).
- [x] `TranslationPipeline` hits `TranslationCache` before invoking any provider, deduplicates repeated sanitized strings while preserving 1-to-N colliding `raw` variants (`rawVariantsBySanitized`) in `partialTranslations` and final output, and cancels/drains sibling workers via child `poolAbort` + `Promise.allSettled` on partial failure.
- [x] `GoogleGtxProvider` retries HTTP `429` up to `maxRetries429` respecting `Retry-After` (seconds and HTTP-date via separate monotonic `now` and wall-clock `wallNow` seams) with full jitter, enforces per-attempt `perAttemptTimeoutMs` timeouts covering both headers and bounded (`maxResponseBytes`) response body reads (and `DEFAULT_BATCH_TIMEOUT_MS = 600_000` in `TranslationPipeline`), emits `'rate-limited'` progress events during waits, and fails with typed `RATE_LIMITED` / `TIMEOUT` / `INVALID_RESPONSE` once capped retries, deadlines, or response byte limits are exceeded.
- [x] Line-count drift on a multi-item GTX chunk triggers sequential recursive bisection rather than parallel item fan-out, preserving 1-to-1 output alignment.
- [x] `TranslationPipeline` supports deterministic `now` and `sleep` injection on `TranslationPipelineOptions` for `interChunkDelayMs` pacing and `timeoutMs` deadline calculation with zero real-time waits in tests.
- [x] `AbortSignal` immediately cancels active fetches and backoff timers with zero leaked listeners or unhandled rejections.
- [x] Root `tsconfig.json`, `tsconfig.main.json`, `vitest.config.ts`, `vite.config.ts` (including the Renderer runtime import guard), and `pnpm install` workspace links resolve `@yumeshelf/translator` and `@yumeshelf/translator/types` cleanly, and `npm run build:main` + `npm run typecheck` succeed.
- [x] Execute automated verification command: `pnpm install && pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run build:main && npm run typecheck`.

## Verification Command
```bash
pnpm install && pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck && npm run build:main && npm run typecheck
```
