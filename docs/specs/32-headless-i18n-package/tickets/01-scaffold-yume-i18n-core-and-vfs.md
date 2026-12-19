# 01 — Scaffold `@yumeshelf/i18n` With Locale Ingress Membrane, Matcher, and VFS Seam

## Epic
PRD: Headless Application Internationalization & Language Pack Package (`@yumeshelf/i18n`)

## Status
planned

## Blocked by
None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Scaffold `packages/yume-i18n/` Workspace Package & Build Configs**:
  - **Files:** **[NEW]** [packages/yume-i18n/package.json](file:///d:/Projects/YumeShelf/packages/yume-i18n/package.json), **[NEW]** [packages/yume-i18n/tsconfig.json](file:///d:/Projects/YumeShelf/packages/yume-i18n/tsconfig.json), **[NEW]** [packages/yume-i18n/tsconfig.test.json](file:///d:/Projects/YumeShelf/packages/yume-i18n/tsconfig.test.json), **[NEW]** [packages/yume-i18n/tsup.config.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/tsup.config.ts), **[NEW]** [packages/yume-i18n/src/errors.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/errors.ts), **[NEW]** [packages/yume-i18n/src/locale-code.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/locale-code.ts), **[NEW]** [packages/yume-i18n/src/vfs.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/vfs.ts), **[NEW]** [packages/yume-i18n/src/node.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/node.ts), **[NEW]** [packages/yume-i18n/src/index.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/src/index.ts), **[MODIFY]** [package.json](file:///d:/Projects/YumeShelf/package.json), **[MODIFY]** [tsconfig.json](file:///d:/Projects/YumeShelf/tsconfig.json), **[MODIFY]** [tsconfig.main.json](file:///d:/Projects/YumeShelf/tsconfig.main.json), **[MODIFY]** [packages/README.md](file:///d:/Projects/YumeShelf/packages/README.md)
  - Configure `@yumeshelf/i18n` with `"type": "module"`, `"sideEffects": false`, dual ESM/CJS exports for `.` (zero `node:*` imports) and `./node` (`NodeI18nFileSystem` with atomic temp-file + resilient rename writes and `InMemoryI18nFileSystem` for tests).
  - Register `@yumeshelf/i18n` in root `package.json` (`dependencies`, `build:i18n`, `build:main`, `test:i18n`, and `build.files` `"packages/yume-i18n/dist/**/*"`, `"packages/yume-i18n/package.json"`), `tsconfig.json` `paths`, `tsconfig.main.json` `paths` + `references`, and `packages/README.md`.
  - Implement `I18nError` (`readonly code: I18nErrorCode`), `parseLanguageCode(raw: unknown): LanguageCode` (normalizing `_` to `-`, lowercasing, rejecting empty strings, `__proto__`/`constructor`/`prototype`, path separators, and codes not matching `/^[a-z0-9]{2,8}(?:-[a-z0-9]{1,12})*$/` by throwing `I18nError('INVALID_LANGUAGE_CODE')`), `matchLocaleCandidate`, and recursive prototype-safe `mergeLocaleStrings` (`Object.create(null)` guard against dangerous keys, `0` `any`).
- [ ] 2. **Package Entrypoint, Browser-Purity & Security Ingress Tests**:
  - **Files:** **[NEW]** [packages/yume-i18n/tests/locale-code-and-vfs.test.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/tests/locale-code-and-vfs.test.ts), **[NEW]** [packages/yume-i18n/tests/exports-smoke.test.ts](file:///d:/Projects/YumeShelf/packages/yume-i18n/tests/exports-smoke.test.ts)
  - Verify `parseLanguageCode` accepts valid codes (`en`, `ja`, `zh-cn`, `pt-br`), normalizes `zh_TW` -> `zh-tw`, and throws `I18nError('INVALID_LANGUAGE_CODE')` on `../secret`, `en/../../x`, `en\0`, `__proto__`, and empty inputs.
  - Verify `NodeI18nFileSystem` and `InMemoryI18nFileSystem` atomic write parity, ESM/CJS exports on `.` and `./node`, and zero `node:` imports in `dist/index.js`.

## Acceptance Criteria
- [ ] `@yumeshelf/i18n` builds, typechecks, and passes `npm run verify:deps` with `"sideEffects": false`, zero `electron` or `src/` imports, zero `node:*` imports in `dist/index.js`, and explicit named exports.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/i18n test && pnpm --filter @yumeshelf/i18n typecheck && npm run build:main && npm run typecheck`.

## Verification Command
```bash
pnpm --filter @yumeshelf/i18n test && pnpm --filter @yumeshelf/i18n typecheck && npm run build:main && npm run typecheck
```
