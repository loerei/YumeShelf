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
    - In Step 1 (wire-meta check), return `'unreal-gvas'` when `Boolean(jsonData?.[GVAS_WIRE_META])` (matching `FLASH_SOL_WIRE_META`, `ES3_WIRE_META`, `UNITY_AES_JSON_WIRE_META`, `RGSS_WIRE_META`).
    - Immediately after Step 1 (before Step 2's extension dispatch), add a single pre-extension `"GVAS"` magic check so `.sav`, `.bin`, `.dat`, and omitted-filename (`undefined`) GVAS buffers all route deterministically to `'unreal-gvas'` without being intercepted by Step 2 extension rules (such as `.sav -> 'wolf-sav'` or `.bin -> 'unity-binary-formatter'`):
      ```ts
      if (rawBuffer && UnrealGvasSaveCodec.sniff(rawBuffer)) {
        return 'unreal-gvas';
      }
      ```
    - When `rawBuffer` is absent (extension-only calls such as `isSupportedSaveFile('slot1.sav')`) or non-GVAS `.sav`, continue falling through to Step 2 (`'.sav' -> 'wolf-sav'`, `'.bin' -> 'unity-binary-formatter'`) so `.sav` file discovery remains uninterrupted.
  - Wire all three strategy identifiers (`'unreal-gvas'`, `'gvas'`, `'unreal-sav'`) in both `decodeSaveFile()` and `encodeSaveFile()` inside `packages/yume-engine/src/save-codecs/index.ts` (matching the existing `switch (norm)` pattern used by `flash-sol`, `unity-es3`, and `rpg-maker-rgss`, since `normalizeStrategy()` does not consult `STRATEGY_CANONICAL_MAP`):
    ```ts
    case 'unreal-gvas':
    case 'gvas':
    case 'unreal-sav':
      return UnrealGvasSaveCodec.decode(rawBuffer, context); // and .encode(jsonData, context)
    ```
  - Use explicit named exports in `packages/yume-engine/src/save-codecs/index.ts` (`export { UnrealGvasSaveCodec, GVAS_WIRE_META, type UnrealGvasWireMeta } from './unreal-gvas.js';`) rather than `export * from './unreal-gvas.js'`, and re-export `UnrealGvasSaveCodec` and `GVAS_WIRE_META` from `@yumeshelf/engine` (`packages/yume-engine/src/index.ts`).
- [ ] 2. **Modular GVAS Schema Extraction & Surgical Delta Application**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/schema/unreal-gvas.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/unreal-gvas.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/schema/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/index.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts)
  - Implement `extractUnrealGvasSchema` and `applyUnrealGvasDelta` in `schema/unreal-gvas.ts` (following the modular pattern of `schema/flash-sol.ts`, `schema/unity-es3.ts`, and `schema/rpg-maker-rgss.ts`), reusing `escapeGenericJsonSegment` and `parseGenericJsonPath` from `schema/generic-json.ts`:
    - Project top-level scalars (`number`, `string`, `boolean`) directly, flatten nested plain objects (`StructProperty` / `MapProperty`) and primitive/nested elements inside arrays (`ArrayProperty`) with cycle/depth/visit/cancellation guards, skip internal/injected root keys `$type` and `_userMappings` (matching `FLASH_SOL_RESERVED_KEYS` in `schema/flash-sol.ts`) as well as opaque `{ __rawBase64 }` blobs and internal header metadata, and avoid `GENERIC_JSON_RESERVED_ROOT_KEYS` collisions on Unreal property names.
    - Apply surgical updates (`SaveUpdatesPayload`) back into top-level keys and escaped nested struct/array/map paths safely with prototype-key guards (`isDangerousKey`), and reject/ignore mutations targeting `$type`, `_userMappings`, or any path traversing into an opaque `{ __rawBase64 }` wrapper object (symmetrical with `extractUnrealGvasSchema`).
  - Wire `case 'unreal-gvas'` in `extractSaveSchema` (`schema/index.ts`) and `applySaveUpdates` (`save-codecs/index.ts`).
- [ ] 3. **Sniffing Collision, Public-Entrypoint, Dual-Format CJS/ESM & Schema Projection Tests**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/tests/unreal-gvas.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/unreal-gvas.test.ts)
  - Import all tested public symbols (`UnrealGvasSaveCodec`, `GVAS_WIRE_META`, `SaveCodecError`, `YumeEngine`, `detectSaveStrategy`, `extractSaveSchema`, `applySaveUpdates`, `CanonicalSaveStrategy`, `ShorthandSaveStrategy`, `SupportedSaveStrategy`) exclusively from `'../dist/index.js'` (matching `packages/yume-engine/tests/flash-sol.test.ts`).
  - Add Dual-Format CJS/ESM Smoke Verification using `createRequire(import.meta.url)('../dist/index.cjs')` asserting `cjs.GVAS_WIRE_META === GVAS_WIRE_META`, `cjs.UnrealGvasSaveCodec.decode(...)` succeeds on a synthetic GVAS buffer, and malformed input throws an error where `err instanceof cjs.SaveCodecError` is `true`.
  - Add compile-time type assertions confirming `'unreal-gvas' satisfies CanonicalSaveStrategy`, `'gvas' satisfies ShorthandSaveStrategy`, `'unreal-sav' satisfies ShorthandSaveStrategy`, and `@ts-expect-error` rejects an invalid strategy literal assigned to `CanonicalSaveStrategy`.
  - Assert `detectSaveStrategy` across all branches: Step 1 (`jsonData[GVAS_WIRE_META]` returns `'unreal-gvas'`), pre-Step 2 `"GVAS"` magic sniff (`detectSaveStrategy('slot.sav', gvasBuffer) === 'unreal-gvas'`, `detectSaveStrategy('slot.bin', gvasBuffer) === 'unreal-gvas'`, `detectSaveStrategy(undefined, gvasBuffer) === 'unreal-gvas'`), and Step 2 fallback (`detectSaveStrategy('slot.sav', wolfBuffer) === 'wolf-sav'`, `detectSaveStrategy('slot.sav') === 'wolf-sav'`).
  - Assert `decodeSaveFile` and `encodeSaveFile` accept `'unreal-gvas'`, `'gvas'`, and `'unreal-sav'` (matching `GameEngineProfile.saveStrategy === 'unreal-sav'`).
  - Assert `extractSaveSchema('unreal-gvas', ...)` + `applySaveUpdates('unreal-gvas', ...)` round-trip for flat scalars, nested structs, arrays, enums, `_userMappings`/`$type` and opaque `__rawBase64` exclusion on read, write-back rejection leaving `$type`, `_userMappings`, and `{ __rawBase64 }` properties untouched on `applySaveUpdates`, cycle/depth/visit-count/`shouldCancel` guards, prototype-pollution path rejection (`__proto__`, `constructor`, `prototype` without mutating `Object.prototype`), and reserved-root-key collision safety (top-level Unreal properties named `variables` or `switches` extract and round-trip cleanly without colliding with `GENERIC_JSON_RESERVED_ROOT_KEYS`).

## Acceptance Criteria
- [ ] `detectSaveStrategy` returns `'unreal-gvas'` via Step 1 (`jsonData[GVAS_WIRE_META]`) and the pre-Step 2 `"GVAS"` magic check (for `.sav`, `.bin`, and `undefined` filenames), and returns `'wolf-sav'` for Wolf `.sav` buffers and extension-only `.sav` checks.
- [ ] `decodeSaveFile` and `encodeSaveFile` accept `'unreal-gvas'`, `'gvas'`, and `'unreal-sav'` and dispatch to `UnrealGvasSaveCodec`.
- [ ] `extractSaveSchema` emits editable scalar/boolean/string fields for GVAS objects, structs, arrays, and reserved-root-key property names (`variables`, `switches`) while enforcing cycle/depth/visit/`shouldCancel` guards and excluding `$type`, `_userMappings`, opaque `__rawBase64`, and header metadata.
- [ ] `applySaveUpdates` writes surgical edits back cleanly, leaves `$type`, `_userMappings`, and opaque `{ __rawBase64 }` wrappers untouched, rejects `__proto__`/`constructor`/`prototype` paths without mutating `Object.prototype`, and `encodeSaveFile('unreal-gvas', ...)` preserves untouched properties and header bytes.
- [ ] Public entrypoint (`../dist/index.js`), dual-format CJS smoke (`../dist/index.cjs`, `GVAS_WIRE_META` symbol identity, `SaveCodecError` identity), and compile-time `CanonicalSaveStrategy`/`ShorthandSaveStrategy` type assertions pass.
- [ ] Execute automated verification command: `npm run build:engine; if ($?) { node --experimental-strip-types --test packages/yume-engine/tests/unreal-gvas.test.ts }; if ($?) { pnpm --filter @yumeshelf/engine typecheck }; if ($?) { npm run typecheck }`.

## Verification Command
```powershell
npm run build:engine; if ($?) { node --experimental-strip-types --test packages/yume-engine/tests/unreal-gvas.test.ts }; if ($?) { pnpm --filter @yumeshelf/engine typecheck }; if ($?) { npm run typecheck }
```
