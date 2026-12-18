---
bump: patch
---
- [playtime] Fixed invisible game windows on Windows by setting `windowsHide: false` when spawning `playtime-helper.exe` in `packages/yume-playtime/src/helper-process.ts`, preventing `STARTF_USESHOWWINDOW` + `SW_HIDE` inheritance into child game processes while `detached: true` + `stdio: 'ignore'` continues to suppress helper console windows.
