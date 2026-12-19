# PRD: Headless Library Catalog, Category Tree, and MultiOS Game Runner Package (`@yumeshelf/library`)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`
- **Upstream Prerequisite:** `docs/specs/29-legacy-js-dead-code-and-host-hygiene`, `docs/specs/31-translator-cache-and-manifest-subpath`

## Problem Statement
Nearly 7,500 lines of Electron-free core domain logic across 19 production files in `src/main/library-state/`, `src/main/category-state/`, and `src/main/game-runner/` currently reside inside `src/main/` in violation of `AGENTS.md` (`All headless domain logic MUST reside in packages/*`), exhibiting severe type erosion, active runtime defects, and MultiOS breakages that block upcoming `PRD 03` (Virtual Nested Folders) and `PRD 05` (macOS Implementation):
1. **Misplaced Headless Subsystems & Electron Dialog Entanglement:**
   - Zero `electron` imports exist across all 19 files in `library-state/`, `category-state/`, and `game-runner/`; the sole Electron host dependency is two untyped `context.dialog?.showOpenDialog(...)` calls in [src/main/library-state/config.ts](file:///d:/Projects/YumeShelf/src/main/library-state/config.ts) and [src/main/library-state/actions.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts).
2. **220+ `any` Annotations, Loose `[key: string]: any` Schemas & Arbitrary Duplicate Targeting:**
   - `StoredGameRecord` and `LibraryDatabase` ([src/main/library-state/migrations.ts](file:///d:/Projects/YumeShelf/src/main/library-state/migrations.ts)) declare `[key: string]: any`, `LibraryContext` types `categoryState`, `dialog`, `fs`, `fsSync`, `loadDB`, and `saveDB` as `any`, and `gameKey` / `logicalGameId` / `instanceId` share unbranded `string` parameters.
   - `getGameRecord`, `setSaveFolderOverride`, and `setGameEs3Password` ([src/main/library-state/actions.ts](file:///d:/Projects/YumeShelf/src/main/library-state/actions.ts)) stop at the **first** `Object.entries(games)` match instead of `choosePrimaryRecord`, targeting an arbitrary duplicate instance. *(Note: `es3Password` is intentionally persisted as plain text in `library_db.json`; see Implementation Decisions.)*
3. **Divergent Identity/Continuity Rules Across Main & Renderer:**
   - `WRAPPER_DIRECTORY_NAMES` in [src/main/library-state/scanner.ts](file:///d:/Projects/YumeShelf/src/main/library-state/scanner.ts) disagrees with `WRAPPER_NAMES` in `title-pipeline` and `title-resolver`; `TitleCleaningPipeline` recognizes `(RJ|VJ|BJ|RE)\d{6,8}` while `buildContinuitySignature` ([src/main/library-state/continuity.ts](file:///d:/Projects/YumeShelf/src/main/library-state/continuity.ts)) matches only `RJ\d{6,8}` (breaking continuity on DLSite `VJ`/`BJ`/`RE` titles); and [src/renderer/game-annotations.ts](file:///d:/Projects/YumeShelf/src/renderer/game-annotations.ts) maintains an ASCII-only `/[^a-z0-9]+/g` copy of `buildDuplicateSignature` that returns `null` on non-RJ CJK titles and unconditionally `.toLowerCase()`s Linux paths.
   - Game-record merge blocks are copy-pasted 5 times across `migrations.ts` and `loader.ts`, and `.app` fallback executable resolvers are duplicated 3 times across `scanner.ts` and `actions.ts`.
4. **Dead In-Memory DB Caches, Unbounded Scan Fan-Out & Host `node:path` Leakage:**
   - Both [src/main/library-state/index.ts](file:///d:/Projects/YumeShelf/src/main/library-state/index.ts) (`cachedDb`) and [src/main/category-state/index.ts](file:///d:/Projects/YumeShelf/src/main/category-state/index.ts) (`cachedState`) populate cache variables on read/write yet **never return them** on subsequent `loadDB()` / `loadCategoryState()` calls when file paths are configured, re-reading and `JSON.parse`-ing full JSON files on every lookup.
   - [src/main/library-state/loader.ts](file:///d:/Projects/YumeShelf/src/main/library-state/loader.ts) executes unbounded `Promise.all(candidates.map(...))` across all discovered games (`EMFILE` hazard), mixes async `fs` with main-thread synchronous `fsSync`, defaults non-`.exe` binaries to `'linux'` (omitting `'macos'`), and leaks host `node:path` (`path.join`, `path.basename`, `path.resolve`) when `targetPlatform !== process.platform`.
5. **Broken macOS (`darwin`) Classification, XDG Bypass & Volatile State in `game-runner`:**
   - [src/main/game-runner/types.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/types.ts), [src/main/game-runner/detector.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/detector.ts), [src/main/game-runner/resolver.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/resolver.ts), and [src/main/game-runner/index.ts](file:///d:/Projects/YumeShelf/src/main/game-runner/index.ts) omit `'macos'` from `targetPlatform`, scan Linux `/usr/bin/wine` paths on `darwin`, misclassify `.app` bundles on `darwin` as Windows executables requiring `'wine'`, build `.local/share` directly from `HOME` (ignoring `XDG_DATA_HOME`), wrap synchronous `fsSync` inside async methods, fail to invalidate `cachedRunners` on `updateSettings`, and store runner settings only in volatile RAM (`new GameRunnerService()` in `library.controller.ts`).

## Solution
Extract engine-level directory/title inspection into `@yumeshelf/engine` and consolidate library catalog persistence, schema migrations, continuity identity, category trees, and MultiOS game-runner orchestration into a new headless workspace package `@yumeshelf/library` (`packages/yume-library/`):
1. Move engine-manifest title resolution (`title-resolver/*`, `title-pipeline/*`) and platform-aware executable/bundle tree scanning (`isRecognizedExecutable`, `pickPreferredExecutable`, `collectGameCandidatesDetailed`) into `@yumeshelf/engine` over async `IFileSystem` and platform-aware path helpers, unifying `WRAPPER_DIRECTORY_NAMES` and `(RJ|VJ|BJ|RE)\d{6,8}` regexes.
2. Scaffold `@yumeshelf/library` (`packages/yume-library/`, `"sideEffects": false`, zero `electron`/`src/` imports, `0` `any`, zero `[key: string]: any`), exposing a browser-safe `@yumeshelf/library/identity` subpath (branded `GameKey` / `LogicalGameId` / `InstanceId`, Unicode-preserving `buildContinuitySignature` / `buildDuplicateSignature`, and MultiOS path matching shared directly by `src/renderer/game-annotations.ts`) alongside headless `CategoryStore` with active in-memory read caching.
3. Relocate and harden `game-runner` inside `@yumeshelf/library` (`packages/yume-library/src/runner/`), adding `'macos'` / `.app` / Mach-O native and Wine/Whisky/CrossOver support, `IEnvironmentPaths` XDG compliance over async `ILibraryFileSystem`, `cachedRunners` invalidation on `updateSettings`, and durable `runnerSettings` persistence inside `LibraryConfig`.
4. Extract `LibraryDatabase` migrations (`V0 -> V5`), single canonical `mergeStoredGameRecords`, bounded-concurrency `loadGamesForConfig` (`maxScanConcurrency = 16`), active in-memory cached `LibraryStore` coordinator, and decomposed domain action modules into `@yumeshelf/library` (keeping `es3Password` on `StoredGameRecord` inside `library_db.json` with a clarifying non-secret JSDoc comment).
5. Shrink `src/main/library-state/` to a ~70-line Electron `dialog` host adapter.

## User Stories
1. As a YumeShelf maintainer preparing `PRD 03` (Virtual Nested Folders) and `PRD 05` (macOS Implementation), I want all library catalog, category, continuity, and game-runner logic unified in `@yumeshelf/library` with strict TypeScript contracts and zero Electron coupling.
2. As a player with CJK or DLSite `VJ`/`BJ`/`RE` titles across Windows, Linux, and macOS, I want duplicate stacking and folder-move metadata continuity to match identically across backend scans and frontend views without Linux case-folding corruption.
3. As a macOS or Linux player configuring game runners, I want `.app` and Mach-O games launched natively on `darwin`, XDG directories respected on Linux, and custom runner configurations persisted across app restarts.

## Implementation Decisions
- **Package & Subpath Structure (`ARCH-LIBRARY-SDK`):**
  - `@yumeshelf/library` (root): Headless `LibraryStore`, `CategoryStore`, `GameRunnerManager`, `runStorageMigrations`, domain actions, `ILibraryFileSystem`, `LibraryError` (`readonly code: LibraryErrorCode`), and strict DTOs (`0` `any`, zero `[key: string]: any`, explicit named exports).
  - `@yumeshelf/library/identity`: Zero-`node:*` browser-safe subpath exporting branded ID parsers/types (`GameKey`, `LogicalGameId`, `InstanceId`), `buildContinuitySignature`, `buildDuplicateSignature`, `DLSITE_PRODUCT_CODE_RE` (`/\b(?:RJ|VJ|BJ|RE)\d{6,8}\b/i`), and `annotateGamesForDisplay`.
  - `@yumeshelf/library/node`: Exports `NodeLibraryFileSystem` (async `node:fs/promises` + `resilientRename` atomic writes, zero `fsSync` requirement).
- **Active In-Memory Cache & Single-Coordinator Persistence:** Once `LibraryStore` or `CategoryStore` loads and validates disk state, subsequent read calls return immutable snapshots from `cachedDb` / `cachedState` in $O(1)$ without disk re-reads, while all mutations serialize through the store's FIFO write queue and update cache only after atomic disk commit succeeds.
- **Instance-Scoped Migration Registry:** Replace global `registerMigrationForTest` / `resetMigrationsForTest` mutators with an optional `migrations?: readonly StorageMigration[]` parameter on `runStorageMigrations` / `createLibraryStore`.
- **Non-Secret Game-Asset ES3 Keys (`StoredGameRecord.es3Password`):** `es3Password` stores the Unity Easy Save 3 save-asset decryption key for a game (discoverable from game binaries by YumeShelf's codec, not a user personal password or API credential). Keep it directly in `library_db.json` (`V5` schema) for portability and to avoid pointless OS-keychain lock-in, while preserving existing IPC `GameEntry` stripping and log redaction; annotate `StoredGameRecord.es3Password` with a concise JSDoc comment so future reviews do not treat it as an unencrypted user secret.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Extract `library-state`, `category-state`, and `game-runner` into `@yumeshelf/library` (`packages/yume-library/`) and engine title/executable scanners into `@yumeshelf/engine`.
  - Expand `buildContinuitySignature` and renderer `buildDuplicateSignature` to recognize `VJ`, `BJ`, and `RE` product codes alongside `RJ`, preserve Unicode CJK characters inrenderer fallback duplicate signatures, and preserve POSIX path casing on Linux.
  - Resolve `getGameRecord`, `setSaveFolderOverride`, and `setGameEs3Password` against `choosePrimaryRecord` on multi-instance logical groups instead of arbitrary `Object.entries` order.
  - Add `'macos'` to `ResolvedLaunchParameters.targetPlatform` and persist `GlobalRunnerSettings` under `LibraryConfig.runnerSettings`.
- **`PRESERVE`**: Keep `es3Password` persisted as plain text on `StoredGameRecord` in `library_db.json` (do NOT migrate it into `EncryptedJsonVault`) alongside existing IPC `GameEntry` omission and log redaction.

## Testing Decisions
- **Headless Package Suites (`packages/yume-library/tests/`, `packages/yume-engine/tests/`):** Test cross-OS VFS scanning (`win32`, `linux`, `darwin` `.app` bundles) on any CI host without host `node:path` leakage, `V0 -> V5` migrations, cached read hit verification (asserting `fs.readFile` count equals `1` across repeated reads), bounded `maxScanConcurrency`, primary-instance targeting on duplicate groups, `GameRunnerManager` across Windows/Linux(XDG)/macOS(`.app` & Mach-O) + `cachedRunners` invalidation, compile-time `@ts-expect-error` strict option/schema checks, ESM/CJS export smoke, and zero `node:` imports in `dist/identity.js`.
- **Regression Parity:** Keep all `src/main/library-state/*.test.ts` scenarios (ported to `packages/yume-library/tests/`), `tests/library-state*.test.js`, `tests/category-state*.test.js`, `tests/scanner-cross-platform.test.js`, `tests/title-resolution-engine.test.js`, `tests/game-runner.test.js`, `tests/game-annotations.test.js`, and `npm run verify:deps` green.

## Out of Scope
- Implementing Virtual Nested Folders & Dual Workspaces (`PRD 03`, which should run `!REC` against `@yumeshelf/library` once `PRD 33` merges).
- Implementing macOS Whisky/CrossOver bottle auto-discovery UI (`PRD 05` Ticket 02, which builds directly on `@yumeshelf/library`'s MultiOS runner contracts).
- Encrypting per-game `es3Password` in `EncryptedJsonVault` / `safeStorage` (intentionally omitted; see Implementation Decisions).

## Tickets
- `01` — Extract Platform-Aware Directory Scanner and Engine Title Resolvers to `@yumeshelf/engine` (`tickets/01-extract-engine-title-resolvers-and-platform-scanner.md`)
- `02` — Scaffold `@yumeshelf/library` With Browser-Safe Identity Subpath and Cached `CategoryStore` (`tickets/02-scaffold-yume-library-identity-and-category-store.md`)
- `03` — Extract and Harden MultiOS `GameRunnerManager` Into `@yumeshelf/library` (`tickets/03-extract-multios-game-runner-into-yume-library.md`)
- `04` — Extract Strictly Typed Migrations, Bounded `LibraryLoader`, and Cached `LibraryStore` (`tickets/04-extract-library-migrations-loader-and-cached-coordinator.md`)
- `05` — Decompose Domain Actions, Fix Primary-Instance Targeting, and Cut Over `src/main/` to Thin Host Adapter (`tickets/05-decompose-library-actions-and-thin-host-adapter.md`)
