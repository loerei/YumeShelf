# Changelog

All notable changes to YumeShelf are documented here. Entries follow a two-tier structure: a quick summary for regular users, and technical details for developers.

Versioning: YumeShelf follows Semantic Versioning (SemVer) from `2.3.0` onward.

---

## [3.2.4] - 2026-12-18 — released

### What Changed
- Restored the full-screen welcome screen and empty library state.
- Restored the phased overlay during app update installs.
- Fixed long freezes when loading `.ico` icons from Windows executables.
- Fixed truncated icons from executables with malformed icon size metadata.

### For the Nerds
- [ui] Restored `WelcomeScreen`, `src/styles/welcome.css`, and `.empty-zaako` states in `LibraryEmptyState` using localized strings and button cards (dropping hardcoded English fallbacks).
- [updates] Added `UpdateInstallOverlay` with phased install status and double-`requestAnimationFrame` pre-IPC paint for both immediate and deferred updates, rolling back on failure.
- [icon-pipeline] Replaced the blocking `nativeImage.createFromPath` temp-file fallback in `convertIcoBufferToPng` with a guarded in-memory 32-bit bottom-up BMP-in-ICO decoder (`nativeImage.createFromBitmap`); ambiguous or legacy ICOs fall through to the worker pool or raw `image/x-icon`.
- [engine] Updated `PeResourceDecoder.extractIcon` to use the authoritative `RT_ICON` `IMAGE_RESOURCE_DATA_ENTRY.size` instead of `Math.min(dwBytesInRes, iconEntry.size)`, preventing bottom-strip truncation when packagers truncate `GRPICONDIRENTRY.dwBytesInRes` to 16 bits.

---

## [3.2.3] - 2026-12-18 — released

### What Changed
- Replaced the Add-ons Manager icon with a clearer grid-plus icon.

### For the Nerds
- [ui] Replaced the add-on badge SVG with a grid-plus icon (`strokeLinecap="round"`, `strokeLinejoin="round"`) in `Header.tsx`, `GameCardAddonsSubmenu.tsx`, and `AddonDetailView.tsx` to distinguish it from the adjacent Settings gear.

---

## [3.2.2] - 2026-12-18 — released

### What Changed
- Fixed launched games opening with hidden windows on Windows.
- Restored missing styles and hardened security in the installer shell.
- Isolated development profile data from production app storage.
- Cleaned up legacy main-process code and redundant icon processing.

### For the Nerds
- [playtime] Set `windowsHide: false` when spawning `playtime-helper.exe` in `packages/yume-playtime/src/helper-process.ts` (with regression assertion and rationale comment) to prevent Windows `STARTF_USESHOWWINDOW` + `SW_HIDE` inheritance into child game processes; `detached: true` with `stdio: 'ignore'` already suppresses helper console windows.
- [main] Removed stale `src/preload.js`, dead core/icon wrapper modules, broken `build:ts` script, and the uninitialized `src/main/telemetry/` subsystem.
- [core] Extracted shared zero-`any` object guards (`src/shared/object-guards.ts`), hardened `http-download.ts`, unified atomic JSON persistence onto `resilientRename` with `EXDEV` fallback, and consolidated `AddonCredentialVault` and `TranslationSecretStore` onto `EncryptedJsonVault`.
- [paths] Anchored persistent profile coordinates under `app.getPath('userData')` in `createAppPaths`, added a fail-closed V1-to-V2 startup profile migration gate for case-sensitive Linux/macOS volumes, removed startup `execSync('chcp 65001')` from `safe-console.ts`, and sanitized boot diagnostic paths.
- [icon-pipeline] Migrated `icon-extractor` worker to TypeScript (`dist/main/icon-pipeline/icon-extractor-worker.js` with updated `asarUnpack`), hardened `WorkerPool` recycling/`AbortSignal` queue eviction/`dispose()` teardown, refactored `cache.ts` to instance-scoped `IconCacheStore`, and removed double alpha-cropping.
- [installer-shell] Migrated `src/installer-shell/{main,preload,renderer}` to TypeScript with shell-free `esbuild` compilation, directory-rooted packaging (restoring missing stylesheets), strict CSP3 + `sandbox: true` + `senderFrame` guards, hardened INI contract parsing/serialization, and enforced `allowJs: false` in `tsconfig.json`.

---

## [3.2.1] - 2026-12-17 — released

### What Changed
- Restored the frameless floating layout for stacked game versions.
- Fixed card menus and submenus getting clipped inside stacked game overlays.

### For the Nerds
- [ui] Restored frameless `DuplicateStackModal` layout with drag-safe empty-area dismissal, consolidated `.stack-overlay-*` rules after `.modal-panel` in `src/styles/modals.css` (removing dead `.duplicate-stack-*` rules and `.stack-overlay` selectors from `game-cards.css` / `save-editor.css`), moved vertical scrolling to `.stack-overlay-backdrop` with `overflow: visible` on the panel, and fixed card-menu stacking by ending `stackOverlayEnter` with `transform: none` under `prefers-reduced-motion: no-preference` and elevating `.stack-overlay-item:has(.dropdown-menu.show)`.

---

## [3.2.0] - 2026-12-17 — released

### What Changed
- Added auto-decryption for encrypted Unity JSON saves using fixed IVs.
- Fixed encrypted Unity `.sav`, `.save`, `.bin`, and `.dat` saves opening empty.
- Fixed corrupted or unrecognized `.sav` files showing an empty Save Editor.

### For the Nerds
- [save-codecs] Added linear `O(K) + O(M)` fixed-IV AES-CBC key/IV auto-discovery from Unity binaries and IL2CPP metadata (`unity-aes-discovery.ts`), UTF-8 outer/inner BOM wire preservation, redacted `wireMeta`, and string-aware non-finite JSON (`Infinity`, `-Infinity`, `NaN`) round-tripping (`unity-json-nonfinite.ts`).
- [save-codecs] Replaced extension-first shared-extension dispatch with 4-tier engine-aware `detectSaveStrategy` and `normalizeSaveEngineFamily`, and added fail-fast `header[2]` checksum and variable-table ingress validation to `WolfSavSaveCodec`.
- [save-editor] Aligned legacy format wrappers (`unity-mono-bin`, `renpy`, `bakin-sgs`) to forward all 4 `match` arguments, added exhaustive `O(1)` `defaultFormatByStrategy` lookup and normalized engine context across `SaveDataEngine` and `getGamePaths`, hardened case-insensitive `sanitizeLoggerContext` secret redaction, and added unified raw-binary `unity-es3` to `unity-aes-json` fallback recovery (`es3-recovery.ts`).

---

## [3.1.0] - 2026-12-17 — released

### What Changed
- Added Node.js task add-on runtime support for cross-platform Marketplace tools.
- Added Fungus flowchart tabs in Save Editor for Unity saves.
- Protected non-finite numeric values in JSON saves from accidental overwrites.

### For the Nerds
- [addons] Added `runtime: 'node'` task execution backed by Electron's embedded Node runtime (`ELECTRON_RUN_AS_NODE=1`) with environment scrubbing and hardened failure logging for cross-platform `strategy: 'task'` add-ons.
- [addons] Added `configSchema` default value resolution, strict ingress validation, and optional flag pruning in task argument interpolation (`interpolateTaskArgs` / `AddonSessionCoordinator`).
- [save-codecs] Added an extensible `JsonSchemaDialect` pipeline (`JSON_SCHEMA_DIALECTS`, `resolveJsonSchemaDialect`, `GenericJsonDialect`) and `options.dialects` dependency injection across JSON-bearing save strategies (`pure-json`, `keyed-json`, `unity-aes-json`, `unity-binary-formatter`, and `generic`), along with custom tab display labels (`setTabLabel`).
- [save-codecs] Added `FungusTypedVariablesDialect` to project Unity Fungus typed-variable tables into per-flowchart Save Editor tabs with active-slot projection, bijective IPC-safe key/tab codecs (`toFungusFlowchartTabId`, `encodeFungusVariableKey`, `decodeFungusVariableKey`), and linear batch `applyDeltas` write-back.
- [save-codecs] Projected non-finite JS numeric scalars (`Infinity`, `-Infinity`, `NaN`) as read-only string fields and blocked write-back mutations across JSON save dialects.

---

## [L.O.E] - 2026-12-16

That's dry, the changelog down there.
This is quite of a big release so I kinda want to say something, but I don't think I have much stuff to brag about.

I love Yakishio Lemon.

So yeah, I moved on from a monorepo, it should be easier to scale from now on too. I might be adding more addons wrapping well known tools soon.
Hope you found it great.

---

## [3.0.0] - 2026-12-16 — released

### What Changed
- Added the Add-ons Manager and Marketplace for community tools.
- Added Pinned Add-ons quick toggles inside game card menus.
- Added task add-on actions with a progress drawer and encrypted credential storage.
- Added persistent add-on data folders and custom paths for external tools.
- Moved XUnity.AutoTranslator and Chromium background run to Marketplace add-ons with auto-migration.
- Removed built-in Pre-Translate and built-in Win32 background-run support.
- Updated app update and language-pack links to the yumeshelf GitHub organization.

### For the Nerds
- [addons] Added headless `@yumeshelf/addons` workspace package (`packages/yume-addons/`) covering versioned `AddonManifest` parsing, SSRF-guarded registry/installer, ZIP64 streaming `ZipExtractor` with disk-space pre-checks, 4-phase shim lifecycle with `shimRoot`/`shimTemplates` and crash recovery, `CompanionSupervisor` with reserved `YUMESHELF_*` launch env contract, FIFO `TaskRunnerService` with MultiOS process-tree cancellation, persistent `addon-data/<addonId>/` storage, opt-in `externalExecutable` binding, and headless catalog/session/doc/request coordinators.
- [addons] Added thin Electron host layer (`AddonHostService`, `AddonsIpcController`, and multi-tenant `AddonCredentialVault` using `safeStorage` with env-only injection and output scrubbing) wiring `@yumeshelf/addons` to IPC, native file pickers, active-game locks, and guarded `autoUpdate`.
- [engine] Added `evaluateEngineCompatibility` and `matchesEngineCompatibility` (`packages/yume-engine/src/rules/compatibility.ts`) for profile, variant (`mono`/`il2cpp`), and architecture (`x86`/`x64`) matching.
- [playtime] Extracted headless playtime tracking, journaling, and session orchestration into `@yumeshelf/playtime` (`packages/yume-playtime/`), relocated the Rust `playtime-helper` crate under `packages/yume-playtime/native/`, and wired FIFO/LIFO add-on launch/termination hooks.
- [library-state] Added normalized per-game `game.addons` persistence with rescan preservation, uninstall pruning across active and archived libraries, and one-way `schemaVersion` `3 -> 4 -> 5` migrations converting `runInBackground` (Chromium/NW.js engines) and `autoTranslate` (Unity) into `game.addons` entries with conditional startup auto-install.
- [breaking] Removed the legacy C++ background-run injector (`native/background-injector/`), `toggle-run-in-background` IPC/preload wiring, `src/main/translation/`, and Pre-Translate UI (`TranslationSyncBanner`), shifting XUnity.AutoTranslator and Chromium background running to Marketplace add-ons.
- [ui] Added 4-tab `AddonsManagerModal` (Marketplace with official `yumeshelf/*` Discover pinning, per-game tab, installed list, and detail/settings/credentials/license/Raw JSON views), `FloatingTaskDrawer`, `AddonTaskInputModal`, width-constrained inline `Pinned Add-ons` section inside `GameCard`, and shared `MarqueeText` hover-marquee helper across all 5 locales.
- [release] Updated GitHub repository and publish owner URLs from `loerei/YumeShelf` to `yumeshelf/YumeShelf` across `package.json`, updater, language packs, renderer, release scripts, and CI workflows.

---

## [2.11.1] - 2026-12-14 — released

### What Changed
- Fixed some Save Editor labels staying untranslated in mixed-language saves.
- Automatically clears previously untranslated cache entries on load.

### For the Nerds
- [translator] Grouped translation batch items by Unicode script bucket (`classifyScriptBucket`) before chunking in `TranslationPipeline` so Latin labels do not share chunks with CJK, Kana, Hangul, or other scripts and mislead provider auto-detection.
- [save-editor] Added `isSuspiciousIdentityTranslation` guard in `TranslationPipeline` and `FileTranslationCache` to avoid caching untranslated non-target-script identity responses (`source === translated`) and to self-heal poisoned v2 cache files on load.

---

## [2.11.0] - 2026-12-13 — released

### What Changed
- Show unowned items, equipment, variables, and switches in standard RPG Maker saves.
- Fixed loading RPG Maker MZ plugin saves with a `.rpgsave` extension.

### For the Nerds
- [save-codecs] Synthesized named unowned/unset catalog entries (`items`, `weapons`, `armors`, `variables`, `switches`) from RPG Maker MV/MZ `data/*.json` and RGSS (XP/VX/VX Ace) `Data/*.rxdata|rvdata|rvdata2` metadata when backing save containers exist, keeping config, global, and generic saves unpolluted.
- [save-codecs] Updated `applyRpgMakerDelta` and `applyRpgMakerRgssDelta` to truncate inventory counts to integers, delete keys when set to `<= 0` (including `RubyHash` entries in RGSS), and initialize missing inventory containers on positive writes.
- [save-codecs] Added `RpgMakerMzSaveCodec.sniff` (RFC 1950 zlib header check for raw binary and UTF-8 pako-string payloads) to route MZ-encoded `.rpgsave` files to `rpg-maker-mz`, and forwarded `rawData`, `jsonData`, and `options` through `RpgMakerMzFormat.match` and `RpgMakerMvFormat.match`.
- [release] Added `.changes/` changelog fragment workflow (`scripts/changes.js`), deterministic SemVer planning (`npm run changes:plan`), and a PR changelog gate.

---

## [2.10.0] - 2026-12-08 — released

### What Changed
- Added Save Editor support for Unity Utage saves.
- Fixed Save Editor number inputs keeping **Save Changes** locked while typing.

### For the Nerds
- [save-codecs] Added headless `UnityUtageSaveCodec` (`packages/yume-engine/src/save-codecs/unity-utage.ts`) and `extractUnityUtageSchema` / `applyUnityUtageDelta` (`packages/yume-engine/src/save-codecs/schema/unity-utage.ts`) supporting Utage zero-preserving XOR, 11-bit LZSS, .NET `BinaryReader`/`BinaryWriter` framing (`Save` v10+ and `Syst` v4), lossless passthrough for untouched `BinaryBuffer` sections and PNG thumbnails, and header-only prefix sniffing ahead of `unity-es3`.
- [save-editor] Added `UnityUtageFormat` (`src/main/save-editor/formats/unity-utage.ts`) registered ahead of `unityEs3` in `SaveDataEngine`.
- [ui] Updated `NumberInput` (`src/renderer/save-editor/components/inputs/SaveFieldInputs.tsx`) to emit valid numeric and arithmetic-expression values live in `onChange` while preserving in-progress drafts (`-`, `12.`, `100+50`) until blur or Enter.

---

## [2.9.0] - 2026-12-07 — released

### What Changed
- Added a **Check for updates** button in Settings > Updates so you can check for new app versions manually, even when automatic updates are turned off.
- Fixed the Settings panel scrollbar sitting slightly inset from the right border.

### For the Nerds
- [updates] Exposed `checkForAppUpdate` (`update:check` IPC) in `src/preload.ts` and `src/shared/types/ipc.d.ts`, and wired manual update checking with in-flight deduplication and inline status feedback (`up-to-date`, `available`, `offline`, `unsupported` with Releases fallback link, and `error`) in `SettingsUpdatesTab` and `SettingsModal`.
- [ui] Reset `scrollbar-gutter: auto` on `.settings-body` (`src/styles/settings.css`) so the inherited `.modal-body` `scrollbar-gutter: stable` does not reserve an extra 10px gap beside `.settings-scroll-body`'s scrollbar.

---

## [2.8.0] - 2026-12-07 — released

### What Changed
Don't want to set up API keys or hit rate limits just to translate save labels?
- Added offline translation (Bergamot) in Settings > Save Editor (no API key or internet needed after downloading models), including Russian and Portuguese pairs and better automatic language detection for Spanish, Portuguese, German, and French.
- Added Save Editor support for standard Unreal Engine (`.sav`) saves.
- Supports more encrypted Unity saves and better save folder detection for Unity games.
- Fixed some saves missing fields in the Save Editor and false password prompts on some Unity saves.

### For the Nerds
- [save-codecs] Added `UnrealGvasSaveCodec` (`unreal-gvas`) supporting legacy GVAS v2 and UE5.4+ GVAS v3 (`FPropertyTypeName`), containers, lossless `__rawBase64` retention, pre-extension `"GVAS"` magic sniffing ahead of Wolf `.sav`, and modular `extractUnrealGvasSchema` / `applyUnrealGvasDelta`.
- [save-codecs] Added `UnityAesJsonSaveCodec` (`unity-aes-json`) and `extractUnityStringLiterals` (IL2CPP `global-metadata.dat` + Mono `#US` heap) to auto-discover AES-CBC/ECB keys from Unity string literals and preserve JSON formatting on round-trip.
- [save-codecs] Replaced flat generic-JSON schema extraction and delta updates with recursive `extractGenericJsonSchema` and delimiter-safe `applyGenericJsonDelta` (`generic-json.ts`) across `pure-json`, `keyed-json`, `unity-binary-formatter`, `generic`, and `unity-aes-json`; updated `UnityEs3SaveCodec.sniff` to reject 16-byte-aligned plain text buffers.
- [save-editor] Added `UnrealGvasFormat` ahead of `RpgWolfSavFormat` (forwarding `rawData`, `jsonData`, and `options` in `RpgWolfSavFormat.match()`), added `UnityAesJsonFormat` with an `mtime`-invalidated `unityAesKeyCache`, and forwarded `AbortSignal` through `SaveDataEngine.loadSave` and `writeSave`.
- [bergamot] Added pinned 18-pair manifest (including verified `ru-en`, `en-ru`, `pt-en`, `en-pt` pairs) and direct/pivot route planner (`packages/yume-translator/src/bergamot/model-manifest.ts`), streaming SHA-256 verified downloader/storage manager with HTTPS host allowlist and atomic swap/rollback (`model-manager.ts`), and `detectBergamotSourceLang` with NFC normalization, Vietnamese-exclusive diacritic detection, and Latin-script scoring (`es`/`pt`/`de`/`fr`).
- [translator] Extracted headless Bergamot core into `@yumeshelf/translator/bergamot` (`packages/yume-translator/src/bergamot/`) with dual ESM/CJS builds and thin Electron host adapters in `src/main/save-editor/bergamot/`.
- [worker] Added isolated Electron `utilityProcess` Marian WASM worker (`bergamot-worker.ts`, `MAX_LOADED_MODELS = 2` LRU, `app.asar.unpacked` resolution), 4-state `BergamotWorkerHost`, and `BergamotTranslationProvider` wired into `SaveEditorTranslationOrchestrator` and `asarUnpack`.
- [ipc] Added `translation-error-wire.ts` error codec, `BergamotIpcController` (`bergamot.controller.ts`) with 6 channels, 10 Hz progress throttling, concurrency/unload locks, and `sanitizeUserPaths`, plus typed preload bindings (`src/preload.ts`, `src/shared/types/ipc.d.ts`).
- [renderer] Added `useBergamotModels.ts`, `BergamotModelPanel.tsx`, alias-searchable `BergamotLanguageCombobox.tsx`, and hover-scrolling `MarqueeSelect.tsx` in Settings > Save Editor with Quick Install batch queue, collapsible `Installed & Active Models`, two-step delete confirmation, wire error decoding in `SaveEditorSearchBar.tsx`, and 5-locale parity (`en`, `ja`, `zh`, `vi`, `en.sample`).
- [resolver] Updated `resolveUnitySave` and `rankSaveCandidates` in `@yumeshelf/engine` to detect Unity + Utage portable (`<exeDir>/Utage/Save*`) and `LocalLow` (`Save*`) folders, recognize extensionless Utage saves (`save0..N`, `saveAuto`, `system`), scan `<exeDir>`, `<Data>/`, and `<Data>/StreamingAssets/` against `SAVE_DIR_NAMES`, and award a populated-folder ranking bonus over empty or `Player.log`-only folders.
- [deps] Upgraded `electron` (`29.4.6` -> `^45.6.1`), `typescript` (`6.0.3` -> `^7.0.2`), `tsup` (`8.5.1` -> `^9.0.0`, native `tsc --emitDeclarationOnly` declarations), `@types/node` (`^26.6.11`), `argparse`, `dotenv`, `fs-extra`, `concurrently`, and 13 patch/minor dependencies; raised `engines.node` to `>=22.12.0`, migrated `webContents` `console-message` listeners to Electron 35+ event properties, and removed unused `web-tree-sitter`, `@types/dotenv`, `@types/electron`, and `lodash.isequal`.
- [engine/ci] Refactored `safeJsonParse` and `sanitizeDeep` to iterative DFS for Node 26 compatibility, upgraded GitHub Actions workflows (`test.yml`, `release.yml`, `sonarcloud.yml`) to Node 26 and latest action major versions, switched `release.yml` to `pnpm exec electron-builder` with fail-fast Windows build and `if-no-files-found: error`, and isolated `save-editor.controller.test.ts` from the Electron binary.

---

## [2.7.0] - 2026-12-06 — released

### What Changed
Did you hit **429: Too Many Requests** trying to translate your save?
You can now use either
- Azure Translation API
- DeepL API
- Or LLMs
For Save Translations,
Configurable in Settings>Save Editor.

### For the Nerds
- [settings] Added `SettingsSaveEditorTab` (`src/renderer/components/modals/SettingsSaveEditorTab.tsx`) with overflow-safe tokenized CSS (`src/styles/settings.css`), `aria-disabled` pending guards, ref-based focus handoff (`Clear Key` -> key input, `Clear Cache` <-> `Confirm`/`Cancel`), `testSeqRef` stale-probe protection, IME Enter guard, and session-memory keyring warning banner; wired into `SettingsModal.tsx` and trimmed `autoAllowLargeSaves` from `SettingsSystemTab.tsx` with 100% key parity across `en`, `ja`, `zh`, `vi`, and `en.sample` locales.

---

## [2.6.1] - 2026-12-06 — released

### What Changed
- Fixed game playtime, custom names, favorites, and settings getting wiped if a drive was temporarily disconnected, a folder scan failed, an antivirus quarantined a game `.exe`, or a non-English game folder was renamed.
- Fixed playtime getting lost or double-counted when closing a game while YumeShelf was scanning, editing game details, or installing an app update.
- Fixed library path changes or temporary folder removals wiping saved game history and categories, and fixed renames reverting when launching another version of the same game.
- Fixed rare database corruption on sudden power loss or crashes by flushing writes to disk and keeping an automatic backup copy.

### For the Nerds
- [storage] Added `fsync` (`handle.sync()`), single-serialization `writeAtomicJsonWithBackup`, `quarantineCorruptFile`, and `readJsonWithBackupRecovery` in `src/main/core/shared-io.ts`, integrated rolling `.bak` recovery and post-load `ENOENT` degraded guards in `src/main/library-state/index.ts` and `src/main/category-state/index.ts`, and bumped `CURRENT_SCHEMA_VERSION` to `3` (`archivedGames`, `committedSessionIds` via `migrationM2to3`).
- [playtime] Converted `native/playtime-helper/src/main.rs` to a journal-only writer (`status: "pending_commit"`) using monotonic `std::time::Instant`, `EBUSY`/`EPERM` rename retry, and 5 MB rotating sanitized logs (`append_log_with_limit`); serialized `refreshSessions` and `launchTrackedGame` via `sessionQueue` in `src/main/playtime-session-manager.ts`, added idempotent `sessionId` deduplication and 4-tier + archive resolution in `finalizeTrackedSession`, and quarantined unmatched journals under `playtime-sessions/unmatched/`.
- [library-state] Added `collectGameCandidatesDetailed` (`hadRootError`, `unreadableDirs`) in `scanner.ts`, upgraded `normalizeComparableText` to Unicode NFC (`\p{L}\p{N}`) with `buildArchiveRestoreMap` in `continuity.ts`, implemented soft-archival/auto-restoration, `sourceGameKey` concurrent merge, and `runnerConfig` preservation in `loader.ts`, added non-destructive `archiveOrphans` + `rewritePathPrefix` across `config.ts` and `migrations.ts`, and unified logical-group propagation, `serializedQueue` wrapping for `toggleAutoTranslate`, `isDegraded()` guards, and rollback across `actions.ts`.

---

## [2.6.0] - 2026-12-05 — released

### What Changed
- Added Unity Easy Save 3 (ES3) `.dat` save file discovery, renaming, and editing alongside `.es3` and extensionless Unity saves while filtering out non-ES3 binary `.dat` files.
- Added automatic ES3 password extraction from IL2CPP `global-metadata.dat` (`il2cpp_data/Metadata/` and `Managed/Metadata/`) when `ES3Defaults` or Mono assemblies are absent.
- Added read/write support for ES3 saves containing non-string dictionary keys (such as `Dictionary<Vector2Int, T>` object keys, array keys, and boolean/null keys), preserving unquoted key wire syntax on save.

### For the Nerds
- [engine] Added Stage 2b (`il2cpp-metadata`) ES3 password literal extraction in `packages/yume-engine/src/save-codecs/es3-key-extractor.ts` with `DEFAULT_MAX_METADATA_BYTES` (32 MiB), `ExtractEs3PasswordOptions.maxMetadataBytes`, deterministic `(length, dataIndex)` / `(dataIndex, length)` table layout auto-detection, guarded `debug` telemetry, and `AbortSignal` cancellation.
- [engine] Upgraded `UnityEs3SaveCodec` (`packages/yume-engine/src/save-codecs/unity-es3.ts`) with a linear-time `O(N)` stack-based non-string key normalizer (`normalizeEs3Json`), `ES3_WIRE_META` raw-key tracking (`serializeEs3Json` with cycle/depth guards and `JSON.stringify` edge-case parity), and case-insensitive `options.engine` sniffing.
- [engine] Added `isNonEs3BinaryMagic` (`packages/yume-engine/src/save-codecs/binary-magic.ts`) and `isUnitySniffableSaveName` (`packages/yume-engine/src/save-codecs/index.ts`, exposed on `YumeEngine`) to scope `.dat` candidate detection strictly to Unity (`GZip`, `{...}` JSON, or 16-byte-aligned encrypted payloads) while excluding `.NET BinaryFormatter`, `SQLite`, `UnityFS`/`UnityWeb`/`UnityRaw`, `ZIP`, `RGSSAD`, Ruby Marshal, Flash `LSO`, and `GVAS`.
- [save-editor] Updated `SaveDataEngine` (`src/main/save-editor/engine.ts`) with `isUnityEngine()` and `YumeEngine.isUnitySniffableSaveName()` across `listSaveFiles()`, `renameSave()`, and `assertUnitySniffedCandidate()` for symmetric `.dat` listing and rename parity.

---

## [2.5.0] - 2026-12-04 — released

### What Changed
- Added native read/write support for RPG Maker XP (`.rxdata`), VX (`.rvdata`), and VX Ace (`.rvdata2`) save files in the Save Editor, preserving Ruby classes, `RPG::Table`/`Color`/`Tone` payloads, and shared object references.
- Added automatic variable, switch, item, weapon, armor, and game title labeling for RGSS games from both loose `Data/` folders and encrypted `Game.rgssad` / `Game.rgss2a` / `Game.rgss3a` archives.

### For the Nerds
- [engine] Added hardened zero-dependency Ruby Marshal 4.8 `loadAllRubyMarshal`/`dumpAllRubyMarshal` (`packages/yume-engine/src/save-codecs/ruby-marshal.ts`) adapted from MIT `@hyrious/marshal` with bounds/allocation guards, cycle/depth limits, `isDangerousKey` filtering, and `shouldCancel` support.
- [engine] Added `RpgMakerRgssSaveCodec` (`packages/yume-engine/src/save-codecs/rpg-maker-rgss.ts`) and schema projection (`packages/yume-engine/src/save-codecs/schema/rpg-maker-rgss.ts`) preserving multi-stream Ruby object graphs via `RGSS_WIRE_META` (`Symbol.for('yumeshelf.rpgMakerRgssWireMeta')`), plus seek-only `RgssArchiveReader` (`rgss-archive.ts`) and `loadRpgMakerRgssMetadataWithSource` (`rpg-maker-rgss-metadata.ts`).
- [save-editor] Added `RpgMakerRgssFormat` (`src/main/save-editor/formats/rpg-maker-rgss.ts`) with `WeakMap`-scoped bounded LRU metadata caching (`MAX_RGSS_METADATA_CACHE_ENTRIES = 16`) and `mtimeMs` invalidation, and extracted `resolveCandidateDataDir()` in `src/main/save-editor/index.ts` to support case-sensitive `Data/` lookup on POSIX alongside `www/data`.
- [renderer] Added `@hyrious/marshal` and `rpgm-archive-decrypter` credit cards in `AboutContent.tsx` with localized descriptions across `en`, `ja`, `zh`, and `vi`.

---

## [2.4.0] - 2026-12-03 — released

### What Changed
- Added native read/write support for Unity Easy Save 3 (`.es3` and extensionless) save files in the Save Editor, with local password extraction and an inline password prompt for encrypted saves.
- Added native read/write support for Adobe Flash `.sol` (Local Shared Object) save files in the Save Editor.
- Added Copy JSON, Export JSON, and AI Patch in the Save Editor so you can share save fields with an AI and paste bulk edits right back in.
- The Save Editor will not bully your eyes anymore when there are saves with long names

### For the Nerds
- [engine] Added `UnityEs3SaveCodec` (`packages/yume-engine/src/save-codecs/unity-es3.ts`) supporting unquoted numeric dictionary keys, `{"__type", "value"}` wrappers, GZip compression, AES-128-CBC (`PBKDF2-HMAC-SHA1`) round-trips, typed `ES3_KEY_REQUIRED` / `ES3_KEY_INVALID` errors, and local `ES3Defaults` / Mono assembly key extraction (`packages/yume-engine/src/save-codecs/es3-key-extractor.ts`), plus extensionless ES3 content sniffing for Unity save directories.
- [save-editor] Bumped `library.json` schema to `V2` (`StoredGameRecord.es3Password` excluded from `GameEntry`), added mtime-scoped auto-key caching with verify-before-commit persistence and `clearSaveEs3Password` IPC, and added the inline ES3 password prompt in `SaveEditorContent.tsx` with 5-locale parity (`save_editor_es3_key_*`).
- [engine] Added `FlashSolSaveCodec` (`packages/yume-engine/src/save-codecs/flash-sol.ts`) supporting Adobe LSO (`0x00BF...TCSO`) AMF0/AMF3 decoding and canonical reference-table re-encoding with wire-type metadata preservation (`Date`, `int29`, traits, arrays, and opaque binary fallbacks), schema projection (`packages/yume-engine/src/save-codecs/schema/flash-sol.ts`), and multi-game `localhost` scoping in `resolveFlashSave()`.
- [save-editor] Added `FlashSolFormat` (`src/main/save-editor/formats/flash-sol.ts`) and registered it in `SaveDataEngine`.
- [save-editor] Added `buildSaveFieldsExportJson()`, `save-editor:export-json` IPC (defaulting to the active save folder), `save-patch-dsl.ts` (Line DSL + JSON object validation), and `SaveEditorAiDialog` with 5-locale parity.
- [save-editor] Stacked field IDs above labels across `SaveFieldRow` and `CheckboxSwitch`, added a `Truncate fields` toggle in `SaveEditorFilterBar`, and moved vertical row spacing to `useVirtualizer({ gap: 16 })` with layout-scoped `getItemKey` and `Math.ceil` measurement in `SaveEditorContent`.

---

## [2.3.2] - 2026-11-28 — released

### What Changed
- Fixed the Update Review modal (sorry for terrorized your eyes if you updated to 2.3.0 or 2.3.1 earlier)

### For the Nerds
- [renderer] Added standalone `UpdatesReviewModal` registered in `OverlayProvider` (`'updates-review'`) and mounted in `App.tsx`, keeping `NotificationProvider` decoupled via `useOptionalOverlay()`.
- [renderer] Added pure React `MarkdownLite` component with `http:`/`https:` URL protocol allowlisting and `openExternalUrl` routing (no raw `innerHTML` or `dangerouslySetInnerHTML`).
- [renderer] Wired `UpdateNotificationCard` to `useLocaleStrings()`, restricted `Don't show again` (`scheduleInstallOnNextLaunch`) to `phase === 'ready'`, made `Review updates` the primary action on `phase === 'available'` when release notes are present, and removed dead `#app-update-review-section` markup from `LanguagePackModal`.

---

## [2.3.1] - 2026-11-28 — released

### What Changed
- New Settings UI.
- Fixed some awkward UI translation.
- Fixed the YumeShelf app icon not appearing in the About & Credits dialog on packaged builds.
- Hidden incomplete Categories management UI behind the `Expose Beta Options` setting (the Library tab displays `Library` by default).

### For the Nerds
- [settings] Redesigned `SettingsModal` (`min(820px, 90vw)` x `min(600px, 82vh)`) with a vertical WAI-ARIA `tablist` sidebar, continuous scroll-spy container, `.favorites-separator` section dividers, and `<= 900px` responsive collapse, extracting `SettingsMascotTab`, `SettingInfoTooltip`, and shared `AboutContent` while keeping `AboutModal` as a wrapper (PR #341).
- [i18n] Added `settings_tab_library_only`, `settings_tab_system_only`, `settings_tab_mascot`, `settings_tab_about`, and 5 `setting_*_info` keys with 100% schema parity across `en`, `en.sample`, `ja`, `zh`, and `vi`, and replaced machine-translated or inconsistent strings across all 4 language packs.
- [renderer] Bundled `src/assets/yumeshelf_icon.png` via ES module import in `AboutModal` instead of a static `./assets/yumeshelf_icon.png` string so Vite emits it into `dist/renderer/assets/`.
- [settings] Gated the Categories section in `SettingsLibraryTab` and the `'Library & Categories'` tab label in `SettingsModal` behind `exposeBetaOptions` (PR #339).
- [renderer] Unified modal ownership and `Escape` dismissal coordination inside `OverlayProvider` (`'delete-game'` payload, `registerDismissHandler`, `useOptionalOverlay`, IME composition guard), delegated `modalType` through `Modal` and all app dialogs, and removed `pendingDeleteGame` local modal state from `AppShell`.
- [renderer] Decomposed `SettingsModal` into pure-presentational `SettingsGeneralTab`, `SettingsUpdatesTab`, and `SettingsSystemTab` components while keeping modal-lifetime storage and `MascotProvider` bindings in `SettingsModal`, and extracted `useLibraryActions` (`recalculateAfterGameDeletion`, `isDeletingGameRef` re-entrancy latch, `sanitizeUserPaths` diagnostics) out of `App.tsx`.
- [ipc] Eliminated all remaining `any` signatures across `ElectronAPI` (`src/shared/types/ipc.d.ts`) and `src/preload.ts`, and aligned `renameCategory` / `setAutoLaunch` call sites in `SettingsModal`.
- [save-editor] Replaced `document.querySelector` shortcut lookups in `SaveEditorApp` with `searchInputRef` (`SaveEditorSearchBar`) and `saveButtonRef` (`SaveEditorFooter`), surfaced sanitized `console.warn` diagnostics and `onStorageError` callbacks from `writePinnedIds` in `save-editor-store.ts`, and documented global CSS deferral guardrails in `src/style.css`.

---

## [2.3.0] - 2026-11-27 — released

### What Changed
- Versioning: YumeShelf follows Semantic Versioning (SemVer) from 2.3.0 onward.
- Smoother library and Save Editor UI: rebuilt the main interface and Save Editor so large game libraries and save files with thousands of variables scroll and filter without UI freezes.
- Standalone Save Editor window: the Save Editor now runs in its own dedicated window with unsaved-change protection and instant search filtering, so editing saves does not block or clutter the main library.
- Safer save editing and translation: save file parsing and delta writes now happen outside the UI thread, and batch variable translation runs in background chunks with progress and cancellation instead of locking up the screen.
- Sticky section headers in the All tab: while scrolling through long sections like Variables or Switches, the current section header stays pinned at the top and gets pushed out by the next section as you scroll. Clicking it collapses the section and scrolls back to its header, while Expand All / Collapse All stay fixed above the list.
- Softer Save Editor transitions and full localization: loading a save file or expanding a section now fades in instead of snapping in, and all Save Editor controls, modals, and status messages follow the selected app language.
- Quick search shortcut (`Ctrl+F` / `Cmd+F`): pressing Ctrl+F (or Cmd+F on macOS) focuses and selects the search bar in both the main library and the Save Editor so you can filter without clicking.
- Search launch & double-click: double-clicking (or pressing Enter on) a search result launches the game with the launch toast while keeping the search dropdown open, and single-clicking selects the row with visual feedback.
- Sort by Folder view: added a `By Folder` sort mode with top shelf tabs (All Folders, Favorites, and each library root), collapsible folder sections with Expand All / Collapse All controls, inline folder alias renaming (click or press `F2`), and direct manual game addition inside empty folders.
- Save Editor nested folders, large saves, and cleaner backups: fixed opening saves for games inside nested library subfolders, added a 64 MB warning with an inline `Proceed anyway` prompt and `Always Allow Large Saves (>64 MB)` setting (default Off), and moved `.bak` backups into a `.yumeshelf-backups` subfolder.
- Save Editor quick math and undo: click the save folder path to open it in File Explorer, click a field's change badge (or press Ctrl+Z when no new edits remain) to revert it, and type simple +, -, *, / expressions into number fields (with an inline red warning on division by zero or invalid syntax that reverts on click).
- Yume-chan is now less laggy.

### For the Nerds
- [renderer] Rebuilt the main renderer (`src/renderer/`) in React 19 with strict TypeScript, replacing imperative DOM modules and legacy dual-FLIP animations with declarative components, `useSyncExternalStore` state bridging, portal overlays, and a multi-page Vite build (`index.html`, `save-editor.html`).
- [engine] Extracted headless save schema discovery and surgical delta application (`NormalizedSaveDto`, `SaveUpdatesPayload`) into `@yumeshelf/engine`, enforcing a build-time guard (`ban-engine-runtime-in-renderer`) so renderer bundles import engine types only.
- [save-editor] Migrated the Save Editor to a standalone Electron window (`SaveEditorApp`) with virtualized table rendering (`@tanstack/react-virtual`), typed draft inputs with focus continuity, chunked translation batching, and a persistent save footer.
- [save-editor] Split the virtualized list into a dedicated scroll viewport (`.save-editor-scroll-viewport`) below `.all-tab-controls`, added a single-slot sticky active section header (`.save-section-sticky-overlay`) driven by `rowVirtualizer.measurementsCache` with direct DOM `translateY` push-off and collapse scroll-back, added fade-in transitions on file load and section expand (`prefers-reduced-motion` aware), added shared `useFindShortcut` (`Ctrl+F` / `Cmd+F`) handling across `SearchBar` and `SaveEditorApp` to focus and select the search input outside open dialogs, and added 44 `save_editor_*` locale keys with parity across all 5 language packs.
- [ipc] Contracted `save-editor:load-data` and `save-editor:write-data` IPC boundaries to pure DTO/delta payloads, moved translation network calls behind a main-process membrane, removed `save-editor:update-mapping`, and tightened CSP in both HTML entrypoints to `connect-src 'self'`.
- [tooling] Decommissioned 22 legacy procedural Save Editor files (69 legacy frontend files removed across the migration), eliminated all `@ts-nocheck` directives across `src/` (enforced by zero-tolerance `verify:no-ts-nocheck`), and expanded Vitest + Testing Library coverage across renderer and main-process modules.
- [search] Connected `AppShell.handleLaunch` to localized `launching_game` `ToastPill` feedback, switched `SearchBar` result launching to `onDoubleClick`/`Enter` (ignoring key-repeat) with single-click visual feedback while keeping the dropdown open, and guarded against Windows TSF IME `1 -> 0 -> 1` composition flashes.
- [library] Added `By Folder` (`folder`) view mode on top of an extracted `FlatLibraryGrid` seam in `LibraryGrid`, backed by pure section projection (`library-sections.ts` with `subsumeLibraryPaths` ancestor grouping and macOS NFC/NFD normalization), `ShelfTabs` (roving `tabIndex`, zero-favorite fallback, overflow chevron tracking), and `FolderAccordion`/`FolderSection` (`inert` collapsed grids and versioned `UiStorageAdapter` persistence).
- [library] Added `FolderTitle` (single-click / `F2` inline rename synced to `currentLibraryConfig`) and `EmptyFolderPrompt` (manual executable ingestion with `getGames()` + `annotateGamesForDisplay` refresh and post-commit focus handoff), moved canonical `GameEntry`/`LibraryConfig` types into `src/shared/types/game.ts`, and added 22 folder-sort/error keys across all 4 locales (`en`, `ja`, `zh`, `vi`) plus `en.sample.json`.
- [dnd] Rebuilt drag-and-drop reordering for folder tabs, library cards/stacks, and Settings library paths on `@dnd-kit` (`@dnd-kit/core`, `@dnd-kit/sortable`) with path-subsumption validation, monotonic commit-sequence guards, and optimistic rollback.
- [library] Rebuilt non-drag WAAPI card layout FLIP animations gated against active drags, and disabled accidental text selection across `#game-grid-wrapper` while keeping rename inputs selectable.
- [save-editor] Unified `SaveEditorIpcController` `gameKey` segment validation to accept nested `/` paths and segment-edge whitespace while rejecting traversal and prototype keys, restored the 64 MB default ceiling with an opt-in `autoAllowLargeSaves` setting (default `false`) and inline recovery prompt (`SAVE_TOO_LARGE` IPC contract, localized across all 5 language packs), and isolated `.bak` backups inside `<saveDir>/.yumeshelf-backups/` with post-rename target backup purging.
- [save-editor] Unified standalone Save Editor tooltip skinning and theme initialization via `TooltipProvider` and `applyTheme()`, wired `SaveFolderBar` path clicks to `save-folder:open`, made `SaveFieldRow` delta badges clickable to revert with input focus retention, and added a recursive-descent arithmetic evaluator (`+`, `-`, `*`, `/`, parentheses) with inline error-revert badges and 2-tier `Ctrl+Z` undo to `NumberInput`.
- [mascot] Migrated the mascot widget, context menu, bonk/recovery FSM, and `localStorage` persistence into declarative React 19 (`mascot-domain.ts`, `MascotProvider` with selector-isolated `useSyncExternalStoreWithSelector` hooks and `<BonkImpactLayer />` portal, and `MascotWidget`), deleting `src/renderer/mascot-widget.ts` and `window` `CustomEvent` coupling; restored Hide-and-Seek (`<MascotCard />`, `LibraryGrid` `MascotGridSlot`, `ShelfTabs` `hasVirtualFavorite`, `SearchBar` locate/bonk reactions, and live `SettingsModal` sync).

---

## [L.O.E] - 2026-11-19

My calendar is packed lately, I just finished GCI World so I guess I'll have more time soon. School is still heavy so don't expect much until Jan tho.

---

## [2.2.9] - 2026-11-17 — released

### What Changed
- Mascot scale default: changed the default mascot scale to 30% for a cleaner look.

### For the Nerds
- [mascot] Updated default `yumeshelf_mascot_scale` to `30` in `src/renderer/settings.ts` and `src/renderer/mascot-widget.ts`, and adjusted default input values and labels in `src/index.html`.

---
## [2.2.8] - 2026-09-26 — released

### What Changed
- Add games manually: if you have a standalone game or non-standard folder that auto-scan skips, you can now add it directly through the file picker without moving files around.
- Rename folder aliases without losing categories: you can assign custom display names to library folders, and reorganizing or removing parent folders won't wipe your custom category tags.
- Sibling favorite sync: toggling favorite on a game now syncs across all instances or alternative launchers of that same title instead of desyncing.

### For the Nerds
- [storage] Added schema versioning (`schemaVersion: 1`) and a linear migration runner (`runStorageMigrations`) with single-flight mutex locking and automatic category state rollback on failure.
- [storage] Migrated database keys to relative canonical paths (`migrationM0to1`), resolving multi-nested wrapper directories and remapping category assignments without losing orphaned records.
- [library-state] Implemented pure-string path subsumption with root containment checks and cross-platform path normalization across Windows, Linux, and macOS.
- [library-state] Added folder alias configuration with persistent tombstone bookmarks, keeping category associations intact when library paths are detached.
- [library-state] Added multi-instance favorite toggling synchronized across sibling records sharing the same logical game identity.
- [library-state] Added manual game registration pipeline with executable validation, macOS `.app` bundle binary extraction, and metadata merging.

---

## [2.2.7] - 2026-09-23: macOS Beta, Faster Auto-Updates & TINC Save Support — released

### What Changed
- macOS Beta build: added an experimental Universal build (`.dmg` and `.zip`) that runs on both Apple Silicon and Intel Macs. It is not signed with an Apple Developer certificate, so Gatekeeper will block it on first launch. Run `xattr -cr /Applications/YumeShelf.app` in Terminal to clear quarantine. Report any crashes or quirks on GitHub Issues.
- Support for encrypted TINC saves: you can now edit 2-tier AES-256-CBC encrypted saves (used by Chrono Ecstasy and other TINC games) directly in the Save Editor without external tools.
- Faster, reliable auto-updates: update downloads no longer stall or choke near 97%. Swapped chunked Range requests for single sequential streams to avoid CDN rate limits (this takes effect for future updates downloaded by 2.2.7 onwards; updating to 2.2.7 itself still runs through your current version's downloader).

### For the Nerds
- [mac] Added macOS Universal build workflow in `.github/workflows/release.yml` with dual-target compilation (`aarch64-apple-darwin`, `x86_64-apple-darwin`) merged via `lipo -create` in `scripts/ensure-playtime-helper-universal.js`. Added `macos-14` runner to `.github/workflows/test.yml`.
- [mac] Added `ForMacBeta.txt` instruction sheet directly to release assets, isolated from `.sha256` checksum calculation.
- [engine] Implemented `TincDoubleAesJsonSaveCodec` in `@yumeshelf/engine` with outer container AES-256-CBC, inner string value AES-256-CBC, dynamic IV derivation, and raw plaintext exemptions (`data_ownedItems`, `data_userTierData`).
- [save-editor] Added `tinc-double-aes-json` adapter in `src/main/save-editor/formats/` with sanitized options passing across IPC.
- [renderer] Implemented `TincDoubleAesJsonEngine` in `src/renderer/save-editor/engines/` scoping editable variables and switches strictly to `data_*` properties.
- [nsis-updater] Switched from 8-connection Range chunks to single-stream downloading with in-flight streaming SHA-512 calculation and a stall watchdog timer.
- [tests] Added test coverage across `headless-save-codecs.test.ts`, `save-editor-contracts.test.js`, `macos-packaging.test.js`, `release-artifacts.test.js`, and `playtime-helper-paths.test.js`.

---

## [2.2.6] - 2026-09-10: Fixed Library Wiping Bug While Playing — released

### What Changed
- Fixed library wiping bug while playing: your library, favorites, and categories will not get wiped anymore if you leave YumeShelf open while playing games.

### For the Nerds
- [core] Added `writeAtomicJson` with unique high-entropy temporary file tokens, Windows EBUSY/EPERM retry policies, and atomic filesystem rename in `src/main/core/shared-io.ts`.
- [core] Added `readJsonWithRetry` with fast-fail ENOENT handling and `createSerializedQueue` single-lane FIFO promise serializer in `src/main/core/shared-io.ts`.
- [library-state] Wrapped read-modify-write database operations inside `createSerializedQueue` and introduced unqueued internal persistence (`persistDbDirectly`) to prevent self-deadlocks.
- [library-state] Added `isDegraded()` state machine across `library-state` and `category-state` that blocks destructive overwrites when on-disk state files are truncated (0 bytes) or corrupted.
- [library-state] Guarded `resolveLibraryConfig` against persisting empty database configurations when `db.games` is missing or state is degraded.
- [library-state] Retained game records belonging to inactive configured paths (e.g. disconnected drives) using directory boundary-aware path prefix matching in `loader.ts`.
- [category-state] Made `loadCategoryState` a pure read operation by removing self-mutating disk saves on load.
- [playtime] Updated `emitSessionEvents` in `playtime-session-manager.ts` to broadcast monotonic cumulative `accruedMs` and exposed `basePlaytime` in `overlayGames`.
- [renderer] Updated `onGamePlaytimeUpdated` in `ipc-events.ts` to update card playtime and playing status in memory without triggering full `electronAPI.getGames()` disk rescans.
- [renderer] Updated `onGameStopped` to update `.game-status` to localized recent elapsed time ("Just now") synchronously before asynchronous backend library reload.
- [tests] Added test suites for atomic shared-io (`tests/shared-io.test.js`), playtime session manager (`tests/playtime-session-manager.test.js`), library concurrency (`tests/library-state-concurrency.test.js`), category concurrency (`tests/category-state-concurrency.test.js`), and renderer IPC events (`src/renderer/events/ipc-events.test.ts`).

---

## [2.2.5] - 2026-09-08 — released

### What Changed
- Cleaner icon loading across Windows, Linux, and Mac: game icons are now pulled directly from files instead of relying on Windows shell quirks. Linux .desktop entries and macOS .app bundles get their icons pulled automatically, and games with packed or non-standard icon headers still show up crisp.
- Safer image scanning: if a game folder has corrupt SVG images or weird filenames, YumeShelf validates them safely in memory first so bad files cannot freeze the app or escape the folder.
- Immediate cancellation when scrolling: if you scroll past games or switch tabs before an icon finishes loading, the app cancels the request instantly instead of doing unnecessary work in the background.

### For the Nerds
- [engine] Migrated all headless icon extraction logic from the Electron main process into `@yumeshelf/engine` behind a unified `YumeEngine.extractIcon` facade.
- [engine] Implemented `PeResourceDecoder` with two-stage header read expansion (up to 64 KB), DataDirectory entry 2 RVA fallback for packed executables (UPX), resource tree entry iteration bounds (cap 2048, depth <= 3), frame scoring, and synthetic 22-byte ICO header assembly.
- [engine] Added Postel's Law UTF-16LE scanner fallback in `parseVsVersionInfo` to extract product and version metadata from non-standard or damaged `VS_VERSIONINFO` headers.
- [engine] Implemented Linux desktop entry resolution in `bundle/desktop-entry.ts` with parameter seams (`fs`, `env`, `targetPlatform`, `signal`), root containment within `baseDir`, XDG icon search paths, and path traversal rejection.
- [engine] Implemented macOS `.app` bundle icon resolution in `bundle/app-bundle-inspector.ts` with `Info.plist` parsing, `CFBundleIconFile` sanitization, and fallback directory scanning for `Contents/Resources/*.icns`.
- [engine] Implemented active SVG content defense in `icon/svg-defense.ts` defending against 7 threat categories, inline XML entity decoding, null bytes, and UTF-16 BOM evasions.
- [engine] Extracted 36-pattern folder artwork search and Linux `.desktop` fallback with pre-read file size capping (`maxArtworkSize`) into `icon/artwork-search.ts`.
- [engine] Implemented `withTimeout<T>` promise racing utility in `utils/timeout.ts` with unhandled rejection suppression and timer cleanup in `finally`.
- [icon-pipeline] Consolidated 5-stage icon extraction cascade into `processIconExtraction` in `src/main/icon-pipeline/service.ts`, delegating headless extraction to `YumeEngine.extractIcon`.
- [icon-pipeline] Replaced duplicate PE decoding, desktop entry, and artwork search in `src/main/icon-pipeline/` with thin backward-compatibility adapters.
- [icon-pipeline] Hardened disk cache read and deletion routines in `cache.ts` with 4-tier validation (non-empty string check, `basename` equality, SHA-1 regex `/^[a-f0-9]{40}\.png$/i`, and root prefix containment), and preserved POSIX root path normalization across platform targets.
- [icon-pipeline] Added `isValidIconTargetPath` in `service.ts` rejecting UNC paths, NT device prefixes, DOS devices, NTFS ADS colons, and null bytes.
- [icon-pipeline] Attached uniform defensive HTTP headers (`X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`) across all icon protocol responses, and added HTTP 499 client abort termination.

---

## [2.2.4] - 2026-09-05 — released

### What Changed
- Scrolling large libraries doesn't stutter anymore: instead of choking the UI by asking for every single icon at once over IPC, cards only load their icons when they actually scroll into view, plus a quick fade-in so they don't abruptly pop in.
- Blurry 48x48 icons fixed: games with older Windows icon formats that used to downgrade to blurry shell thumbnails now extract at full 256x256 resolution.
- Big executables won't eat your RAM: pulling icons from massive multi-gigabyte game .exe files now only reads the tiny resource header instead of pulling the whole executable into memory.

### For the Nerds
- [renderer] Switched `game-cards.ts`, `stack-cards.ts`, and `search.ts` to stream icons directly via `game-icon://app?path=${encodeURIComponent(game.exePath)}` with `loading="lazy"` and onerror fallback, removing periodic `electronAPI.getIcon` IPC roundtrips and base64 string allocations.
- [renderer] Added a 180ms CSS opacity fade-in transition on `img.fade-in-icon` with document event delegation for card and search icons.
- [icon-pipeline] Added automatic ICO-to-PNG transcoding via nativeImage with temp-file fallback in `service.ts` for standard DIB ICO frames, restoring full 256x256 resolution across games that previously fell back to 48x48 shell icons.
- [icon-pipeline] Upgraded `PeResourceDecoder` in `pe-resource-decoder.ts` to read an initial 4 KB header followed by a targeted `.rsrc` section slice, preventing multi-hundred-megabyte buffer allocations on large executables.
- [icon-pipeline] Prioritized icon cache checks before executing 36-pattern filesystem image searches in `service.ts`, and bypassed redundant transparent padding cropping on cache hits in `cache.ts`.
- [icon-pipeline] Added atomic temp-file serialization and debounced writes for `index.json` in `cache.ts` to prevent disk thrashing during library scans, with `iconPipeline.flushCache()` wired to `before-quit`.
- [tests] Added synthetic multi-game end-to-end scenario tests in `tests/icon-pipeline-optimization.test.js` and added headless Electron verification runner in `.devutil/icon-pipeline-sim/` (`npm run test:icon-sim`).

---

## [2.2.3] - 2026-09-04 — released

### What Changed
- Quick fix for cross-platform save path validation on Linux.

### For the Nerds
- [main] Allowed Windows drive paths on Linux without prepending working directory in save folder override validation.

---

## [2.2.2] - 2026-09-04 — released

### What Changed
- Custom save folder picker: if a game puts saves in a weird spot that auto-detect misses (or you just keep your saves in a custom directory), you can now point YumeShelf straight to it from the game card menu or inside the Save Editor.
- Missing folder warnings: if your saves are on an unplugged drive or the folder got moved, the editor will not get stuck in a blank loop. It shows a simple alert with buttons to pick the new path, retry checking the drive, or reset back to auto-detect.
- Cleaner game card menu: the right-click menu on cards was getting way too long, so saves and add-ons are tucked into neat submenus now. It also won't glitch closed when you move your mouse diagonally toward child items.

### For the Nerds
- [engine] Extended `resolveSaveDirectory` in `@yumeshelf/engine` with `saveFolderOverride`, checking absolute folder validity without host I/O leaks and returning `overrideMissing: true` when a path is missing or inaccessible.
- [main] Added IPC channels `'save-editor:set-save-folder-override'` and `'save-editor:select-directory'` on `SaveEditorIpcController` with prototype pollution guards and UNC share rejection.
- [main] Persisted custom save folder overrides directly in the library database via `libraryState.setSaveFolderOverride`.
- [renderer] Handled missing folders in Save Editor sidebar with smooth accordion collapse, non-blocking popovers, and `aria-disabled` guards so keyboard focus never drops to document body.
- [renderer] Added "Set Save Folder Path" and conditional "Reset to Auto-detect" items to game card dropdowns with toast pills.
- [renderer] Reorganized game card dropdown into a 2-tier cascading submenu layout (`action-saves-group` and `action-addons-group`) with diagonal hover tunneling, switch grace period, and viewport overflow flipping (`.open-left`).
- [renderer] Fixed premature submenu closing by scoping non-submenu item queries to direct children, maintaining open state when hovering child items, and expanding the hover bridge hit area.
- [locales] Added `action_saves_group` and `action_addons_group` keys across English, Japanese, Simplified Chinese, and Vietnamese language packs.

---

## [2.2.1] - 2026-09-04 — released

### What Changed
- Ren'Py save editing: you can now edit saves for Ren'Py games directly in the Save Editor without needing external python tools. This fixes the `Unsafe pickle opcode: STACK_GLOBAL` error when opening saves like Sukidara.
- Big saves load immediately: games with gigantic rollback logs (like Electric Sheep with 1M+ rollback entries) now open in milliseconds instead of hanging or crashing with opcode limit errors.
- No save warning screens: modified saves are re-signed with your local security keys if available, so Ren'Py does not nag you about unknown tokens when loading.

*(Note: Ren'Py save formats are pretty messy under the hood, but saves from Sukidara and Electric Sheep have been tested and work cleanly. If you run into a weird save that throws an error, drop the save file in a GitHub issue and I will take a look.)*

### For the Nerds
- [engine] Built safe sandboxed AST deserializer for Python pickle opcodes `STACK_GLOBAL (0x93)`, `GLOBAL (0x63)`, `NEWOBJ (0x81)`, `NEWOBJ_EX (0x92)`, `BUILD (0x62)`, `REDUCE (0x52)`, `BINUNICODE8 (0x8d)`, `BINBYTES8 (0x8e)`, `BYTEARRAY8 (0x96)`, and `PERSID (0x50/0x51)`.
- [engine] Implemented pure TypeScript multi-entry ZIP extractor and builder (`ZipContainer`) for Ren'Py save containers preserving `screenshot.png`, `json`, `extra_info`, and `signatures`.
- [engine] Added multi-frame protocol 4/5 surgical variable patching in `RenpyPickleSaveCodec`: tracks frame lengths across all frames, precisely identifies root dictionary key/value bounds while ignoring nested MARK structures, splices primitive updates in place, inserts new store variables before `SETITEMS`, and recalibrates all frame headers without stream corruption.
- [engine] Added Early Exit at root store dictionary `SETITEMS` in `SandboxedPickleParser` and `RenpyPickleSaveCodec.decode`, unpickling store variables in 1-2 ms without traversing rollback history.
- [engine] Extracted reusable `StalenessTracker` and `StalenessError` utility in `@yumeshelf/engine` (`src/utils/`) with decoupled `errorFactory` support for long-running codecs and parser operations; removed hardcoded 10s timeout from Ren'Py codec and allowed caller configuration via `context.options.stalenessTimeoutMs`.
- [engine] Standardized progress reporting interface with metric units (`{ current, total, percent, unit }`), providing `unit: 'bytes'` in Ren'Py parser.
- [engine] Exposed explicit `earlyExit` option in `context.options.earlyExit` allowing callers to select between instant root dictionary parsing and complete rollback history traversal (`earlyExit: false`).
- [save-editor] Added progress reporting and cancellation handling across IPC (`save-editor:load-progress`, `save-editor:cancel-load`) and Save Editor UI with byte unit metrics and configurable `earlyExit` / `stalenessTimeoutMs: 10000` policies.
- [save-editor] Switched earlyExit decoding to asynchronous non-blocking parsing, refactored active load cancellation tracking to prevent multi-tab listener collisions, and hardened Save Editor sidebar DOM handling against markup injection.

---

## [2.2.0] - 2026-09-02 — released

### What Changed
- macOS engine support: scans `.app` bundles directly, reads Mach-O headers and Info.plist metadata, and detects game engines (Unity, Ren'Py, RPG Maker, Godot, Unreal) out of the box.
- Mac save discovery: finds saves automatically in `~/Library/Application Support/` and inside app bundles, so you do not have to dig around for save folders.
- Safer playtime tracking: the background tracker now writes data atomically to disk so your playtime records never get corrupted if the app closes abruptly.

*(Note: The core engine and build scripts are wired for macOS now. I do not daily drive a Mac, so testing and PRs from Mac users are very welcome.)*

### For the Nerds
- [engine] Added in-memory and bounded file slice Mach-O binary inspector supporting 32-bit, 64-bit, and Universal FAT headers with Java `.class` magic collision defense.
- [engine] Built headless XML and binary `bplist00` property list deserializers with cycle detection, depth limits, and prototype pollution guards, exposed via a unified `PlistParser` facade.
- [engine] Added macOS `.app` bundle inspection and engine classification for Unity, RPG Maker MV/MZ, Ren'Py, Godot, Unreal Engine, NW.js, and Electron with architecture detection (`arm64`, `x64`, `fat`).
- [engine] Added `resolveBundleRoot` and stem sanitization to scope save resolvers and directory traversals to the outer `.app` bundle rather than internal `Contents/MacOS/` paths.
- [resolver] Implemented headless standard macOS Application Support save resolvers for Unity, Ren'Py, Godot, and Unreal Engine games, with strict path containment checks.
- [resolver] Implemented in-bundle and WebStorage LocalStorage save resolvers for RPG Maker MV/MZ, NW.js, Unity PlayerPrefs, and TyranoBuilder on macOS.
- [resolver] Added `IEnvironmentPaths` MultiOS interface (`getAppSupportDir`, `getCachesDir`, `getPreferencesDir`) across engine and main process providers.
- [scanner] Updated library scanner to treat `.app` directories as atomic leaves, pruning internal `Contents/` recursion and ranking native bundles with 6-tier Darwin priority.
- [playtime] Implemented atomic persistence with monotonic temporary files, retry backoff, and strict file sync in the Rust playtime helper.
- [playtime] Decoupled process tree traversal into a pure algorithm trait and added macOS `libproc` C FFI bindings with dynamic buffer sizing.
- [updater] Implemented `AppUpdaterStrategy` interface seam with `NsisUpdaterStrategyAdapter` on Windows and `MacUpdaterStrategyAdapter` on macOS supporting DMG mounting, SHA-512 verification, and cleanup in `try...finally`.
- [packaging] Configured `electron-builder` macOS targets (`dmg`, `zip`) with native playtime helper extraResources, and added MultiOS build asset classifier scripts.

---

## [2.1.2] - 2026-09-01 — released

### What Changed
- You can now rename and delete save files right inside the Save Editor sidebar without having to open File Explorer.
- Hovering over a save file shows quick edit and delete buttons, with inline name editing and confirmation popovers so you don't accidentally overwrite or delete the wrong save.

### For the Nerds
- [engine] Added `detectSaveStrategy`, `isSupportedSaveFile`, and `listSupportedSaveExtensions` to `@yumeshelf/engine` as the single source of truth for save file format discovery.
- [engine] Added `renameSave` and `deleteSave` methods to `SaveDataEngine` with path traversal rejection, backup file (`.bak`) management, format strategy verification, and collision detection.
- [save-editor] Refactored all 8 format strategy adapters in `src/main/save-editor/formats/` to delegate format matching to `YumeEngine.detectSaveStrategy()`.
- [ipc] Registered `save-editor:rename-file` and `save-editor:delete-file` IPC handlers in `SaveEditorIpcController` and exposed them on `ElectronAPI` via `preload.ts`.
- [ui] Enhanced `setupSidebar` in `src/renderer/save-editor/sidebar.ts` with inline input editing, selection ranges, real-time validation tooltips, shake animation, duplicate overwrite popovers, and delete confirmation popovers.
- [tests] Added test coverage in `@yumeshelf/engine` (`headless-save-codecs.test.ts`), `tests/save-editor-contracts.test.js`, and `tests/save-data-engine.test.js`.

---

## [2.1.1] - 2026-08-31 — released

### What Changed
- Game card tooltips now display detected game engine (e.g. RPG Maker MZ, Unity, Ren'Py) and folder size alongside the title and folder path.
- Library scanning now calculates game folder sizes in the background with smart caching so repeat scans stay instantaneous.

### For the Nerds
- [engine] Added `calculateDirectorySize` in `@yumeshelf/engine` with high-throughput streaming traversal, symlink/junction skipping, bounded stat concurrency (64), and root directory `mtimeMs` capture.
- [engine] Added `formatEngineName` in `@yumeshelf/engine` as the single source of truth for engine display labels.
- [main] Integrated engine inspection and folder size calculation into `src/main/library-state/loader.ts` with `mtime` cache gate (`sizeMtime`) and `null` serialization preservation for native binaries.
- [renderer] Updated `.app-tooltip` layout in `src/styles/menus-tooltips.css` and `src/renderer/tooltips.ts` to render a clean typography single-line meta (`Engine • Size`), using strict `textContent` binding with zero icons or emojis.
- [tests] Added test coverage in `@yumeshelf/engine` (`directory-size.test.ts`, `engine-formatter.test.ts`), `tests/library-state.test.js`, and `src/renderer/utils/formatting.test.ts`.

---

## [2.1.0] - 2026-08-28 — released

### What Changed
- Game engine detection no longer guesses based on surface folder names. It now inspects the actual binary headers directly.
- Added an About & Credits section in Settings to credit the community tools and open-source projects that made this possible.

### For the Nerds
- [engine] Extracted `@yumeshelf/engine` into an independent headless pure TypeScript workspace package with dual ESM/CJS compilation and zero Electron dependencies.
- [pe-parser] Implemented 64KB bounded PE stream parser (`MZ`, `PE`, Section Table, 32/64-bit Import Directory & Thunk Table with Borland FirstThunk fallback, and `VS_VERSIONINFO` resource tree walker).
- [rules] Implemented declarative rule registry covering 26+ game engine families across F95zone and classic Japanese VN formats (Unity Mono/IL2CPP, Unreal, Godot, Flash, Java, RPG Maker 2000-MZ/Bakin, Ren'Py, Wolf RPG, QSP, RAGS, ADRIFT, TADS, Twine, KiriKiri, CatSystem2, BGI, Siglus, Nitro+, Majiro, SystemNNN, Artemis, Lilim, LiveMaker, AdvPlayer, Silky, Circus, M2/E-mote).
- [saves] Extracted deterministic save folder resolvers (`IEnvironmentPaths`, `IFileSystemProvider`) and pure TypeScript save codecs (LZString, zlib, sandboxed Ren'Py pickle parser, Wolf RPG XOR stream cipher) with `IProcessRunner` subprocess seam.
- [ui] Integrated in-app About & Credits modal in Settings with multi-language i18n support (`en`, `vi`, `zh`, `ja`) and community author attributions.
- [tests] Added full test suite verifying 100% roundtrip fidelity with synthetic PE binary and save fixtures (134 engine unit tests, 153 root test suites).

---

## [2.0.8] - 2026-08-23 — released

### What Changed
- The startup screen no longer hangs for several seconds checking for updates when your internet is slow. Instead, the app opens your games right away and checks for updates in the background, showing the update badge as soon as it's ready.

### For the Nerds
- [performance] Decoupled `checkForAppUpdate` and `fetchLanguageManifest` from the synchronous startup boot sequence in `src/main/startup.ts`, reducing cold launch time from ~1.5–3.5s to $< 50\text{ms}$.
- [architecture] Implemented event-driven background update notifications: `checkForAppUpdate` in `src/main/app-updates/check-service.ts` dispatches `broadcastStatus({ phase: 'update-available', update })` across discovery and metadata enrichment.
- [renderer] Updated `setupStatusHandler` and `createAppUpdateController` in `src/renderer/updates/status-handler.ts` and `src/renderer/app-updates.ts` to dynamically present notification banners upon late-arriving background updates, trigger background downloads in `automatic` mode, and non-destructively patch metadata without duplicate toast notifications.
- [edgecases] Added guards against division-by-zero during initial stream handshake progress calculations, prevented state clobbering during early boot races, and ensured background checks are suppressed when a deferred install is pending or when update mode is `off`.
- [tests] Added test coverage in `tests/app-updates-background.test.js` covering non-blocking boot, asynchronous event dispatching, notify/automatic handler transitions, and error boundary containment.

---

## [2.0.7] - 2026-08-23 — released

### What Changed
- Game card tooltips now show the correct library folder when you have multiple library paths. Previously, games from secondary libraries were showing the root folder of your first library by mistake.

### For the Nerds
- [renderer] Updated `annotateGamesForDisplay` in `src/renderer/game-annotations.ts` to accept multi-library configurations (`libraryPaths`), matching each game's `folderPath` against candidate paths sorted by descending length using strict directory boundary validation.
- [renderer] Implemented root segment deduplication and preserved original root casing in `src/renderer/game-annotations.ts`.
- [runtime] Updated `setAllGames` and `reannotateGames` in `src/renderer/library/runtime.ts` to pass the full `LibraryConfig` to `annotateGamesForDisplay`.
- [tests] Added unit test suite in `tests/game-annotations.test.js` covering single-path, multi-path, prefix collision avoidance, nested paths, root deduplication, casing preservation, and defensive fallbacks.

---

## [2.0.6] - 2026-08-23 — released

### What Changed
- Dumping messy folders like Downloads into your library will not lag the scanner anymore. It now skips non-game junk and processes titles in parallel, so scanning large folders is dozens of times faster, and opening the app after that is instant.
- The "Open Games Folder" button now shows a dropdown list if you have multiple library paths setup. You can pick whichever folder you want to open, and it scrolls nicely if you have a bunch of them.

### For the Nerds
- [performance] Filtered directory entries in `collectCandidateDirectories` (`src/main/library-state/title-resolver/directory-explorer.ts`) using `withFileTypes: true` and `entry.isDirectory() || entry.isSymbolicLink?.()`, reducing redundant `fs.readFile` ENOENT calls by > 94%.
- [concurrency] Parallelized candidate processing in `loadGamesForConfig` (`src/main/library-state/loader.ts`) using `Promise.all` with localized per-candidate error boundaries.
- [cache] Implemented snapshot tracking for `db.titleResolutionConfig` (`titleDisplayMode`, `displayProductCodes`, `preferredLocale`) in `src/main/library-state/loader.ts`, enabling instant 0-I/O warm cache hits while guaranteeing reliable invalidation upon settings changes and protecting `customName: true` entries.
- [schema] Extended `LibraryConfig` interface and `normalizeLibraryConfigShape` in `src/main/library-state/scanner.ts` to preserve `preferredLocale`.
- [renderer] Introduced `createQuickFolderController` in `src/renderer/quick-folder.ts` to manage popup state, path rendering, and IPC routing between `openFolder` and `openPath`.
- [ui] Wrapped `#quick-folder-btn` inside `.quick-folder-container` with `#quick-folder-menu` in `src/index.html` and added max-height scrolling and theme-matching scrollbar styling in `src/styles/header-search.css`.
- [events] Integrated quick folder popup dismissals on `Escape` keypress and click-outside in `src/renderer/events/global-events.ts`.
- [tests] Added test coverage in `tests/quick-folder.test.js`, `tests/title-resolution-engine.test.js`, and `tests/library-state.test.js` verifying quick folder menu, Dirent directory explorer filtering, warm scan cache hits, and setting change cache invalidations.

---

## [2.0.5] - 2026-08-23 — released

### What Changed
- Ren'Py save editing works on modern Ren'Py 8 games now. Edited saves load cleanly in-game instead of crashing with missing argument or corrupted token errors.
- Grouped variable tabs (like character stats and relationship flags) and extra currency types (yen, coins, wallet) now show up properly in Ren'Py saves.
- GameMaker Studio games now automatically resolve their save folders in AppData instead of getting trapped by distributor shortcut folders.
- Portable Unity games (like Naninovel visual novels) and Godot / Ren'Py games with local save folders now detect their saves right inside the game directory.
- RPG Maker games using launcher wrappers now find their item, weapon, and armor database files properly.

### For the Nerds
- [save-editor] Implemented byte-level Surgical Stream Patcher in `renpy_save_converter.py` to mutate `store.*` variable slices directly in the raw pickle stream, preserving downstream Cython compiled classes (`StyleCore`, `Displayable`, `RollbackLog`) without full-graph re-serialization.
- [save-editor] Added Pickle Protocol 5 Frame Length Compensation to dynamically recalculate and patch 8-byte frame length headers when variable byte widths change, eliminating stream desynchronization and memo index errors.
- [save-editor] Added automated ECDSA NIST P-256 token re-signing over modified `log` payloads using SHA-1 digest and system token keys from `%APPDATA%\RenPy\tokens\security_keys.txt`.
- [save-editor] Fixed dynamic `prefix_*` proxy routing in `RenpyEngine` and broadened currency identifier detection.
- [save-resolver] Added GameMaker Studio engine detector (`data.win`, `options.ini`) and deterministic resolver mapping sanitized executable stems to `%LOCALAPPDATA%`.
- [save-resolver] Enhanced Unity resolver to inspect runtime data folders and portable `StreamingAssets/SaveData` (Naninovel) before falling back to `AppData\LocalLow`.
- [save-resolver] Added deterministic local portable save checks for Ren'Py (`game/saves`) and Godot (`save/`) before querying user AppData roots.
- [save-resolver] Added recursive search for Flash Player `.sol` objects under `%APPDATA%\Macromedia\Flash Player\#SharedObjects`.
- [save-editor] Dynamic `dataDir` resolution relative to resolved `saveDir` (`path.join(path.dirname(saveDir), 'data')`) and wrapper directories (`bin/www/data`) for RPG Maker MZ/MV games.
- [devutil] Added `.devutil/simulate-save-pipeline.cjs` and updated documentation in `.devutil/README.md` for end-to-end save path, format, and auxiliary metadata benchmarking.

---

## [2.0.4] - 2026-08-22 — released

### What Changed
- Fixed the "More languages..." button in settings doing nothing when clicked.
- Added proper Japanese, Chinese, and Vietnamese translations for the Hide and Seek options in settings, and cleaned up the redundant English labels.

### For the Nerds
- [settings] Fixed DOM query target for `#more-languages-btn` in `dom-refs.ts` to query `settingsContainer` instead of `languagePackContainer`, reconnecting the modal trigger and dynamic localization.
- [i18n] Localized Hide and Seek dropdown options across Japanese (うん / いやです), Chinese (好啊 / 不玩了), and Vietnamese (Chơi luôn / Thôu), and dropped redundant `(Hide And Seek?)` suffix.
- [ci] Migrated release workflow to `pnpm/action-setup@v4` with automated pnpm store caching on `actions/setup-node@v4` and `--frozen-lockfile` installs, speeding up dependency installation on GitHub Actions.

---

## [2.0.3] - 2026-08-22 — released

### What Changed
- Fixed the broken icons in the save editor.
- Fixed Hide and Seek keeping a fake disguise card in your library even after hiding Yume-chan, and fixed both the floating mascot and the card showing up at the same time when turning her back on.

### For the Nerds
- [save-editor] Fixed incomplete SVG paths and missing linecap/linejoin attributes in `createSVGIcon` across popout, reload, translate, and empty state controls.
- [hide-and-seek] Bound Hide and Seek activation directly to master `yumeshelf_mascot_show` setting, preventing orphan disguise cards and syncing floating widget visibility when toggling mascot visibility.

---

## [2.0.2] - 2026-08-22 — released

### What Changed
- Fixed a dumb bug where Yume-chan got pinned down in the bottom-right corner whenever an update popup showed up. You can drag and bonk her around freely now even with a notification on your screen.
- Moved the update notification popup back to where it used to be (with some breathing room from the screen edge).

### For the Nerds
- [mascot] Bumped Yume-chan widget z-index (1650) above update notifications so pointer events and dragging never get swallowed by active notification cards.
- [notifications] Reverted `.update-notification-host` offset to 28px bottom/right and removed bottom margins to match v1.6.0.

---

## [2.0.1] - 2026-08-22 — released

### What Changed
- Scanning messy folders (like your Downloads or Desktop) actually finds every game separately now instead of grouping them all into one giant weird entry.
- Fixed Wolf RPG save editing. It properly opens and saves files across any Wolf RPG game now, and doesn't freeze the app when opening saves with tens of thousands of variables.
- Better Linux gaming support (SteamOS, Bazzite). It detects Steam Proton, Bottles, and Lutris if you don't have Wine installed, and no longer crashes on startup.
- Fixed playtime tracking so games that fail to launch don't keep counting phantom hours.
- You can drag Yume-chan anywhere on your screen, and she might disguise herself as a game card in your library until you bonk her enough to go away.

### For the Nerds
- [scanner] Implemented unified sibling-disjointness resolution in `scanner.ts`. Container folders with multiple child games branch cleanly, while games with top-level launchers (like Bakin engine or Unreal Engine games) prioritize the game root launcher over internal runtime sub-binaries.
- [scanner] Filtered out helper and installer binaries (`prereq`, `redist`, `patcher`, `updater`, `createdump`, `gameupdate`) from candidate discovery.
- [save-editor] Fixed `sanitizeSaveData` in `SaveDataEngine` (`engine.ts`) to preserve format inspection tokens (`$type`), restoring Wolf RPG LCG-XOR save encoding and contract test coverage.
- [save-editor] Refactored `RpgWolfSavFormat` (`rpg-wolf-sav.ts`) from a static 800-variable heuristic into a generic dual-strategy deserializer: detects 401-byte segmented database table matrices anchored by `save/system.sav\0` as well as Tag 10 system variables (`aux_n14`) with dynamic lengths and full round-trip checksum recalculation.
- [save-editor] Added in-memory `metadataCache` with `mtime` validation to eliminate duplicate `SysDatabase.dat` parsing, and shifted fallback label formatting to on-demand rendering in `content.ts` to reduce IPC payload size by 99%.
- [deps] Added automated dynamic AST and transitive dependency tree crawler (`verify:deps`) to prevent missing runtime modules in production `.asar` bundles.
- [deps] Bundled missing runtime dependencies (`fs-extra`, `universalify`, `graceful-fs`, `jsonfile`, `sax`, `lazy-val`) for pnpm compatibility in Linux AppImage builds.
- [renderer] Fixed `ReferenceError: isEnabled is not defined` crash in `hide-and-seek.ts`.
- [game-runner] Added multi-source runner detection in `detector.ts` for Steam Proton (standard, Flatpak, GE-Proton), Bottles Flatpak (`~/.var/app/com.usebottles.bottles`), Lutris, Heroic, and UMU.
- [game-runner] Added automatic Proton fallback in `resolver.ts` when running Windows `.exe` games on immutable Linux systems without `/usr/bin/wine`.
- [playtime] Added stale session heartbeat expiry in `journal.ts` (`isActiveJournal`) to eliminate ghost playtime accumulation from aborted launches.
- [title-resolver] Added case-insensitive manifest exploration in `rpg-maker-resolver.ts` for Linux ext4/btrfs filesystems.
- [mascot] Added dragging physics so you can move Yume-chan around anywhere on your screen. Her position and total bonk count save to local storage, and her expression reacts while dragging.
- [mascot] Added the comic bonk particle with exponential decay, random rotation, and variable opacity.
- [mascot] Built a two-stage cooldown state machine for her recovery so spamming clicks extends the timer instead of breaking the animation.
- [hide-and-seek] Added the hide-and-seek minigame controller (`hide-and-seek.ts`). It injects a fake disguise card into your library grid with a random click threshold (5 to 10 bonks), then sends her back to the dock once she is chased away.
- [hide-and-seek] Quotes on the disguise card rotate smoothly every 10 seconds and pause immediately if you click her.
- [shuffle-bag] Added persistent Fisher-Yates shuffle bags (`getNextShuffledIndex`) for card titles and quotes. Works like a music playlist with shuffle and loop turned on so you never get duplicates until the full list is played through.
- [search] Wired mascot callbacks into the search bar (`search.ts`) so bonking her temporarily displays her quotes in the placeholder, then goes back to normal once she recovers.
- [context-menu] Added a right-click menu on the mascot for quick adjustments (reset position, sound pickers, volume, scale slider, and bonk counter).
- [i18n] Did a full cleanup across the codebase to pull all hardcoded UI strings, card actions, filters, and save editor labels into proper JSON language packs (EN, JA, ZH, VI).

---

## [2.0.0] - 2026-08-21 — released

### What Changed
- Added Yume-chan so I'm bumping this to 2.0.0 lololololololol
- You can bonk her, better don't take that for granted

### For the Nerds
- [mascot] Created `src/renderer/mascot-widget.ts` managing character states (`smug`, `bonked`, `bonkedTooMuch`), audio cancellation/restart logic, squash-and-stretch CSS animation, and real-time preloading.
- [styling] Added `src/styles/mascot.css` with responsive `clamp()` sizing, bottom-dock alignment, and CSS `--mascot-scale` control.
- [audio] Integrated bundled audio playback (`squeaker.mp3`, `metal-pipe.mp3`) with instant interruption on rapid clicks.
- [settings] Extended settings controller, DOM references, and event bindings to support mascot visibility, scaling, sound selection, and volume controls.
- [i18n] Localized all new mascot and bonk settings across English, Japanese (Katakana: ユメちゃん), and Simplified Chinese dictionaries.

---

## [1.6.0] - 2026-08-20

### What Changed
- Official Linux support. You can now launch and run games on Linux through Wine or Proton without manual setup.
- Better game titles. It now reads the official title from game files instead of showing messy uploader folder names.
- Save folder resolver works on Linux now too, including inside Wine and Proton prefixes.

### For the Nerds
- [i18n] Updated and completed Japanese (`ja.json`), Simplified Chinese (`zh.json`), and Vietnamese (`vi.json`) language packs to achieve 100% key parity with the master English dictionary.
- [i18n] Standardized localized application brand names in Japanese (`ユメシェルフ`) and Simplified Chinese (`梦之架`), eliminating lingering Latin references in UI text and documentation (`README.md`).
- [i18n] Synchronized Vietnamese language pack version to `1.0.2` and updated manifest SHA256 checksums.
- [title-pipeline] Introduced modular `TitleCleaningPipeline` decomposing monolithic folder sanitization into isolated single-responsibility rules (`ProductCodeRule`, `LanguageTagRule`, `VersionTagRule`, `DistributionSourceRule`).
- [title-resolver] Introduced deep `TitleResolutionEngine` implementing a multi-tier title ingestion architecture: Tier 1 (Engine Manifests like RPG Maker `data/System.json` & `package.json`), Tier 2 (Unity `*_Data/app.info` manifests), Tier 3 (Cleaned executable stem extraction), and Tier 4 (Cleaned folder pipeline fallback).
- [title-resolver] Replaced brittle wrapper directory heuristics with a dynamic execution-anchored directory explorer (`directory-explorer.ts`), climbing upward ancestor chains from the binary to the package root and exploring nested structures dynamically.
- [title-resolver] Added Language-Aware Cascade matching the user's active YumeShelf locale (`vi` -> `en` -> default native title), automatically prioritizing official translated titles over messy uploader directory names.
- [title-resolver] Added generic engine name rejection blocklist (`"Game"`, `"nwjs"`, `"Unity Player"`), preventing identical generic titles from polluting library cards.
- [settings] Added Title Display Mode dropdown (`title-display-select`) in Preferences with full multilingual localization (EN, JA, ZH, VI), allowing users to choose between `Game Title (Default)` and `Folder Name (Legacy)`.
- [settings] Added Display Product Codes toggle (`display-codes-select`) in Preferences (default: Off), giving users the choice to hide or show DLsite/DMM product code tags (`[RJxxxxxx]`) in library titles.
- [settings] Standardized Preferences dropdown and stepper dimensions into a reusable common CSS control rule, preventing layout shifts and misalignment.
- [title-resolver] Manual game renames are now explicitly flagged and permanently preserved across metadata rescans.
- [icon-pipeline] Refactored local game image discovery into a centralized helper `findLocalGameImage` and normalized symmetries across IPC `get-game-icon` and `game-icon://` custom protocol handlers.
- [icon-pipeline] Added support for nested subfolder icon discovery (`icon/icon.*`, `icon/cover.*`, `www/icon/icon.*`), enabling games built with NW.js / RPG Maker MV & MZ to automatically resolve custom icons in Branch A (`local-image`).
- [ipc] Restored missing startup and app lifecycle IPC handlers (`bootstrap-app`, `get-language-state`, `open-external-url`, `log-app-update-debug`, and update download/install handlers) in `AppIpcController`.
- [lifecycle] Reordered `startMainRuntime` sequence to register all IPC handlers before initializing the main BrowserWindow, eliminating startup race conditions.
- [linux-compat] Fixed first-launch ENOENT exception on Linux where `~/.config/YumeShelf/` directory did not exist prior to database initialization.
- [devutil] Added official developer utility suite under `.devutil/` (`simulate-icon-pipeline.cjs`, `simulate-startup.cjs`, `inspect-exe-icon.cjs`, `inspect-engine-icon.cjs`, and `README.md`).
- [core-adapters] Added zero-dependency cross-platform ZIP archive extractor (`src/main/core/zip-extractor.ts`) with End of Central Directory (EOCD) parsing and built-in Zip Slip path traversal defenses (#42).
- [core-adapters] Added platform-adaptive filesystem helper (`src/main/core/filesystem-adapter.ts`) supporting NTFS junctions on Windows and POSIX directory symlinks on Linux/macOS (#42).
- [playtime-helper] Adapted Rust `playtime-helper` for cross-platform compilation (ELF on Linux, `.exe` on Windows) with conditional `windows-sys` dependency scoping (#44).
- [playtime-helper] Implemented pure `/proc/[pid]/stat` process line parser and `/proc` process tree polling on Linux without Win32 Job Objects (#44).
- [playtime-helper] Made `playtime-helper-paths.ts` and `ensure-playtime-helper.js` platform-adaptive with `getHelperExeName` (#44).
- [scanner] Implemented cross-platform executable discovery (`src/main/library-state/scanner.ts`) recognizing Linux native binaries (`.x86_64`, `.x86`, `.AppImage`, `.sh`, and POSIX executable mode) alongside Windows `.exe` files (#43).
- [scanner] Implemented 5-tier composite prioritization in `pickPreferredExecutable` prioritizing host-native binaries on Linux and Windows (#43).
- [scanner] Expanded wrapper directory promotion for Linux package layouts (`linux/`, `linux64/`, `x86_64/`) and preserved `platform` metadata (#43).
- [continuity] Updated `getExecutableStem` in `continuity.ts` and `game-annotations.ts` to strip Linux extensions (#43).
- [title-resolver] Added generic Linux script and binary names (`game.x86_64`, `start.sh`, `run.sh`, `launch.sh`, `apprun`) to `GENERIC_TITLE_BLOCKLIST` (#43).
- [translation] Refactored `TranslationService` to use native Node.js archive extraction and cross-platform directory symlinks, removing `powershell.exe` shell execution (#42).
- [packaging] Configured Electron-builder Linux targets (`AppImage` and `tar.gz`) with icon, category, and platform-specific `extraResources` for `playtime-helper` (#48).
- [release] Extended release orchestration and build artifact management (`release.js`, `organize-build-output.js`, `release-artifacts.js`, `write-release-checksum.js`) for Linux packaging and multi-binary SHA-256 verification (#48).
- [game-runner] Added Game Runner architecture (`src/main/game-runner/`) with runner auto-detection (`detector.ts`) for System Wine, Steam Proton, UMU Launcher, and Bottles/Lutris environments (#47).
- [game-runner] Implemented game launch resolver (`resolver.ts`) with automated execution permission enforcement (`chmod +x` / `0o755`) and environment synthesis (#47).
- [playtime-helper] Extended `SessionJournal` schema and Rust helper `launch_game_process` to spawn games via configured compatibility runners (#47).
- [icon-pipeline] Implemented pure TypeScript Portable Executable (PE32 / PE32+) resource decoder (`src/main/icon-pipeline/pe-resource-decoder.ts`) to parse `.rsrc` structures, extract 256px PNG / ICO frames, and read `VS_VERSIONINFO` without Win32 native addons (#46).
- [icon-pipeline] Added Linux Desktop Entry asset resolver (`src/main/icon-pipeline/desktop-entry.ts`) to extract `Icon=` references from `.desktop` files (#46).
- [icon-pipeline] Established unified 4-stage icon resolution cascade with dynamic MIME type dispatching and strict non-Windows guards (#46).
- [save-resolver] Expanded `SaveFolderResolver` and `FileSystemProvider` to support Linux XDG directories and multi-source Wine/Proton prefix AppData paths (#45).
- [save-resolver] Added cross-platform save discovery for Ren'Py, Unity, Unreal, and Godot engines (#45).
- [save-editor] Adapted `unity-mono-bin.ts` to locate and execute self-contained native `ModernSaveConverter` binaries (#45).
- [save-resolver] Consolidated engine detection, deterministic path discovery, and heuristic fallback scanning behind a unified `SaveFolderResolver` deep module.
- [save-resolver] Added `FileSystemProvider` interface (`DefaultFileSystemProvider` and `MockFileSystemProvider`) enabling virtual filesystem unit testing.
- [save-resolver] Standardized return DTO `ResolvedSaveDirectory` with `path`, `engine`, `confidence`, and `source` fields.
- [save-resolver] Added engine detection and path resolution rules for Godot Engine (`.pck`, `project.godot`) and TyranoBuilder (`tyrano/`, `tyrano/savedata`).
- [save-resolver] Added comprehensive vitest suite (`save-folder-resolver.test.ts`) covering all engine resolvers and fallbacks.

---

## [1.5.12] - 2026-07-26

### What Changed
- Fixed RPG Maker MZ save editing so saving changes does not corrupt your save file anymore.

### For the Nerds
- [save-editor] Fixed `.rmmzsave` RPG Maker MZ save file encoding format by converting compressed binary zlib streams to UTF-8 character string representation expected by RPG Maker MZ's `StorageManager` (`pako.inflate`).
- [save-editor] Automatically strip internal UI metadata (`_userMappings`) prior to encoding `.rmmzsave` files to prevent save file corruption and pollution.

---

## [1.5.11] - 2026-07-22

### What Changed
- Added a launch popup when clicking a game so you know it is opening.
- Fixed save editor translation and added support for RPG Developer Bakin games.

### For the Nerds
- [ui] Implemented `ToastPillController` in `src/renderer/ui/toast-pill.ts` and `src/styles/toast-pill.css` with auto-dismiss timers and glassmorphic styling.
- [renderer] Integrated `showToastPill` in `onGameLaunched` callback in `src/renderer/bootstrap/app-composition.ts` and `src/renderer/game-cards.ts`.
- [save-editor] Added `"dist/main/save-editor/bin/**/*"` to `asarUnpack` configuration in `package.json` to extract `ModernSaveConverter` dependencies from the ASAR archive.
- [save-editor] Updated `UnityMonoBinFormat` in `src/main/save-editor/formats/unity-mono-bin.ts` to automatically resolve `ModernSaveConverter.dll` paths under `app.asar.unpacked`.
- [save-resolver] Added `bakin` engine type, detection logic (based on `bakinengine.dll` and `data.rbpack`), and direct save folder resolving to `data/savedata`.
- [save-editor] Implemented `BakinSgsFormat` to list `.sgs` save files and gracefully report them as unsupported for editing in the save editor UI.
- [renderer] Restored `logicalGame` domain instance reference in `src/renderer/library-stacks.ts` to preserve `favorite` state metadata.
- [security] Updated `connect-src` in `src/main/window/main-window.ts` to permit outbound requests to Google Translate API.
- [quality] Achieved 0 open issues on SonarCloud code quality analysis across main and renderer processes.

---

## [1.5.10] - 2026-06-01

### What Changed
- Ignored setup and config executables (like `config.exe` or `setup.exe`) so clicking a game launches the actual game instead.

### For the Nerds
- [library-state] Introduced a soft-filter (deprioritization) in `pickPreferredExecutable` that filters out utility executable entries before selecting candidates, falling back to them only if they are the only executables present in the directory.
- [library-state] Added integration tests in `tests/library-state.test.js` to assert proper library scanning and executable selection when both `Config.exe` and a custom game executable coexist.

---

## [1.5.9] - 2026-06-01

### What Changed
- Multiple library folders. You can now add and scan games from multiple drives or folders at once.
- High-resolution game icons now load properly in packaged builds.

### For the Nerds
- [library-state] Upgraded `LibraryConfig` interface to store `libraryPaths: string[]` with seamless migration path from legacy `libraryPath: string`.
- [library-state] Implemented atomic database mutation operations `addLibraryPath`, `removeLibraryPath`, and `changeLibraryPath` with path collision deduplication.
- [library-state] Restructured scanning engine `loader.ts` to iterate through all active library paths and safely aggregate candidates before executing unique path deduplication.
- [security] Updated IPC boundary validators (`isPathWithinLibrary`) to dynamically check boundaries against the complete array of allowed library paths.
- [renderer] Safely migrated Renderer bootstrap and event lifecycle controllers to drop legacy `btnChangePath` DOM references.
- [antigravity-icon-pipeline] Fallback to `process.execPath` (Electron) as Node interpreter using `ELECTRON_RUN_AS_NODE: '1'` for spawning the background extraction worker when global Node is absent.
- [antigravity-icon-pipeline] Added `"asarUnpack"` entry in `package.json` for `extract-file-icon` dependency to unpack compiled native addon binary from the ASAR archive.
- [antigravity-translation-pipeline] Implemented missing `detectEngineSupport` method in `TranslationService` to resolve `TypeError: translationService.detectEngineSupport is not a function`.

---

## [1.5.8] - 2026-05-27

### What Changed
- Security and stability update. Hardened internal IPC channels and cleaned up background memory usage.

### For the Nerds
- [security] Hardened the Electron main process by registering a restrictive session-level Content Security Policy (CSP) to neutralize dynamic XSS-based scripts, stylesheets, and image assets.
- [security] Implemented a strict path validation helper (`isPathWithinLibrary`) for Electron IPC channels (`reveal-game`, `open-path`, `delete-game`) to prevent directory traversal and unauthorized filesystem actions.
- [security] Hardened Save Editor data services by sanitizing dynamic `fileName` inputs via `path.basename` and validating path boundaries against target directory paths.
- [security] Neutralized dynamic HTML rendering entry points by replacing raw `innerHTML` writes with programmatic DOM APIs (`document.createElement`) or HTML escaping across settings components, language pack lists, and Save Editor sidebar templates.
- [security] Redacted raw game encryption keys from developer logging outputs, logging only the length of detected keys.
- [security] Stripped hardcoded developer environment client tokens from the telemetry shipper pipeline, implementing a graceful skip when configuration tokens are omitted.
- [performance] Debounced telemetry disk queue writes to a maximum frequency of once every 5 seconds to prevent filesystem write bottlenecks under rapid execution trace capturing.
- [modularization] Resolved cyclomatic complexity and nesting hotspots across five main components, bringing each god-function down to 1:
  - Modularized `setupUpdateFlow` (nsis-updater, was 142 CC) into `check.ts`, `download.ts` (with parallel segment chunk streams), and `install.ts` with strict SHA-512 checks.
  - Modularized `setupGridRenderer` (save-editor, was 243 CC) into `tabs.ts` and `content.ts` using a shared context binder.
  - Modularized `createUITextController` (renderer ui-text, was 95 CC) into separate sectional applier helpers.
  - Modularized `createLibraryState` (main library-state, was 87 CC) into `config.ts`, `loader.ts`, and `actions.ts`.
  - Modularized `createAppUpdateServices` (main app-updates, was 82 CC) into helper, checker, and downloader submodules.

---

## [1.5.7] - 2026-05-26

### What Changed
- Fixed updater bug where in-app updates could appear frozen or stuck on v1.5.6.
- The Save Editor now remembers your active tab, selected file, and search query when popped out into a separate window.
- Added game text extraction support for RPG Maker and Unity games.

### For the Nerds
- [save-editor-fixes] Updated `src/main/ipc/register.ts` to conditionally use `loadURL` instead of `loadFile` when `VITE_DEV_SERVER_URL` is active.
- [save-editor-fixes] Refactored `src/renderer/save-editor-ui.ts` to serialize view state configurations to `localStorage` under a short-lived game-specific key before calling `openSaveEditorWindow`.
- [save-editor-fixes] Added a warning prompt when popping out the Save Editor if there are unsaved changes, preventing accidental data loss.
- [translation-system] Added modular base extractors (`src/main/translation/extractors/base.ts`) to easily extend translation support for new game engines.
- [translation-system] Implemented `dictionary-lock.ts` to manage thread-safe reads and writes to language packs.

---

## [1.5.6] - 2026-05-20

### What Changed
- Core architecture update. Migrated the codebase to TypeScript and Vite for faster load times and fewer runtime bugs.

### For the Nerds
- [dependency-analysis] Introduced a robust, AST-based codebase Dependency Graph Analyzer using Web Tree-sitter to parse CommonJS require calls and ESM import statements.
- [dependency-analysis] Implemented a CLI tool to support codebase dependency mapping, dynamic query checks, and DFS cycle detection.
- [dependency-analysis] Configured automated resolving logic to map relative import strings to absolute repository-relative references, classifying builtin modules and external NPM dependencies separately.
- [dependency-analysis] Implemented recursive, normalized circular dependency path detection to prevent memory leaks and initialization cycles across 119 codebase files.
- [typescript-migration] Initialized Phase 1 of TypeScript migration by configuring a mixed JS/TS environment via `tsconfig.json` (`allowJs: true`, `checkJs: false`).
- [typescript-migration] Added foundational IPC type definitions in `src/shared/types/ipc.d.ts` for safe `window.electronAPI` boundary typing.
- [typescript-migration] Installed core TypeScript dependencies (`typescript`, `esbuild`, `tsup`, `vite`) and added non-intrusive `typecheck` and `build:ts` scripts.
- [typescript-migration] Executed Phase 2: Enforced strict typing for the IPC bridge (`src/preload.ts`) utilizing the `ElectronAPI` interface, resolving all implicit `any` parameter types.
- [typescript-migration] Executed Phase 2: Typed the Save Editor service (`src/main/save-editor/index.js`) using JSDoc `@ts-check` to achieve full static analysis compliance.
- [typescript-migration] Executed Phase 2: Standardized all Save Editor format plugins (RPG Maker MZ/MV, WOLF RPG, Ren'Py, Pure JSON) to strictly conform to the `SaveFormat` interface via asynchronous `decode`/`encode` methods and uniform metadata structures, successfully passing `tsc --noEmit`.
- [typescript-migration] Executed Phase 3: Applied `@ts-check` and comprehensive JSDoc annotations to all Save Editor renderer modules: `components.js`, `translator.js`, `grid-renderer.js`, `data-engine.js`, `search-bar.js`, `sidebar.js`.
- [typescript-migration] Executed Phase 3: Annotated all five Save Editor engine strategy classes with full JSDoc signatures for `detect`, `extractRoot`, `getTabs`, `getProp`, `findGold`, and `extractData`, including internal helper methods.
- [typescript-migration] Resolved `TS2322`, `TS2774`, and `TS2345` type errors across `grid-renderer.js`.
- [typescript-migration] All Save Editor modules now pass `npm run typecheck` with zero errors; full static analysis coverage achieved across the renderer layer.
- [typescript-migration] Executed Phase 4: Successfully migrated the YumeShelf Renderer layer to a modern Vite-powered build pipeline, introducing zero-reload Hot Module Replacement (HMR) during UI development.
- [typescript-migration] Re-architected Electron Main process bootstrap to load Vite Dev Server conditionally via `VITE_DEV_SERVER_URL` in development, while reading `dist/renderer/index.html` in production.
- [typescript-migration] Overhauled `package.json` to leverage `concurrently` for parallelizing the Vite dev server alongside the Electron main process via `npm start`.

---

## [1.5.5] - 2026-05-20

### What Changed
- Added raw JSON save file editing so you can tweak plain JSON saves directly in the app.
- Added variable pinning in the Save Editor to keep your favorite items and flags pinned at the top.
- Added quick keyboard shortcuts ('E', 'I', 'X', 'Shift + Enter') for faster save file filter toggles.

### For the Nerds
- [save-editor] Added full support for raw JSON save formats to enable seamless visual editing, state tracking, and configuration tweaking for games utilizing plain JSON serialization.
- [save-editor] Added global keyboard shortcuts in the Save Editor for fast filter toggling: 'E' to toggle 'Show Empty', 'I' to toggle 'Show Important', 'X' to toggle 'Exact Match', and 'Shift + Enter' to instantly commit and save changes.
- [save-editor] Added a "Pinned" feature in the Save Editor to allow users to quickly access specific cards and rows across all tabs. Users can click a star-toggle icon on any data row to pin/unpin it. A dynamic "Pinned" tab appears whenever there are pinned items.
- [i18n] Implemented localized "save_editor_pinned" strings in English, Japanese, and Chinese locales.
- [settings] Resolved a critical UI bug where the Settings page erroneously displayed a stale application version instead of the authoritative active version by hardening the renderer process state synchronization.
- [save-editor] Implemented strict Test Contracts for all Save Editor format strategies under `src/main/save-editor/formats/` to enforce structure, cipher involution, checksum compliance, and API consistency.
- [save-editor] Registered the new `PureJsonFormat` strategy inside the main Save Editor orchestrator and the new `PureJsonEngine` strategy inside the renderer's DataEngine orchestrator.
- [save-editor] Implemented strict active element checks to prevent global keyboard shortcuts from interfering during text input.
- [save-editor] Enabled star icon hover, active gold glowing state, and layout adjustments for all data rows to accommodate the new pinning action.
- [save-editor] Configured the "All" tab to list default category sections dynamically without duplicates, while keeping pinned variables, switches, items, and gold synchronized across tabs.
- [tooling] Upgraded `docs/tools/generate-repo-map.js` from Regex-based scans to high-fidelity AST-based parsing using `web-tree-sitter`.
- [save-editor] Implemented recursive deep object flattening, path traversal (`_getDeep`, `_setDeep`), and numeric type coercion within the `PureJsonEngine` renderer strategy.
- [i18n] Replaced vulnerable state mutation inside `src/renderer/i18n.js` with explicit version synchronization, guaranteeing `localeState.appVersion` is always retained from the main process's boot context.
- [tests] Created `tests/save-editor-contracts.test.js` validating standard Strategy interfaces and byte-level compression/cipher round-trips.
- [save-editor] Managed the pinned state globally using prefixed IDs and persisted state to localStorage under context-aware keys.
- [tooling] Pinned `web-tree-sitter` to version `0.20.8` and implemented custom tree traversal visitors for JavaScript function and method nodes.
- [tooling] Refactored `smart-patcher.js` and `generate-repo-map.js` into exportable modules consumed by `SOP/cli.js`.

---

## [1.5.4] - 2026-05-19

### What Changed
- Fixed auto-launch and minimize-to-tray settings resetting to Off on application launch.
- Fixed RPG Maker save file encoding regressions and added unsaved changes warning dialogs.

### For the Nerds
- [auto-launch] Fixed a bug where Auto-launch and Minimize to Tray settings rendered as "Off" by default in the UI on application start regardless of actual configured values.
- [renderer] Resolved a critical startup crash (`TypeError: Cannot set properties of undefined`) by restoring missing root flat refs and resolving the unmapped `languagePackTitle` inside `language-packs.js` build factory.
- [save-editor] Replaced custom minimal lz-string library with the standard legacy 100% compatible LZString library to resolve .rpgsave value reverting data regression.
- [save-editor] Added a state-aware "unsaved changes" tracking mechanism and user-confirmation dialogs to prevent active edits from being clobbered by background library re-syncs.
- [code-modularization] Relocated root Main Process files to their respective subdirectories and refactored internal relative require paths.
- [auto-launch] Guarded `set-auto-launch` and `get-auto-launch` IPC handlers with `app.isPackaged` to prevent writing the development prebuilt `electron.exe` to the OS startup registry in development.
- [auto-launch] Added database synchronization of auto-launch and minimize-to-tray settings on startup.
- [auto-launch] Added comprehensive `tests/settings-sync.test.js` unit tests to verify database synchronization of auto-launch in both packaged and dev environments.
- [architecture] Completed Container-level Componentization refactor for the Renderer bootstrap layer. Controllers now receive a root `container` element and perform internal `querySelector` calls.
- [renderer] Restored `searchPlaceholder` back to the root returned object of `buildRendererRefs` inside `dom-refs.js`.
- [renderer] Mapped the missing `languagePackTitle` inside `buildLanguagePackRefs` in `language-packs.js`.
- [save-editor] Integrated standard legacy 16-bit word-aligned bitstream padding to prevent game engine decompression failures on edited save files.
- [tests] Added comprehensive save mutation validation suites to guarantee stable save editor round-trips.

---

## [1.5.3] - 2026-05-18

### What Changed
- Parallel update downloads so app updates download much faster.
- System tray icon only shows up when the app is hidden or minimized.

### For the Nerds
- Substituted electron-updater sequential stream downloader with native HTTP range-aware fetch.
- Leveraged Node's `fileHandle.write(buffer, 0, length, offset)` concurrent system to write disjoint byte segments concurrently.
- Integrated native SHA-512 base64 checksum validation on completed downloads, with an automated cleanup callback of corrupt or incomplete files upon failures.
- Added window 'show' and 'hide' event listeners to dynamically call `createTrayIcon()` and `destroyTrayIcon()` to align tray visibility with window state.
- Modified tray menu Quit action to set `isQuitting = true` and call `win.close()` directly, routing through window-all-closed standard application teardown and eliminating Electron's native tray resource early-cleanup quit race condition.
- Wrapped scrollable tabs in a relative container with linear gradient absolute overlays.
- Implemented dynamic scroll-driven opacity adjustments using a scroll event listener and a ResizeObserver for automatic layout updates.

---

## [1.5.2] - 2026-05-18

### What Changed
- Fixed a rare white screen freeze when updating the application on Windows.

### For the Nerds
- Modified the `launchInstallerAndQuit` workflow in `src/main/nsis-updater/installer-handoff.js` to loop through all active `BrowserWindow` instances and call `w.hide()` before spawning the installer.
- Prevents Desktop Window Manager (DWM) from keeping a frozen, unbuffered window frame on-screen when the parent Electron process is terminated by silent `/S` NSIS execution.

---

## [1.5.1] - 2026-05-18

### What Changed
- Ren'Py save editor. View and edit Ren'Py `.save` files directly in the Save Editor.
- Inline translation button in the Save Editor to auto-translate Japanese variables and item names into your language.
- Fixed development preferences not saving across restarts.

### For the Nerds
- Implemented an internal helper Python converter (`renpy_save_converter.py`) utilizing `pickle` and custom script processing to safely deconstruct binary Ren'Py save states into structured JSON formats.
- Built a matching Python re-serialization script to re-pack edited JSON back into native Ren'Py binary `.save` structure.
- Engineered an atomic caching service layer (`translator.js` / `save-editor-service.js`) that automatically saves translations under `save_editor_translations_[lang].json` under the unified AppData directory.
- Resolved Electron v29.0.0's decoupled session behavior by setting `app.setPath('sessionData', userData)` alongside `userData` in `src/main.js` when running unpackaged.
- Corrected raw terminal character streams inside `safe-console.js` and `rpg-wolf-sav.js` to properly decode shift-JIS / UTF-8 binary sequences, removing mojibake output.

---

## [1.5.0] - 2026-05-17

### What Changed
- Built-in Save Editor. Edit gold, items, variables, and switches for RPG Maker, WOLF RPG, and Unity games.
- Detached Save Editor window so you can edit saves while continuing to browse your shelf.
- Added options for auto-launching on Windows startup and minimizing to the system tray.

### For the Nerds
- Decoded the `.wsav` binary structure and implemented automatic checksum calculation at the 17th byte using cumulative payload byte sum to prevent save corruption errors in-game.
- Added native support for `.rmmzsave` parsing via custom Zlib decompression and compression pipeline to manage structured JSON data blocks.
- Split Save Editor UI into single-responsibility submodules: `sidebar.js` (save directory scanning), `grid-renderer.js` (data grid rendering), `search-bar.js` (query and filter synchronization), and `components.js`.
- Added support for relational numeric search expressions (`>170`, `>=170`) in Save Editor filter bar.

---

## [1.4.8] - 2026-05-16

### What Changed
- Launching a game now brings its window to the front immediately.
- Right-clicking game cards opens context menus faster.

### For the Nerds
- Process foreground window focus helper implementation.
- Suppressed card hover tooltips while context dropdown menus are active to prevent visual overlap.

---

## [1.4.7] - 2026-05-02

### What Changed
- Favoriting a game moves its card smoothly instead of jumping.
- Better icon scaling for games with non-square icons.
- Restored official YumeShelf application icon on Windows setup packages.

### For the Nerds
- Replaced direct DOM re-ordering with CSS transform transitions during favoriting state updates.
- Added aspect ratio containment and letterbox centering for non-standard game icon frame dimensions.
- Updated electron-builder NSIS script to bundle 256px icon assets into installer headers and uninstall registries.

---

## [1.4.6] - 2026-05-01

### What Changed
- Playtime tracking. Automatically tracks how long you play each game and displays total playtime on game cards.
- Faster shelf startup when reopening the app.

### For the Nerds
- Built native Rust `playtime-helper` executable monitoring process lifecycles via Windows Job Objects.
- Migrated library metadata storage to structured SQLite / JSON persistence layer.
- Added background IPC heartbeat between Electron main process and playtime monitor daemon.

---

## [1.4.5] - 2026-04-28

### What Changed
- Faster folder scanning for large collections with hundreds of games.

### For the Nerds
- Optimized directory tree walker using non-blocking asynchronous `fs.promises.readdir` calls with depth caps.
- Added parallel directory traversal batching.

---

## [1.4.4] - 2026-04-28

### What Changed
- Smoother game card hover previews without interface lag.

### For the Nerds
- Debounced hover preview state triggers to 150ms.
- Offloaded image rendering calculations to GPU compositor layers using `will-change: transform`.

---

## [1.4.3] - 2026-04-28

### What Changed
- Better executable detection for RPG Maker and Unity games with complex subfolder structures.

### For the Nerds
- Expanded heuristic scanner to recognize nested engine entrypoints (`www/index.html`, `Game.exe`, `nw.exe`, Unity player binaries).
- Added exclusion rules for common crash dump logs and patcher scripts.

---

## [1.4.2] - 2026-04-28

### What Changed
- Search bar is more responsive when typing rapidly.

### For the Nerds
- Debounced input search query handler with 100ms trailing timer.
- Optimized in-memory string matching over library collections.

---

## [1.4.1] - 2026-04-28

### What Changed
- Custom game cover support and cached thumbnails so the shelf opens instantly.

### For the Nerds
- Added local image discovery cascade checking for `cover.png`, `cover.jpg`, `folder.png`, and `thumb.png`.
- Implemented thumbnail disk cache pipeline under AppData directory.

---

## [1.4.0] - 2026-04-28

### What Changed
- Multi-language localization with English and Vietnamese language packs.

### For the Nerds
- Implemented core i18n localization architecture with dynamic runtime dictionary loading.
- Added language selector in preferences overlay with instantaneous DOM text re-mapping.

---

## [1.3.9] - 2026-04-27

### What Changed
- Added keyboard shortcuts for launching selected games and focusing the search bar.

### For the Nerds
- Registered global Electron accelerator key bindings for search and launcher triggers.

---

## [1.3.8] - 2026-04-27

### What Changed
- Category filter bar and tag sorting to organize larger libraries.

### For the Nerds
- Added category state manager and filter bar DOM bindings with dynamic game count badges.

---

## [1.3.7] - 2026-04-27

### What Changed
- Right-click options to open game folders directly in File Explorer or remove games from your shelf.

### For the Nerds
- Added IPC channels for `reveal-game`, `open-path`, and `delete-game` with native shell integration.

---

## [1.3.6] - 2026-04-27

### What Changed
- Remembers your window size and position when you restart the app.

### For the Nerds
- Implemented window state manager persisting window bounds and maximization states to configuration JSON.

---

## [1.3.5] - 2026-04-27

### What Changed
- Cleans up DLsite product codes (`[RJxxxxxx]`) from folder names for cleaner titles.

### For the Nerds
- Added regular expression sanitization rules to strip DLsite RJ/VJ/BJ product codes from display titles.

---

## [1.3.4] - 2026-04-27

### What Changed
- Windows installer setup package with desktop shortcut creation.

### For the Nerds
- Configured NSIS offline builder scripts and desktop shortcut generators.

---

## [1.3.3] - 2026-04-27

### What Changed
- Responsive game grid that adjusts card sizes based on your window width.

### For the Nerds
- Implemented CSS Grid auto-fill breakpoints and card density layout rules.

---

## [1.3.2] - 2026-04-27

### What Changed
- Clearer error messages when a game fails to launch.

### For the Nerds
- Added child process spawn error handlers and native dialog error reporting.

---

## [1.3.1] - 2026-04-27

### What Changed
- Background scanning so the app stays smooth while loading new games.

### For the Nerds
- Offloaded directory scans to background worker threads with streaming batch IPC updates.

---

## [1.3.0] - 2026-04-25

### What Changed
- Dark theme glassmorphic UI overhaul.

### For the Nerds
- Implemented glassmorphism CSS design system with backdrop filters and translucent surface tokens.

---

## [1.2.1] - 2026-04-25

### What Changed
- Custom game folder picker and directory path validation.

### For the Nerds
- Added native openDirectory dialog integration and path existence checks.

---

## [1.2.0] - 2026-04-25

### What Changed
- High-resolution game icons that load much faster after the first scan.

### For the Nerds
- Migrated high-res icon pipeline to a dedicated worker process.
- Added fingerprint-based icon caching using executable path, file size, and timestamp.
- Implemented sequential extraction queue to stabilize native icon extraction under load.

---

## [1.1.0] - 2026-04-25

### What Changed
- Search bar to find games quickly in large collections.
- Visual polish with smoother fade effects across the UI.

### For the Nerds
- Implemented client-side search filtering with regex highlight matching.
- Added CSS mask and linear-gradient edge fading.
- Expanded i18n support for search placeholders across supported languages.

---

## [1.0.6] - 2026-04-25

### What Changed
- First release of YumeShelf. A lightweight launcher for organizing indie and visual novel games.

### For the Nerds
- Initial Electron application scaffold, local game scanner, and shelf grid.
