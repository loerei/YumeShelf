# @yumeshelf/engine (YumeEngine)

Game engine detector, icon extractor, save locator, and save codec library for YumeShelf.

## Features

- **Binary & Bundle Detection**: Reads Windows PE binaries/resources, macOS Mach-O executables, and `.app` bundles against rules for Unity (Mono / IL2CPP), RPG Maker (2000/2003, XP, VX, VX Ace, MV, MZ, Bakin), Ren'Py, Wolf RPG, Godot, Unreal Engine, Flash/AIR, Java, HTML5/Electron/NW.js, QSP, RAGS, ADRIFT, TADS, and classic Visual Novel engines.
- **Icon Extraction**: Extracts and normalizes icons from Windows PE resources (`.exe`/`.ico`), macOS `.icns`/`.app` bundles, and engine asset markers.
- **Cross-Platform Save Resolution**: Locates save directories across game folders, Windows `%AppData%`/`%LocalAppData%`/`Saved Games`, macOS `Application Support`, and Linux XDG/Wine/Proton prefixes.
- **Save Codecs & Schema DTOs**: Decodes, patches by field ID, and re-encodes supported saves into a normalized tab/field structure (`extractSaveSchema`, `applySaveUpdates`).
- **Testable Without Electron**: Accepts injectable `IFileSystem` and `IProcessRunner` providers (`MockFileSystemProvider` for in-memory tests).

## Usage

Internal workspace package (`@yumeshelf/engine`). Basic inspection and save loading flow:

```ts
import fs from 'node:fs/promises';
import path from 'node:path';
import { YumeEngine } from '@yumeshelf/engine';

const exePath = '/path/to/Game.exe';
const profile = await YumeEngine.inspectGame(exePath);
const saveDir = await YumeEngine.resolveSaveDirectory(profile, exePath);

if (saveDir?.path && saveDir.files?.length) {
  const fileName = saveDir.files[0];
  const raw = await fs.readFile(path.join(saveDir.path, fileName));
  const strategy = YumeEngine.detectSaveStrategy(fileName, raw, undefined, {
    engine: profile.family,
  });
  if (strategy) {
    const decoded = await YumeEngine.decodeSaveFile(strategy, raw);
    const schema = YumeEngine.extractSaveSchema(strategy, decoded);
  }
}
```

Build and test from the repository root:

```bash
npm run test:engine
pnpm --filter @yumeshelf/engine typecheck
```

## Save Format & Codec Coverage

| Format / Engine | Engine Detection & Save Resolver | Codec Status (`src/save-codecs/`) |
| :--- | :--- | :--- |
| `.rpgsave` (RPG Maker MV) | Supported | Read / Write (`RpgMakerMvSaveCodec`: LZ-String + JSON) |
| `.rmmzsave` (RPG Maker MZ) | Supported | Read / Write (`RpgMakerMzSaveCodec`: zlib deflate + JSON) |
| `.save` (Ren'Py) | Supported | Read / Write (`RenpyPickleSaveCodec`: ZIP + Pickle AST) |
| `.sav` (Wolf RPG Editor) | Supported | Read / Write (`WolfSavSaveCodec`: 3-seed LCG cipher) |
| `.sgs` (RPG Developer Bakin) | Supported (`data/savedata`, `savedata`) | Blocked (proprietary `.sgs` binary) |
| `.dat`, `.es3`, `.*` (Unity3D / .NET, `LocalLow`, `HKCU` Registry) | Folder resolver (`LocalLow`, `SaveData`, `Saves`, `.app`) and ES3 sniffing (`.es3`, scoped `.dat`, extensionless); no `HKCU` Registry reader | Read / Write: `.es3`, scoped `.dat`, and extensionless ES3 (`UnityEs3SaveCodec`: `ES3Defaults`/Mono/IL2CPP key extraction, non-string dict keys), `.json` (`pure-json`, `keyed-json`, `tinc-double-aes-json`), `.bin` (`UnityBinaryFormatterSaveCodec`). Unsupported: `HKCU` PlayerPrefs |
| `.sav` (Unreal Engine, `%LocalAppData%\<GameName>\Saved\SaveGames`) | Supported (`UnrealEngineRule`, `resolveUnrealSave`) | Read / Write (`UnrealGvasSaveCodec`: GVAS v2/v3 FProperty; sniffs `GVAS` header ahead of `.sav` Wolf RPG) |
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
