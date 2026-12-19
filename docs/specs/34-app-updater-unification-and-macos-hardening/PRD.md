# PRD: App Updater Unification, Strict Typing, and MultiOS Strategy Hardening

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`
- **Upstream Prerequisite:** `docs/specs/29-legacy-js-dead-code-and-host-hygiene`

## Problem Statement
The application update subsystem (`src/main/app-updates.ts`, `src/main/app-updates/*`, `src/main/nsis-updater.ts`, `src/main/nsis-updater/*`, `src/main/install-handoff.ts`, and `src/shared/installer-contract.ts`) accumulates 190+ explicit `any` occurrences, dead differential-download scaffolding, duplicated HTTP/SHA-512 downloaders, and active security/MultiOS bugs across macOS and Linux:
1. **Security & Functional Defects in `MacUpdaterStrategyAdapter`:**
   - [src/main/app-updates/mac-strategy.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/mac-strategy.ts) joins untrusted remote YAML `manifest.path` directly into `cacheDir` (`path.join(cacheDir, fileName)` at `L294-L295`) without `path.basename` or containment checks prior to `fs.rm(finalPath, { force: true })` (`L397`), and skips SHA-512 verification whenever `expectedSha512` is omitted (`L379`, missing the `SEC-08` mandatory-hash fix applied to `nsis-updater/download.ts`).
   - `installDownloadedUpdateNow` (`L437-L498`) mounts `.dmg` via `hdiutil attach`, logs `"staging payload"`, immediately detaches the `.dmg` in `finally`, and returns `{ ok: true }` without copying `.app` or restarting (and logs `"staging zip update"` returning `{ ok: true }` on `.zip`).
   - `scheduleInstallOnNextLaunch` (`L506-L517`) overwrites `post-update.json` (`postUpdateMarkerFile`, used by `consumePostUpdateMarker` to show post-install release notes) while `prepareDeferredInstallOnLaunch` always returns `{ pending: false }`.
2. **Linux Misclassification as Windows NSIS & Case-Folded Handoff Paths:**
   - [src/main/app-updates/runtime-strategy.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/runtime-strategy.ts) (`L34-L52`) reads ambient `process.platform` without an injectable `targetPlatform` seam and falls through on packaged Linux (`process.platform === 'linux'`) to `{ artifactKind: 'nsis-installer', channel: 'nsis', supportsInPlaceApply: true, supportsUpdater: true }`.
   - [src/main/install-handoff.ts](file:///d:/Projects/YumeShelf/src/main/install-handoff.ts) (`L13-L51`) unconditionally calls `.toLowerCase()` on marker paths (`.../YumeShelf/install-handoff.ini` -> `.../yumeshelf/install-handoff.ini`), breaking case-sensitive Linux filesystems, logs unsanitized user paths, and hardcodes retry delays.
3. **Circular `context: any` Bags, Polymorphism Leaks, Duplicate Broadcasts & Divergent Semver Comparators:**
   - [src/main/app-updates.ts](file:///d:/Projects/YumeShelf/src/main/app-updates.ts) (`L84`) and [src/main/nsis-updater/update-flow.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/update-flow.ts) (`L11`) allocate `const context: any` bags with `null` fields mutated post-construction, use `[key: string]: any` on `AppUpdaterStrategyOptions` / `AppUpdateCheckResult` / `AppUpdaterActionResult`, leak `updater instanceof NsisUpdaterStrategyAdapter`, and emit `phase: 'update-available'` twice per check in [src/main/app-updates/check-service.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/check-service.ts) (`L78-L87`).
   - [src/main.ts](file:///d:/Projects/YumeShelf/src/main.ts) (`L80`) passes `compareNumericVersions` (which misparses prerelease versions like `3.0.0-beta.1` via `split('.')` into `[3, 0, 0, 1]`) into `createAppUpdateServices` (`post-update.ts`), diverging from `compareAppReleaseVersions`.
4. **Dead Differential-Cache Plumbing & `node:fs` Coupling in `src/shared/`:**
   - [src/main/nsis-updater/cache-inputs.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/cache-inputs.ts) (`L21-L176`), `NsisUpdater` download event listeners in [src/main/nsis-updater/updater-events.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/updater-events.ts), and 7 helpers across `release-utils.ts` and `runtime-strategy.ts` are dead code (because `nsis-updater/download.ts` streams artifacts directly via `fetch`), while [src/shared/installer-contract.ts](file:///d:/Projects/YumeShelf/src/shared/installer-contract.ts) imports `node:fs/promises` inside `src/shared/`.

## Solution
Clean, unify, strictly type, and harden the MultiOS updater architecture:
1. Purge dead differential-download functions and unused helpers, decouple pure INI serialization in `src/shared/installer-contract.ts` (`0` `node:*` imports) from main-process file I/O (`src/main/core/installer-contract-io.ts`), and standardize all release/post-update comparisons on `compareAppReleaseVersions` / canonical semver.
2. Replace circular `context: any` bags, `[key: string]: any` option/result interfaces, `instanceof NsisUpdaterStrategyAdapter` leaks, duplicate `update-available` broadcasts, and all 190+ `any` annotations with strict TypeScript interfaces and a single shared headless `VerifiedArtifactDownloader` (`src/main/app-updates/verified-downloader.ts`) enforcing mandatory SHA-512 verification and strict `path.basename` + `cacheDir` containment across all platforms.
3. Harden `MacUpdaterStrategyAdapter` onto `VerifiedArtifactDownloader`, isolate deferred markers from `post-update.json`, and replace the misleading no-op `.dmg`/`.zip` `{ ok: true }` install stub with honest capability reporting (`canSelfUpdate: false`, revealing the verified downloaded `.dmg`/`.zip` or opening the release page until signed macOS `.app` bundle replacement lands in `PRD 05`); add an explicit `'linux'` manual-release runtime strategy; and harden `install-handoff.ts` with case-preserving `normalizePathForPlatform`, `sanitizeUserPaths`, and injectable FS/delay seams.

## User Stories
1. As a macOS user downloading an update, I want remote YAML filenames strictly sandboxed inside `app-update-cache` with mandatory SHA-512 verification, intact `post-update.json` release-note markers, and honest installer handoff instead of a silent no-op DMG mount/unmount claiming success.
2. As a Linux user running a packaged AppImage or tar.gz build, I want update checks to report manual/release-page availability accurately rather than misreporting Windows NSIS self-update support or corrupting case-sensitive handoff marker paths.
3. As a YumeShelf maintainer, I want zero `any` types, zero `[key: string]: any` option bags, and a single shared streaming downloader across all OS updater strategies.

## Implementation Decisions
- **Mandatory Integrity & Path Containment (`VerifiedArtifactDownloader`):** Extract `safeFileName = path.basename(rawManifestPath)` (rejecting empty, `.`, `..`, or path-separator mismatches), verify `isSubsumedBy(cacheDir, targetPath)`, require a non-empty base64/hex SHA-512 digest (`MISSING_CHECKSUM` failure if absent, `CHECKSUM_MISMATCH` if mismatched), stream to `<targetPath>.part.<pid>.<nonce>` with inactivity timeout + `AbortSignal`, and atomically swap via `resilientRename`.
- **Honest Strategy Polymorphism:** Extend `AppUpdaterStrategy` interface with `getRuntimeCapabilities()` so `helpers.ts` and `check-service.ts` never check `updater instanceof NsisUpdaterStrategyAdapter`, and emit `phase: 'update-available'` exactly once after `enrichUpdateInfo` completes.
- **Pure `src/shared/installer-contract.ts`:** Keep only `escapeIniValue`, `parseInstallerContract`, `serializeInstallerContract`, and typed `InstallerContractSections` (`Record<string, Record<string, string | number | boolean | null | undefined>>`) in `src/shared/installer-contract.ts` (`0` `node:*` imports, `0` `any`).

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - `MacUpdaterStrategyAdapter` rejects remote YAML manifests missing `sha512` or containing traversal filenames, never writes deferred state to `post-update.json`, and reports `canSelfUpdate: false` / `{ ok: false, reason: 'manual-install-required', artifactPath }` instead of mounting and immediately unmounting `.dmg` with a false `{ ok: true }` no-op (until full `.app` replacement lands in `PRD 05`).
  - `resolveRuntimeUpdateStrategy` on `targetPlatform === 'linux'` returns `{ artifactKind: 'linux-package', channel: 'manual', supportsInPlaceApply: false, supportsUpdater: false }` instead of Windows `'nsis'`.
  - `checkForAppUpdate` emits `phase: 'update-available'` once (enriched) instead of firing a duplicate unenriched pre-broadcast.

## Testing Decisions
- **Unit & Security Suites:** Test `VerifiedArtifactDownloader` against `../../evil` `manifest.path` traversal, missing `sha512`, corrupted bytes, inactivity timeout, and `AbortSignal`; test `resolveRuntimeUpdateStrategy` across `'win32'`, `'darwin'`, and `'linux'`; test `install-handoff` on case-sensitive POSIX paths (`/home/Alice/.config/YumeShelf/install-handoff.ini`) with zero real timer delays; and update `tests/app-updates.test.js`, `tests/app-updates-background.test.js`, and `tests/nsis-updater.test.js` to assert honest macOS/Linux strategy contracts and single `update-available` emission.

## Out of Scope
- Implementing full macOS signed `.app` bundle replacement / Squirrel.Mac helper (`PRD 05`).
- Moving `appUpdatesMode` preference from `localStorage` into `LibraryConfig` (covered by `PRD 35`).

## Tickets
- `01` — Purge Dead Updater Code, Decouple Pure INI Contract, and Unify Semver Comparison (`tickets/01-purge-dead-updater-code-decouple-ini-and-unify-semver.md`)
- `02` — Replace Circular `context: any` Bags With Strict Types and Shared `VerifiedArtifactDownloader` (`tickets/02-strict-updater-typing-and-shared-verified-downloader.md`)
- `03` — Harden `MacUpdaterStrategyAdapter`, Linux Runtime Strategy, and MultiOS `install-handoff` (`tickets/03-harden-mac-strategy-linux-runtime-and-install-handoff.md`)
