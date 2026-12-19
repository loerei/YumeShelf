# 01 — Capability-Based Manifest Schema (`strategy` Optional/Deprecated, `itemsSchema`, `directorySwap`, `pinnedActions`, `cleanOnExitDefault`) & Capability/Policy Helpers

## Epic
PRD: Add-on Managed Items, Capability-Based Manifests, Actions Tab & Persistent Lifecycle

## Status
planned

## Blocked by
- None — can start immediately

## What to Build
> **Scope Guard:** Implement only manifest/config TypeScript contracts, `parseAddonManifest` validation, `resolveEffectiveCleanOnExit`, and `computeGameDirHash` inside `packages/yume-addons/`; preserve all existing `manifestVersion: 1` manifest behavior and do NOT modify `src/main/` or `src/renderer/`.

Extend `@yumeshelf/addons` contracts and ingress parsing to a pure capability-based model (`strategy` becomes optional/deprecated for backward compatibility with installed v1 add-ons) so `manifestVersion: 1` add-ons can freely combine execution capabilities (`launchArgs`, `shim`/`shimTemplates`, `companion`, `directorySwap`, `actions` with `runtime: 'node' | 'native'`), declare author-defined managed `itemsSchema` categories (including `selectableAs` bindings), `pinnedActions` (action IDs + `"actions_tab"`), and `cleanOnExitDefault`, plus export `resolveAddonCapabilities`, `resolvePinnedMenuEntries`, `resolveEffectiveCleanOnExit`, and `computeGameDirHash`.

- [ ] 1. **Domain Types (Discriminated Unions), `SWAP_STATE_CORRUPT` Error Code & `computeGameDirHash`**:
  - **Files:** **[MODIFY]** [types.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/types.ts), **[MODIFY]** [errors.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/errors.ts), **[MODIFY]** [path-utils.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/path-utils.ts), **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts)
  - Add `'SWAP_STATE_CORRUPT'` to `AddonErrorCode` in `errors.ts`.
  - Add exported Discriminated Union types in `types.ts` so illegal category/field combinations are unrepresentable at compile time:
    ```ts
    export type AddonCleanOnExitGlobalMode = 'default' | 'always' | 'never';
    export type GameAddonCleanOnExitOverride = 'inherit' | boolean;

    export type AddonItemRoot = 'gameDir' | 'addonDataDir';
    export type AddonItemKind = 'directory-pattern' | 'path' | 'deployed-shims';

    export interface AddonItemCategoryBase {
      readonly id: string;
      readonly label: string;
      readonly description?: string;
    }

    export interface DirectoryPatternItemCategorySpec extends AddonItemCategoryBase {
      readonly kind: 'directory-pattern';
      readonly root: AddonItemRoot;
      readonly patterns: readonly string[];
      readonly descriptorFile?: string;
      readonly selectableAs?: string;
    }

    export interface PathItemCategorySpec extends AddonItemCategoryBase {
      readonly kind: 'path';
      readonly root: AddonItemRoot;
      readonly paths: readonly string[];
    }

    export interface DeployedShimsItemCategorySpec extends AddonItemCategoryBase {
      readonly kind: 'deployed-shims';
      readonly root: 'gameDir';
    }

    export type AddonItemCategorySpec =
      | DirectoryPatternItemCategorySpec
      | PathItemCategorySpec
      | DeployedShimsItemCategorySpec;

    export interface DirectorySwapSpec {
      readonly itemCategoryId: string;
      readonly selectionSettingKey: string;
      readonly targetCandidates: readonly string[];
      readonly backupSuffix?: string;
    }
    export type PinnedActionToken = 'actions_tab' | (string & {});

    export interface AddonCapabilities {
      readonly hasLaunchBehavior: boolean;
      readonly hasActions: boolean;
      readonly hasItems: boolean;
    }

    export type PinnedMenuEntry =
      | { readonly kind: 'toggle' }
      | { readonly kind: 'action'; readonly action: AddonActionSpec }
      | { readonly kind: 'open-actions-tab' };
    ```
  - Unify `AddonManifest` into a capability-based contract where `strategy?: AddonStrategy` is **optional and deprecated** (accepted when present in legacy v1 manifests for backward compatibility, omitted in new manifests), supporting optional `cleanOnExitDefault?: boolean`, `itemsSchema?: readonly AddonItemCategorySpec[]`, `directorySwap?: DirectorySwapSpec`, `actions?: readonly AddonActionSpec[]`, `pinnedActions?: readonly PinnedActionToken[]`, `launchArgs?`, `launchEnv?`, `shimFiles?`, `shimTemplates?`, `entryPoint?`, `companion?`, `externalExecutable?`, and `variants?` (with optional `runtime?: AddonTaskRuntime` on variants).
  - Extend `GameAddonConfig` with optional `cleanOnExit?: GameAddonCleanOnExitOverride`.
  - Export `computeGameDirHash(gameDir: string, targetPlatform?: NodeJS.Platform): string` in `path-utils.ts` returning lowercase 64-char SHA-256 hex of canonical normalized `gameDir` (matching `addon-rpgm-pretranslator`'s cross-platform path normalization rules so `{{gameHash}}` resolves identically across host and tasks).
  - Re-export all new types and public helpers via explicit named exports in `packages/yume-addons/src/index.ts` (never `export *` for new modules).

- [ ] 2. **Dedicated `items-manifest-parser.ts`, Capability Helpers, Thin `manifest-parser.ts` Delegation & `task-parser.ts` Compatibility**:
  - **Files:** **[NEW]** [items-manifest-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/items-manifest-parser.ts), **[MODIFY]** [manifest-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-parser.ts), **[MODIFY]** [task-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/task-parser.ts)
  - Isolate all new manifest-item, directory-swap, pinned-actions, capability derivation, and clean-on-exit policy logic in `[NEW]` `items-manifest-parser.ts` (avoiding further accretion into `manifest-parser.ts`), exporting `parseCleanOnExitDefault`, `parseItemsSchema`, `parseDirectorySwap`, `parsePinnedActions`, `resolveEffectiveCleanOnExit({ globalMode, manifestDefault, perGameOverride }): boolean` (precedence: boolean `perGameOverride` > `'always'`/`'never'` `globalMode` > `manifestDefault === true` > `false`), `resolveAddonCapabilities(manifest): AddonCapabilities`, and `resolvePinnedMenuEntries(manifest): readonly PinnedMenuEntry[]`.
  - Implement `resolveAddonCapabilities(manifest)`:
    - `hasLaunchBehavior`: `true` iff the manifest (or any declared variant) provides at least one launch-time capability (`launchArgs`, `launchEnv`, `shimFiles`, `shimTemplates`, `companion`/`entryPoint` when not actions-only, or `directorySwap`).
    - `hasActions`: `Boolean(manifest.actions && manifest.actions.length > 0)`.
    - `hasItems`: `Boolean(manifest.itemsSchema && manifest.itemsSchema.length > 0)`.
  - Implement `resolvePinnedMenuEntries(manifest)` with zero `manifest.strategy` branching:
    1. If `hasLaunchBehavior` -> push `{ kind: 'toggle' }`.
    2. For each token in `manifest.pinnedActions ?? []` -> push `{ kind: 'open-actions-tab' }` for `'actions_tab'`, else `{ kind: 'action', action }` for the matching `action.id`.
    3. **Anti-ghost-pin invariant:** If the resulting list is empty (i.e. `!hasLaunchBehavior` and `pinnedActions` omitted/empty) -> push `{ kind: 'open-actions-tab' }`.
  - Parse optional `pinnedActions` via `parsePinnedActions`:
    - Only allowed when `actions` is present (reject with `MANIFEST_INVALID` if `pinnedActions` is declared without `actions`).
    - Must be an array of non-empty strings with **no hardcoded length cap** (maintainers review PR manifests).
    - Reject duplicate tokens; every token MUST equal `'actions_tab'` or match a declared `action.id` in `manifest.actions`.
    - Reserve `'actions_tab'` in `parseTaskActions`: reject any action with `action.id === 'actions_tab'`.
  - Parse optional `cleanOnExitDefault` (must be boolean if present).
  - Parse optional `itemsSchema` (non-empty array up to `MAX_ITEM_CATEGORIES = 16`):
    - Reject duplicate `id`, enforce `id` `/^[a-z0-9][a-z0-9-]{0,63}$/`, non-empty trimmed `label` (author-defined, free-form), optional non-empty `description`.
    - Validate `root` (`'gameDir' | 'addonDataDir'`) and `kind` (`'directory-pattern' | 'path' | 'deployed-shims'`), returning the strictly narrowed Discriminated Union variant.
    - For `kind === 'directory-pattern'`: require non-empty `patterns[]` (max 16); forbid `paths`; each pattern must be a safe relative POSIX path containing zero `..`/drive/leading-slash/NUL segments and at most one `*` wildcard restricted to a non-empty prefix in the final path segment (e.g. `data.yumeshelf-*`, `www/data.yumeshelf-*`; reject bare `*` or `**` to prevent accidental whole-directory wipes).
    - For `kind === 'path'`: require non-empty `paths[]` (max 16); forbid `patterns`, `descriptorFile`, `selectableAs`; each path must be a safe relative path (allowing `{{gameHash}}` placeholder, forbidding `..`, leading `/`, drive prefixes, NUL, and bare `.`). Also reject `kind === 'path'` entries under `root === 'gameDir'` that overlap any declared `shimFiles` or `shimTemplates[].target` path on the same manifest.
    - For `kind === 'deployed-shims'`: require `root === 'gameDir'`; forbid `patterns`, `paths`, `descriptorFile`, `selectableAs`.
    - For `descriptorFile`: plain safe filename only (no `/`, `\`, `:`, `..`, NUL).
    - For `selectableAs`: must reference an existing `configSchema` entry of `type === 'select'` (and allow `configSchema` `select` entries backed by a `selectableAs` item category to omit static `options`!). Reject duplicate `selectableAs` bindings targeting the same `configSchema` key.
  - Refactor `manifest-parser.ts` to pure capability-based validation:
    - Accept `strategy` as an optional deprecated field (if present, verify it is a known legacy strategy string; do NOT reject manifests omitting `strategy`).
    - Require at least one execution capability across the manifest/variants (`launchArgs`, `launchEnv`, `shimFiles`, `shimTemplates`, `entryPoint`, `actions`, or `directorySwap`).
    - Validate `actions` via `parseTaskActions` and enforce `runtime: 'node'` `.mjs`/`.cjs`/`.js` `entryPoint` checks (or native `.bat`/`.cmd` bans) whenever `actions` is declared regardless of `strategy`.
    - Validate `directorySwap` via `parseDirectorySwap`: verify `itemCategoryId` matches a `DirectoryPatternItemCategorySpec` with `root === 'gameDir'`, verify `selectionSettingKey` matches that category's `selectableAs` key (and a `configSchema` `select` field), validate non-empty `targetCandidates` (safe relative directory names, no `..`, no wildcards, no `.`), and validate optional `backupSuffix` (`/^\.[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/`, default `'.yumeshelf-orig'`).
    - Enforce local cross-field invariants (`shimTemplates` requires `shimFiles` or `shim` capability; `pinnedActions` requires `actions`).
  - Ensure `interpolateTaskArgs` in `task-parser.ts` continues to interpolate `configSchema` values (including dynamic `selectableAs` settings) and `builtIns` cleanly without rejecting empty static `options` on dynamic `select` fields.

- [ ] 3. **Unit & Contract Tests**:
  - **Files:** **[MODIFY]** [manifest-parser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/manifest-parser.test.ts), **[MODIFY]** [exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/exports-smoke.test.ts)
  - Cover strategy-free capability manifests AND legacy `strategy`-bearing v1 manifests (zero regressions), all valid/invalid `itemsSchema` kinds (`directory-pattern` rejecting bare `*`/`**`/`../`, `path` with `{{gameHash}}`, `deployed-shims` requiring `gameDir`), `selectableAs` <-> `configSchema` validation (including omitted static `options`), `actions` + `runtime: 'node'` + `directorySwap`, invalid `directorySwap` references/candidates/backupSuffix, `pinnedActions` validation (valid action IDs, `'actions_tab'`, no length cap, rejecting duplicates/dangling IDs/missing `actions`/reserved `action.id === 'actions_tab'`), `resolveAddonCapabilities` + `resolvePinnedMenuEntries` (including anti-ghost-pin fallback for actions-only add-ons), `cleanOnExitDefault`, all 12 truth-table combinations of `resolveEffectiveCleanOnExit`, and `computeGameDirHash` normalization across `win32`/`linux`.
  - Verify new public exports in `exports-smoke.test.ts`.

## Acceptance Criteria
- [ ] `parseAddonManifest` accepts strategy-free capability manifests combining any of `launchArgs`/`shim`/`companion`/`directorySwap`/`actions`/`itemsSchema`/`pinnedActions`/`cleanOnExitDefault` AND remains 100% backward-compatible with legacy v1 manifests carrying `strategy`, while rejecting manifests with zero execution capabilities, traversal paths, bare `*`/`**` patterns, dangling `selectableAs`/`itemCategoryId`/`pinnedActions` references, reserved `action.id === 'actions_tab'`, duplicate IDs, and invalid `backupSuffix` values with `MANIFEST_INVALID`.
- [ ] `resolveAddonCapabilities` and `resolvePinnedMenuEntries` derive UI/pin behavior purely from capabilities (zero `strategy` branching) and uphold the anti-ghost-pin invariant (`[{ kind: 'open-actions-tab' }]` when `!hasLaunchBehavior` and `pinnedActions` is empty/omitted).
- [ ] `configSchema` `select` fields bound by `itemsSchema[].selectableAs` parse cleanly with omitted static `options`, while unbound `select` fields continue requiring non-empty `options`.
- [ ] `resolveEffectiveCleanOnExit` passes exhaustive truth-table unit tests across `perGameOverride` (`undefined`, `'inherit'`, `true`, `false`), `globalMode` (`undefined`, `'default'`, `'always'`, `'never'`), and `manifestDefault` (`undefined`, `false`, `true`).
- [ ] Execute automated verification command: `npm run test:addons && pnpm --filter @yumeshelf/addons run typecheck`.

## Verification Command
```bash
npm run test:addons && pnpm --filter @yumeshelf/addons run typecheck
```
