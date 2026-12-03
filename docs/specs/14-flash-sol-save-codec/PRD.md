# PRD: Adobe Flash `.sol` (LSO / AMF0 & AMF3) Save Codec

- **Change Mode:** `BROWNFIELD`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `19869bfea61b4128137f1971d545cf9c2fb837fe`

## Problem Statement
1. **Unlisted & Unparsed `.sol` Files**: [`resolveFlashSave()`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-resolvers/engine-save-resolvers.ts) already locates `%AppData%\Roaming\Macromedia\Flash Player\#SharedObjects\<id>\<host>`, yet `detectSaveStrategy()` and `listSupportedSaveExtensions()` in [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts) omit `.sol`, causing Flash games to report 0 save files in `SaveFileList`.
2. **ActionScript Wire-Type Fidelity Requirements (`AMF0` / `AMF3`)**: Flash Local Shared Objects wrap root key-value slots in a lightweight binary container (`0x00BF` + length + `TCSO` + `soName` + `amfVersion` `0` or `3`) using Adobe AMF0/AMF3 wire types. Naive re-encoding breaks ActionScript type expectations and inflates output size when failing to:
   - Preserve AMF3 `Date` (`0x08`) / AMF0 `Date` (`0x0B`) markers (re-encoding dates as plain `String` causes Flash `TypeError` on reload),
   - Distinguish AMF3 `int29` (`0x04`) vs. `double` (`0x05`),
   - Deduplicate AMF3 string, trait (`0x01`), and object reference tables identically to Flash Player.
3. **Shared `localhost` Directory Ambiguity**: Desktop Flash players store `.sol` files under `#SharedObjects/<id>/localhost`. When multiple local Flash games share `localhost`, `resolveFlashSave()` needs deterministic filtering/guarding so one game does not expose unrelated games' `.sol` files unnecessarily.

## Solution
Implement a headless, pure TypeScript Adobe Flash `.sol` (`AMF0` and `AMF3`) codec inside `@yumeshelf/engine` with lossless ActionScript wire-type preservation and thin main-process integration:
1. **AMF0 / AMF3 Codec, Reference Tables & Wire-Type Envelope (`01`)**: Build `FlashSolSaveCodec` (`packages/yume-engine/src/save-codecs/flash-sol.ts`) supporting LSO framing, AMF0 and AMF3 scalars/dates/arrays/objects, spec-compliant string/trait/object reference tables, lossless fallbacks for opaque `ByteArray`/`XML`/`Vector`/`Externalizable`, and hidden WeakMap/Symbol wire metadata enabling byte-for-byte identity round-trips.
2. **Strategy Wiring, Schema Projection & `localhost` Isolation (`02`)**: Register `'flash-sol'`, support `.sol` extension + `0x00BF...TCSO` sniffing, extract `packages/yume-engine/src/save-codecs/schema/flash-sol.ts` (`extractFlashSolSchema` / `applyFlashSolDelta`) dispatched from `schema/index.ts` and `save-codecs/index.ts` to project nested Flash objects and dense/associative AMF3 arrays into clean editable fields (avoiding synthetic `{ dense: { "0": ... } }` UI nesting), and harden `resolveFlashSave()` filtering for multi-game `localhost` directories.
3. **Main-Process Format Adapter & Docs (`03`)**: Add thin `src/main/save-editor/formats/flash-sol.ts`, register it in `SaveDataEngine`, verify full `listSaveFiles`/`loadSave`/`writeSave` round-trips, and update `packages/yume-engine/README.md` + `CHANGELOG.md`.

## User Stories
1. As a player with Adobe Flash / AIR games storing saves in `.sol` Local Shared Objects, I want YumeShelf to list, decode, edit, and save `.sol` files natively without external web tools.
2. As a player editing variables in a `.sol` save containing ActionScript `Date`, `int29`, `double`, or `Array` fields, I want untouched metadata and wire tags preserved byte-for-byte so Flash Player loads the edited save without runtime errors.

## Implementation Decisions
- **Headless Boundary**: LSO container parsing, AMF0/AMF3 decoding/encoding, reference tables, and `0x00BF...TCSO` sniffing MUST reside strictly inside `packages/yume-engine/`.
- **Hidden Wire-Type Metadata (Outside DTOs)**: Track `amfVersion`, `soName`, per-path `dateFields` (`0x08` / `0x0B` + timezone), `numberKind` (`'int29' | 'double'`), object traits (`className`, `isDynamic`, `sealedNames`), `arrayKind`, and opaque binary fallbacks via an enumerable global-registry `Symbol` property (`FLASH_SOL_WIRE_META = Symbol.for('yumeshelf.flashSolWireMeta')`, ensuring identity parity across `@yumeshelf/engine`'s dual ESM/CJS exports) on the decoded root object (optionally alongside `WeakMap` for nested nodes), with inline `isDangerousKey` validation instead of `sanitizeDeep()` so `SaveDataEngine.sanitizeSaveData` (`{ ...data }`) preserves wire metadata while `Object.keys()`, `JSON.stringify()`, and `extractSaveSchema()` ignore `Symbol` keys.
- **Byte-for-Byte Identity Parity**: Encoder MUST implement canonical AMF3 string, trait, and object reference tables so unmodified structures round-trip byte-for-byte identically to Flash Player output (`Buffer.compare(raw, reencoded) === 0`).
- **Independent Epic Scope**: Zero coupling to Epics 12 or 13 (`library-state` untouched, no UI changes required).

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** Existing save codecs, Save Editor UI controls, `.yumeshelf-backups` isolation, and unrelated resolvers default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Adding `'flash-sol'` strategy (`'sol'`, `'flash'` aliases) and `.sol` extension + LSO header sniffing in `packages/yume-engine/src/types.ts` and `save-codecs/index.ts`.
  - Flattening AMF3 dense arrays cleanly via `packages/yume-engine/src/save-codecs/schema/flash-sol.ts` (dispatched from `schema/index.ts` and `save-codecs/index.ts`) and filtering shared `#SharedObjects/<id>/localhost` entries in `resolveFlashSave()`.
  - Updating the Flash `.sol` status row in `packages/yume-engine/README.md`.

## Testing Decisions
- Mandatory **byte-for-byte identity round-trip (`Buffer.compare(raw, reencoded) === 0`)** tests for both AMF3 `.sol` fixtures (with `Date 0x08`, `int29` vs. `double`, dense/associative `Array 0x09`, repeated dynamic object trait refs `0x0a`/`0x01`) and synthetic AMF0 `.sol` fixtures.
- Mandatory **mutation round-trip** tests verifying edited scalars update cleanly while preserving sibling `Date` `0x08` tags and untouched traits.
- Multi-game `localhost` isolation unit tests via `MockFileSystemProvider`.

## Out of Scope
- Flash encrypted/custom wrapper containers not matching Adobe LSO `0x00BF...TCSO`.
- AS3 `IExternalizable` custom class editing without ActionScript class definitions (preserved losslessly as opaque bytes).

## Tickets
> **Critical Path:** `01 -> 02 -> 03`

- `01` — [Flash `.sol` (LSO / AMF0 & AMF3) Codec & Reference Tables (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/14-flash-sol-save-codec/tickets/01-flash-sol-amf-codec-and-wire-envelope.md)
- `02` — [Strategy Registration, Schema Flattening & `localhost` Isolation (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/14-flash-sol-save-codec/tickets/02-strategy-registration-and-schema-projection.md)
- `03` — [Main-Process `FlashSolFormat` Adapter, Integration Tests & Docs](file:///d:/Projects/YumeShelf/docs/specs/14-flash-sol-save-codec/tickets/03-main-process-flash-sol-adapter-and-docs.md)
