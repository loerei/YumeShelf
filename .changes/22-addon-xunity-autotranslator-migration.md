---
bump: minor
---

Migrate XUnity.AutoTranslator to the `yumeshelf/addon-xunity-autotranslator` Marketplace add-on with per-game Unity variant (`mono`/`il2cpp`, `x86`/`x64`) selection, `shimRoot` subdirectory isolation, `shimTemplates` INI rendering, lossless `schemaVersion` 4->5 `autoTranslate` migration with conditional startup auto-install, official `yumeshelf/*` Discover pinning, and removal of the legacy `src/main/translation/` and Pre-Translate subsystems.
