# 03 — Main-Process Unreal GVAS Adapter, `.sav` Continuity & Docs

## Epic
PRD: Unreal Engine GVAS (`.sav`) Binary Save Codec

## Status
planned

## Blocked by
- `02` — GVAS Strategy Sniffing & Schema Projection (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; keep `src/main/save-editor/formats/` thin adapters delegating to `YumeEngine`, preserve `.yumeshelf-backups` and Wolf RPG metadata loading, and touch only the Unreal `.sav` status cell in `packages/yume-engine/README.md`.

- [ ] 1. **Add `UnrealGvasFormat` Adapter & Fix `RpgWolfSavFormat.match()` Argument Forwarding**:
  - **Files:** **[NEW]** [`src/main/save-editor/formats/unreal-gvas.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/unreal-gvas.ts), **[MODIFY]** [`src/main/save-editor/formats/rpg-wolf-sav.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/rpg-wolf-sav.ts), **[MODIFY]** [`src/main/save-editor/engine.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.ts)
  - Create thin `UnrealGvasFormat` extending `EngineBackedSaveFormat` (from [`src/main/save-editor/formats/engine-backed-format.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/engine-backed-format.ts), matching `FlashSolFormat` and `UnityAesJsonFormat`) with `readonly strategy = 'unreal-gvas' as const` and a minimal `metadata()` implementation returning `gameTitle: 'Unreal Engine (.sav) Save'`.
  - Update `RpgWolfSavFormat.match(fileName, rawData, jsonData, options)` in `rpg-wolf-sav.ts` to forward all 4 parameters to `YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options) === 'wolf-sav'` so `"GVAS"` `.sav` buffers are never hijacked by `wolf-sav` during `findFormat()`, while extension-only `.sav` listing (`listSaveFiles`) stays green.
  - Register `unrealGvas` ahead of `rpgWolfSav` in `SaveDataEngine`'s `this.formats` array inside `src/main/save-editor/engine.ts`.
- [ ] 2. **Main-Process `SaveDataEngine` Round-Trip & Coexistence Integration Tests**:
  - **Files:** **[MODIFY]** [`src/main/save-editor/engine.test.ts`](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.test.ts)
  - Verify `SaveDataEngine` (`listSaveFiles`, `loadSave`, and `writeSave` with `isUpdates: true`) decodes and surgically updates a UE5 GVAS `.sav` file (preserving header + `.yumeshelf-backups` backup) while a real Wolf RPG `.sav` file in a separate fixture still routes to `WolfSavSaveCodec`.
- [ ] 3. **Update `@yumeshelf/engine` Coverage Table & Root Changelog**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/README.md`](file:///d:/Projects/YumeShelf/packages/yume-engine/README.md), **[MODIFY]** [`CHANGELOG.md`](file:///d:/Projects/YumeShelf/CHANGELOG.md)
  - Update the `.sav (Unreal Engine, %LocalAppData%\<GameName>\Saved\SaveGames)` row in `packages/yume-engine/README.md` from `Unsupported (...)` to `Read / Write (\`UnrealGvasSaveCodec\`: GVAS v2/v3 FProperty; sniffs \`GVAS\` header ahead of \`.sav\` Wolf RPG)`.
  - Record Unreal Engine GVAS `.sav` support concisely under `## [2.11.0] - working` in `CHANGELOG.md` (creating `## [2.11.0] - working` above `## [2.10.0]` if not yet present).

## Acceptance Criteria
- [ ] `SaveDataEngine.listSaveFiles()` lists both Unreal GVAS `.sav` and Wolf RPG `.sav` files, and `loadSave()` / `writeSave()` dispatch `"GVAS"` buffers to `UnrealGvasFormat` and Wolf buffers to `RpgWolfSavFormat` cleanly.
- [ ] `packages/yume-engine/README.md` reflects actual `UnrealGvasSaveCodec` support accurately.
- [ ] Execute automated verification command: `npm run build:engine; if ($?) { node --experimental-strip-types --test packages/yume-engine/tests/unreal-gvas.test.ts }; if ($?) { pnpm exec vitest run src/main/save-editor/engine.test.ts }; if ($?) { pnpm --filter @yumeshelf/engine typecheck }; if ($?) { npm run typecheck }; if ($?) { npm run compile:main }`.

## Verification Command
```powershell
npm run build:engine; if ($?) { node --experimental-strip-types --test packages/yume-engine/tests/unreal-gvas.test.ts }; if ($?) { pnpm exec vitest run src/main/save-editor/engine.test.ts }; if ($?) { pnpm --filter @yumeshelf/engine typecheck }; if ($?) { npm run typecheck }; if ($?) { npm run compile:main }
```
