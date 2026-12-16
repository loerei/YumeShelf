---
bump: patch
---

Inherit `process.env` and inject reserved `YUMESHELF_GAME_EXE`, `YUMESHELF_GAME_DIR`, `YUMESHELF_GAME_KEY`, and `YUMESHELF_HOST_PID` metadata into companion add-on launch environments, stripping any case-insensitive key collisions from manifest or launch env overrides.
