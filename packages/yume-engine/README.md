# @yumeshelf/engine (YumeEngine)

Headless Game Engine Binary Inspector, Icon Extractor, Save Resolver, and Codec Core for YumeShelf.

## Features

- **Cross-Platform Binary & Bundle Inspection**: Byte-level PE header, section table, import thunk, and `VS_VERSIONINFO` resource parsing (`PEInspector`), macOS Mach-O / FAT binary parsing (`MachOInspector`), and `.app` bundle inspection (`AppBundleInspector`).
- **Headless Icon Pipeline**: Extracts and normalizes executable icons from Windows PE resources (`.exe`/`.ico`), macOS `.icns` / `.app` bundles, and engine asset markers (`extractGameIcon`).
- **Declarative Engine Rule Registry**: Classification rules for Unity (Mono / IL2CPP), RPG Maker (2000/2003, XP, VX, VX Ace, MV, MZ, Bakin), Ren'Py, Wolf RPG, Godot, Unreal Engine, Flash/AIR, Java, HTML5/Electron/NW.js, QSP, RAGS, ADRIFT, TADS, and classic Visual Novel engines.
- **Cross-Platform Save Directory Resolvers**: Deterministic and heuristic save resolution across game directories, Windows `%AppData%` / `%LocalAppData%` / `Saved Games`, macOS `Application Support`, Linux XDG / Wine / Proton prefixes, and virtual filesystems.
- **Headless Save Codecs & Schema Projection**: Bounded decompression/decryption, surgical delta updates (`applySaveUpdates`), and tab/field DTO projection (`extractSaveSchema`) for supported formats.
- **Zero-Electron Architecture**: Injectable `FileSystemProvider` (`IFileSystem` / `MockFileSystemProvider`) and `IProcessRunner` abstractions for desktop apps, CLI tools, and Node.js test suites.

## Save Format & Codec Coverage

| Format / Engine | Engine Detection & Save Resolver | Codec Status (`src/save-codecs/`) |
| :--- | :--- | :--- |
| `.rpgsave` (RPG Maker MV) | Supported | Read / Write (`RpgMakerMvSaveCodec`: LZ-String + JSON) |
| `.rmmzsave` (RPG Maker MZ) | Supported | Read / Write (`RpgMakerMzSaveCodec`: zlib deflate + JSON) |
| `.save` (Ren'Py) | Supported | Read / Write (`RenpyPickleSaveCodec`: ZIP + Pickle AST) |
| `.sav` (Wolf RPG Editor) | Supported | Read / Write (`WolfSavSaveCodec`: 3-seed LCG cipher) |
| `.sgs` (RPG Developer Bakin) | Supported (`data/savedata`, `savedata`) | Unsupported (proprietary `.sgs` binary; `BakinSgsSaveCodec` throws `UNSUPPORTED_FORMAT`) |
| `.dat`, `.save`, `.es3`, `.*` (Unity3D / .NET, `LocalLow`, `HKCU` Registry) | Folder resolver supported (`LocalLow`, `SaveData`, `Saves`, `.app`, extensionless ES3 content sniffing); no `HKCU` Registry reader | Read / Write: `.es3` & extensionless ES3 (`UnityEs3SaveCodec`), `.json` (`pure-json`, `keyed-json`, `tinc-double-aes-json`), `.bin` (`UnityBinaryFormatterSaveCodec`). Unsupported: `.dat`, `HKCU` PlayerPrefs |
| `.sav` (Unreal Engine, `%LocalAppData%\<GameName>\Saved\SaveGames`) | Supported (`UnrealEngineRule`, `resolveUnrealSave`) | Unsupported (no GVAS codec; `.sav` currently assumes Wolf RPG) |
| `.sol` (Adobe Flash, `%AppData%\Roaming\Macromedia\Flash Player\#SharedObjects`) | Supported (`FlashRule`, `resolveFlashSave`) | Read / Write (`FlashSolSaveCodec`: Adobe LSO AMF0 & AMF3) |
| `.lsd` (RPG Maker 2000/2003) | Rule + resolver pattern | Unsupported (no LCF binary codec) |
| `.rxdata` (RPG Maker XP) | Rule + resolver pattern | Read / Write (`RpgMakerRgssSaveCodec`: Ruby Marshal 4.8 + RGSSAD/2A/3A metadata) |
| `.rvdata` (RPG Maker VX) | Rule + resolver pattern | Read / Write (`RpgMakerRgssSaveCodec`: Ruby Marshal 4.8 + RGSSAD/2A/3A metadata) |
| `.rvdata2` (RPG Maker VX Ace) | Rule + resolver pattern | Read / Write (`RpgMakerRgssSaveCodec`: Ruby Marshal 4.8 + RGSSAD/2A/3A metadata) |
| `.rsv` (Rags Player 2.4) | Engine rule only (heuristic folder fallback) | Unsupported (no `.rsv` codec) |
| `.*` (Java, HTML games, packed files) | `JavaRule` & `HTMLWebGLRule` detection | Loose `.json` files only; no Java serialization, Electron/NW.js IndexedDB/LocalStorage, or packed binary codecs |

## Acknowledgements & Credits

YumeEngine builds on open-source engineering, research, and heuristics from the community:

- **[Detect-It-Easy](https://github.com/horsicq/Detect-It-Easy) / [XPEViewer](https://github.com/horsicq/XPEViewer)** (`horsicq`) - Binary inspection heuristics, PE structure analysis, and engine signatures.
- **[XUnity.AutoTranslator](https://github.com/bbepis/XUnity.AutoTranslator)** (`bbepis`) - Unity runtime translation architecture and plugin hooking models.
- **[BepInEx](https://github.com/BepInEx/BepInEx)** - Unity and .NET modding and runtime injection framework.
- **[@hyrious/marshal](https://github.com/hyrious/marshal)** (`hyrious`) - Ruby Marshal 4.8 serialization and binary parser reference (MIT License).
- **[rpgm-archive-decrypter](https://github.com/RPG-Maker-Translation-Tools/rpgm-archive-decrypter)** (`savannstm`) - RGSSAD/RGSS2A/RGSS3A archive container format specification reference.

## License

MIT License - Copyright (c) 2026 loerei / YumeShelf Contributors
