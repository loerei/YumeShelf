# 03 — RGSSAD / RGSS2A / RGSS3A Archive Reader & Headless Metadata Extractor (`@yumeshelf/engine`)

## Epic
PRD: RPG Maker XP / VX / VX Ace (`.rxdata` / `.rvdata` / `.rvdata2`) Save Codec & Archive Auto-Labeling

## Status
planned

## Blocked by
- `01` — Hardened Ruby Marshal 4.8 Core (`@hyrious/marshal` Port) (`@yumeshelf/engine`)
- `02` — RGSS Save Codec (`.rxdata`/`.rvdata`/`.rvdata2`), Graph Envelope & Schema Projection (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; keep all archive binary parsing and decryption strictly inside `@yumeshelf/engine` behind `IFileSystem` / `FileSystemProvider` seams without importing Node `node:fs` directly inside parser cores.

- [ ] 1. **Implement Seek-Based RGSSAD / RGSS2A / RGSS3A Archive Reader**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/rgss-archive.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/rgss-archive.ts)
  - Implement headless read-only `RgssArchiveReader` operating strictly on injected `IFileSystem` (`fs.open(archivePath)` -> `handle.read(offset, length)` with guaranteed `try { ... } finally { await handle.close(); }` cleanup on all success and error paths; never `fs.readFile` an entire multi-hundred-MB archive).
  - Support header signature `RGSSAD\x00` + version byte:
    - **Version `1` (`Game.rgssad` / `Game.rgss2a`)**: initial LCG key `0xDEADCAFE` (`advanceKey(key) = (Math.imul(key, 7) + 3) >>> 0`). Read `nameLen = uint32LE ^ key` -> `key = advanceKey(key)`; decrypt each `nameBytes[i]` byte-by-byte via `buf[i] ^ (key & 0xff)` followed by **`key = advanceKey(key)` after every single byte**; read `entrySize = uint32LE ^ key` -> `key = advanceKey(key)`, recording `{ dataOffset: pos, entrySize, startKey: key }` and advancing past payload without decrypting (`pos += entrySize`) while indexing table entries.
    - **Version `3` (`Game.rgss3a`)**: read 4-byte uint32LE seed -> fixed table key `tableKey = (Math.imul(seed, 9) + 3) >>> 0`; loop 16-byte headers (`offset ^ tableKey`, `size ^ tableKey`, `startKey ^ tableKey`, `nameLen ^ tableKey`) until `offset === 0`; decrypt `nameBytes[i]` with fixed 4-byte lanes `tableKey >>> ((i % 4) * 8)` (do NOT advance `tableKey` during table scan). Record `minOffset = tableEndPos` and reject any entry where `offset < minOffset` or `offset + size > archiveFileSize` (blocking backward-seek / overlapping-header corruption).
  - Normalize archived virtual paths (`\` -> `/`, strip leading `./`), decode names via UTF-8 `fatal: true` (with safe `shift_jis` fallback or skip-with-warning if an unrelated Japanese asset entry like `Graphics/...` contains non-UTF-8 bytes, never aborting lookup of ASCII `Data/System.*` entries), reject traversal segments (`..`) and null bytes, enforce `maxTableEntries` (default `50_000`), `maxEntryBytes` (`resolveMaxDecompressedBytes`), `maxNameBytes` (default `4096`), and `shouldCancel?.()`.
  - When multiple archives exist in `exeDir`, resolve deterministically (`Game.rgss3a` / `Game.rgss2a` / `Game.rgssad` / stem-matched `.rgss*`, otherwise lexicographically sorted). Provide `readArchiveEntry(archivePath, targetVirtualPaths, fs, options)` returning `{ path, data: Buffer } | null` via exact case-insensitive path matching and single-entry seek + XOR decryption (`key = advanceKey(key)` every 4 bytes) using `Buffer.allocUnsafe` / safe chunk sizing.

- [ ] 2. **Implement Headless RGSS Auto-Labeling Metadata Loader (`System`, `Items`, `Weapons`, `Armors`)**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/rpg-maker-rgss-metadata.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/rpg-maker-rgss-metadata.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts), **[MODIFY]** [`packages/yume-engine/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts)
  - Implement `loadRpgMakerRgssMetadata(paths, fs?, options?)` and expose `YumeEngine.loadRpgMakerRgssMetadata(paths, fs?, options?)` returning MV/MZ-compatible `SaveMetadataDto` (`{ variables, switches, items, weapons, armors, gameTitle }`).
  - Resolve candidate database files across both loose directories (`Data/` and `data/` under `exeDir`, `dataDir`, parent of `saveDir`, and macOS `.app/Contents/Resources/Data`) AND encrypted archives (`Game.rgss3a`, `Game.rgss2a`, `Game.rgssad`, plus `.rgss3a`/`.rgss2a`/`.rgssad` stem-matched to `exePath` if present in `exeDir`):
    1. Decode `System.(rvdata2|rvdata|rxdata)` (trying matching extension to save filename first when known, else `.rvdata2` -> `.rvdata` -> `.rxdata`) via `loadRubyMarshal`, extracting `@variables` (`string[]`), `@switches` (`string[]`), and `@game_title` (`string`).
    2. Decode `Items.*`, `Weapons.*`, and `Armors.*`, mapping each `RPG::BaseItem` entry's `@id`, `@name`, `@description`, and `@icon_index` into `{ [id]: { name, description, iconIndex } }`.
  - Use `safeLog` with basename/sanitized paths (`sanitizePathForLog` / no raw host directories) when a database or archive is missing or corrupt, always degrading safely to partial or empty `SaveMetadataDto` without throwing and blocking save editing!

- [ ] 3. **Add Virtual `MockFileSystemProvider` Archive & Metadata Unit Tests**:
  - **Files:** **[NEW]** [`packages/yume-engine/tests/rpg-maker-rgss-metadata.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/rpg-maker-rgss-metadata.test.ts)
  - Build synthetic v1 (`Game.rgssad`/`Game.rgss2a`) and v3 (`Game.rgss3a`) archive buffers in-memory inside tests containing `Data/System.rvdata2` (or `.rxdata`), `Data/Items.*`, `Data/Weapons.*`, `Data/Armors.*`, an unrelated raw non-UTF-8 / `Shift_JIS`-named `Graphics/...` entry (proving ASCII `Data/` entries still resolve cleanly instead of throwing `TextDecoder` errors), and dummy large entries; also assert negative rejection when a v3 entry `offset < minOffset` (backward/overlapping table offset) or contains `..` traversal.
  - Assert loose `Data/` priority over archive fallback (case-insensitive POSIX `Data` vs `data` paths using `MockFileSystemProvider` / virtual FS).
  - Assert `RgssArchiveReader` only reads table + requested entries via `IFileHandle.read` spy (zero full-file `readFile` calls) and invokes `handle.close()` cleanly on both valid lookups and truncated/corrupt archive errors.
  - Assert returned `SaveMetadataDto` plugs directly into `YumeEngine.extractSaveSchema('rpg-maker-rgss', decoded, { metadata })` to populate real variable, switch, item, weapon, and armor labels.

## Acceptance Criteria
- [ ] `RgssArchiveReader` parses both RGSSAD/RGSS2A (v1) and RGSS3A (v3) archives over injected `IFileSystem` (`IFileHandle.read` seek-only, guaranteed `handle.close()`), rejecting traversal/oversized tables safely.
- [ ] `YumeEngine.loadRpgMakerRgssMetadata` resolves `System`, `Items`, `Weapons`, and `Armors` from both loose `Data/`/`data/` folders and `.rgssad`/`.rgss2a`/`.rgss3a` archives into `{ variables, switches, items, weapons, armors, gameTitle }`.
- [ ] Missing or corrupted archives/databases degrade safely with sanitized `safeLog` diagnostics and never fail `loadRpgMakerRgssMetadata`.
- [ ] Execute automated verification command: `npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck`.

## Verification Command
```bash
npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck
```
