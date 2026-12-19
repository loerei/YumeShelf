# 02 — Replace Circular `context: any` Bags With Strict Types and Shared `VerifiedArtifactDownloader`

## Epic
PRD: App Updater Unification, Strict Typing, and MultiOS Strategy Hardening

## Status
planned

## Blocked by
- `01` — Purge Dead Updater Code, Decouple Pure INI Contract, and Unify Semver Comparison

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Shared Headless `VerifiedArtifactDownloader` (`path.basename` Containment + Mandatory SHA-512)**:
  - **Files:** **[NEW]** [src/main/app-updates/verified-downloader.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/verified-downloader.ts), **[MODIFY]** [src/main/nsis-updater/download.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/download.ts), **[MODIFY]** [src/main/nsis-updater/update-info.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/update-info.ts), **[MODIFY]** [src/main/nsis-updater/state-files.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/state-files.ts)
  - Implement `VerifiedArtifactDownloader` (`0` `electron` imports, `0` `any`, injectable `fetchImpl`, async FS adapter, `now`, `inactivityTimeoutMs`, and `AbortSignal`):
    - Reject empty/missing `expectedSha512` upfront (`MISSING_CHECKSUM`).
    - Sanitize target filename strictly via `path.basename(fileName)` (rejecting traversal inputs where `path.basename(raw) !== raw` or `raw` is `.`/`..` or contains `/` or `\`) and verify containment inside `cacheDir`.
    - Stream response body to `<finalPath>.part.<pid>.<nonce>` via `stream.pipeline`, computing SHA-512 incrementally while emitting throttled progress events, verifying digest match before atomic `resilientRename`, and unlinking the temp `.part` file on any error/abort.
  - Refactor `nsis-updater/download.ts` and `state-files.ts` (replacing sync `fsSync.existsSync` with async `fs.access`) to delegate to `VerifiedArtifactDownloader` and deduplicate `pickExpectedSha512` / `sha512FileBase64`.
- [ ] 2. **Eliminate Circular `context: any` Bags, `instanceof` Strategy Leaks, Duplicate Broadcasts & 190+ `any` Types**:
  - **Files:** **[MODIFY]** [src/main/app-updates.ts](file:///d:/Projects/YumeShelf/src/main/app-updates.ts), **[MODIFY]** [src/main/app-updates/updater-strategy.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/updater-strategy.ts), **[MODIFY]** [src/main/app-updates/check-service.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/check-service.ts), **[MODIFY]** [src/main/app-updates/download-install.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/download-install.ts), **[MODIFY]** [src/main/app-updates/feed-resolver.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/feed-resolver.ts), **[MODIFY]** [src/main/app-updates/helpers.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/helpers.ts), **[MODIFY]** [src/main/app-updates/post-update.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/post-update.ts), **[MODIFY]** [src/main/nsis-updater.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater.ts), **[MODIFY]** [src/main/nsis-updater/check.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/check.ts), **[MODIFY]** [src/main/nsis-updater/install.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/install.ts), **[MODIFY]** [src/main/nsis-updater/installer-handoff.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/installer-handoff.ts), **[MODIFY]** [src/main/nsis-updater/runtime.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/runtime.ts), **[MODIFY]** [src/main/nsis-updater/update-flow.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/update-flow.ts), **[MODIFY]** [src/main/nsis-updater/updater-events.ts](file:///d:/Projects/YumeShelf/src/main/nsis-updater/updater-events.ts)
  - Remove `[key: string]: any` from `AppUpdaterStrategyOptions`, `AppUpdateCheckResult`, and `AppUpdaterActionResult`, and replace all `context: any` / `state: any` / parameter `any` occurrences across `app-updates*` and `nsis-updater*` with explicit typed interfaces (`0` `any`).
  - Expose runtime capability metadata polymorphically on `AppUpdaterStrategy` (eliminating `updater instanceof NsisUpdaterStrategyAdapter` checks in `app-updates.ts` and `helpers.ts`).
  - Emit `phase: 'update-available'` once in `checkForAppUpdate` after `enrichUpdateInfo` finishes (eliminating the duplicate pre-enrichment broadcast).
- [ ] 3. **`VerifiedArtifactDownloader` Security & Single-Broadcast Unit Tests**:
  - **Files:** **[NEW]** [src/main/app-updates/verified-downloader.test.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/verified-downloader.test.ts), **[MODIFY]** [tests/app-updates.test.js](file:///d:/Projects/YumeShelf/tests/app-updates.test.js), **[MODIFY]** [tests/app-updates-background.test.js](file:///d:/Projects/YumeShelf/tests/app-updates-background.test.js), **[MODIFY]** [tests/nsis-updater.test.js](file:///d:/Projects/YumeShelf/tests/nsis-updater.test.js)
  - Test path-traversal rejection (`../outside.exe`, `sub/file.dmg`, `\0`), missing `sha512` rejection, digest mismatch temp-file cleanup, millisecond inactivity timeout, `AbortSignal` cancellation, and assert `broadcastStatus` receives `phase: 'update-available'` exactly once per update check.

## Acceptance Criteria
- [ ] Zero `any` annotations and zero `[key: string]: any` index bags remain across `src/main/app-updates.ts`, `src/main/app-updates/*` (excluding `mac-strategy.ts`, completed in Ticket `03`), `src/main/nsis-updater.ts`, and `src/main/nsis-updater/*`.
- [ ] `checkForAppUpdate` emits `phase: 'update-available'` once per check, `updater instanceof NsisUpdaterStrategyAdapter` is removed, and `nsis-updater` downloads via `VerifiedArtifactDownloader`.
- [ ] Execute automated verification command: `npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/app-updates/verified-downloader.test.ts && node --test tests/app-updates.test.js tests/app-updates-background.test.js tests/nsis-updater.test.js`.

## Verification Command
```bash
npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/app-updates/verified-downloader.test.ts && node --test tests/app-updates.test.js tests/app-updates-background.test.js tests/nsis-updater.test.js
```
