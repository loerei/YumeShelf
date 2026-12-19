# 01 — Non-Destructive Sidecar Translation Output, Item Descriptor & Optional `--source-lang`

## Epic
PRD: RPG Maker MV/MZ Pre-Translator v2 (Non-Destructive Managed Translations & Directory Swap)

## Status
planned

## Blocked by
- None — can start once Epic 37 (`37-addon-managed-items-and-persistent-lifecycle`) merges and `!REC` concretizes this spec

## What to Build
> **Scope Guard:** Implement only non-destructive sidecar output generation, item descriptor writing, pristine-source resolution under active host swaps, and optional `--source-lang` propagation; preserve all existing extraction, token shielding, word-wrapping, lossless JSON patching, SSRF/redaction, and retry/bisecting behavior.

Update the `addon-rpgm-pretranslator` translation CLI and provider pipeline so `translate` writes complete translated MV/MZ JSON sets into a non-destructive sidecar directory alongside `data/` (or `www/data/`) with a host-readable descriptor file, while supporting an optional `--source-lang` parameter.

- [ ] 1. **Optional `--source-lang` CLI Argument, Cache Key Isolation & Provider Forwarding**:
  - **Target Area / Seam:** CLI argument parser, translation cache keying, and provider adapters (`openai-compatible`, `google-gtx`, `deepl`) in `yumeshelf/addon-rpgm-pretranslator` (TBD post-`!REC`).
  - Accept optional `--source-lang` (validated language tag, defaulting to auto-detect when omitted), factor `sourceLang` into translation cache file isolation so distinct source-language runs never collide, and forward explicit source language cleanly to all three providers (falling back to auto-detect when omitted).

- [ ] 2. **Non-Destructive Sidecar Output & Item Descriptor Generation**:
  - **Target Area / Seam:** Layout detection, translate action orchestrator, and atomic file writer in `yumeshelf/addon-rpgm-pretranslator` (TBD post-`!REC`).
  - Read pristine source JSON files directly from `data/`/`www/data/` (Epic 37's host pre-task auto-revert guarantees any active `directorySwap` is reverted before `translate` starts, keeping this CLI decoupled from `.yumeshelf-orig`).
  - Stage and atomically populate the target sidecar directory (`<layout>.yumeshelf-<safeTargetLang>/`, copying any non-whitelisted static files from the pristine source directory so the swapped folder is a 100% complete game data directory) and write the Epic 37 item descriptor file containing display label, `swapTarget`, language pair, provider/model, and timestamp.
  - Guarantee zero writes to the pristine original game directory during `translate`.

- [ ] 3. **Unit & Integration Tests**:
  - **Target Area / Seam:** CLI parser, provider, cache, and translate action test suites in `yumeshelf/addon-rpgm-pretranslator` (TBD post-`!REC`).
  - Verify original `data/`/`www/data/` stays byte-identical after `translate`, non-whitelisted files (e.g., `Tilesets.json`, `Animations.json`, `MapInfos.json`, plugin JSONs) are preserved inside the sidecar directory, descriptor metadata matches Epic 37's schema, and `--source-lang` propagates and isolates cache keys.

## Acceptance Criteria
- [ ] Running `translate` produces a complete, self-contained sidecar data directory and valid item descriptor while leaving original game `data/`/`www/data/` files 100% byte-identical.
- [ ] Re-running `translate` for the same or a second target language overwrites/generates the sidecar directory cleanly without coupling to host backup-suffix internals.
- [ ] Optional `--source-lang` parses, isolates cache entries, and forwards accurately across OpenAI-compatible, Google GTX, and DeepL providers without breaking omitted-source auto-detection.
- [ ] Execute standalone test and typecheck verification suite with 100% pass rate (exact commands concretized post-`!REC`).

## Verification Command
```bash
# Exact standalone verification command concretized post-!REC (expected: pnpm test && pnpm run typecheck)
pnpm test && pnpm run typecheck
```
