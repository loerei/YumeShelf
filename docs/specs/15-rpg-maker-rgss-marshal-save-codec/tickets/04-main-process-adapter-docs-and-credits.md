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

- [ ] 1. **Add Thin `RpgMakerRgssFormat` Adapter & Register in `SaveDataEngine`**:
  - **Files:** **[NEW]** [`src/main/save-editor/formats/rpg-maker-rgss.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/rpg-maker-rgss.ts), **[MODIFY]** [`src/main/save-editor/engine.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.ts), **[MODIFY]** [`src/main/save-editor/index.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts)
  - Implement `RpgMakerRgssFormat` (`strategy = 'rpg-maker-rgss'`) delegating `match`, `decode`, and `encode` to `YumeEngine`, and implementing `metadata(jsonData, paths, fileName)` by calling `YumeEngine.loadRpgMakerRgssMetadata({ exeDir: paths?.exeDir, dataDir: paths?.dataDir, saveDir: paths?.saveDir, fileName }, fsProvider)` (wrapping `options.fs`/`fs.promises` cleanly into `FileSystemProvider` / `NodeFileSystemProvider`, with optional `(exeDir, archive/System mtime)` cache mirroring `rpg-wolf-sav.ts`).
  - Register `rpgMakerRgss` in `SaveDataEngine.formats` in `src/main/save-editor/engine.ts`.
  - In `getGamePaths()` inside `src/main/save-editor/index.ts`, include capital-`D` `path.join(exeDir, 'Data')` and `path.join(parentOfSave, 'Data')` in `candidateDataDirs` ahead of generic fallback so case-sensitive POSIX systems locate RGSS `Data/` folders reliably without regressing MV/MZ `www/data`.

- [ ] 2. **Add Main-Process `SaveDataEngine` Integration Tests**:
  - **Files:** **[MODIFY]** [`src/main/save-editor/engine.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.test.ts)
  - Add integration suite covering `.rxdata` / `.rvdata2` save lifecycle through `SaveDataEngine`: `listSaveFiles`, `loadSave` automatically resolving variable/switch/item labels from synthetic `Game.rgss3a` or `Data/System.rvdata2` via `RpgMakerRgssFormat.metadata` (verifying MV/MZ `config.loadMetadata` JSON loader is bypassed), surgical `writeSave({ isUpdates: true })` preserving `.yumeshelf-backups` and untouched Ruby objects/`T_USERDEF` payloads, and full-object `writeSave({ isUpdates: false })` preserving `RGSS_WIRE_META` across `sanitizeSaveData()`.

- [ ] 3. **Update `yume-engine` README, Header Attribution & Root Changelog**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/README.md`](file:///d:/Projects/YumeShelf/packages/yume-engine/README.md), **[MODIFY]** [`packages/yume-engine/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts), **[MODIFY]** [`CHANGELOG.md`](file:///d:/Projects/YumeShelf/CHANGELOG.md)
  - Update `.rxdata`, `.rvdata`, and `.rvdata2` status cells in `packages/yume-engine/README.md` to `Read / Write (\`RpgMakerRgssSaveCodec\`: Ruby Marshal 4.8 + RGSSAD/2A/3A metadata)`.
  - Add `**[@hyrious/marshal](https://github.com/hyrious/marshal)** (\`hyrious\`) - Ruby Marshal 4.8 serialization and binary parser reference (MIT License).` and `**[rpgm-archive-decrypter](https://github.com/RPG-Maker-Translation-Tools/rpgm-archive-decrypter)** (\`savannstm\`) - RGSSAD/RGSS2A/RGSS3A archive container format specification reference.` under `## Acknowledgements & Credits` in `packages/yume-engine/README.md`, and update the top attribution docblock in `packages/yume-engine/src/index.ts`.
  - Append concise Epic 15 entries under `## [2.3.3] - working` in `CHANGELOG.md` (`### What Changed` and `### For the Nerds`).

- [ ] 4. **Add `@hyrious/marshal` & `rpgm-archive-decrypter` Credits to About & Credits UI + Locales**:
  - **Files:** **[MODIFY]** [`src/renderer/components/modals/AboutContent.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AboutContent.tsx), **[MODIFY]** [`src/locales/builtins/en.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), **[MODIFY]** [`src/locales/builtins/ja.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), **[MODIFY]** [`src/locales/builtins/zh.json`](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), **[MODIFY]** [`src/renderer/components/modals/AboutModal.test.tsx`](file:///d:/Projects/YumeShelf/src/renderer/components/modals/AboutModal.test.tsx)
  - Add 2 `CreditItem` entries to `CREDITS` / `localizedCredits` in `AboutContent.tsx`:
    1. `title: '@hyrious/marshal'`, `author: 'by hyrious (MIT)'`, `url: 'https://github.com/hyrious/marshal'`, description wired via `strings.about_credit_marshal_desc`.
    2. `title: 'rpgm-archive-decrypter'`, `author: 'by savannstm'`, `url: 'https://github.com/RPG-Maker-Translation-Tools/rpgm-archive-decrypter'`, description wired via `strings.about_credit_rpgmad_desc`.
  - Add localized `about_credit_marshal_desc` and `about_credit_rpgmad_desc` strings to `en.json`, `ja.json`, and `zh.json` (matching the existing `about_credit_die_desc` / `about_credit_xunity_desc` / `about_credit_bepinex_desc` placement).
  - Add test assertions in `AboutModal.test.tsx` verifying the `@hyrious/marshal` and `rpgm-archive-decrypter` links render with `rel="noopener noreferrer"` and delegate external navigation via `electronAPI.openExternalUrl(...)`.

## Acceptance Criteria
- [ ] `SaveDataEngine` lists, loads (with auto-labeled metadata from loose `Data/` or `.rgss*` archives), edits, and writes `.rxdata`, `.rvdata`, and `.rvdata2` saves without losing untouched Ruby objects or graph references.
- [ ] `packages/yume-engine/README.md`, `packages/yume-engine/src/index.ts`, and `CHANGELOG.md` document RGSS support plus `@hyrious/marshal` and `rpgm-archive-decrypter` attributions.
- [ ] `AboutContent.tsx` displays the `@hyrious/marshal` and `rpgm-archive-decrypter` credit cards across `en`, `ja`, and `zh` locales, verified by `AboutModal.test.tsx`, preserving all existing credit cards and behaviors.
- [ ] Execute automated verification command: `npm run build:main && npm run test:engine && npm test && npm run typecheck`.

## Verification Command
```bash
npm run build:main && npm run test:engine && npm test && npm run typecheck
```
