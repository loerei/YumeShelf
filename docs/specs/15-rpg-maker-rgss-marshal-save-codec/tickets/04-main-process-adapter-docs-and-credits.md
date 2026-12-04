# 04 — Main-Process `RpgMakerRgssFormat` Adapter, README, Changelog & About Credits

## Epic
PRD: RPG Maker XP / VX / VX Ace (`.rxdata` / `.rvdata` / `.rvdata2`) Save Codec & Archive Auto-Labeling

## Status
planned

## Blocked by
- `02` — RGSS Save Codec (`.rxdata`/`.rvdata`/`.rvdata2`), Graph Envelope & Schema Projection (`@yumeshelf/engine`)
- `03` — RGSSAD/2A/3A Archive Reader & Headless Metadata Extractor (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; keep `src/main/save-editor/` free of binary parsing/archive loops (delegate exclusively to `YumeEngine`), preserve all existing Save Editor controls/layouts/backups and existing `AboutContent` credit cards (`Detect-It-Easy / XPEViewer`, `XUnity.AutoTranslator`, `BepInEx`).

- [x] 1. **Add Thin `RpgMakerRgssFormat` Adapter & Register in `SaveDataEngine`**:
  - **Files:** **[NEW]** [`src/main/save-editor/formats/rpg-maker-rgss.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/rpg-maker-rgss.ts), **[MODIFY]** [`src/main/save-editor/engine.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.ts), **[MODIFY]** [`src/main/save-editor/index.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts)
  - Implement `RpgMakerRgssFormat` (`strategy = 'rpg-maker-rgss'`) delegating `match`, `decode`, and `encode` to `YumeEngine` (wrapping `decode` and `encode` contexts following `FlashSolFormat`, e.g. `{ fileName, options: paths }`, so `maxBufferSizeBytes`, `allowLargeSaves`, `shouldCancel`, and `logger` are properly forwarded under `context.options` to `YumeEngine.decodeSaveFile` / `encodeSaveFile`), and implementing `metadata(jsonData, paths, fileName, options)`:
    - Resolve `fsImpl` **first** before constructing `fsScopeKey` or calling `adaptFileSystem` from `../../library-state/scanner`:
      ```ts
      const rawFs = options?.fsPromises ?? options?.fs;
      const fsImpl =
        rawFs && typeof rawFs === 'object' && 'promises' in rawFs && rawFs.promises
          ? rawFs.promises
          : (rawFs ?? fs.promises);
      const fsScopeKey = fsImpl;
      const fsProvider = adaptFileSystem(fsImpl);
      ```
    - Pass `fsProvider` to `YumeEngine.loadRpgMakerRgssMetadataWithSource({ exeDir: paths?.exeDir, dataDir: paths?.dataDir, saveDir: paths?.saveDir, fileName }, fsProvider, { logger: options?.logger })`.
    - Maintain a mandatory `WeakMap<object, Map<string, RgssMetadataCacheEntry>>` scoped by `fsScopeKey`, where each per-`fs` `Map` enforces a bounded LRU cache (`MAX_RGSS_METADATA_CACHE_ENTRIES = 16`) keyed strictly on `${paths?.exeDir ?? ''}::${paths?.dataDir ?? ''}::${paths?.saveDir ?? ''}::${ext}` (with `const ext = path.extname(fileName ?? '').toLowerCase();` so `.RXDATA` and `.rxdata` share the same cache entry). Only cache entries when `typeof sourcePath === 'string' && sourcePath.length > 0 && typeof mtimeMs === 'number'`; on cache write/refresh, delete an existing key (`if (cache.has(cacheKey)) cache.delete(cacheKey)`) before checking `else if (cache.size >= MAX_RGSS_METADATA_CACHE_ENTRIES)` to evict the oldest entry; on cache hit, wrap `await fsImpl.stat(cached.sourcePath)` in `try/catch`, evict `cacheKey` + fall through if `stat` throws or `stat.mtimeMs !== cached.mtimeMs`, and on a valid hit refresh LRU recency (`cache.delete(cacheKey); cache.set(cacheKey, cached);`).
  - Update `SaveFormatStrategy.metadata` and `SaveDataEngine.loadSave` in `src/main/save-editor/engine.ts` so `fsPromises` and `logger` are forwarded to `format.metadata(...)`:
    ```ts
    export interface SaveFormatStrategy {
      strategy?: string;
      match(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): boolean;
      decode(rawData: Buffer, paths?: any, fileName?: string): Promise<any>;
      encode(jsonData: any, paths?: any, fileName?: string): Promise<Buffer>;
      metadata?(jsonData: any, paths?: any, fileName?: string, options?: LoadSaveOptions): Promise<any>;
    }
    ```
    ```ts
    const metadata =
      typeof format.metadata === 'function'
        ? await format.metadata(decodedData, paths, fileName, { ...decodeContext, fsPromises: fsImpl })
        : await this.config.loadMetadata(paths.dataDir, paths.langDataDir);
    ```
  - Register `rpgMakerRgss` in `SaveDataEngine.formats` in `src/main/save-editor/engine.ts`.
  - Extract and export a pure helper in `src/main/save-editor/index.ts`:
    ```ts
    export async function resolveCandidateDataDir(
      exeDir: string,
      saveDir: string,
      fsImpl: Pick<typeof fs.promises, 'access'>
    ): Promise<string>
    ```
    and invoke it inside `getGamePaths(gameKey)`, including capital-`D` `path.join(exeDir, 'Data')` and `path.join(parentOfSave, 'Data')` in `candidateDataDirs` ahead of generic fallback (with `path.join(parentOfSave, 'data')` preceding `path.join(parentOfSave, 'Data')` and `path.join(exeDir, 'www', 'data')` preceding `path.join(exeDir, 'Data')`) so case-sensitive POSIX systems locate RGSS `Data/` folders reliably without regressing MV/MZ `www/data` on Windows or POSIX.

- [x] 2. **Add Main-Process `SaveDataEngine` Integration Tests**:
  - **Files:** **[MODIFY]** [`src/main/save-editor/engine.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.test.ts)
  - Add integration suite covering `.rxdata` / `.rvdata2` save lifecycle through `SaveDataEngine`: `listSaveFiles`, `loadSave` automatically resolving variable/switch/item labels from synthetic `Game.rgss3a` or `Data/System.rvdata2` via `RpgMakerRgssFormat.metadata` (verifying MV/MZ `config.loadMetadata` JSON loader is bypassed), surgical `writeSave({ isUpdates: true })` preserving `.yumeshelf-backups` and untouched Ruby objects/`T_USERDEF` payloads, and full-object `writeSave({ isUpdates: false })` preserving `RGSS_WIRE_META` across `sanitizeSaveData()`. Verify bounded metadata caching in `src/main/save-editor/engine.test.ts`: (a) cache reuse on repeated `loadSave` calls for the same game, (b) invalidation when `mtimeMs` changes (via `vi.spyOn(vfs.promises, 'stat')` or adding optional `mtimeMs?: number` to `VirtualEntry` in `createVirtualFs`, asserting both updated `SaveMetadataDto` labels and re-read I/O), (c) bounded LRU recency-refresh & eviction (`16` distinct `exeDir` entries `0..15`, re-reading `0`, inserting `16`, and asserting `0` remains a cache hit while `1` is evicted), and (d) calling `rpgMakerRgssFormat.metadata({}, paths, 'Save01.rvdata2', { fs: vfs.customFs })` (where `vfs.customFs` only exposes async `stat`/`open`/`readdir` under `.promises`) to verify both `{ fs }` and `{ fsPromises }` callers succeed and share the same `WeakMap` cache bucket.
  - Add a `createSaveEditorService` integration test in `src/main/save-editor/engine.test.ts` (following the existing `createSaveEditorService` pattern) using `createVirtualFs` (either adding `seedDefaultDirs?: boolean` defaulting to `true` or using a dedicated non-`/game` root such as `path.resolve('/rgss-game/Data/System.rvdata2')` and `path.resolve('/rgss-game/Save/Save01.rvdata2')` so pre-seeded `/game/data` does not exist during scenario (a)) to verify that: (a) `resolveCandidateDataDir(path.resolve('/rgss-game'), path.resolve('/rgss-game/Save'), vfs.customFs.promises)` equals `path.join(path.resolve('/rgss-game'), 'Data')` when only `Data/` exists (and lowercase `data/` does not), and `createSaveEditorService(...).loadSaveData(...)` auto-labels variables/switches/items; and (b) `resolveCandidateDataDir(path.resolve('/mv-game'), path.resolve('/mv-game/www/save'), vfs.customFs.promises)` equals `path.join(path.resolve('/mv-game'), 'www', 'data')` when `www/data/System.json` exists alongside `Data/`, preserving MV/MZ `www/data` resolution without regression.

- [x] 3. **Update `yume-engine` README, Header Attribution & Root Changelog**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/README.md`](file:///d:/Projects/YumeShelf/packages/yume-engine/README.md), **[MODIFY]** [`packages/yume-engine/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts), **[MODIFY]** [`CHANGELOG.md`](file:///d:/Projects/YumeShelf/CHANGELOG.md)
  - Update `.rxdata`, `.rvdata`, and `.rvdata2` status cells in `packages/yume-engine/README.md` to `Read / Write (\`RpgMakerRgssSaveCodec\`: Ruby Marshal 4.8 + RGSSAD/2A/3A metadata)`.
  - Add `**[@hyrious/marshal](https://github.com/hyrious/marshal)** (\`hyrious\`) - Ruby Marshal 4.8 serialization and binary parser reference (MIT License).` and `**[rpgm-archive-decrypter](https://github.com/RPG-Maker-Translation-Tools/rpgm-archive-decrypter)** (\`savannstm\`) - RGSSAD/RGSS2A/RGSS3A archive container format specification reference.` under `## Acknowledgements & Credits` in `packages/yume-engine/README.md`, and update the top attribution docblock in `packages/yume-engine/src/index.ts`.
  - Append concise Epic 15 entries under `## [2.4.1] - working` (above `## [2.4.0] - 2026-12-03 — released`) in `CHANGELOG.md` (`### What Changed` and `### For the Nerds`).

- [x] 4. **Add `@hyrious/marshal` & `rpgm-archive-decrypter` Credits to About & Credits UI + Locales**:
  - **Files:** **[MODIFY]** [`src/renderer/components/modals/AboutContent.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AboutContent.tsx), **[MODIFY]** [`src/locales/builtins/en.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), **[MODIFY]** [`src/locales/builtins/ja.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), **[MODIFY]** [`src/locales/builtins/zh.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), **[MODIFY]** [`language-packs/packs/vi.json`](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json), **[MODIFY]** [`language-packs/templates/en.sample.json`](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json), **[MODIFY]** [`src/renderer/components/modals/AboutModal.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AboutModal.test.tsx)
  - Add 2 `CreditItem` entries to `CREDITS` / `localizedCredits` in `AboutContent.tsx`:
    1. `title: '@hyrious/marshal'`, `author: 'by hyrious (MIT)'`, `url: 'https://github.com/hyrious/marshal'`, description wired via `strings.about_credit_marshal_desc`.
    2. `title: 'rpgm-archive-decrypter'`, `author: 'by savannstm'`, `url: 'https://github.com/RPG-Maker-Translation-Tools/rpgm-archive-decrypter'`, description wired via `strings.about_credit_rpgmad_desc`.
  - Add localized `about_credit_marshal_desc` and `about_credit_rpgmad_desc` strings to `en.json`, `ja.json`, `zh.json`, `language-packs/packs/vi.json`, and `language-packs/templates/en.sample.json` (matching the existing `about_credit_die_desc` / `about_credit_xunity_desc` / `about_credit_bepinex_desc` placement and preserving 100% key parity for `src/renderer/i18n/locale-strings.test.ts`).
  - Add test assertions in `AboutModal.test.tsx` verifying the `@hyrious/marshal` and `rpgm-archive-decrypter` links render with `rel="noopener noreferrer"` and delegate external navigation via `electronAPI.openExternalUrl(...)`, and spying on `useLocaleStrings` with `en.json`, `ja.json`, and `zh.json` `strings` (matching [`src/renderer/components/ShelfTabs.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/ShelfTabs.test.tsx)) to verify `strings.about_credit_marshal_desc` and `strings.about_credit_rpgmad_desc` render their localized text in `en`, `ja`, and `zh` while preserving all 3 existing credit cards (`Detect-It-Easy / XPEViewer`, `XUnity.AutoTranslator`, `BepInEx`); include `vi.restoreAllMocks()` in `afterEach` so spies cannot leak past the final test.

## Acceptance Criteria
- [x] `SaveDataEngine` and `createSaveEditorService` (`getGamePaths()` `Data/` & `www/data` resolution) list, load (with auto-labeled metadata from loose `Data/` or `.rgss*` archives), edit, and write `.rxdata`, `.rvdata`, and `.rvdata2` saves without losing untouched Ruby objects or graph references.
- [x] `packages/yume-engine/README.md`, `packages/yume-engine/src/index.ts`, and `CHANGELOG.md` document RGSS support plus `@hyrious/marshal` and `rpgm-archive-decrypter` attributions.
- [x] `AboutContent.tsx` displays the `@hyrious/marshal` and `rpgm-archive-decrypter` credit cards across `en`, `ja`, and `zh` locales, verified by `AboutModal.test.tsx`, preserving all existing credit cards and behaviors.
- [x] Execute automated verification command: `npm run build:main && npm run test:engine && npm test && npm run typecheck`.

## Verification Command
```bash
npm run build:main && npm run test:engine && npm test && npm run typecheck
```
