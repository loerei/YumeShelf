# 02 — Persistent Desired-State `AddonLifecycleEngine` (`v2` Journal, `O(1)` `directorySwap` & Crash Recovery)

## Epic
PRD: Add-on Managed Items, Capability-Based Manifests, Actions Tab & Persistent Lifecycle

## Status
planned

## Blocked by
- `01` — Manifest v1 Schema Extensions (`composite` Capabilities, `itemsSchema`, `directorySwap`, `cleanOnExitDefault`) & 3-Tier Policy Resolver

## What to Build
> **Scope Guard:** Isolate `.yumeshelf-session.json` `v1`/`v2` wire persistence (`game-state-store.ts`), `O(1)` directory-swap state machine (`directory-swap.ts`), and desired-state launch/exit reconciliation (`lifecycle-engine.ts`) inside `packages/yume-addons/src/` (plus tests and explicit named exports in `index.ts`); preserve all existing path-containment, symlink-rejection, collision-detection, and shim-template invariants, and reuse `IAddonFileSystem.rename` / `IAddonFileSystem.rm` without duplicating `EBUSY` retry loops.

Evolve `AddonLifecycleEngine` from an ephemeral all-or-nothing session copier into a per-add-on desired-state reconciler backed by dedicated `game-state-store.ts` (`schemaVersion: 2`) and `directory-swap.ts` modules supporting `0ms` no-op launches for persisted add-ons, selective exit cleanup (`cleanOnExit`), idempotent 4-state `O(1)` `directorySwap` recovery, and targeted per-add-on revert for the **Items** tab's destructive clean action.

- [ ] 1. **Dedicated `game-state-store.ts` (`v1`/`v2` Wire Store & Fallback Scan)**:
  - **Files:** **[NEW]** [game-state-store.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/game-state-store.ts), **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Define and export `ActiveDirectorySwapRecord`, `PersistedAddonDeployment`, `PersistentGameAddonStateV2`, `LegacySessionJournalV1`, and `ParsedGameStateResult` (`{ kind: 'none' } | { kind: 'v1'; journal: LegacySessionJournalV1 } | { kind: 'v2'; state: PersistentGameAddonStateV2 } | { kind: 'corrupt'; reason: string }`):
    ```ts
    export interface ActiveDirectorySwapRecord {
      readonly targetRelPath: string;
      readonly origBackupRelPath: string;
      readonly activeItemRelPath: string;
      readonly activeItemId: string;
      readonly itemCategoryId: string;
    }

    export interface PersistedAddonDeployment {
      readonly addonId: string;
      readonly stateHash: string;
      readonly status: 'applying' | 'applied' | 'reverting';
      readonly cleanOnExit: boolean;
      readonly deployedFiles: readonly string[];
      readonly backedUpFiles: readonly string[];
      readonly createdDirs: readonly string[];
      readonly activeSwap?: ActiveDirectorySwapRecord;
    }

    export interface PersistentGameAddonStateV2 {
      readonly schemaVersion: 2;
      readonly sessionActive: boolean;
      readonly addons: Readonly<Record<string, PersistedAddonDeployment>>;
    }
    ```
  - Own all `.yumeshelf-session.json` reading, strict ingress validation (prototype-pollution safety, `gameDirReal` path containment on every deserialized path, `schemaVersion > 2` throwing `MANIFEST_VERSION_UNSUPPORTED`), atomic `writeGameAddonStateV2` (via `fs.writeFileAtomic`), safe unlink when `Object.keys(addons).length === 0`, and `runFallbackBackupScan` (extracted out of `lifecycle-engine.ts`).
  - Export public types via explicit named exports in `index.ts`.

- [ ] 2. **Dedicated `directory-swap.ts` (`O(1)` Swap, Revert & 4-State Physical-Evidence Recovery)**:
  - **Files:** **[NEW]** [directory-swap.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/directory-swap.ts), **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Encapsulate all `O(1)` `directorySwap` operations routed strictly through `IAddonFileSystem.rename` (reusing `NodeAddonFileSystem`'s built-in `EBUSY`/`EPERM`/`EACCES` retry + `sleepFn` with zero duplicate retry loops):
    - `applyDirectorySwap(fs, gameDirReal, spec, onBeforeRename)`: verifies `targetPath` and `itemPath` exist as non-symlink directories strictly contained in `gameDirReal` and `origBackupPath` does not exist; calls `onBeforeRename()` so the caller persists `status: 'applying'` before any FS mutation; executes `fs.rename(targetPath, origBackupPath)` then `fs.rename(itemPath, targetPath)` (if the second rename throws, immediately restores `fs.rename(origBackupPath, targetPath)` before rethrowing).
    - `revertOrRecoverDirectorySwap(fs, gameDirReal, swap)`: inspects physical non-symlink existence of `(origBackupPath, targetPath, activeItemPath)` (all containment-verified inside `gameDirReal`) and executes exact 4-state idempotent recovery:
      1. `origBackup` exists + `target` exists + `activeItem` absent (completed swap) -> `fs.rename(target, activeItem)` then `fs.rename(origBackup, target)`.
      2. `origBackup` exists + `activeItem` exists + `target` absent (crash right between the two renames) -> `fs.rename(origBackup, target)` only.
      3. `origBackup` absent + `target` exists (crash before first rename) -> no-op (caller clears journal entry).
      4. Any other ambiguous/externally tampered combination (e.g. all three exist, or neither `target` nor `origBackup` exists) -> throw `new AddonError('SWAP_STATE_CORRUPT', ...)` without overwriting or deleting any directory.

- [ ] 3. **Desired-State Reconciliation in `AddonLifecycleEngine` (`lifecycle-engine.ts`)**:
  - **Files:** **[MODIFY]** [lifecycle-engine.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/lifecycle-engine.ts)
  - Extend `EnabledAddonInput` (or export `AddonDesiredInput`) with `cleanOnExit?: boolean` and optional resolved `swapSelection?: { readonly itemId: string; readonly itemCategoryId: string; readonly itemRelPath: string; readonly targetRelPath: string; readonly backupSuffix: string }`.
  - Compute deterministic `stateHash` per add-on from: `addonId`, `manifest.version`, `variantIndex`, sorted `shimFiles` (with source mtime/size or content digest), rendered `shimTemplates` payloads, and `swapSelection`.
  - Delegate journal I/O to `game-state-store.ts` and swap operations to `directory-swap.ts`:
    - `prepareLaunch(gameDir, enabledAddons)`: recovers legacy `v1` or interrupted `'applying'`/`'reverting'` entries first; reconciles **even when `enabledAddons` is empty** (reverting disabled persisted add-ons); skips copy/rename (`0ms` no-op) when `stateHash` matches and on-disk presence is verified (updating only `cleanOnExit` flag if changed); reverts old + applies new when `stateHash` changed; detects cross-add-on target collisions across both newly applied and retained persisted add-ons (including shim target vs `directorySwap` target overlap) before mutating `gameDir`; sets `sessionActive: true` (or unlinks `.yumeshelf-session.json` if empty).
    - `reconcileOnExit(gameDir, options?: { readonly shouldCleanAddon?: (addonId: string, entry: PersistedAddonDeployment) => boolean })`: reverts every entry where predicate (default `entry.cleanOnExit`) returns `true`, leaves `false` entries intact, sets `sessionActive: false` (or unlinks journal if empty). Keep `cleanupSession(gameDir)` as forced full teardown for backward compatibility.
    - `revertAddonDeployment(gameDir, addonId)`: marks entry `'reverting'`, calls `revertOrRecoverDirectorySwap` (if `activeSwap` present) and/or reverts shim files/backups/empty dirs, removes `addonId` from journal, and unlinks `.yumeshelf-session.json` if empty.
    - `readGameAddonState(gameDir)`: delegates to `game-state-store.ts` for read-only inspection by `ManagedItemsService` and `AddonSessionCoordinator`.
    - `recoverCrashedSessions(gameDirs)`: preserves intentionally persisted `v2` state (`sessionActive === false` and all entries `'applied'`); rolls back `'applying'`/`'reverting'` interrupted entries and cleans `cleanOnExit === true` entries when `sessionActive === true`, then clears `sessionActive` to `false`.

- [ ] 4. **Lifecycle, Store & Swap Unit Tests**:
  - **Files:** **[NEW]** [directory-swap.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/directory-swap.test.ts), **[MODIFY]** [lifecycle-engine.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/lifecycle-engine.test.ts)
  - Test `directory-swap.ts` independently: all 4 physical recovery branches (completed swap, mid-swap crash with missing `target`, pre-swap no-op, externally tampered `SWAP_STATE_CORRUPT`), partial rename rollback, symlink/escape rejection, and single-layer `NodeAddonFileSystem.rename` `EBUSY` retry delegation.
  - Test `lifecycle-engine.ts`: `v1` recovery preserved, `cleanOnExit: false` zero-I/O repeat launch, disabling a persisted add-on with `enabledAddons: []`, switching `activeSwap` `en` -> `vi`, `revertAddonDeployment` isolation across sibling add-ons, and startup crash recovery preserving `sessionActive: false` persisted add-ons while reverting `sessionActive: true` + `cleanOnExit: true` and interrupted `'applying'` entries.

## Acceptance Criteria
- [ ] `game-state-store.ts` owns `.yumeshelf-session.json` `v1`/`v2` persistence and fallback scanning, preserves legacy `v1` recovery, and rejects `schemaVersion > 2` with `MANIFEST_VERSION_UNSUPPORTED`.
- [ ] `directory-swap.ts` executes `O(1)` directory swaps through `IAddonFileSystem.rename` (zero duplicate retry loops), passes unit tests for all 4 physical-evidence recovery branches (including mid-swap missing `target` and `SWAP_STATE_CORRUPT`), and enforces non-symlink `gameDirReal` containment.
- [ ] When `cleanOnExit` is `false`, `reconcileOnExit` preserves deployed shim files and active `directorySwap` state (`sessionActive: false`), and a subsequent `prepareLaunch` with identical `stateHash` performs zero file writes/renames.
- [ ] `revertAddonDeployment(gameDir, addonId)` reverts only the specified add-on's shims and/or `directorySwap` without disturbing other persisted add-ons.
- [ ] Execute automated verification command: `npm run test:addons && pnpm --filter @yumeshelf/addons run typecheck`.

## Verification Command
```bash
npm run test:addons && pnpm --filter @yumeshelf/addons run typecheck
```
