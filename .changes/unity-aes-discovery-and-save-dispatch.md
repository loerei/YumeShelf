---
bump: minor
---
- [save-codecs] Added fail-fast checksum and variable-table ingress validation to `WolfSavSaveCodec` (`WolfSavSaveCodec.sniff`, throwing `SaveCodecError` on checksum/structure mismatch).
- [save-codecs] Added generalized linear $O(K) + O(M)$ Unity AES fixed-IV CBC auto-discovery, UTF-8 outer/inner BOM wire framing preservation, strict descriptor validation, redacted `wireMeta`, and string-aware Unity non-finite JSON (`Infinity`, `-Infinity`, `NaN`) parsing/serialization.
- [save-codecs] Replaced extension-first shared-extension strategy dispatch with 4-tier engine-aware `detectSaveStrategy` and `normalizeSaveEngineFamily`.
- [save-editor] Aligned legacy host format wrappers to forward all 4 `match` arguments, added compile-time exhaustive $O(1)$ `defaultFormatByStrategy` lookup in `SaveDataEngine`, normalized engine context across `getGamePaths` and `SaveDataEngine` context-merge sites, hardened case-insensitive `sanitizeLoggerContext` key redaction, and added unified raw-binary `unity-es3` to `unity-aes-json` post-ES3 recovery in headless `es3-recovery.ts`.
