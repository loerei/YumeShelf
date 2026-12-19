# PRD: Save Editor & Folder Resolver Headless Consolidation into `@yumeshelf/engine`

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `TO_BE_REVIEWED`
- **Reviewed-At-Commit:** `ed07a80cd0f4619c91b1c072e4bed843ec94e326`
- **Upstream Prerequisite:** `docs/specs/29-legacy-js-dead-code-and-host-hygiene`

## Problem Statement
Although `@yumeshelf/engine` (`packages/yume-engine/`) was designed to own all headless save folder resolution, binary inspection, and save codecs, substantial Electron-free save domain logic remains fragmented across `src/main/save-folder-resolver/`, `src/main/save-editor/`, and `src/renderer/save-editor/`, causing active runtime defects and directly blocking pending `PRD 25` and `PRD 26`:
1. **Broken `unifiedFs` Shim & Divergent Proton/Wine Prefix Logic (`src/main/save-folder-resolver/`):**
   - [src/main/save-folder-resolver/index.ts](file:///d:/Projects/YumeShelf/src/main/save-folder-resolver/index.ts) and [src/main/save-folder-resolver/fs-provider.ts](file:///d:/Projects/YumeShelf/src/main/save-folder-resolver/fs-provider.ts) have zero Electron dependencies yet duplicate `@yumeshelf/engine`'s `NodeFileSystemProvider` with divergent Proton/Wine prefix paths (`compatdata/*/pfx` + `prefix/drive_c/users` in `fs-provider.ts` vs `~/.wine/drive_c` + `prefix/users` in `@yumeshelf/engine`).
   - `SaveFolderResolver.resolve` builds `const unifiedFs: any` where `stat()` hardcodes `size: 0` (breaking Mach-O magic header inspection in `@yumeshelf/engine`) and `open()` calls `readFile(p, 'binary')`, loading entire 100 MB+ game executables into V8 heap as Latin-1 strings just to inspect an 8 KB header slice.
2. **Imminent Blockers Against Pending `PRD 25` and `PRD 26`:**
   - **PRD 25 Blocker:** [src/main/ipc/controllers/save-editor.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/save-editor.controller.ts) enforces `QUALIFIED_KEY_REGEX = /^[a-zA-Z0-9_-]+:[^\0\r\n\t]+$/`, silently stripping dynamic percent-encoded or punctuated `tabId`s (`flow_${encodeURIComponent(name)}`) over Electron IPC while `@yumeshelf/engine` accepts any colon-free, non-dangerous `tabId`.
   - **PRD 26 Blocker:** 13 of 16 files in `src/main/save-editor/formats/*` are shallow pass-through wrappers over `YumeEngine`, where [src/main/save-editor/formats/unity-mono-bin.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/unity-mono-bin.ts), [src/main/save-editor/formats/renpy.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/renpy.ts), and [src/main/save-editor/formats/bakin-sgs.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/bakin-sgs.ts) declare `match(fileName: string)` and drop `(rawData, jsonData, options)`—hijacking `.bin` and `.save` files by extension before engine-aware buffer sniffing can execute.
3. **Unsafe & Unwired `.NET` `ModernSaveConverter.dll` Blobs:**
   - `src/main/save-editor/bin/*` ships 3.4 MB of unpacked `.NET 8.0` binary blobs (`ModernSaveConverter.dll`, `ICSharpCode.Decompiler.dll`), yet `unity-mono-bin.ts` never passes `converterPath` or `dotnet` arguments, reads `%APPDATA%/yumeshelf/library_db.json` with lowercase `'yumeshelf'` (failing on Linux/macOS), falls back to deserializing a game's `.bin` save using **another unrelated game's `Assembly-CSharp.dll`** via `BinaryFormatter.Deserialize` (`SYSLIB0011` arbitrary-code-execution sink), and omits `assemblyPath` on surgical writes in [src/main/save-editor/engine.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/engine.ts).
4. **Fragmented Metadata Loaders, Sync `Atomics.wait` I/O, and Renderer-Trapped Save Parsers:**
   - RPG Maker RGSS metadata lives in `@yumeshelf/engine`, while RPG Maker MV/MZ `loadMetadata` ([src/main/save-editor/index.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/index.ts)) and Wolf RPG `SysDatabase.project` variable extraction ([src/main/save-editor/formats/rpg-wolf-sav.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/formats/rpg-wolf-sav.ts), importing `node:fs/promises` directly with an unbounded global cache) live in `src/main/`.
   - [src/main/save-editor/mapping-manager.ts](file:///d:/Projects/YumeShelf/src/main/save-editor/mapping-manager.ts) runs synchronous FS calls and `Atomics.wait` (`resilientRenameSync`) inside async `loadSave`, and `SaveDataEngine` duplicates ES3 candidate loops and `exeMtimeMs` key caches across load and write paths.
   - Pure headless save-patch DSL parsing ([src/renderer/save-editor/domain/save-patch-dsl.ts](file:///d:/Projects/YumeShelf/src/renderer/save-editor/domain/save-patch-dsl.ts)), arithmetic expression evaluation (`SaveFieldInputs.tsx`), and engine field-importance/emptiness rules (`save-view-model.ts`) are trapped inside `src/renderer/`.

## Solution
Execute this preparatory consolidation epic **prior to `PRD 25` and `PRD 26`** so `@yumeshelf/engine` owns the complete headless save lifecycle and `src/main/save-editor/` shrinks to a thin Electron host adapter:
1. Port full Proton/Wine `compatdata/*/pfx` & `/drive_c` prefix discovery and `profileToEngineType` / `mapEngineType` into `@yumeshelf/engine`, and delete `src/main/save-folder-resolver/`.
2. Export canonical `isValidSaveUpdateKey` from `@yumeshelf/engine` (wired into `SaveEditorIpcController` so dynamic colon-free `tabId`s pass IPC ingress), relocate RPG Maker MV/MZ and Wolf RPG metadata extractors (over `IFileSystem` with bounded LRU caching) into `@yumeshelf/engine`, and delete all shallow `src/main/save-editor/formats/*` wrappers so strategy dispatch delegates directly to `YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options)`.
3. Replace external `.NET` `ModernSaveConverter.dll` subprocess execution with a **pure-TypeScript AST-preserving `MS-NRBF` (`.NET Remoting Binary Format`) + Hikari Sky `finfo` save codec** inside `@yumeshelf/engine` (mirroring the pure-TS Ruby Marshal, Unreal GVAS, and Flash SOL codecs), deleting all 3.4 MB of binary `.dll` blobs in `src/main/save-editor/bin/`, removing `scripts/save-converter/`, and eliminating `dotnet` / `Assembly-CSharp.dll` runtime dependencies across Windows, Linux, and macOS.
4. Convert `SaveMappingManager` to async `IFileSystem` I/O (deleting dead mutation methods and synchronous `Atomics.wait` `resilientRenameSync`), deduplicate ES3 retry and `exeMtimeMs` key caches, and extract headless `SaveWorkspaceEngine` into `@yumeshelf/engine`.
5. Relocate `save-patch-dsl.ts`, `evaluateArithmeticExpression`, and engine field classifiers into a browser-safe `@yumeshelf/engine/save-patch` subpath (`"sideEffects": false`).

## User Stories
1. As a player on Windows, Linux, or macOS editing Unity `.NET BinaryFormatter` (`.bin`) saves, I want instant in-memory save decoding and surgical round-trip encoding with zero external `.NET` runtime installation, zero cross-game `Assembly-CSharp.dll` corruption, and zero untrusted CLR code execution.
2. As a YumeShelf maintainer implementing `PRD 25` (JSON schema dialects) and `PRD 26` (engine-aware shared-extension dispatch), I want strategy detection and update-key validation unified inside `@yumeshelf/engine` without shallow host wrappers dropping buffer/engine context or IPC regexes stripping dynamic `tabId`s.
3. As a CLI, add-on, or renderer consumer, I want save-patch DSL evaluation, arithmetic field expressions, and engine variable metadata available from `@yumeshelf/engine` without Electron or React dependencies.

## Implementation Decisions
- **Package & Subpath Discipline (`AGENTS.md`):** Add `"sideEffects": false` to `packages/yume-engine/package.json`, keep zero `electron` or `src/` imports, use explicit named exports (banning `export *`), ban loose `[key: string]: unknown/any` option bags, and expose `@yumeshelf/engine/save-patch` as a pure Node-free subpath safe for Vite browser bundles.
- **Pure-TS `MS-NRBF` BinaryFormatter AST Codec:** Parse self-describing NRBF records (`SerializedStreamHeader`, `ClassWithMembersAndTypes`, `SystemClassWithMembersAndTypes`, `ClassWithId`, `BinaryObjectString`, `ArraySinglePrimitive`, `ArraySingleString`, `ArraySingleObject`, `BinaryArray`, `MemberReference`, `ObjectNull*`, `BinaryLibrary`, `MessageEnd`) into a lossless AST + projected JSON view so `encode()` and `applySaveUpdates()` mutate primitive/string/array leaves while preserving exact class names, library IDs, member types, and object-reference graph topology without loading `Assembly-CSharp.dll`. Retain a dedicated magic/header sub-codec for Hikari Sky XOR-LCG `finfo.bin` files (`header ^ -746806706`).
- **Canonical Update-Key Validation (`isValidSaveUpdateKey`):** Allow `<tabId>:<fieldKey>` where `tabId` is non-empty, contains no `:`, control characters (`\0\r\n\t`), or prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and `fieldKey` is non-empty without control characters; reject invalid keys with an explicit IPC error rather than silently dropping partial edits.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** All existing observable behavior, contracts, and `initial intended UXUI` default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Replace external `dotnet` / `ModernSaveConverter` subprocess execution in `UnityBinaryFormatterSaveCodec` with in-memory pure-TypeScript NRBF + `finfo` decoding/encoding, deleting `src/main/save-editor/bin/*`, `scripts/save-converter/*`, and their `package.json` `copy:assets` / `asarUnpack` entries.
  - `save-editor:write-data` IPC rejects batches containing malformed update keys (`{ ok: false, error: 'invalid-payload' }`) instead of silently skipping non-matching keys while writing partial updates.
  - Delete `src/main/save-folder-resolver/*`, `src/main/save-editor/formats/*` shallow wrappers, dead `SaveMappingManager` write methods (`saveAsync`, `addMapping*`), and synchronous `resilientRenameSync`.

## Testing Decisions
- **Headless `@yumeshelf/engine` Tests (`packages/yume-engine/tests/`):** Test Proton/Wine `NodeFileSystemProvider` prefix discovery, pure-TS NRBF round-trip fidelity (primitive structs, nested `Dictionary`/`List` backing fields, shared string/object references, `InternalStringComparer`, and Hikari Sky `finfo.bin`), RPG Maker MV/MZ + Wolf RPG `SysDatabase.project` metadata extraction over VFS, `SaveWorkspaceEngine` atomic staging/backup/ES3-retry/key-cache invariants, `save-patch-dsl` & arithmetic parser via `@yumeshelf/engine/save-patch`, and ESM/CJS export smoke tests.
- **Host & IPC Regression Parity:** Keep `src/main/ipc/controllers/save-editor.controller.test.ts`, `src/renderer/save-editor/**.test.tsx`, `tests/save-folder-resolver-cross-platform.test.js`, `tests/save-data-engine.test.js`, `tests/save-editor-contracts.test.js`, and `tests/rpg-wolf-sav.test.js` green (porting tests of deleted internal wrappers to the public `@yumeshelf/engine` / `createSaveEditorService` seam).

## Out of Scope
- Fungus JSON schema dialect projection (`PRD 25`) and generalized fixed-IV Unity AES CBC key discovery (`PRD 26`), which build directly atop this consolidated `@yumeshelf/engine` foundation (reconcile `PRD 25` and `PRD 26` via `!REC` once `PRD 30` merges).
- Relocating `FileTranslationCache` and `SaveEditorTranslationOrchestrator` to `@yumeshelf/translator` (covered by `PRD 31`).

## Tickets
- `01` — Port Proton/Wine Discovery to `@yumeshelf/engine` and Decommission `src/main/save-folder-resolver/` (`tickets/01-decommission-save-folder-resolver.md`)
- `02` — Export `isValidSaveUpdateKey`, Extract Metadata Loaders, and Collapse `formats/*` Wrappers (`tickets/02-collapse-save-format-wrappers-and-metadata.md`)
- `03` — Implement Pure-TypeScript NRBF BinaryFormatter Codec and Remove `.NET` Binary Blobs (`tickets/03-pure-ts-nrbf-binary-formatter-codec.md`)
- `04` — Async `SaveMappingManager` and Headless `SaveWorkspaceEngine` Extraction to `@yumeshelf/engine` (`tickets/04-extract-headless-save-workspace-engine.md`)
- `05` — Extract Browser-Safe `@yumeshelf/engine/save-patch` Subpath for Save-Patch DSL and Field Rules (`tickets/05-extract-browser-safe-save-patch-subpath.md`)
