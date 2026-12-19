# 06 — Single-Source Manifest Validator Bundle (`@yumeshelf/addons` -> `yumeshelf/addon-registry`)

## Epic
PRD: Add-on Managed Items, Capability-Based Manifests, Actions Tab & Persistent Lifecycle

## Status
planned

## Blocked by
- `01` — Manifest v1 Schema Extensions (`composite` Capabilities, `itemsSchema`, `directorySwap`, `cleanOnExitDefault`) & 3-Tier Policy Resolver

## What to Build
> **Scope Guard:** Build a zero-dependency standalone ESM validator bundle in `packages/yume-addons/`, replace the hand-written duplicate schema validator in `yumeshelf/addon-registry/scripts/build-registry.mjs` with that single-source bundle, add `addon-registry/AGENTS.md` mirroring `packages/yume-addons/AGENTS.md`, and verify all existing and v2 registry manifests; do NOT hand-edit compiled `registry.json` and do NOT modify existing add-on manifests under `addons/`.

Eliminate long-term schema drift between `packages/yume-addons/src/manifest-parser.ts` and `yumeshelf/addon-registry/scripts/build-registry.mjs` by emitting a zero-dependency pure-Node ESM bundle (`dist/manifest-validator.mjs`) from `@yumeshelf/addons` and delegating `build-registry.mjs` directly to `parseAddonManifest(parsed, { source: 'registry' })`.

- [ ] 1. **Zero-Dependency Standalone Validator Bundle in `@yumeshelf/addons`**:
  - **Files:** **[NEW]** [manifest-validator-entry.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-validator-entry.ts), **[MODIFY]** [tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tsup.config.ts), **[MODIFY]** [package.json](file:///d:/Projects/YumeShelf/packages/yume-addons/package.json), **[MODIFY]** [AGENTS.md](file:///d:/Projects/YumeShelf/packages/yume-addons/AGENTS.md)
  - Create `src/manifest-validator-entry.ts` exporting ONLY `{ parseAddonManifest, AddonError }` (zero third-party runtime dependencies; `manifest-parser.ts` and `items-manifest-parser.ts` use `import type` for `@yumeshelf/engine` and Node built-ins only).
  - Update `tsup.config.ts` to emit both the primary package outputs (`dist/index.js`, `dist/index.cjs`) and a self-contained ESM bundle `dist/manifest-validator.mjs` (`format: ['esm']`, `outExtension: () => ({ js: '.mjs' })`, `sourcemap: false`, `treeshake: true`, `splitting: false`, with an explicit `banner` header: `// AUTO-GENERATED from @yumeshelf/addons. DO NOT EDIT BY HAND.`).
  - Expose `"./manifest-validator": "./dist/manifest-validator.mjs"` in `packages/yume-addons/package.json` `exports` (or verify bundle build via `pnpm --filter @yumeshelf/addons build`) and verify `dist/manifest-validator.mjs` imports only `node:*` built-ins with zero external package imports.
  - Ensure `packages/yume-addons/AGENTS.md` documents the single-source build & sync workflow cleanly.

- [ ] 2. **Replace Duplicate Hand-Written Validator in `yumeshelf/addon-registry`**:
  - **Files:** **[NEW]** [manifest-validator.mjs](file:///d:/Projects/addon-registry/scripts/vendor/manifest-validator.mjs), **[MODIFY]** [build-registry.mjs](file:///d:/Projects/addon-registry/scripts/build-registry.mjs), **[NEW]** [AGENTS.md](file:///d:/Projects/addon-registry/AGENTS.md)
  - Copy the built `packages/yume-addons/dist/manifest-validator.mjs` verbatim into `D:\Projects\addon-registry\scripts\vendor\manifest-validator.mjs` (preserving zero `package.json` / zero `node_modules` CI speed in `addon-registry`).
  - In `scripts/build-registry.mjs`: delete the hand-written ~280-line duplicate schema regex/field validator (`validateVariant`, `validateExternalExecutable`, `VALID_CATEGORIES`, `VALID_STRATEGIES`, etc.) while preserving the exported `validateManifest(manifest, fileName, errors)` signature:
    - Delegate schema validation directly to `parseAddonManifest(manifest, { source: 'registry' })`, catching `AddonError` (or any thrown error) and pushing `${fileLabel}: ${err.message}` into `errors`.
    - Retain ONLY registry-level invariants outside single-manifest parsing: filename parity (`${parsed.id}.json === fileName`), duplicate `id` rejection across `addons/`, and alphabetical `id` sorting when compiling `registry.json`.
  - Add concise `D:\Projects\addon-registry\AGENTS.md` stating that `scripts/vendor/manifest-validator.mjs` is generated from `yumeshelf/YumeShelf` (`packages/yume-addons`) and MUST NOT be edited by hand.

- [ ] 3. **Cross-Repo Bundle & Registry Validator Parity Tests**:
  - **Files:** **[NEW]** [manifest-validator-bundle.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/manifest-validator-bundle.test.ts), **[MODIFY]** [verify-hashes.test.mjs](file:///d:/Projects/addon-registry/scripts/verify-hashes.test.mjs)
  - In `manifest-validator-bundle.test.ts`: assert `dist/manifest-validator.mjs` exists after build, contains zero non-`node:` import specifiers, and dynamically imports cleanly to validate valid/invalid manifests (including strategy-free capability manifests with `actions` + `directorySwap` + `itemsSchema` + `pinnedActions` + `cleanOnExitDefault`, plus legacy v1 `strategy` manifests).
  - In `D:\Projects\addon-registry\scripts\verify-hashes.test.mjs`: add `node:test` cases verifying:
    - Valid strategy-free capability manifest with `actions` (`runtime: 'node'`), `pinnedActions: ["actions_tab"]`, `directorySwap`, `itemsSchema`, `selectableAs`, and `cleanOnExitDefault: false` passes `validateManifest`.
    - Valid strategy-free shim manifest declaring `itemsSchema` (`path` + `deployed-shims`) and `cleanOnExitDefault: true` passes `validateManifest`.
    - Previously unvalidated schema bugs (invalid `configSchema`, invalid `credentialsSchema` blocked env vars, invalid `actions[]` `progressRegex` backtracking, reserved `action.id === 'actions_tab'`, invalid/duplicate/dangling `pinnedActions`, cross-kind `itemsSchema` fields, `path` overlapping `shimFiles`/`shimTemplates`, bare `*` patterns, traversal paths, dangling `directorySwap` refs, zero execution capabilities) now fail `validateManifest` identically to `@yumeshelf/addons`.
    - All existing manifests in `addons/` continue to pass `node scripts/build-registry.mjs --check`.

## Acceptance Criteria
- [ ] `packages/yume-addons` builds `dist/manifest-validator.mjs` with zero non-`node:` runtime imports, exporting `parseAddonManifest` and `AddonError`.
- [ ] `D:\Projects\addon-registry\scripts\build-registry.mjs` delegates all manifest schema validation to `scripts/vendor/manifest-validator.mjs` (`parseAddonManifest(..., { source: 'registry' })`), retaining only registry-level filename/uniqueness/sorting checks while removing duplicate hand-written schema validators.
- [ ] Both `packages/yume-addons/AGENTS.md` and `D:\Projects\addon-registry\AGENTS.md` document the single-source validator sync invariant.
- [ ] All existing manifests in `D:\Projects\addon-registry\addons\` pass `node scripts/build-registry.mjs --check` with zero regressions, and both standalone and registry test suites pass.
- [ ] Execute automated verification commands below.

## Verification Command
```bash
# In YumeShelf:
npm run test:addons && pnpm --filter @yumeshelf/addons run typecheck

# In D:\Projects\addon-registry:
node scripts/build-registry.mjs --check && node --test scripts/verify-hashes.test.mjs
```
