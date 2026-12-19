# 03 — Harden `MacUpdaterStrategyAdapter`, Linux Runtime Strategy, and MultiOS `install-handoff`

## Epic
PRD: App Updater Unification, Strict Typing, and MultiOS Strategy Hardening

## Status
planned

## Blocked by
- `02` — Replace Circular `context: any` Bags With Strict Types and Shared `VerifiedArtifactDownloader`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Harden `MacUpdaterStrategyAdapter` (`VerifiedArtifactDownloader`, Intact `post-update.json` & Honest Install Contract)**:
  - **Files:** **[MODIFY]** [src/main/app-updates/mac-strategy.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/mac-strategy.ts), **[MODIFY]** [src/main/app-updates/updater-strategy.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/updater-strategy.ts)
  - Refactor `MacUpdaterStrategyAdapter` (`0` `any`) to download `.dmg` / `.zip` artifacts exclusively via `VerifiedArtifactDownloader` (enforcing `path.basename` cache containment and mandatory SHA-512 verification).
  - Never write deferred-install metadata to `this.options.postUpdateMarkerFile` (`post-update.json`); store macOS staged metadata in `path.join(updateCacheDir, 'mac-staged-update.json')` atomically.
  - Eliminate the misleading no-op `installDownloadedUpdateNow` stub that attached and immediately detached `.dmg` while returning `{ ok: true }`: report `canSelfUpdate: false` / `selfApplicable: false` in update summaries until signed `.app` bundle replacement lands (`PRD 05`), and return `{ ok: false, reason: 'manual-install-required', artifactPath: this.downloadedArtifactPath }` if in-place install is invoked directly.
- [ ] 2. **Explicit Linux Runtime Strategy & Case-Preserving MultiOS `install-handoff.ts`**:
  - **Files:** **[MODIFY]** [src/main/app-updates/runtime-strategy.ts](file:///d:/Projects/YumeShelf/src/main/app-updates/runtime-strategy.ts), **[MODIFY]** [src/main/install-handoff.ts](file:///d:/Projects/YumeShelf/src/main/install-handoff.ts)
  - Add injectable `targetPlatform: NodeJS.Platform = process.platform` to `resolveRuntimeUpdateStrategy`: on `'linux'`, return `{ artifactKind: 'linux-package', channel: 'manual', supportsInPlaceApply: false, supportsUpdater: false }` instead of falling through to Windows `'nsis'`.
  - In `src/main/install-handoff.ts` (`0` `any`): preserve original path casing when reading and unlinking `markerFile` / `fallbackMarkerFiles` (using `normalizePathForPlatform(..., targetPlatform)` only for deduplication keys so Linux `/home/User/.config/YumeShelf/install-handoff.ini` is never lowercased on disk), inject optional `fs` and `delayFn` seams (replacing hardcoded `[0, 400, 1200, 3000, 7000]` real-timer waits in tests), and sanitize all logged paths via `sanitizeUserPaths`.
- [ ] 3. **macOS, Linux & Case-Sensitive Handoff Unit Tests**:
  - **Files:** **[NEW]** [src/main/install-handoff.test.ts](file:///d:/Projects/YumeShelf/src/main/install-handoff.test.ts), **[MODIFY]** [tests/app-updates.test.js](file:///d:/Projects/YumeShelf/tests/app-updates.test.js), **[MODIFY]** [tests/macos-packaging.test.js](file:///d:/Projects/YumeShelf/tests/macos-packaging.test.js), **[MODIFY]** [tests/linux-packaging.test.js](file:///d:/Projects/YumeShelf/tests/linux-packaging.test.js)
  - Test `MacUpdaterStrategyAdapter` rejecting YAML `path: ../../evil.dmg` and missing `sha512`, preserving `post-update.json` untouched, and reporting `canSelfUpdate: false` / `manual-install-required` truthfully.
  - Test `resolveRuntimeUpdateStrategy` returning `'linux-package'` (`supportsUpdater: false`) on `targetPlatform: 'linux'`, and test `createInstallHandoffService` over a case-sensitive in-memory POSIX FS (`/home/Alice/.config/YumeShelf/install-handoff.ini`) verifying exact-case read/unlink and path-sanitized logs.

## Acceptance Criteria
- [ ] Zero `any` annotations remain anywhere in `src/main/app-updates*`, `src/main/nsis-updater*`, or `src/main/install-handoff.ts`.
- [ ] `MacUpdaterStrategyAdapter` enforces `path.basename` containment and mandatory SHA-512 via `VerifiedArtifactDownloader`, never overwrites `post-update.json`, and no longer returns false `{ ok: true }` on unapplied `.dmg`/`.zip` installs.
- [ ] `resolveRuntimeUpdateStrategy` classifies `'linux'` distinctly from `'nsis'`, and `install-handoff.ts` preserves POSIX path casing and sanitizes logged paths.
- [ ] Execute automated verification command: `npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/install-handoff.test.ts src/main/app-updates/verified-downloader.test.ts && node --test tests/app-updates.test.js tests/app-updates-background.test.js tests/nsis-updater.test.js tests/macos-packaging.test.js tests/linux-packaging.test.js`.

## Verification Command
```bash
npm run compile:main && npm run typecheck && pnpm exec vitest run src/main/install-handoff.test.ts src/main/app-updates/verified-downloader.test.ts && node --test tests/app-updates.test.js tests/app-updates-background.test.js tests/nsis-updater.test.js tests/macos-packaging.test.js tests/linux-packaging.test.js
```
