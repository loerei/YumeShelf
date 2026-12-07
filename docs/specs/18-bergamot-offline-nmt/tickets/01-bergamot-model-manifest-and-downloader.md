# 01 — Bergamot Model Manifest, Verified Downloader & Local Storage Manager

## Epic
PRD: Bergamot Offline NMT Provider

## Status
planned

## Blocked by
- None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Build the pinned model manifest catalog, direct/pivot route planner, integrity-verified streaming downloader, and local disk storage manager for Bergamot int8 language-pair models under Electron `userData`.

- [x] 1. **Pinned Model Manifest, Canonical Model DTOs & Direct/Pivot Route Planner**:
  - **Files:** **[NEW]** [model-manifest.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/model-manifest.ts), **[MODIFY]** [ipc.d.ts](file:///d:/Projects/YumeShelf/src/shared/types/ipc.d.ts)
  - Define the canonical model-list DTOs (`BergamotModelState` and `BergamotModelListItem`) in `src/shared/types/ipc.d.ts` so `model-manager.ts` (Step 2), IPC controllers, preload, and renderer share a single source of truth without forward dependencies:
    ```ts
    export type BergamotModelState =
      | { readonly kind: 'not-installed' }
      | { readonly kind: 'downloading'; readonly downloadedBytes: number; readonly totalBytes: number; readonly percent: number }
      | { readonly kind: 'installed'; readonly sizeBytes: number };

    export interface BergamotModelListItem {
      readonly pairId: string;
      readonly from: string;
      readonly to: string;
      readonly version: string;
      readonly license: string;
      readonly totalBytes: number;
      readonly state: BergamotModelState;
    }
    ```
  - Define the pinned catalog of verified `mozilla/firefox-translations-models` language pairs (covering available pairs among `ja-en`, `zh-en`, `en-vi`, and verified European/CJK pairs, with exact pinned `https://` artifact URLs, expected byte sizes, SHA-256 digests, and license attribution).
  - Implement strict `pairId` validation (`^[a-z]{2,3}-[a-z]{2,3}$`) and `planBergamotRoute(sourceLang, targetLang, installedPairIds)`:
    - Normalize both `sourceLang` and `targetLang` to their canonical lowercase primary subtag before route resolution:
      ```ts
      function normalizeLangPrimarySubtag(lang: string): string {
        return lang.trim().toLowerCase().split('-')[0] ?? '';
      }
      ```
    - Guard empty/whitespace normalized subtags *before* the identity check: if `!src || !tgt`, return `{ kind: 'unsupported', sourceLang, targetLang }`.
    - If `src === tgt` (e.g., `en` -> `en` or `ja` -> `ja`), return `{ kind: 'noop' }`.
    - Resolves `direct` when `<src>-<target>` is installed.
    - Only considers two-hop English pivot (`[<src>-en, en-<target>]`) when `src !== 'en' && tgt !== 'en' && src !== tgt` (preventing degenerate `en-en` pivot plans), resolving `pivot` when both pivot halves are installed.
    - Resolves `missing` with the exact list of missing `pairId`(s) (preferring direct if available in the manifest, otherwise listing missing pivot halves) or `unsupported` if the manifest has no valid direct or pivot path.

```ts
export interface BergamotArtifactSpec {
  readonly role: 'model' | 'vocab' | 'srcvocab' | 'trgvocab' | 'lex';
  readonly filename: string;
  readonly url: string; // pinned https:// URL from allowlisted host
  readonly bytes: number;
  readonly sha256: string; // lowercase 64-hex
}

export interface BergamotModelManifestEntry {
  readonly pairId: string; // e.g. 'ja-en', 'zh-en', 'en-vi'
  readonly from: string;
  readonly to: string;
  readonly version: string;
  readonly license: string;
  readonly totalBytes: number;
  readonly artifacts: readonly BergamotArtifactSpec[];
}

export type BergamotRoutePlan =
  | { readonly kind: 'noop' }
  | { readonly kind: 'direct'; readonly pairs: readonly [string] }
  | { readonly kind: 'pivot'; readonly pairs: readonly [string, string] }
  | { readonly kind: 'missing'; readonly requiredPairs: readonly string[]; readonly missingPairs: readonly string[]; readonly isPivot: boolean }
  | { readonly kind: 'unsupported'; readonly sourceLang: string; readonly targetLang: string };
```

- [x] 2. **Integrity-Verified Streaming Downloader & Atomic Disk Storage Manager**:
  - **Files:** **[NEW]** [model-manager.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/model-manager.ts)
  - Implement `BergamotModelManager` storing models under `<userData>/translation-models/bergamot/<pairId>/` with injectable filesystem, fetch, `requestTimeoutMs?: number` (default `30_000`), `idleReadTimeoutMs?: number` (default `30_000`), and optional `sleep?: (ms: number) => Promise<void>` seams for 100% in-memory deterministic MultiOS testing.
  - Enforce:
    - HTTPS-only allowlisted host validation with an explicit pre-request redirect loop using `redirect: 'manual'`, a bounded hop limit (`MAX_REDIRECTS = 5`), and a per-hop `requestTimeoutMs` `AbortController` (checking `signal?.aborted` before attaching the `abort` listener to fail fast if already aborted, and calling `clearTimeout` + `signal?.removeEventListener('abort', onAbort)` in `finally`) so outbound SSRF, `http:` downgrade requests, or stalled TCP connects/headers are rejected before any disallowed host is contacted; cancel unconsumed `3xx` response bodies deterministically, and reject non-2xx responses (`!res.ok`) or missing bodies (`!res.body`) after deterministically cancelling `await res.body?.cancel().catch(() => {})` so sockets never leak:
      ```ts
      const MAX_REDIRECTS = 5;

      function assertAllowlistedHttpsUrl(rawUrl: string): URL {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
          throw new Error(`Disallowed model URL protocol or credentials: ${parsed.protocol}`);
        }
        if (parsed.port !== '') {
          throw new Error(`Disallowed non-default model URL port: ${parsed.port}`);
        }
        if (!ALLOWED_MODEL_HOSTS.has(parsed.hostname.toLowerCase())) {
          throw new Error(`Disallowed model host: ${parsed.hostname}`);
        }
        return parsed;
      }

      async function fetchWithAllowlistedRedirects(
        fetchImpl: typeof fetch,
        initialUrl: string,
        signal?: AbortSignal,
        requestTimeoutMs = 30_000
      ): Promise<Response> {
        let currentUrl = assertAllowlistedHttpsUrl(initialUrl).toString();
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          const hopController = new AbortController();
          const onAbort = () => hopController.abort(signal?.reason);
          if (signal?.aborted) {
            hopController.abort(signal.reason);
          } else {
            signal?.addEventListener('abort', onAbort, { once: true });
          }
          const timer = setTimeout(() => hopController.abort(new Error(`Request timed out after ${requestTimeoutMs}ms`)), requestTimeoutMs);
          let res: Response;
          try {
            res = await fetchImpl(currentUrl, { redirect: 'manual', signal: hopController.signal });
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
          }
          if (res.status >= 300 && res.status < 400) {
            await res.body?.cancel().catch(() => {});
            const location = res.headers.get('location');
            if (!location) {
              throw new Error(`Redirect response (${res.status}) missing Location header`);
            }
            if (hop === MAX_REDIRECTS) {
              throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECTS})`);
            }
            currentUrl = assertAllowlistedHttpsUrl(new URL(location, currentUrl).toString()).toString();
            continue;
          }
          if (!res.ok || !res.body) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`Model download failed with HTTP ${res.status}`);
          }
          return res;
        }
        throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECTS})`);
      }
      ```
      Ensure `ALLOWED_MODEL_HOSTS` explicitly includes any legitimate CDN/redirect hosts used by `mozilla/firefox-translations-models` (e.g., `github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`, `raw.githubusercontent.com`, `storage.googleapis.com` as verified against the pinned manifest).
    - Strict per-artifact byte-limit clamping during streaming (`receivedBytes > spec.bytes` aborts immediately), resettable `idleReadTimeoutMs` timer around stream reads (cleared on every chunk and in `finally`, aborting the active stream via a shared per-request `AbortController` or calling `reader.cancel().catch(() => {})` with `.catch(() => {})` attached to any raced read promise so zero unhandled late rejections escape), and explicit stream backpressure enforcement: stream downloaded artifact chunks to `.tmp` files preferably using `stream.pipeline(..., { signal })` (with a `Transform` enforcing `receivedBytes <= spec.bytes`, updating `crypto.createHash('sha256')`, and reporting progress) OR explicitly checking `if (!writeStream.write(chunk)) { await once(writeStream, 'drain', { signal }); }` before reading the next chunk (ensuring `writeStream` is closed/destroyed and `'close'` awaited in `catch`/`finally` before unlinking `.tmp` artifacts on Windows).
    - Incremental `onProgress({ pairId, downloadedBytes, totalBytes, percent })` callbacks and `AbortSignal` mid-download cancellation; ensure the per-pair operation lock and `.tmp` cleanup always run inside `finally` even if a caller-supplied `onProgress` callback throws.
    - Streaming SHA-256 verification against `spec.sha256` before atomic `.tmp` -> final directory/file rename (when replacing an already-installed `<pairId>` directory, rename `<pairId>` to a temporary backup sibling `<pairId>.bak.<ts>` before renaming `<pairId>.tmp` -> `<pairId>`, restoring the backup on rename failure and removing it only after the swap succeeds, reusing the bounded `EBUSY`/`EPERM` retry helper after closing all write file handles so re-downloads/upgrades never leave the user without a working model or fail with `ENOTEMPTY`/`EEXIST`/`EPERM` on POSIX or Windows); on mismatch, abort, timeout, or error, delete all `.tmp` artifacts so zero partial models remain on disk.
    - Defense-in-depth path containment assertion (`path.resolve(target).startsWith(path.resolve(modelsRootDir) + path.sep)`) alongside `^[a-z]{2,3}-[a-z]{2,3}$` `pairId` validation and safe-filename checks before filesystem reads, writes, or `rm` calls.
    - Unified per-pair operation lock (`activePairOps: Map<string, 'downloading' | 'deleting'>`) preventing concurrent download-vs-download, download-vs-delete, or delete-vs-delete races on the same `pairId` (releasing the lock in `finally`), plus an explicit async `sweepStaleTempFiles(): Promise<void>` method (never executing filesystem I/O inside the constructor) that removes stale `*.tmp` and orphaned `*.bak.*` directories/files and treats `ENOENT` on the root models directory as a clean no-op without warning logs.
    - `listModels(): Promise<BergamotModelListItem[]>` returning manifest entries merged with canonical discriminated-union `state: BergamotModelState` (`{ kind: 'not-installed' } | { kind: 'downloading'; downloadedBytes; totalBytes; percent } | { kind: 'installed'; sizeBytes }` defined in `src/shared/types/ipc.d.ts`, avoiding ambiguous `installed` + `downloading` booleans); `getInstalledModelFiles(pairId)` verifying presence on disk; `deleteModel(pairId)` validating `pairId` against path traversal and removing the pair directory atomically with bounded retry on transient Windows `EBUSY`/`EPERM` errors (e.g., 3 attempts over 50–150ms using the injected `sleep` seam).

- [x] 3. **Model Manager & Route Planner Unit Tests**:
  - **Files:** **[NEW]** [model-manager.test.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/bergamot/model-manager.test.ts)
  - Verify manifest schema invariants (all URLs `https://`, valid 64-hex SHA-256, safe filenames), direct vs. English-pivot vs. missing/unsupported route planning (including BCP-47 region/case/whitespace normalization `'ja-JP' -> 'en-US'`, `'  JA-jp ' -> ' en-US\n'`, `'ja' -> 'zh-CN'`, empty/whitespace inputs returning `'unsupported'`, and `en -> en` / `en -> <unsupported>` returning `'noop'` / `'unsupported'` without emitting `en-en` pivot pairs), disallowed URL/host/non-default-port rejection, pre-request redirect validation (`302` to an allowlisted `https://` host succeeds; `302` to `http://` or a non-allowlisted host is rejected *before* `fetchImpl` is invoked with the disallowed target URL; redirect chain exceeding `MAX_REDIRECTS` is rejected cleanly with `.tmp` cleanup), deterministic `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync(...)` (with `vi.useRealTimers()` in `afterEach`) tests for `requestTimeoutMs` hung `fetchImpl`, `idleReadTimeoutMs` stalled stream with zero unhandled rejections, and non-2xx `!res.ok` cancelling `res.body`, stream backpressure enforcement via a mock writable stream returning `false` from `write()` (both waiting for `'drain'` and aborting `AbortSignal` promptly while paused on `'drain'`), byte-ceiling abort, SHA-256 mismatch rejection & `.tmp` cleanup, throwing `onProgress` callback cleanup & lock release, path-traversal defense on `pairId`, unified `activePairOps` concurrency lock (rejecting concurrent download-vs-download, `deleteModel` during `downloadModel`, and `downloadModel` during `deleteModel`, releasing in `finally`), `AbortSignal` mid-stream cancellation cleanup, `sweepStaleTempFiles()` (including clean `ENOENT` no-op on missing root directory and orphaned `*.bak.*` cleanup), `listModels()` asserting all three `BergamotModelState` discriminated-union variants (`{ kind: 'not-installed' }` before download, `{ kind: 'downloading', downloadedBytes, totalBytes, percent }` while a stream download is paused mid-flight, `{ kind: 'installed', sizeBytes }` after atomic rename, and reverting to `{ kind: 'not-installed' }` after `deleteModel()`), and atomic `deleteModel()` (including bounded `EBUSY`/`EPERM` retry via injected `sleep` seam) disk-usage update using mocked fetch and in-memory filesystem seams.

## Acceptance Criteria
- [x] Only pinned `https://` URLs on allowlisted hosts (without credentials or non-default ports) are accepted; `fetchWithAllowlistedRedirects` enforces `redirect: 'manual'` with `MAX_REDIRECTS = 5`, `requestTimeoutMs`, `idleReadTimeoutMs`, and `!res.ok` body cancellation, rejecting `http://` or non-allowlisted redirect targets *before* issuing a request to them, and byte-ceiling overruns, timeouts, or SHA-256 mismatches reject installation and remove all temporary artifacts without leaving partial models on disk.
- [x] `planBergamotRoute` normalizes BCP-47 primary subtags (trimming/lowercasing), rejects empty/whitespace inputs as `'unsupported'`, returns `{ kind: 'noop' }` for same-language pairs, never emits `en-en` pivot plans, and accurately resolves direct single-hop pairs, two-hop English pivot pairs (`src-en` + `en-target`), exact missing pair IDs, and unsupported language pairs.
- [x] Artifact disk writes enforce stream backpressure (`stream.pipeline(..., { signal })` or `write() === false` + `once('drain', { signal })`), abort promptly if cancelled while paused on `'drain'`, and clean up `.tmp` files and locks in `finally` even when `onProgress` throws.
- [x] Mid-download cancellation via `AbortSignal` aborts the stream promptly, releases the unified `activePairOps` lock, and cleans up temporary files; concurrent download-vs-download and download-vs-delete operations on the same `pairId` are rejected cleanly.
- [x] Deleting an installed model validates `pairId` against path traversal, retries transient `EBUSY`/`EPERM` errors with bounded backoff, removes all associated artifacts cleanly, and `listModels()` accurately reports all three `BergamotModelState` variants (`'not-installed'`, mid-download `'downloading'`, and `'installed'` with `sizeBytes`); `sweepStaleTempFiles()` performs zero constructor I/O and treats first-run `ENOENT` as a clean no-op.
- [x] Execute automated verification command: `npm run typecheck && npx vitest run src/main/save-editor/bergamot/model-manager.test.ts`.

## Verification Command
```bash
npm run typecheck && npx vitest run src/main/save-editor/bergamot/model-manager.test.ts
```
