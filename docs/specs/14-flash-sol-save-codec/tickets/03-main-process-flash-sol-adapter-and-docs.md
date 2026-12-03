# 03 — Main-Process `FlashSolFormat` Adapter, Integration Tests & Docs

## Epic
PRD: Adobe Flash `.sol` (LSO / AMF0 & AMF3) Save Codec

## Status
planned

## Blocked by
- `02` — Strategy Registration, Schema Flattening & `localhost` Isolation (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; keep `src/main/save-editor/formats/flash-sol.ts` a thin delegation adapter to `YumeEngine` per `AGENTS.md`, and update only the `.sol` coverage row in `packages/yume-engine/README.md`.

- [x] 1. **Add & Register `FlashSolFormat` Adapter (`src/main/save-editor/`)**:
  - **Files:** **[NEW]** [`src/main/save-editor/formats/flash-sol.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/flash-sol.ts), **[MODIFY]** [`src/main/save-editor/engine.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.ts)
  - Implement thin `FlashSolFormat` implementing `SaveFormatStrategy` with `readonly strategy = 'flash-sol'`:
    - `match(fileName, rawData, jsonData, options)` delegates directly to `YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options) === 'flash-sol'` without requiring `rawData` (so `SaveDataEngine.listSaveFiles()` discovers `.sol` files by extension while `loadSave()` still benefits from LSO header sniffing when `rawData` is present).
    - `decode(...)` and `encode(...)` pass `{ fileName, options: paths }` to `YumeEngine.decodeSaveFile('flash-sol', ...)` and `YumeEngine.encodeSaveFile('flash-sol', ...)`.
    - `metadata()` returns `{ variables: [], switches: [], items: {}, weapons: {}, armors: {}, gameTitle: 'Flash (.sol) Save' }` so `SaveDataEngine.loadSave` does not fall back to RPG Maker `config.loadMetadata`.
  - Register `flashSol` in `SaveDataEngine`'s `this.formats` list inside `src/main/save-editor/engine.ts`.
- [x] 2. **`SaveDataEngine` `.sol` Integration Test**:
  - **Files:** **[MODIFY]** [`src/main/save-editor/engine.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.test.ts)
  - Verify `SaveDataEngine` (`listSaveFiles`, `loadSave`, surgical `writeSave` with `isUpdates: true` + `.yumeshelf-backups`, and full-object `writeSave(..., decodedObj, { isUpdates: false })` on an AMF3 `.sol` save containing `Date (0x08)` and `int29 (0x04)` fields asserting re-decoding preserves `Date` instances and `int29` wire tags) lists, decodes, edits, and re-encodes an AMF3 `.sol` file end-to-end.
  - Assert `result.metadata.gameTitle === 'Flash (.sol) Save'` and that `config.loadMetadata` is not called on `.sol` loads. Keep the `listSaveFiles()` vs `loadSave()` / `FlashSolFormat.match()` sniffing distinction explicit in `engine.test.ts`: since `SaveDataEngine.listSaveFiles()` calls `fmt.match(name)` without `rawData`, a valid LSO buffer stored under a non-`.sol` filename (`save.dat`) is intentionally not listed by `listSaveFiles()`, while `loadSave('game', 'save.dat')` and `FlashSolFormat.match('save.dat', validLsoBuffer)` exercise `rawData` sniffing delegation end-to-end.
- [x] 3. **Update `@yumeshelf/engine` Coverage Table & Root Changelog**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/README.md`](file:///d:/Projects/YumeShelf/packages/yume-engine/README.md), **[MODIFY]** [`CHANGELOG.md`](file:///d:/Projects/YumeShelf/CHANGELOG.md)
  - Update `.sol (Adobe Flash, ...)` row in `packages/yume-engine/README.md` to `Read / Write (\`FlashSolSaveCodec\`: Adobe LSO AMF0 & AMF3)`.
  - Add concise entries under `### What Changed` and `### For the Nerds` in `## [2.3.3] - working` (or the active `## [<next-version>] - working` heading above `## [2.3.2] - 2026-11-28 — released`) in `CHANGELOG.md`.

## Acceptance Criteria
- [x] `SaveDataEngine.listSaveFiles()`, `loadSave()` (including non-`.sol` LSO `rawData` sniffing), surgical `writeSave(..., { isUpdates: true })`, and full-object `writeSave(..., { isUpdates: false })` handle `.sol` files end-to-end with `.yumeshelf-backups` creation, preserving `Date` and `int29` wire tags and skipping `config.loadMetadata` (`metadata.gameTitle === 'Flash (.sol) Save'`).
- [x] `packages/yume-engine/README.md` reflects `FlashSolSaveCodec` AMF0 & AMF3 read/write support, and `CHANGELOG.md` targets the active `working` heading above `2.3.2`.
- [x] Execute automated verification command: `npm run test:engine && npx vitest run src/main/save-editor/engine.test.ts && npm run typecheck`.

## Verification Command
```bash
npm run test:engine && npx vitest run src/main/save-editor/engine.test.ts && npm run typecheck
```
