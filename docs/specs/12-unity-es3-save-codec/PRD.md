# PRD: Unity Easy Save 3 (ES3) Codec, Local Key Extractor & Manual Key Fallback

- **Change Mode:** `BROWNFIELD`
- **Spec Depth:** `CONCRETE`
- **Review Status:** `REVIEWED`
- **Reviewed-At-Commit:** `1b3e1e7e524d62904f70bd7af94942db513de18f`

## Problem Statement
1. **Unrecognized Unity `.es3` & Extensionless Saves**: `detectSaveStrategy()` and `listSupportedSaveExtensions()` in [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts) restrict recognition to 8 fixed extensions (`.bin`, `.json`, `.rmmzsave`, `.rpgsave`, `.sav`, `.save`, `.sgs`, `.sol`), causing Unity Easy Save 3 files (both `.es3` and extensionless slot files such as `GameSaveSlot_0`) to appear missing in `SaveFileList`.
2. **Unsupported ES3 JSON Dialect & Encrypted Envelopes**: Unity Easy Save 3 serializes files with unquoted numeric dictionary keys (e.g. `{3200030:{...}}`), `{"__type": "...", "value": ...}` value wrappers, optional GZip (`1f 8b`) compression, and optional AES-128-CBC encryption (`PBKDF2-HMAC-SHA1` over a 16-byte IV prefix with 100 iterations). Standard `JSON.parse` fails on unquoted keys, and encrypted saves require extracting or prompting for the game's password.
3. **No Local Key Resolution or Manual Fallback**: Web editors rely on centralized server-side password databases with DMCA takedown exposure. Because YumeShelf runs locally with direct access to the game's install directory (`exePath`), it can extract ES3 passwords locally from Unity assets/assemblies first and fall back cleanly to a per-game manual password prompt in the Save Editor UI when auto-extraction fails.

## Solution
Implement end-to-end Easy Save 3 support across `@yumeshelf/engine`, main-process `library-state` / `save-editor` orchestration, and the standalone Save Editor UI with zero external server/database dependencies:
1. **ES3 Codec & Schema Unwrapping (`01`)**: Add `'unity-es3'` codec handling unquoted numeric object keys, `{"__type", "value"}` wrapper preservation, GZip and AES-128-CBC round-trips, and typed `ES3_KEY_REQUIRED` / `ES3_KEY_INVALID` errors.
2. **Headless Local Key Extractor (`02`)**: Extract ES3 default passwords locally inside `@yumeshelf/engine` via injected `FileSystemProvider` / `IFileSystem` from Unity `ES3Defaults` (`resources.assets`, `globalgamemanagers.assets`), Mono `Managed/Assembly-CSharp*.dll` string literals, and common default fallbacks.
3. **Unity Extensionless Sniffing & `library-state` V2 Schema (`03`)**: Add `.es3` + extensionless content sniffing for Unity directories and bump `library.json` schema (`CURRENT_SCHEMA_VERSION = 2`) with sequential `V1 -> V2` migration storing `es3Password` exclusively on server/main `StoredGameRecord` (excluded from renderer `GameEntry` DTOs) and preserved across all rescan merges.
4. **Main-Process Auto-Extract Cache & Verify-Before-Commit IPC (`04`)**: Orchestrate manual password override vs. `auto` mtime-scoped extraction cache inside `src/main/save-editor/`, persisting user-entered passwords only after verified decode and redacting secrets from logs.
5. **Save Editor Inline Password Recovery UI & Localization (`05`)**: Add an inline ES3 password unlock prompt in `SaveEditorContent` (modeled on `SAVE_TOO_LARGE` inline recovery) with clear/retry actions, focus retention, and 5-locale i18n parity.

## User Stories
1. As a player with Unity games using `.es3` or extensionless ES3 save slots, I want YumeShelf to list and decode those save files automatically so I can edit stats without external web tools.
2. As a player whose game encrypts ES3 saves with an embedded `ES3Defaults` or Mono password, I want YumeShelf to resolve the key locally without uploading saves or relying on remote key servers.
3. As a player whose game hides its ES3 password in IL2CPP code, I want the Save Editor to prompt me for the password inline and remember valid manual keys per game.

## Implementation Decisions
- **Headless Boundary**: Binary asset parsing, ES3 JSON normalization, AES/GZip codecs, candidate key extraction, and extensionless save content sniffing MUST reside strictly inside `packages/yume-engine/` behind injectable `IFileSystem` / `FileSystemProvider` seams and be exposed via `YumeEngine`.
- **Cipher & Envelope Parity**: `UnityEs3SaveCodec` records source transport flags (compression/encryption) so surgical `applySaveUpdates` + re-encode writes back in the file's original ES3 format.
- **Secret Segregation & Derived Cache Separation**:
  - `StoredGameRecord.es3Password` holds **manual** user-verified overrides (`library.json` `schemaVersion: 2`) and MUST NOT be serialized onto `GameEntry` (`games-updated` renderer broadcast) or logged in plaintext.
  - Auto-extracted keys live in an in-memory / mtime-scoped cache keyed by `(gameKey, exeMtimeMs)` so game updates re-extract rather than pinning stale auto-keys.
- **Verify-Before-Commit**: A user-supplied manual password is persisted to `StoredGameRecord` only after `UnityEs3SaveCodec` successfully decodes and validates the target save file.

## Intentional Deltas
> **Default Preserve (`BROWNFIELD`):** Existing Save Editor controls, non-Unity codecs, `SAVE_TOO_LARGE` flow, backup isolation (`.yumeshelf-backups`), and `GameEntry` renderer payloads default to **PRESERVE**; only deltas explicitly listed below may change.
- **`INTENTIONALLY_CHANGED`**:
  - Extending `listSaveFiles` when `paths.engine === 'unity'` to include `.es3` and content-sniffed extensionless regular files via `@yumeshelf/engine`.
  - Bumping `CURRENT_SCHEMA_VERSION` from `1` to `2` in `src/main/library-state/migrations.ts` to add optional `es3Password` on `StoredGameRecord`.
  - Adding structured `[ES3_KEY_REQUIRED]` / `[ES3_KEY_INVALID]` inline prompt states in `SaveEditorContent.tsx` and 6 localized `save_editor_es3_*` keys across all 5 language files.

## Testing Decisions
- Pure in-memory unit tests in `packages/yume-engine/tests/` (`unity-es3.test.ts`, `es3-key-extractor.test.ts`, `headless-save-codecs.test.ts`) using `MockFileSystemProvider` / `Buffer` fixtures covering Windows/Linux/macOS `.app` layouts, UTF-8 multi-byte Hangul/CJK ES3 passwords, unquoted numeric keys, `UnityEngine.GameObject[]` / `_ES3Ref` array wrappers, and round-trip encryption/compression preservation.
- Main-process unit/migration tests verifying `V1 -> V2` `library.json` migration, rescan preservation of `es3Password`, zero secret leakage on `GameEntry` or error logs, and `auto` vs `manual` invalidation.
- React Testing Library integration tests covering `[ES3_KEY_REQUIRED]` -> wrong key `[ES3_KEY_INVALID]` -> valid unlock -> dirty edit & save commit with focus continuity.

## Out of Scope
- Custom per-studio non-ES3 ciphers in IL2CPP binaries (e.g., proprietary `RijndaelManaged` + positional MessagePack).
- MessagePack, Odin Binary, or `.sav` generic binary editing.
- Remote/hosted community key databases or network key lookups.

## Tickets
> **Critical Path:** `01 -> 02 -> 04 -> 05` (with `03` running in parallel after `01`, blocking `04`)

- `01` — [ES3 JSON Parser, Cipher Envelopes & Schema Codec (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/12-unity-es3-save-codec/tickets/01-es3-json-parser-and-codec-core.md)
- `02` — [Headless Local Unity ES3 Key Extractor (`@yumeshelf/engine`)](file:///d:/Projects/YumeShelf/docs/specs/12-unity-es3-save-codec/tickets/02-unity-es3-local-key-extractor.md)
- `03` — [Unity Extensionless Sniffing & `library-state` V1->V2 Key Storage](file:///d:/Projects/YumeShelf/docs/specs/12-unity-es3-save-codec/tickets/03-unity-extensionless-sniffing-and-key-storage.md)
- `04` — [Save Editor Auto-Key Resolution Cache & Verify-Before-Commit IPC](file:///d:/Projects/YumeShelf/docs/specs/12-unity-es3-save-codec/tickets/04-save-editor-auto-key-resolution-and-ipc.md)
- `05` — [Save Editor Inline ES3 Password Prompt UI & 5-Locale Parity](file:///d:/Projects/YumeShelf/docs/specs/12-unity-es3-save-codec/tickets/05-save-editor-es3-password-prompt-ui.md)
