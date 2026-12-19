# 03 — Cut Over `src/main/language-packs/`, `installer-shell`, and Renderer Matcher to `@yumeshelf/i18n`

## Epic
PRD: Headless Application Internationalization & Language Pack Package (`@yumeshelf/i18n`)

## Status
planned

## Blocked by
- `02` — Implement `LanguagePackManager` With Atomic Writes, SHA-256 Verification, and Timeout Seams

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [ ] 1. **Reduce `src/main/language-packs/service.ts` to Thin Electron Host Adapter & Propagate Startup Timeout**:
  - **Files:** **[MODIFY]** [src/main/language-packs/service.ts](file:///d:/Projects/YumeShelf/src/main/language-packs/service.ts), **[MODIFY]** [src/main/startup.ts](file:///d:/Projects/YumeShelf/src/main/startup.ts), **[MODIFY]** [src/main/ipc/controllers/translation.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/translation.controller.ts)
  - Replace all domain logic in `src/main/language-packs/service.ts` with a ~60-line host adapter instantiating `LanguagePackManager` (`@yumeshelf/i18n`) with `NodeI18nFileSystem` (`@yumeshelf/i18n/node`), `downloadBuffer` + `sha256Hex` (`src/main/core/http-download.ts`), `app.getVersion()`, `paths`, and a `sanitizeUserPaths`-wrapped `I18nLogger` (`0` `any`).
  - Update `src/main/startup.ts` (`triggerBackgroundChecks`) to pass `{ timeoutMs: startupNetworkTimeoutMs }` (`3500ms`) into `fetchLanguageManifest({ timeoutMs: startupNetworkTimeoutMs })` and `applyLanguagePackUpdates(candidates, { timeoutMs: startupNetworkTimeoutMs })` so startup background checks are no longer choked by an `8000ms` leaf constant.
  - Validate `code` via `parseLanguageCode` at the `install-language-pack` IPC boundary in `translation.controller.ts`.
- [ ] 2. **Reuse `@yumeshelf/i18n` Locale Matching in Renderer & Installer Shell**:
  - **Files:** **[MODIFY]** [src/renderer/i18n/locale-strings.ts](file:///d:/Projects/YumeShelf/src/renderer/i18n/locale-strings.ts), **[MODIFY]** [src/installer-shell/main.ts](file:///d:/Projects/YumeShelf/src/installer-shell/main.ts) *(or `src/installer-shell/main.js` if executed before PRD 29 Ticket 05)*
  - Delegate locale code normalization, alias matching, and fallback string merging in `locale-strings.ts` and `installer-shell` to `@yumeshelf/i18n` so locale selection behaves identically across the installer, main process, and renderer.
- [ ] 3. **Host Adapter & Startup Timeout Propagation Tests**:
  - **Files:** **[NEW]** [src/main/language-packs/service.test.ts](file:///d:/Projects/YumeShelf/src/main/language-packs/service.test.ts)
  - Verify `createLanguagePackServices` wires `NodeI18nFileSystem`, sanitizes logged paths, forwards `startupNetworkTimeoutMs` (`3500ms`) during startup checks, and preserves full IPC contract compatibility with `LanguagePackModal`.

## Acceptance Criteria
- [ ] `src/main/language-packs/service.ts` contains zero `any` annotations and zero inline manifest/pack parsing logic, delegating exclusively to `LanguagePackManager` from `@yumeshelf/i18n`.
- [ ] `startup.ts` forwards `startupNetworkTimeoutMs` (`3500ms`) to `fetchLanguageManifest` and `applyLanguagePackUpdates`.
- [ ] Execute automated verification command: `pnpm --filter @yumeshelf/i18n test && npm run build:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/main/language-packs/service.test.ts src/renderer/i18n/locale-strings.test.ts src/renderer/components/modals/LanguagePackModal.test.tsx`.

## Verification Command
```bash
pnpm --filter @yumeshelf/i18n test && npm run build:main && npm run typecheck && npm run build:vite && pnpm exec vitest run src/main/language-packs/service.test.ts src/renderer/i18n/locale-strings.test.ts src/renderer/components/modals/LanguagePackModal.test.tsx
```
