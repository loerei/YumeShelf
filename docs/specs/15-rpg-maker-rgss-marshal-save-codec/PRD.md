# PRD: RPG Maker XP / VX / VX Ace (`.rxdata` / `.rvdata` / `.rvdata2`) Save Codec & Archive Auto-Labeling

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `1b3e1e7e524d62904f70bd7af94942db513de18f`

## Problem Statement
1. **Unlisted & Unparsed RGSS Saves (`.rxdata` / `.rvdata` / `.rvdata2`)**: [`resolveRpgMakerSave()`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-resolvers/engine-save-resolvers.ts) already locates `Save/`, `save/`, and root `Save*.rxdata`/`.rvdata`/`.rvdata2` files for `rpg-maker` variants `xp`, `vx`, and `vx-ace`, yet `detectSaveStrategy()` and `listSupportedSaveExtensions()` in [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts) omit `.rxdata`, `.rvdata`, and `.rvdata2`, leaving those saves unavailable in `SaveFileList`.
2. **Multi-Stream Ruby Marshal 4.8 Graph Preservation**: RPG Maker XP/VX/VX Ace save files serialize a sequence of independent Ruby Marshal 4.8 (`0x04 0x08`) object graphs inside one file (`Header` / graphics, `Game_System`, `Game_Switches`, `Game_Variables`, `Game_SelfSwitches`, `Game_Screen`, `Game_Actors`, `Game_Party`, `Game_Troop`, `Game_Map`, `Game_Player`) containing `RubyObject`, `RubyStruct`, `T_USERDEF` (`RPG::Table`, `Color`, `Tone`), `:E`/`:encoding` strings, and shared `T_LINK`/`T_SYMLINK` DAG references. Naive JSON serialization drops Ruby classes, symbol keys, custom binary `T_USERDEF` payloads, and untouched streams, corrupting saves on reload.
3. **Hardened Zero-Dependency Porting of `@hyrious/marshal`**: Upstream MIT-licensed `@hyrious/marshal` provides a clean Ruby Marshal 4.8 `loadAll`/`dumpAll` baseline, but pulls `is-plain-obj` and lacks bounds guards (negative/oversized `fixnum` allocation DoS, unbounded recursion / self-referential `T_LINK` cycles, unknown tag handling, `isDangerousKey` prototype pollution filtering, `shouldCancel`, and `maxBufferSizeBytes`).
4. **Encrypted Archive (`RGSSAD` / `RGSS2A` / `RGSS3A`) Variable & Item Auto-Labeling**: Just like MV/MZ saves, RGSS save files store variables, switches, items, weapons, and armors by numeric 1-based/item ID rather than display names. Real names live in `Data/System.(rxdata|rvdata|rvdata2)`, `Items.*`, `Weapons.*`, and `Armors.*`, which are often packed inside `Game.rgssad` (v1), `Game.rgss2a` (v1), or `Game.rgss3a` (v3). Without reading both loose `Data/` and encrypted `.rgss*` archives, the Save Editor can only show generic `Variable 1` / `Switch 1` labels.

## Solution
Port and harden Ruby Marshal 4.8 inside `@yumeshelf/engine` with zero external runtime dependencies, wire headless RGSS codec + schema + archive metadata extraction, and expose thin main-process integration plus documentation and About credits:
1. **Hardened Ruby Marshal 4.8 Core (`01`)**: Port/refactor MIT `@hyrious/marshal` into `packages/yume-engine/src/save-codecs/ruby-marshal.ts` reusing `isPlainObject` (`sanitize.ts`) and `safeLog` (`safe-log.ts`), adding strict bounds/allocation checks, recursion depth and cycle guards, `isDangerousKey` filtering, unknown tag rejection, `maxBufferSizeBytes` / `maxStreams` / `shouldCancel` enforcement, and `Map`-backed $O(1)$ encoder reference tables.
2. **RGSS Save Codec, Graph Envelope & Schema Projection (`02`)**: Build `RpgMakerRgssSaveCodec` (`packages/yume-engine/src/save-codecs/rpg-maker-rgss.ts`) using `loadAll`/`dumpAll`, storing the lossless multi-stream Ruby object graph and stream slot bindings on global-registry `Symbol.for('yumeshelf.rpgMakerRgssWireMeta')` + `WeakMap`, register `'rpg-maker-rgss'` (`.rxdata`, `.rvdata`, `.rvdata2`) in `save-codecs/index.ts`, and implement `schema/rpg-maker-rgss.ts` (`extractRpgMakerRgssSchema` & `applyRpgMakerRgssDelta`) reusing MV/MZ `resolveMetadataLabel` conventions while preserving untouched streams and Ruby types byte-for-byte.
3. **RGSS Archive Reader & Headless Metadata Extractor (`03`)**: Add seek-based `RgssArchiveReader` (`rgss-archive.ts`) for `Game.rgssad`/`.rgss2a` (v1) and `Game.rgss3a` (v3) over injected `IFileSystem` (`IFileHandle.read`) plus `loadRpgMakerRgssMetadata` (`rpg-maker-rgss-metadata.ts`) normalizing `System.*`, `Items.*`, `Weapons.*`, `Armors.*` into `SaveMetadataDto` (`{ variables, switches, items, weapons, armors, gameTitle }`), exposed via `YumeEngine`.
4. **Main-Process Adapter, Docs & About Credits (`04`)**: Add thin `src/main/save-editor/formats/rpg-maker-rgss.ts`, register it in `SaveDataEngine`, handle case-sensitive `Data/` lookup across POSIX/Windows, document `.rxdata`/`.rvdata`/`.rvdata2` + `@hyrious/marshal` & `rpgm-archive-decrypter` attributions in `packages/yume-engine/README.md`, `packages/yume-engine/src/index.ts`, and `CHANGELOG.md`, and add their credit cards in `AboutContent.tsx` + all 3 builtin locales (`en`, `ja`, `zh`).

## User Stories
1. As a player with RPG Maker XP (`.rxdata`), VX (`.rvdata`), or VX Ace (`.rvdata2`) games, I want YumeShelf to list, decode, edit, and save my save slots while keeping untouched Ruby classes, `RPG::Table`/`Color`/`Tone`, and shared references intact.
2. As a player editing variables, switches, party gold, items, weapons, or armors in an RGSS game (including encrypted `Game.rgssad`/`.rgss2a`/`.rgss3a` builds), I want YumeShelf to display the real variable and item names automatically just like MV/MZ.
3. As an open-source maintainer and user, I want `@hyrious/marshal` properly attributed in `packages/yume-engine` and in the application's About & Credits UI.

## Implementation Decisions
- **Zero External Runtime Dependency & Reference Attribution**: Copy/adapt MIT-licensed `@hyrious/marshal` (`Copyright (c) 2021 hyrious`) directly inside `packages/yume-engine/src/save-codecs/ruby-marshal.ts` (replacing `is-plain-obj` with `isPlainObject()` from `sanitize.ts` and keeping explicit MIT notice headers), and derive RGSSAD/RGSS2A/RGSS3A binary layout specs from WTFPL-licensed `rpgm-archive-decrypter` (`RPG-Maker-Translation-Tools/rpgm-archive-decrypter`).
- **Headless Boundary (`@yumeshelf/engine`)**: Ruby Marshal serialization, `.rxdata`/`.rvdata`/`.rvdata2` multi-stream projection, `Game.rgssad`/`.rgss2a`/`.rgss3a` LCG decryption, and `System`/`Items`/`Weapons`/`Armors` database extraction MUST reside strictly inside `packages/yume-engine/` behind `IFileSystem` / `FileSystemProvider` seams.
- **Hidden Graph Metadata (`RGSS_WIRE_META`)**: Track raw stream list, matched stream indices, Ruby value wrappers (`RubyObject` / `RubyStruct` / `RubyInteger` / `RubyFloat`), and slot bindings via `RGSS_WIRE_META = Symbol.for('yumeshelf.rpgMakerRgssWireMeta')` (cross-realm ESM/CJS identity parity) + `WeakMap`, using inline `isDangerousKey` filtering instead of `sanitizeDeep()` so `SaveDataEngine.sanitizeSaveData` (`{ ...data }`) preserves wire metadata while `Object.keys()`, `JSON.stringify()`, and `extractSaveSchema()` ignore it.
- **Seek-Only Archive Inspection**: `RgssArchiveReader` MUST read only the encrypted header/entry table and seek (`IFileHandle.read(offset, size)`) only the 4 metadata files (`System.*`, `Items.*`, `Weapons.*`, `Armors.*`), closing handles in `try/finally` so multi-hundred-MB `.rgss*` archives never spike memory.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** Existing codecs (`rpg-maker-mv`, `rpg-maker-mz`, `wolf-sav`, `flash-sol`, etc.), `resolveRpgMakerSave()`, `.yumeshelf-backups` isolation, existing `AboutContent` credit cards, and `SaveDataEngine` write queueing default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Adding `'rpg-maker-rgss'` strategy (aliases `'rgss'`, `'rpg-maker-xp'`, `'rpg-maker-vx'`, `'rpg-maker-vx-ace'`, `'rxdata'`, `'rvdata'`, `'rvdata2'`, `'marshal'`) and `.rxdata`/`.rvdata`/`.rvdata2` extensions in `packages/yume-engine/src/types.ts` and `save-codecs/index.ts`.
  - Disambiguating `0x04 0x08` Ruby Marshal headers only when file extensions match `.rxdata`/`.rvdata`/`.rvdata2` (or strategy explicitly targets RGSS) so generic `.bin` or unrelated files are never misrouted.
  - Adding the `Data` (capital D) candidate lookup path alongside `data` in `src/main/save-editor/index.ts` `getGamePaths` for POSIX/Linux/macOS RGSS compatibility.
  - Adding 2 credit cards (`@hyrious/marshal` and `rpgm-archive-decrypter`) and localized description keys (`about_credit_marshal_desc`, `about_credit_rpgmad_desc`) in `AboutContent.tsx` and `src/locales/builtins/{en,ja,zh}.json`.

## Testing Decisions
- Pure in-memory unit tests in `packages/yume-engine/tests/ruby-marshal.test.ts`, `rpg-maker-rgss.test.ts`, and `rpg-maker-rgss-metadata.test.ts` (picked up automatically by `node --experimental-strip-types --test tests/**/*.test.ts`) using synthetic Ruby Marshal 4.8 multi-stream binaries and `MockFileSystemProvider` synthetic `Game.rgssad` / `Game.rgss3a` archives.
- Adversarial security/boundary coverage for negative/oversized `fixnum` DoS, `< 64`-byte OOM `T_ARRAY`/`T_HASH`, recursion `maxDepth` & self-referential `T_LINK` cycles, unknown tags, prototype pollution (`__proto__`/`constructor`/`prototype`), `shouldCancel`, and `IFileHandle.close()` leak prevention.
- Main-process `SaveDataEngine` integration test (`src/main/save-editor/engine.test.ts`) and React Testing Library `AboutModal.test.tsx` test for the new `@hyrious/marshal` credit card.

## Out of Scope
- Editing raw `Scripts.rxdata` / `Scripts.rvdata2` scripts or game map/event binary data.
- Re-packing or writing `.rgssad` / `.rgss2a` / `.rgss3a` archives (archive access is read-only for metadata extraction).
- RPG Maker 2000/2003 LCF binary codec (`.lsd` / `RPG_RT.ldb`, deferred to Epic 16).

## Tickets
> **Critical Path:** `01 -> 02 -> 03 -> 04`

- `01` — [Hardened Ruby Marshal 4.8 Core (`@hyrious/marshal` Port) (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/15-rpg-maker-rgss-marshal-save-codec/tickets/01-ruby-marshal-hardened-core.md)
- `02` — [RGSS Save Codec (`.rxdata`/`.rvdata`/`.rvdata2`), Graph Envelope & Schema Projection (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/15-rpg-maker-rgss-marshal-save-codec/tickets/02-rgss-save-codec-and-schema-projection.md)
- `03` — [RGSSAD/2A/3A Archive Reader & Headless Metadata Extractor (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/15-rpg-maker-rgss-marshal-save-codec/tickets/03-rgss-archive-and-metadata-extractor.md)
- `04` — [Main-Process `RpgMakerRgssFormat` Adapter, README, Changelog & About Credits](file:///d:/Projects/YumeShelf/docs/specs/15-rpg-maker-rgss-marshal-save-codec/tickets/04-main-process-adapter-docs-and-credits.md)
