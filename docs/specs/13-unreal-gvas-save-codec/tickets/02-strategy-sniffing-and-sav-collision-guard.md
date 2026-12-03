# 02 — GVAS Strategy Sniffing & Schema Projection (`@yumeshelf/engine`)

## Epic
PRD: Unreal Engine GVAS (`.sav`) Binary Save Codec

## Status
planned

## Blocked by
- `01` — GVAS v2/v3 Binary Parser, Containers & Lossless Serializer (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve all existing Wolf RPG `.sav` detection when `rawBuffer` is absent or lacks `"GVAS"` magic, and preserve existing schema behaviors for all other strategies.

- [ ] 1. **Register `'unreal-gvas'` Strategy & Pre-Wolf `"GVAS"` Buffer Sniffing**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/types.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts), **[MODIFY]** [`packages/yume-engine/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts)
  - Add `'unreal-gvas'` to `CanonicalSaveStrategy`, `'gvas'` / `'unreal-sav'` to `ShorthandSaveStrategy`, and map aliases cleanly in `STRATEGY_CANONICAL_MAP`.
  - Update `detectSaveStrategy(fileName, rawBuffer, jsonData, options)` in `save-codecs/index.ts`:
    - When `rawBuffer` starts with `"GVAS"` (`UnrealGvasSaveCodec.sniff(rawBuffer)`), return `'unreal-gvas'` **before** `.sav -> 'wolf-sav'` extension matching.
    - When `rawBuffer` is absent (extension-only calls such as `isSupportedSaveFile('slot1.sav')`) or non-GVAS `.sav`, continue returning `'wolf-sav'` so `.sav` file discovery remains uninterrupted.
  - Wire `'unreal-gvas'` decode/encode dispatch in `save-codecs/index.ts` and export `UnrealGvasSaveCodec` from `@yumeshelf/engine`.
- [ ] 2. **GVAS Schema Extraction & Surgical Delta Application**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/save-codecs/schema/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/index.ts)
  - Add `case 'unreal-gvas'` in `extractSaveSchema` and `applySaveUpdates`:
    - Project top-level scalars (`number`, `string`, `boolean`) directly, flatten nested plain objects (`StructProperty` / `MapProperty`) and primitive elements inside arrays (`ArrayProperty`) cleanly while skipping opaque `{ __rawBase64 }` blobs and internal header metadata.
    - Apply surgical updates (`SaveUpdatesPayload`) back into top-level keys and nested struct/array/map paths safely with prototype-key guards (`isDangerousKey`).
- [ ] 3. **Sniffing Collision & Schema Projection Tests**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/save-codecs/unreal-gvas.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/unreal-gvas.test.ts)
  - Assert `detectSaveStrategy('slot.sav', gvasBuffer) === 'unreal-gvas'`, `detectSaveStrategy('slot.sav', wolfBuffer) === 'wolf-sav'`, and `detectSaveStrategy('slot.sav') === 'wolf-sav'`.
  - Assert `extractSaveSchema('unreal-gvas', ...)` + `applySaveUpdates('unreal-gvas', ...)` round-trip for flat scalars, nested structs, arrays, enums, and opaque `__rawBase64` exclusion.

## Acceptance Criteria
- [ ] `detectSaveStrategy` returns `'unreal-gvas'` for any buffer starting with `"GVAS"` (even with `.sav` extension) and returns `'wolf-sav'` for Wolf `.sav` buffers and extension-only `.sav` checks.
- [ ] `extractSaveSchema` emits editable scalar/boolean/string fields for GVAS objects, structs, and arrays without exposing opaque `__rawBase64` or header metadata.
- [ ] `applySaveUpdates` writes surgical edits back cleanly so `encodeSaveFile('unreal-gvas', ...)` preserves untouched properties and header bytes.
- [ ] Execute automated verification command: `npx vitest run packages/yume-engine/src/save-codecs/unreal-gvas.test.ts; if ($?) { npm run typecheck }`.

## Verification Command
```bash
npx vitest run packages/yume-engine/src/save-codecs/unreal-gvas.test.ts; if ($?) { npm run typecheck }
```
