# 02 — Implement `LanguagePackManager` With Atomic Writes, SHA-256 Verification, and Timeout Seams

## Epic
PRD: Headless Application Internationalization & Language Pack Package (`@yumeshelf/i18n`)

## Status
planned

## Blocked by
- `01` — Scaffold `@yumeshelf/i18n` With Locale Ingress Membrane, Matcher, and VFS Seam

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Headless `LanguagePackManager` in `@yumeshelf/i18n`**:
  - **Files:** **[NEW]** [packages/yume-i18n/src/types.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/types.ts), **[NEW]** [packages/yume-i18n/src/language-pack-manager.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/language-pack-manager.ts), **[MODIFY]** [packages/yume-i18n/src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/index.ts)
  - Implement `LanguagePackManager` encapsulating built-in locale loading, user-installed locale loading, manifest parsing/caching, SHA-256 digest verification (`WebCrypto` / injected `sha256Hex` helper so root remains Node-free, or pure SHA-256 / injected transport seam), `minAppVersion` semver compatibility gating, `getLanguagePackUpdateCandidates`, `installLanguagePack`, and `applyLanguagePackUpdates` (`0` `any`, zero loose `[key: string]: any` option bags, `I18nLogger` with `NOOP_LOGGER` default).
  - Fix the double-spread overlay bug: compute strings in single deterministic order `mergeLocaleStrings(englishBaseStrings, pack.strings, isDev && localOverlay ? localOverlay.strings : undefined)` and never probe `localLanguagePacksDir` when `isDev === false`.
  - Propagate per-call `{ timeoutMs?: number; signal?: AbortSignal }` into `fetchLanguageManifest(options?)` and `installLanguagePack(code, options?)` (defaulting `defaultTimeoutMs = 8000` on constructor options, never overriding caller `options.timeoutMs`), and write both `manifest.json` cache and `${code}.json` pack files atomically via `fs.writeFileAtomic` after verifying `parseLanguageCode(code)` and target directory containment.
  ```ts
  export interface LanguagePackManagerOptions {
    readonly appVersion: string;
    readonly isDev?: boolean;
    readonly builtInLocalesDir: string;
    readonly userLocalesDir: string;
    readonly manifestCacheFile: string;
    readonly localManifestFile?: string | null;
    readonly localLanguagePacksDir?: string | null;
    readonly repoUrl?: string;
    readonly manifestUrl?: string;
    readonly defaultTimeoutMs?: number;
    readonly fs: II18nFileSystem;
    readonly downloadBytes: (url: string, options: { timeoutMs: number; signal?: AbortSignal }) => Promise<Uint8Array>;
    readonly sha256Hex: (bytes: Uint8Array) => Promise<string> | string;
    readonly logger?: I18nLogger;
  }
  ```
- [ ] 2. **In-Memory `LanguagePackManager` Unit & Security Tests**:
  - **Files:** **[NEW]** [packages/yume-i18n/tests/language-pack-manager.test.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/tests/language-pack-manager.test.ts), **[MODIFY]** [packages/yume-i18n/tests/exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/tests/exports-smoke.test.ts)
  - Test `buildLanguageState` overlay precedence (`isDev: false` ignores local repo packs so downloaded `userLocalesDir` updates win; `isDev: true` applies dev overlay once cleanly), path-traversal `code` rejection on `installLanguagePack('../evil')`, SHA-256 mismatch throwing `I18nError('CHECKSUM_MISMATCH')` without mutating `userLocalesDir`, offline manifest cache fallback, caller `timeoutMs: 50` + `AbortSignal` propagation, and compile-time `@ts-expect-error` option-bag excess-property checks.

## Acceptance Criteria
- [ ] `LanguagePackManager` executes 100% in-memory over `II18nFileSystem` with zero `node:*`, `electron`, `src/`, or `console.*` references, atomic JSON writes, strict `code` ingress validation, single-pass overlay precedence, and caller `timeoutMs` propagation.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/i18n test && pnpm --filter @yumeshelf/i18n typecheck`.

## Verification Command
```bash
pnpm --filter @yumeshelf/i18n test && pnpm --filter @yumeshelf/i18n typecheck
```
