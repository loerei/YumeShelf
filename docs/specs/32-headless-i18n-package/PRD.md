# PRD: Headless Application Internationalization & Language Pack Package (`@yumeshelf/i18n`)

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`
- **Upstream Prerequisite:** `docs/specs/29-legacy-js-dead-code-and-host-hygiene`

## Problem Statement
Application UI localization and language-pack lifecycle management currently reside inside [src/main/language-packs/service.ts](file:///d:/Projects/YumeShelf/src/main/language-packs/service.ts) (464 lines, zero `electron` imports), with duplicated locale-code matching and fallback string merging across [src/renderer/i18n/locale-strings.ts](file:///d:/Projects/YumeShelf/src/renderer/i18n/locale-strings.ts) and `src/installer-shell/`. Auditing `src/main/language-packs/service.ts` against `AGENTS.md` and Architect standards revealed five structural and runtime defects:
1. **Package Boundary Violation (`AGENTS.md`):** 100% Electron-free locale pack parsing, manifest validation, SHA-256 verification, version compatibility checks, and update planning reside in `src/main/` rather than a dedicated headless workspace package (`packages/yume-i18n/`).
2. **Missing Ingress Validation / Path-Traversal Filename Sink on `code`:** `normalizeLanguageCode` (`L82-L84`) performs `String(code || '').trim().toLowerCase()` with zero character-set or path-containment validation, then interpolates `${normalizedCode}.json` directly into `path.join(paths.userLocalesDir, ...)` and `fs.writeFile` (`L325, L361`).
3. **Redundant Double-Spread Overlay Precedence Defect:** In `buildLanguageState` (`L235-L238`), `mergedStrings` is computed as `{ ...localOverlay.strings, ...pack.strings, ...localOverlay.strings }`. Spreading `localOverlay.strings` both first and last makes the first spread dead code and causes local repository `language-packs/packs` strings to silently clobber newer downloaded packs in `userLocalesDir`.
4. **Hardcoded Leaf Timeout Choking Startup Network Budget:** `fetchLanguageManifest()` (`L15, L265`) accepts no caller options and hardcodes `LANGUAGE_PACK_TIMEOUT_MS = 8000`, overriding `startupNetworkTimeoutMs: 3500` passed into [src/main/startup.ts](file:///d:/Projects/YumeShelf/src/main/startup.ts).
5. **Non-Atomic Writes, Sync `existsSync`, Direct `node:fs` Coupling & Blanket `any`:** Installed locale packs and manifest cache files are written via raw `fs.writeFile` (risking truncated JSON on mid-boot exit), `installLanguagePackFromManifestEntry` calls synchronous `fsSync.existsSync`, direct `node:fs` imports prevent in-memory VFS testing across OS platforms, and 21 `any` annotations obscure `LanguagePack` and `LocaleStrings` contracts.

## Solution
Extract all Electron-free UI localization, locale-code ingress parsing, fallback string merging, manifest verification, and language-pack lifecycle orchestration into a new headless workspace package `@yumeshelf/i18n` (`packages/yume-i18n/`), reducing `src/main/language-packs/service.ts` to a thin Electron host adapter:
1. Scaffold `@yumeshelf/i18n` (`packages/yume-i18n/`) with `"sideEffects": false`, zero `electron` or `src/` imports, dual ESM/CJS builds, explicit named exports, a pure browser-safe root entrypoint (locale code parsing, alias matching, string-tree merging, typed `I18nError`), and a `./node` subpath for `NodeI18nFileSystem`.
2. Enforce a strict `parseLanguageCode(raw)` ingress membrane (`/^[a-z0-9]{2,8}(?:-[a-z0-9]{1,12})*$/`, rejecting prototype-pollution keys and path separators) plus directory containment checks before any VFS read/write.
3. Implement `LanguagePackManager` over injectable `II18nFileSystem`, `fetchImpl` (or byte-fetcher port), `I18nLogger` (`NOOP_LOGGER` default), and per-call `{ timeoutMs, signal }` options (propagated from `startup.ts` `startupNetworkTimeoutMs`), using atomic file writes (`writeFileAtomic`), mandatory SHA-256 verification (`I18nError('CHECKSUM_MISMATCH')`), and deterministic single-direction overlay precedence (`built-in en fallback -> target pack -> dev repo overlay ONLY when isDev === true`).
4. Share `@yumeshelf/i18n`'s pure locale-code matcher and fallback string merger across `src/main/language-packs/service.ts`, `src/installer-shell/`, and `src/renderer/i18n/locale-strings.ts`.

## User Stories
1. As a YumeShelf maintainer, I want UI language-pack validation, SHA-256 verification, and update resolution isolated in `@yumeshelf/i18n`, so localization rules are testable in-memory across Windows, Linux, and macOS without booting Electron or touching `@yumeshelf/translator` (NMT).
2. As a YumeShelf user with downloaded language-pack updates, I want downloaded translations preserved accurately without dev-overlay double-spread bugs or truncated non-atomic writes during startup.
3. As a YumeShelf user launching offline or on a slow network, I want background manifest fetches to respect the configured `3500ms` startup timeout and `AbortSignal`.

## Implementation Decisions
- **Package & Subpath Structure (`ARCH-LIBRARY-SDK`):**
  - `@yumeshelf/i18n` (root `packages/yume-i18n/src/index.ts`): Zero `node:*` and zero `electron` imports; safe for both Node Main and Vite Renderer. Exports `I18nError`, `I18nErrorCode`, `parseLanguageCode`, `normalizeLanguageCode`, `matchLocaleCandidate`, `mergeLocaleStrings`, `LanguagePackManager`, `II18nFileSystem`, `I18nLogger`, and strict DTO types (`0` `any`, zero `[key: string]: any`).
  - `@yumeshelf/i18n/node` (`packages/yume-i18n/src/node.ts`): Exports `NodeI18nFileSystem` implementing `II18nFileSystem` with atomic temp-file + resilient rename swaps.
- **Typed Error Taxonomy:** `I18nError` carries `readonly code: 'INVALID_LANGUAGE_CODE' | 'PACK_NOT_FOUND' | 'INVALID_MANIFEST' | 'INVALID_PACK_PAYLOAD' | 'CHECKSUM_MISMATCH' | 'MIN_APP_VERSION_UNMET' | 'NETWORK_ERROR'` and `cause` chaining; never calls `process.exit()`.
- **Deterministic Overlay Precedence:**
  1. Base English (`en`) built-in strings establish fallback completeness for missing keys.
  2. Active pack strings (`downloaded` in `userLocalesDir` if newer/installed, else `built-in`) overlay onto base English.
  3. Local repository `localLanguagePacksDir` overlays ONLY when `options.isDev === true && localLanguagePacksDir !== null`, applied once (`{ ...baseEn, ...activePack, ...(isDev ? devOverlay : {}) }`).

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Extract UI language-pack domain logic into new workspace package `@yumeshelf/i18n` (`packages/yume-i18n/`).
  - Reject malformed/path-traversal language codes (e.g., `../foo`, `a/b`, `\0`) deterministically with `I18nError('INVALID_LANGUAGE_CODE')`.
  - Fix the redundant double-spread `{ ...localOverlay.strings, ...pack.strings, ...localOverlay.strings }` bug in `buildLanguageState` and disable local repo overlay probing when `isDev === false`.
  - Propagate `startupNetworkTimeoutMs` (`3500ms`) into `fetchLanguageManifest({ timeoutMs })` during startup checks while keeping `8000ms` as the default for explicit interactive user manifest refreshes.

## Testing Decisions
- **In-Memory Package Suite (`packages/yume-i18n/tests/`):** Test `parseLanguageCode` security rejections (`../`, `\`, null bytes, `__proto__`), SHA-256 mismatch rejection, `minAppVersion` compatibility filtering, `isDev: false` vs `isDev: true` overlay precedence, millisecond `timeoutMs` + `AbortSignal` propagation, atomic write failure isolation over `InMemoryI18nFileSystem`, compile-time `@ts-expect-error` option-bag checks, ESM/CJS export smoke, and zero `node:` imports in `dist/index.js`.
- **Host & Renderer Regression Parity:** Keep `src/renderer/i18n/locale-strings.test.ts`, `src/renderer/components/modals/LanguagePackModal.test.tsx`, and `npm run verify:deps` green.

## Out of Scope
- Save-editor NMT/LLM translation pipelines (`@yumeshelf/translator`, covered by `PRD 31`).
- Replacing module-singleton React state in `src/renderer/i18n/locale-strings.ts` with a root `LocaleProvider` (covered by `PRD 36`).

## Tickets
- `01` — Scaffold `@yumeshelf/i18n` With Locale Ingress Membrane, Matcher, and VFS Seam (`tickets/01-scaffold-yume-i18n-core-and-vfs.md`)
- `02` — Implement `LanguagePackManager` With Atomic Writes, SHA-256 Verification, and Timeout Seams (`tickets/02-implement-language-pack-manager.md`)
- `03` — Cut Over `src/main/language-packs/`, `installer-shell`, and Renderer Matcher to `@yumeshelf/i18n` (`tickets/03-cut-over-host-and-renderer-to-yume-i18n.md`)
