# 02 — Headless Local Unity ES3 Key Extractor (`@yumeshelf/engine`)

## Epic
PRD: Unity Easy Save 3 (ES3) Codec, Local Key Extractor & Manual Key Fallback

## Status
planned

## Blocked by
- `01` — ES3 JSON Parser, Cipher Envelopes & Schema Codec (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; run strictly via injected `FileSystemProvider` / `IFileSystem` inside `packages/yume-engine/` with zero direct host OS paths or external network requests. Do NOT modify UI or `library-state`.

- [x] 1. **Implement `extractUnityEs3PasswordCandidates` (`ES3Defaults` + Mono DLL + Defaults)**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/es3-key-extractor.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/es3-key-extractor.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts), **[MODIFY]** [`packages/yume-engine/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts)
  - Resolve the Unity data directory cross-platform from `exePath` using `dirName`, `baseName`, and `joinPaths` from `packages/yume-engine/src/save-resolvers/path-utils.ts` (rather than Node `path.dirname`/`path.basename`, which fail on Windows `exePath` strings on Linux CI, and rather than `getExeStem`, which strips version numbers like `v1.2` needed for `<Stem>_Data`) plus `resolveBundleRoot(exePath)` for macOS `.app` bundles so both `/Games/MyGame.app` and `/Games/MyGame.app/Contents/MacOS/MyGame` resolve `Contents/Resources/Data` consistently, alongside `<Stem>_Data` and `Data`. At entry (after `options?.signal?.throwIfAborted()`), if `typeof exePath !== 'string' || !exePath.trim()`, return Stage 3 defaults immediately without probing `dirName('')` (`'.'`).
  - Stage 1 (**`ES3Defaults` Asset Parse**): Read bounded `resources.assets` and `globalgamemanagers.assets` using `fs.open` + `handle.read(0, Math.min(stat.size, maxBytes))` inside `try/finally { await handle?.close().catch(() => {}); }`, locate serialized `ES3Defaults` object record, and extract the UTF-8 length-prefixed `encryptionPassword` string (supporting multi-byte UTF-8 such as Hangul/CJK, matching Unity asset 4-byte aligned string layout).
  - Stage 2 (**Mono Assembly Literal Fallback**): When `Managed/Assembly-CSharp.dll` or `Managed/Assembly-CSharp-firstpass.dll` exists, read bounded slices via `fs.open` + `handle.read` (`try/finally` close) and scan UTF-16LE/.NET user-string segments for candidate passwords near ES3/save configuration symbols without crashing on malformed PE/.NET headers or OOM on large binaries.
  - Enforce bounded parsing, I/O error visibility & cancellation safety across Stage 1 and Stage 2:
    - When `fs.stat` / `fs.open` / `handle.read` throws an error in Stage 1 or Stage 2: rethrow immediately if `options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')`; ignore silently if `ENOENT` (handling both Node `ErrnoException` `.code === 'ENOENT'` and `MockFileSystemProvider`'s `Error('ENOENT: ...')` message shape: `const errCode = (err as NodeJS.ErrnoException)?.code; const isEnoent = errCode === 'ENOENT' || (err instanceof Error && /^ENOENT[:\s]/.test(err.message));`); and for any other unexpected I/O error (e.g., `EPERM`, `EACCES`, `EIO`), emit a structured warning via `safeLog` before falling back to the next stage using only `{ stage, fileName, code }` (omitting `err.message`, raw `exePath`, and candidate strings so OS `ErrnoException` paths are never leaked):
      ```ts
      safeLog(options?.logger, 'warn', '[es3-key-extractor] Failed to read Unity asset/assembly for ES3 key extraction', {
        stage,
        fileName: path.posix.basename(targetPath.replace(/\\/g, '/')),
        code: errCode ?? 'UNKNOWN',
      });
      ```
    - Normalize `maxAssetBytes`, `maxAssemblyBytes`, and `maxCandidates` via `typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : DEFAULT_...` using finite defaults (`DEFAULT_MAX_ASSET_BYTES = 32 * 1024 * 1024`, `DEFAULT_MAX_ASSEMBLY_BYTES = 16 * 1024 * 1024`, `MAX_ES3_CANDIDATES = 512`, `MAX_ES3_CANDIDATE_BYTES = 256`), and set a generous `MAX_SCAN_ITERATIONS` floor (e.g., `MAX_SCAN_ITERATIONS = 1_000_000`) so real-world Unity `.assets` and `.NET` `#US` heaps are not truncated prematurely.
    - Inside Stage 2 (`#US` heap loop), guard `if (rawByteLen > MAX_ES3_CANDIDATE_BYTES * 2)` before calling `buf.toString('utf16le', ...)` (since each UTF-16LE code unit encodes to at least 1 UTF-8 byte, avoiding decoding oversized `.NET` string literals only to discard them), then evaluate on the **decoded** UTF-16LE candidate string: skip literals where `Buffer.byteLength(candidate, 'utf8') > MAX_ES3_CANDIDATE_BYTES` or `/[\x00-\x1f]/.test(candidate)` (NUL/control bytes), and stop Stage 2 scanning once `candidates.length >= maxCandidates` (before appending Stage 3 defaults).
    - Validate all parsed offsets, RVAs, and lengths against buffer bounds (`offset >= 0 && len >= 0 && offset + len <= buf.length`) before slicing, and enforce strict forward progress (`nextOffset > offset`, rejecting `0`-byte or malformed compressed-int steps) when iterating `.assets` object tables and `.NET` `#US` user-string heaps.
    - Call `options?.signal?.throwIfAborted()` at entry, before each file read, and periodically inside scan loops (e.g., `(iterations & 0x3ff) === 0`, with `try/finally` closing `handle`) so cancellation deterministically throws `AbortError`.
    - Never pass extracted candidate strings into `safeLog` or thrown `Error` messages.
  - Stage 3 (**Common Defaults**): Append deduplicated fallback candidates (`"password"`, `""`, `"123456"`), using a `Set<string>` (`seen`) alongside the ordered `candidates: string[]` output array across Stages 1–3 for $O(1)$ deduplication while preserving candidate priority order (`ES3Defaults` -> `Managed` -> common defaults).
  - Expose `YumeEngine.extractEs3PasswordCandidates(exePath: string, fs?: IFileSystem, options?: { maxAssetBytes?: number; maxAssemblyBytes?: number; maxCandidates?: number; signal?: AbortSignal; logger?: EngineLogger })` (matching `extractUnityEs3PasswordCandidates` in `es3-key-extractor.ts`, defaulting `fs` to `new NodeFileSystemProvider()` and routing optional stage/count diagnostics through `safeLog` without secret values) returning ordered deduplicated `string[]` so unit tests can exercise bounded-read and candidate-cap truncation without leaf hardcoding.
- [x] 2. **In-Memory Virtual Cross-Platform Extractor Tests**:
  - **Files:** **[NEW]** [`packages/yume-engine/tests/es3-key-extractor.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/es3-key-extractor.test.ts)
  - Import all tested symbols exclusively from `'../dist/index.js'` (never `'../src/...'`).
  - Using `MockFileSystemProvider` (testing Windows, Linux, and macOS `.app` bundle directory trees on any host OS), assert:
    - Extracting ASCII and multi-byte UTF-8 Hangul/CJK passwords (e.g. 15-byte `'도로도로롱'`) from synthetic `ES3Defaults` records in `resources.assets` and `globalgamemanagers.assets` (when `resources.assets` is absent) and decrypting a matching `UnityEs3SaveCodec` payload.
    - Extracting candidate strings from synthetic Mono `Managed/Assembly-CSharp.dll` when `ES3Defaults` is absent, plus `Managed/Assembly-CSharp-firstpass.dll` literal extraction when `Managed/Assembly-CSharp.dll` is absent.
    - Bounded-read truncation via `options: { maxAssetBytes, maxAssemblyBytes }` (records beyond the byte cap do not OOM/throw) and wrapping/spying `fs.open` to assert `handle.close()` is called on bounded-read truncation and `AbortError` paths, plus a synthetic `#US` heap test with `> MAX_ES3_CANDIDATES` (or custom `options.maxCandidates`), oversized `> MAX_ES3_CANDIDATE_BYTES` literals, and NUL (`\0`) / control-byte (`< 0x20`) literals asserting oversized/control-byte entries are excluded, candidate count is bounded, and valid literals + Stage 3 defaults are preserved.
    - Deterministic `AbortError` cancellation covering both (a) a pre-aborted `AbortController` (`controller.abort()` before calling `YumeEngine.extractEs3PasswordCandidates`) throwing `AbortError` before opening files, and (b) a deterministic mid-read abort (calling `controller.abort()` inside a `handle.read` spy wrapper around `MockFileSystemProvider`) asserting `AbortError` and `handle.close()` invocation (zero `setTimeout` delays).
    - Corrupt zero-length / out-of-bounds `.assets` and `#US` headers and malformed PE/.NET headers in `Managed/Assembly-CSharp.dll` falling back cleanly to Stage 3 defaults without throwing or hanging.
    - Returning ordered deduplicated defaults and handling missing directories/files gracefully without throwing or invoking `logger.warn` under `MockFileSystemProvider`, while asserting that an injected `EPERM` error (`Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })`) on `fs.open` for `resources.assets` with an injected `logger` spy still returns Stage 3 defaults and invokes `logger.warn` with `stage`, `fileName`, and `code: 'EPERM'` without `exePath`, parent directory paths, or secrets in the logged payload.

## Acceptance Criteria
- [x] `YumeEngine.extractEs3PasswordCandidates` operates 100% through injected `FileSystemProvider`/`IFileSystem` with zero direct `node:fs` disk leaks.
- [x] Extracts both ASCII and multi-byte UTF-8 passwords from `ES3Defaults` in Windows/Linux `<Stem>_Data/resources.assets` (and `globalgamemanagers.assets` fallback) and macOS `.app/Contents/Resources/Data/resources.assets` (via `resolveBundleRoot`).
- [x] Falls back to `Managed/Assembly-CSharp.dll` (and `Managed/Assembly-CSharp-firstpass.dll` when `Assembly-CSharp.dll` is absent) literal scanning when `ES3Defaults` lacks a password, enforces finite default byte limits (`maxAssetBytes`/`maxAssemblyBytes`), `MAX_ES3_CANDIDATES` (`512`) / `MAX_ES3_CANDIDATE_BYTES` (`256`) & NUL/control-byte filtering, `MAX_SCAN_ITERATIONS`, strict offset bounds/forward progress, $O(1)$ `Set<string>` deduplication, non-`ENOENT` `safeLog` warning emission (`{ stage, fileName, code }` without raw paths/secrets), and deterministic `AbortError` cancellation without crashing on malformed `.assets`/PE/`.NET` headers.
- [x] `es3-key-extractor.test.ts` imports strictly from `'../dist/index.js'` and passes `pnpm --filter @yumeshelf/engine typecheck` (`tsconfig.test.json`).
- [x] Execute automated verification command: `npm run build:engine && node --experimental-strip-types --test packages/yume-engine/tests/es3-key-extractor.test.ts && pnpm --filter @yumeshelf/engine typecheck; if ($?) { npm run typecheck }`.

## Verification Command
```bash
npm run build:engine && node --experimental-strip-types --test packages/yume-engine/tests/es3-key-extractor.test.ts && pnpm --filter @yumeshelf/engine typecheck; if ($?) { npm run typecheck }
```
