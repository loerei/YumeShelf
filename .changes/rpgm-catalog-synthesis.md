---
bump: minor
---

- Synthesize named unowned RPG Maker MV/MZ catalog entries (`items`, `weapons`, `armors`, `variables`, `switches`) from game `data/*.json` metadata during save schema extraction when corresponding save containers exist.
- Enforce RPG Maker MV/MZ inventory write-back symmetry in `applySaveUpdates`: truncate quantities to integers, delete keys when set to `<= 0`, and initialize missing party inventory containers on positive writes.
- Sniff RFC 1950 zlib headers (`RpgMakerMzSaveCodec.sniff`) on `.rpgsave` files so MZ-encoded plugin saves (such as `drill_global.rpgsave`) route symmetrically to `rpg-maker-mz` on both load and delta save without misclassifying MV LZ-String saves.
