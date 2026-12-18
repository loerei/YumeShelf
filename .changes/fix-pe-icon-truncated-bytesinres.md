---
bump: patch
---

- Fix truncated PE icon extraction in `@yumeshelf/engine` (`PeResourceDecoder.extractIcon`) by using the authoritative `RT_ICON` `IMAGE_RESOURCE_DATA_ENTRY.size` instead of `Math.min(dwBytesInRes, iconEntry.size)`, preventing broken bottom-strip icons when packagers truncate `GRPICONDIRENTRY.dwBytesInRes` to 16 bits.
