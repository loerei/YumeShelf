# 02 — RGSS Save Codec (`.rxdata` / `.rvdata` / `.rvdata2`), Graph Envelope & Schema Projection (`@yumeshelf/engine`)

## Epic
PRD: RPG Maker XP / VX / VX Ace (`.rxdata` / `.rvdata` / `.rvdata2`) Save Codec & Archive Auto-Labeling

## Status
planned

## Blocked by
- `01` — Hardened Ruby Marshal 4.8 Core (`@hyrious/marshal` Port) (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve all existing `rpg-maker-mv`, `rpg-maker-mz`, `wolf-sav`, `renpy-pickle`, `flash-sol`, and JSON codecs/schemas and all existing strategy aliases.

- [ ] 1. **Add `'rpg-maker-rgss'` Strategy Types**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/types.ts)
  - Add `'rpg-maker-rgss'` to `CanonicalSaveStrategy` and aliases (`'rgss'`, `'rpg-maker-xp'`, `'rpg-maker-vx'`, `'rpg-maker-vx-ace'`, `'rxdata'`, `'rvdata'`, `'rvdata2'`, `'marshal'`) to `ShorthandSaveStrategy`.

- [ ] 2. **Implement `RpgMakerRgssSaveCodec` & Hidden Ruby Graph Wire Envelope**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/rpg-maker-rgss.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/rpg-maker-rgss.ts)
  - Export `RGSS_WIRE_META = Symbol.for('yumeshelf.rpgMakerRgssWireMeta')` and `RpgMakerRgssSaveCodec` (`sniff(rawBuffer, fileName?)`, `decode(rawData, context?)`, `encode(jsonData, context?)`).
  - **Sniffing**: `sniff(rawBuffer, fileName?)` requires `rawBuffer.length >= 3 && rawBuffer[0] === 0x04 && rawBuffer[1] === 0x08` AND matching extension (`.rxdata`, `.rvdata`, `.rvdata2` when `fileName` is supplied, OR explicit `'rpg-maker-rgss'` strategy; bare unknown files without `.rxdata`/`.rvdata`/`.rvdata2` must NOT hijack `.bin`/generic detection in `detectSaveStrategy()`).
  - **Multi-Stream Decode & Graph Preservation**:
    - Decode via `loadAllRubyMarshal(rawData, ...)`. Normalize editable root object for `SaveDataEngine` / JSON UI while keeping the full live Ruby `streams: unknown[]` graph inside enumerable `[RGSS_WIRE_META]` metadata (`{ streams, switchTarget, variableTarget, systemTarget, partyTarget, ... }`, backed by `WeakMap` bindings where helpful so `SaveDataEngine.sanitizeSaveData` `{ ...data }` preserves `[RGSS_WIRE_META]` while `Object.keys()`, `JSON.stringify()`, and schema extraction ignore `Symbol` keys).
    - Locate standard RGSS streams by Ruby class symbol (`Symbol.keyFor(obj.class)`): `Game_System` (`@save_count`, `@playtime` / frame count, etc.), `Game_Switches` (`@data` `RPG::Table` or `Array` starting 1-based), `Game_Variables` (`@data`), `Game_Party` (`@gold`, `@steps`, `@items`, `@weapons`, `@armors` Hash maps), plus generic fallback scalar projection when non-standard Ruby Marshal files (`*.rxdata` / custom save layouts) lack `Game_Switches`/`Game_Variables`. Note: handle `Game_Switches` / `Game_Variables` `@data` whether stored as Ruby `Array` `[null, ...]` OR `T_USERDEF` / `RPG::Table` / custom wrapper safely (and expose unwrapped scalar arrays/records cleanly without leaking internal symbols).
    - **Zero-Loss Re-Encoding**: In `encode(jsonData, context?)`, when `[RGSS_WIRE_META]` is present, apply normalized DTO values back into the original live `streams` nodes in-place (preserving exact Ruby class names, numeric vs float wrapping, untouched ivars, `RPG::Table`/`Color`/`Tone` `T_USERDEF` blobs, `Game_Actors`/`Game_Map`/`Game_Player` streams, and `T_LINK` object identity) and serialize via `dumpAllRubyMarshal(streams, ...)`! Reject empty/corrupt inputs and missing graph metadata cleanly with `SaveCodecError`. Log diagnostics through `safeLog` with basename-only filename hygiene (no raw host paths).

- [ ] 3. **Implement Schema Projection & Surgical Delta Applicator**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/schema/rpg-maker-rgss.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/rpg-maker-rgss.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/schema/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/index.ts)
  - Implement `extractRpgMakerRgssSchema(rawData, addField, options?)` projecting `variables`, `switches`, `party` (`gold`, `steps`), `items`, `weapons`, `armors`, `system` (`saveCount`, `playtime`), plus generic top-level fallback fields when no standard RGSS containers are present, using MV/MZ `resolveMetadataLabel` conventions so `options.metadata` (`variables`, `switches`, `items`, `weapons`, `armors`) automatically resolves real labels!
  - Implement `applyRpgMakerRgssDelta(decoded, tabId, key, rawVal, logger?)` handling canonical dense 1-based `variables`/`switches` arrays, `party` (`gold`/`steps`/`items`/`weapons`/`armors` integer keys), `system` (`saveCount`), and fallback scalar properties with `isDangerousKey`, strict bounds (`MAX_SPARSE_ARRAY_INDEX`), and `safeLog` diagnostics on invalid/out-of-bounds keys.
  - Dispatch `'rpg-maker-rgss'` inside `extractSaveSchema` in `packages/yume-engine/src/save-codecs/schema/index.ts`.

- [ ] 4. **Register `'rpg-maker-rgss'` Strategy & Exports**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts), **[MODIFY]** [`packages/yume-engine/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts)
  - Register `'rpg-maker-rgss'` and its aliases in `STRATEGY_CANONICAL_MAP`.
  - Update `detectSaveStrategy()` to prioritize `[RGSS_WIRE_META]` (`jsonData?.[RGSS_WIRE_META]`) -> extensions `.rxdata` / `.rvdata` / `.rvdata2` -> `'rpg-maker-rgss'`.
  - Update `listSupportedSaveExtensions()` to return `['.bin', '.json', '.rmmzsave', '.rpgsave', '.rvdata', '.rvdata2', '.rxdata', '.sav', '.save', '.sgs', '.sol']` (alphabetical).
  - Dispatch `'rpg-maker-rgss'` (and aliases) in `decodeSaveFile`, `encodeSaveFile`, and `applySaveUpdates`.
  - Re-export `RpgMakerRgssSaveCodec` and `RGSS_WIRE_META` from `save-codecs/index.ts` and `packages/yume-engine/src/index.ts`.

- [ ] 5. **Add Unit & Dual-Entrypoint Contract Tests**:
  - **Files:** **[NEW]** [`packages/yume-engine/tests/rpg-maker-rgss.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/rpg-maker-rgss.test.ts), **[MODIFY]** [`packages/yume-engine/tests/headless-save-codecs.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/headless-save-codecs.test.ts)
  - Test synthetic XP (`.rxdata`), VX (`.rvdata`), and VX Ace (`.rvdata2`) multi-stream save round-trips: untouched `decode -> encode` produces byte-for-byte parity; `applySaveUpdates` edits `variables:1`, `switches:2`, `party:gold`, `items:5` while preserving untouched `T_USERDEF` `RPG::Table`/`Tone`, `Game_Actors`, and `T_LINK` nodes; `extractSaveSchema` applies `options.metadata` labels and falls back to `_userMappings`.
  - Test `SaveCodecError` rejection on corrupt/non-Marshal buffers, `RGSS_WIRE_META` ESM vs CJS `dist/index.cjs` identity parity, `applyRpgMakerRgssDelta` dangerous/out-of-bounds key guards (`safeLog` warn emission), strategy alias normalization (`'rxdata'`, `'rvdata'`, `'rvdata2'`, `'rpg-maker-xp'`, `'rpg-maker-vx'`, `'rpg-maker-vx-ace'`), and update `headless-save-codecs.test.ts` assertions for `listSupportedSaveExtensions()` & `isSupportedSaveFile()`.

## Acceptance Criteria
- [ ] `YumeEngine.listSupportedSaveExtensions()` and `isSupportedSaveFile()` recognize `.rxdata`, `.rvdata`, and `.rvdata2` (sorted alphabetically) without breaking existing `.rpgsave`, `.rmmzsave`, `.sav`, `.save`, `.sol`, or `.json` detection.
- [ ] Unmodified multi-stream RGSS payloads round-trip byte-for-byte identically via `decodeSaveFile` + `encodeSaveFile`, and surgical `applySaveUpdates` edits target variables/switches/gold/items while keeping all untouched Ruby streams, classes, and `T_USERDEF` blobs intact.
- [ ] `extractSaveSchema` projects standard RGSS tabs (`variables`, `switches`, `party`, `items`, `weapons`, `armors`, `system`) with MV/MZ-compatible `options.metadata` label resolution.
- [ ] Dual ESM/CJS exports keep `RGSS_WIRE_META === cjs.RGSS_WIRE_META` (`Symbol.for` parity) and pass `@ts-expect-error` type-contract verification.
- [ ] Execute automated verification command: `npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck`.

## Verification Command
```bash
npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck
```
