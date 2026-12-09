# 01 - Scaffold `@yumeshelf/addons`, Manifest Schema & Engine Compatibility

## Epic
PRD: Add-on Marketplace Core & Lifecycle Platform (Epic 04.1)

## Status
planned

## Blocked by
None - can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Scaffold `packages/yume-addons` Workspace Package**:
  - **Files:** **[NEW]** [package.json](file:///d:/Projects/YumeShelf/packages/yume-addons/package.json), **[NEW]** [tsconfig.json](file:///d:/Projects/YumeShelf/packages/yume-addons/tsconfig.json), **[NEW]** [tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tsup.config.ts), **[NEW]** [src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/index.ts), **[MODIFY]** [packages/README.md](file:///d:/Projects/YumeShelf/packages/README.md), **[MODIFY]** [package.json](file:///d:/Projects/YumeShelf/package.json)
  - Configure dual ESM/CJS build matching `packages/yume-translator` conventions (`tsup` + `tsc --emitDeclarationOnly`), zero Electron imports, and register `test:addons` / build scripts in root `package.json`.
- [ ] 2. **Versioned Manifest Schema (`manifestVersion: 1`, `variants[]`) & Ingress Parser**:
  - **Files:** **[NEW]** [types.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/types.ts), **[NEW]** [manifest-parser.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/src/manifest-parser.ts)
  - Define `AddonStrategy = 'launch-args' | 'shim' | 'companion' | 'composite'`, `AddonCategory`, `AddonVariantAsset` (`id`, `os`, `arch`, `engineVariants`, `downloadUrl`, `sha256`, optional `entryPoint`/`shimFiles`), `AddonConfigField`, `AddonManifest` (`manifestVersion: 1`, `minAppVersion`, `readmeUrl`, `changelogUrl`, `launchArgs`, `launchEnv`, `variants`, `configSchema`), `InstalledAddonRecord` (`id`, `version`, `installedAt`, `pinned`, `autoUpdate`, `selectedVariant`), and `GameAddonConfig`.
  - Implement fail-fast `parseAddonManifest(raw: unknown): AddonManifest` rejecting unsupported `manifestVersion`, malformed IDs (`/^[a-z0-9][a-z0-9-]{1,63}$/`), absolute or `..` paths in `entryPoint`/`shimFiles`, invalid `semver` in `version`/`minAppVersion`, missing required strategy fields, and prototype-pollution keys.
- [ ] 3. **Engine Compatibility Evaluator in `@yumeshelf/engine`**:
  - **Files:** **[MODIFY]** [index.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts), **[NEW]** [compatibility.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/src/rules/compatibility.ts)
  - Export `evaluateEngineCompatibility(profileOrTag, rules): 'exact' | 'partial-unverified' | 'incompatible'` and `matchesEngineCompatibility(profileOrTag, rules): boolean`.
  - Enforce strict rules: `'*'` matches all games (including `Unknown`); specific tags (`['X', 'Y']`) return `'incompatible'` for engine `Z` and `Unknown`; matching `tag` with missing game `arch`/`variant` metadata returns `'partial-unverified'`.
- [ ] 4. **Unit Test Suite for Contracts & Compatibility**:
  - **Files:** **[NEW]** [manifest-parser.test.ts](file:///d:/Projects/YumeShelf/packages/yume-addons/tests/manifest-parser.test.ts), **[NEW]** [compatibility.test.ts](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/compatibility.test.ts)
  - Verify `manifestVersion` rejection, `variants[]` parsing, path traversal guards, wildcard `'*'`, `X+Y` vs `Z` exclusion, `Unknown` handling, and `'partial-unverified'` detection.

## Acceptance Criteria
- [ ] `packages/yume-addons` builds cleanly with zero Electron dependencies and exports `parseAddonManifest` and all contract types.
- [ ] `parseAddonManifest` rejects unsupported `manifestVersion`, invalid SemVer, traversal paths, and missing strategy fields.
- [ ] `evaluateEngineCompatibility` strictly excludes unmatched engines (`Z`, `Unknown` unless `'*'`) and distinguishes `'exact'` vs `'partial-unverified'`.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm --filter @yumeshelf/addons test && pnpm run test:engine`.

## Verification Command
```bash
pnpm run typecheck && pnpm --filter @yumeshelf/addons test && pnpm run test:engine
```
