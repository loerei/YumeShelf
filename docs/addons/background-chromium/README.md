# Background Runner (Chromium / NW.js)

Prevents Chromium and NW.js games from throttling timers or pausing execution when the game window loses focus or is occluded.

## Supported Engines

- **RPG Maker MV** (`RPGM`, variant `mv`)
- **RPG Maker MZ** (`RPGM`, variant `mz`)
- **HTML / WebGL / NW.js** (`HTML`)

## How It Works

This add-on uses the `launch-args` strategy with **zero native binaries**. When enabled for a compatible game, YumeShelf appends the following Chromium/NW.js command-line flags at launch:

- `--disable-background-timer-throttling`
- `--disable-renderer-backgrounding`
- `--disable-backgrounding-occluded-windows`

## Platform Support

- **Windows** (`win32`)
- **Linux** (`linux`)
- **macOS** (`darwin`)

Because no compiled DLLs, shared libraries, or executable injectors are deployed, this add-on runs identically across all supported operating systems without modifying game directories or triggering antivirus false positives.
