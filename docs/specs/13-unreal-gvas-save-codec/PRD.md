# PRD: Unreal Engine GVAS (`.sav`) Binary Save Codec

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `dfd531f4d5b4c8eace2b418352382479166f95ec`

## Problem Statement
1. **`.sav` Strategy Collision (`wolf-sav` Catch-All)**: `detectSaveStrategy()` in [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts) maps every `.sav` filename unconditionally to `'wolf-sav'`, and [`RpgWolfSavFormat.match()`](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/rpg-wolf-sav.ts) ignores `rawData`. As a result, Unreal Engine `.sav` files inside `%LocalAppData%\<GameName>\Saved\SaveGames` (already resolved by `resolveUnrealSave()`) are misrouted to `WolfSavSaveCodec` and fail schema extraction.
2. **Missing UE4 / UE5 GVAS Parser & Encoder**: `@yumeshelf/engine` lacks a pure TypeScript codec for Unreal Engine's standard `"GVAS"` (`USaveGame`) binary format across both legacy `SaveGameFileVersion <= 2` (UE4 / early UE5) and `SaveGameFileVersion >= 3` with `PackageFileVersionUE5 >= 1012` (`FPropertyTypeName` recursive type trees and `EPropertyTagFlags`, verified empirically against UE 5.4 `.sav` saves).
3. **Need for Lossless Round-Trip on Complex/Unsupported Properties**: Real Unreal `.sav` files mix simple scalars/enums (`IntProperty`, `BoolProperty`, `StrProperty`, `ByteProperty` enum strings) with container and opaque binary fields. Editing scalar fields must preserve the exact GVAS header, `CustomVersions` GUID table, `SaveGameClassName`, property tag metadata, and any opaque properties byte-for-byte.

## Solution
Implement an independent Unreal Engine GVAS codec in `@yumeshelf/engine` and wire `.sav` magic-byte disambiguation through `SaveDataEngine`:
1. **GVAS v2/v3 Binary Parser, Containers & Lossless Serializer (`01`)**: Build `UnrealGvasSaveCodec` (`packages/yume-engine/src/save-codecs/unreal-gvas.ts`) supporting UE4/UE5.0-5.3 legacy `FPropertyTag` headers and UE5.4+ `FPropertyTypeName` + `EPropertyTagFlags`, scalars, enums, `ArrayProperty`, `StructProperty`, `SetProperty`, `MapProperty`, and lossless `__rawBase64` fallback for unrecognized complex properties.
2. **`.sav` `"GVAS"` Magic Disambiguation & Modular Schema Projection (`02`)**: Prioritize `GVAS_WIRE_META` (`Symbol.for('yumeshelf.gvasWireMeta')`) in Step 1 and 4-byte `"GVAS"` magic inspection in `detectSaveStrategy()` ahead of `'wolf-sav'`, register `'unreal-gvas'` in `YumeEngine`, and project flattened/nested GVAS properties via modular `packages/yume-engine/src/save-codecs/schema/unreal-gvas.ts` (reusing `escapeGenericJsonSegment` / `parseGenericJsonPath` from `generic-json.ts` while skipping opaque `{ __rawBase64 }` blobs).
3. **Main-Process Format Adapter, `.sav` Listing Continuity & Docs (`03`)**: Add thin `src/main/save-editor/formats/unreal-gvas.ts` extending `EngineBackedSaveFormat`, forward `rawData`/`jsonData`/`options` in `RpgWolfSavFormat.match()` while keeping extension-only `.sav` listing working in `SaveDataEngine.listSaveFiles()`, verify side-by-side UE5 GVAS vs. Wolf `.sav` saves, and update `packages/yume-engine/README.md` and `CHANGELOG.md`.

## User Stories
1. As a player with Unreal Engine 4 or 5 games using uncompressed GVAS `.sav` files, I want YumeShelf to decode saved variables, booleans, enums, strings, and containers automatically instead of routing them to `WolfSavSaveCodec`.
2. As a player editing a scalar value (e.g., `EndingCode` or `PlatformAssigned`) in an Unreal `.sav`, I want untouched header metadata, custom versions, and binary structs preserved byte-for-byte on save so the game loads cleanly without corruption.

## Implementation Decisions
- **Headless Boundary**: GVAS header parsing, `FPropertyTypeName` recursion, `FPropertyTag` decoding/encoding, schema projection (`schema/unreal-gvas.ts`), and `"GVAS"` magic sniffing MUST reside strictly inside `packages/yume-engine/`. `src/main/save-editor/formats/unreal-gvas.ts` extends `EngineBackedSaveFormat` as a thin adapter.
- **Listing vs. Dispatch Continuity**: When `rawData` is omitted (extension-only filtering in `SaveDataEngine.listSaveFiles()` and `isSupportedSaveFile()`), `.sav` continues to match cleanly so both Wolf RPG and Unreal `.sav` files are listed; when `rawData` or `jsonData[GVAS_WIRE_META]` is provided (`loadSave` / `writeSave`), `"GVAS"` magic or wire metadata routes deterministically to `'unreal-gvas'`.
- **Metadata Preservation via `GVAS_WIRE_META` Symbol**: Store GVAS header, `CustomVersions`, `SaveGameClassName`, property ordering, `FPropertyTypeName` trees, and tag flags under a non-enumerable `GVAS_WIRE_META = Symbol.for('yumeshelf.gvasWireMeta')` property (matching `FLASH_SOL_WIRE_META`, `ES3_WIRE_META`, `RGSS_WIRE_META`, and `UNITY_AES_JSON_WIRE_META`) so `encode()` reproduces exact binaries without leaking header internals into normalized DTOs or JSON exports.
- **Modular Schema Reuse without Collisions**: Place GVAS schema extraction and delta patching in `packages/yume-engine/src/save-codecs/schema/unreal-gvas.ts`, reusing `escapeGenericJsonSegment` and `parseGenericJsonPath` from `generic-json.ts` while explicitly skipping `{ __rawBase64 }` opaque wrappers and avoiding `GENERIC_JSON_RESERVED_ROOT_KEYS` collisions on Unreal property names (e.g. `variables`, `switches`).

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** Existing `WolfSavSaveCodec`, `resolveUnrealSave()`, `.yumeshelf-backups` isolation, and all non-`.sav` codecs default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Adding `'unreal-gvas'` strategy and `'gvas'` / `'unreal-sav'` aliases in `packages/yume-engine/src/types.ts` and `packages/yume-engine/src/save-codecs/index.ts`.
  - Routing `.sav` files with `"GVAS"` (`0x47 0x56 0x41 0x53`) magic prefix to `'unreal-gvas'` ahead of `'wolf-sav'`, and updating `RpgWolfSavFormat.match()` to forward `rawData`, `jsonData`, and `options` to `YumeEngine.detectSaveStrategy()`.
  - Updating the Unreal Engine `.sav` status cell in `packages/yume-engine/README.md`.

## Testing Decisions
- Pure Node (`node:test` + `node:assert/strict`) round-trip tests in `packages/yume-engine/tests/unreal-gvas.test.ts` validating byte-for-byte identity and value mutation across:
  - UE5.4+ `SaveGameFileVersion = 3` (`packageVersionUE5 >= 1012`) with `FPropertyTypeName` enum-backed `ByteProperty` (`GlobalPreset::NewEnumerator7`), `BoolProperty` (`TAG_FLAG_BOOL_TRUE = 0x10`), `IntProperty`, `StrProperty`, UTF-16LE `FString` (`len < 0`), empty (`0`-property) save objects, `ArrayProperty`, `StructProperty`, `MapProperty`, and opaque `__rawBase64` properties.
  - Legacy `SaveGameFileVersion <= 2` (UE4 / early UE5) headers and `FPropertyTag` layouts.
- Regression tests proving non-GVAS Wolf RPG `.sav` files continue to route cleanly to `WolfSavSaveCodec` in both `detectSaveStrategy()` and `SaveDataEngine`.

## Out of Scope
- Compressed (`Zlib`/`Oodle`) or custom game-encrypted wrappers around GVAS payloads.
- Blueprint property definitions absent from `.sav` headers (e.g., proprietary custom binary `Serialize()` overrides inside `USaveGame` subclasses not written via tagged properties — preserved losslessly via `__rawBase64` / `trailingBytes` without destructive rewriting).

## Tickets
> **Critical Path:** `01 -> 02 -> 03`

- `01` — [GVAS v2/v3 Binary Parser, Containers & Lossless Serializer (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/13-unreal-gvas-save-codec/tickets/01-gvas-binary-parser-v2-v3-and-containers.md)
- `02` — [GVAS Strategy Sniffing & Schema Projection (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/13-unreal-gvas-save-codec/tickets/02-strategy-sniffing-and-sav-collision-guard.md)
- `03` — [Main-Process Unreal GVAS Adapter, `.sav` Continuity & Docs](file:///d:/Projects/YumeShelf/docs/specs/13-unreal-gvas-save-codec/tickets/03-main-process-adapter-and-docs.md)
