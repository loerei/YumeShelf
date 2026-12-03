# 01 — GVAS v2/v3 Binary Parser, Containers & Lossless Serializer (`@yumeshelf/engine`)

## Epic
PRD: Unreal Engine GVAS (`.sav`) Binary Save Codec

## Status
planned

## Blocked by
- `None — can start immediately`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; keep all binary parsing headless inside `packages/yume-engine/` and avoid touching unrelated codecs or renderer code.

- [ ] 1. **Implement `UnrealGvasSaveCodec` Header, Tagged Properties & Lossless Metadata (`packages/yume-engine/src/save-codecs/unreal-gvas.ts`)**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/unreal-gvas.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/unreal-gvas.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/errors.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/errors.ts)
  - Implement bounded binary reader/writer (`FString` supporting ASCII UTF-8 when `len > 0` and UTF-16LE when `len < 0`, `uint8..uint64`/`int8..int64`, `float32`/`float64`). Validate buffer bounds cleanly and throw typed `SaveCodecError(..., 'PARSE_FAILED')` on truncated or invalid `"GVAS"` headers.
  - Parse GVAS headers across both **legacy (`SaveGameFileVersion <= 2` or `PackageVersionUE5 < 1012`)** and **UE5.4+ (`SaveGameFileVersion >= 3 && PackageVersionUE5 >= 1012`)** (`UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME`, capturing `rootSerializationControl`, recursive `FPropertyTypeName` trees, and `EPropertyTagFlags` bits `0x01`, `0x02`, `0x04`, `0x08`, `0x10`).
  - Support scalars (`BoolProperty`, `IntProperty`, `UInt32Property`, `Int16Property`, `UInt16Property`, `Int8Property`, `ByteProperty` numeric & enum string, `EnumProperty`, `Int64Property`, `UInt64Property`, `FloatProperty`, `DoubleProperty`, `StrProperty`, `NameProperty`, `TextProperty` history/invariant string extraction, `ObjectProperty`, `SoftObjectProperty`).
  - Support standard containers (`ArrayProperty`, `SetProperty`, `MapProperty`, `StructProperty` tagged structs and common binary math types `Vector`/`Rotator`/`Guid`/`DateTime`) and preserve unrecognized binary properties/extensions losslessly via `{ __rawBase64 }` + `trailingBytes`.
  - Sanitize decoded keys via `sanitizeDeep` / `isDangerousKey` (`__proto__`, `constructor`, `prototype`) and attach structural round-trip metadata in a non-enumerable `WeakMap` / `Symbol` so `encode()` reproduces exact binaries without exposing internal header fields as save variables.
  - Add static `UnrealGvasSaveCodec.sniff(rawBuffer)` verifying leading 4 bytes `'GVAS'` (`0x47 0x56 0x41 0x53`).
- [ ] 2. **GVAS v2/v3 Unit & Round-Trip Mutation Tests**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/unreal-gvas.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/unreal-gvas.test.ts)
  - Test synthetic `GVAS v2` (UE4 legacy property tags) and `GVAS v3` (`packageVersionUE5 = 1012`, `FPropertyTypeName`, enum-backed `ByteProperty`, `BoolProperty` `0x10` flag, empty `0`-property object, `ArrayProperty`, tagged `StructProperty`, `MapProperty`, UTF-16LE `FString`, and opaque `__rawBase64` retention).
  - Assert both **byte-for-byte identity round-trip** (`Buffer.compare(reencoded, original) === 0`) and **edited property round-trip** (`IntProperty`, `BoolProperty`, `StrProperty`, `ByteProperty` enum, array/struct child values).
  - Assert rejection of prototype-pollution keys and truncated/non-GVAS buffers.

## Acceptance Criteria
- [ ] `UnrealGvasSaveCodec.decode()` and `UnrealGvasSaveCodec.encode()` support both legacy GVAS (`v2`) and UE5.4+ GVAS (`v3` with `FPropertyTypeName`), preserving headers, custom versions, and unread/binary properties byte-for-byte.
- [ ] Scalar values, enum-backed `ByteProperty`/`EnumProperty`, `BoolProperty`, UTF-16LE `FString`, `ArrayProperty`, `StructProperty`, and `MapProperty` decode cleanly and re-encode modified values validly.
- [ ] Malformed, truncated, or non-`GVAS` buffers fail cleanly with `SaveCodecError` (`'PARSE_FAILED'`).
- [ ] Execute automated verification command: `npx vitest run packages/yume-engine/src/save-codecs/unreal-gvas.test.ts; if ($?) { npm run typecheck }`.

## Verification Command
```bash
npx vitest run packages/yume-engine/src/save-codecs/unreal-gvas.test.ts; if ($?) { npm run typecheck }
```
