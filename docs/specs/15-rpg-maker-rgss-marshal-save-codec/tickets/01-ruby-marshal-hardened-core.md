# 01 — Hardened Ruby Marshal 4.8 Core (`@hyrious/marshal` Port) (`@yumeshelf/engine`)

## Epic
PRD: RPG Maker XP / VX / VX Ace (`.rxdata` / `.rvdata` / `.rvdata2`) Save Codec & Archive Auto-Labeling

## Status
planned

## Blocked by
- None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve all existing behaviors in other codecs and shared helpers. Do NOT add external npm runtime dependencies (such as `is-plain-obj`).

- [ ] 1. **Port & Harden Ruby Marshal 4.8 Reader/Writer Core**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/ruby-marshal.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/ruby-marshal.ts)
  - Port and refactor MIT-licensed `@hyrious/marshal` (including explicit MIT header attribution `Derived from @hyrious/marshal — MIT License, Copyright (c) 2021 hyrious`) with zero runtime dependencies, importing `isPlainObject` / `isDangerousKey` from `./sanitize.js`, `safeLog` from `./safe-log.js`, and `SaveCodecError` / `formatSaveTooLargeCodecMessage` / `resolveMaxDecompressedBytes` from `./errors.js`.
  - Expose `RubyObject`, `RubyStruct`, `RubyClass`, `RubyModule`, `RubyRegexp`, `RubyHash`, `RubyRange`, `RubyInteger`, `RubyFloat`, `RUBY_EXTENDS_SYMBOL = Symbol.for('yumeshelf.rubyMarshalExtends')`, `RUBY_HASH_DEFAULT_SYMBOL = Symbol.for('yumeshelf.rubyMarshalHashDefault')`, plus `loadRubyMarshal(data, options)`, `loadAllRubyMarshal(data, options)`, `dumpRubyMarshal(value, options)`, `dumpAllRubyMarshal(values, options)` accepting `{ logger?, maxBufferSizeBytes?, allowLargeSaves?, maxDepth?, maxStreams?, shouldCancel?, string?, numeric?, hash?, hashSymbolKeysToString?, regexp?, ivarToString?, hashStringKeysToSymbol? }`.
  - **Bounds, Cycle & Security Hardening**:
    - Validate minimum Marshal header (`remaining >= 3` and exact major/minor version `0x04 0x08`) per stream in `load`/`loadAll`; enforce `maxBufferSizeBytes` via `resolveMaxDecompressedBytes` before reading and fail-fast on encoder output growth.
    - Guard every `readFixnum`-derived length (`n < 0 || n > view.byteLength - pos`) before allocating `Array(n)` or calling `readBytes(n)` (preventing negative-length pointer rewind and <64-byte OOM amplification), throwing `SaveCodecError(..., 'PARSE_FAILED')`.
    - Enforce `maxDepth` (default `256`) and active cycle guard on recursive object/ivar deserialization and encoder serialization (tracking `activeStack` vs completed `objects` table; allowing valid Ruby `T_LINK` DAG reuse while rejecting unresolved/self-referential `T_LINK` loops or encoder cycles without infinite recursion).
    - Enforce `isDangerousKey` (`__proto__`, `constructor`, `prototype`) in `hashSet`, `ivarSet`, and `Object.hasOwn(known, klass)` lookups (rejecting prototype pollution with `SaveCodecError(..., 'PARSE_FAILED')`). Never store `__ruby_extends__` or `__ruby_default__` as plain string properties; use `RUBY_EXTENDS_SYMBOL` and `RUBY_HASH_DEFAULT_SYMBOL` (or `WeakMap`) so `Object.keys()` stays clean.
    - Add explicit `default:` branch in tag `switch` throwing `SaveCodecError(..., 'PARSE_FAILED')` with sanitized byte tag hex (never silently returning `undefined`).
    - Enforce `maxStreams` (default e.g. `10_000`) and `shouldCancel?.()` on stream/container boundaries, logging failures via `safeLog(options?.logger, ...)`.
  - **Fidelity & Performance**:
    - Preserve `:E` / `:encoding` string decoding cleanly (`UTF-8` via `TextDecoder`, fallback for Shift-JIS / ASCII-8BIT or unknown encodings via raw `Uint8Array` retention or safe `TextDecoder` `try/catch` without throwing on valid non-UTF-8 Ruby encoding tags; remember encoded `Uint8Array` / string encoding metadata for exact re-serialization of untouched strings).
    - Preserve `T_FLOAT` (`-0`, `0`, `inf`, `-inf`, `nan`, IEEE-754 decimal round-trip), `T_BIGNUM`, `T_USERDEF` (`u`), `T_USERMARSHAL` (`U`), `T_STRUCT` (`S`), `T_HASH_DEF` (`}`), and `T_EXTENDED` (`e`).
    - Use `Map<unknown, number>` and `Map<symbol, number>` for $O(1)$ encoder object/symbol reference deduplication (`T_LINK` / `T_SYMLINK`) and a geometric-growth `Uint8Array` buffer writer returning a `Buffer` copy (`Buffer.from(...)`).

- [ ] 2. **Add Comprehensive Ruby Marshal 4.8 Unit & Security Test Suite**:
  - **Files:** **[NEW]** [`packages/yume-engine/tests/ruby-marshal.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/ruby-marshal.test.ts)
  - Verify `load`/`dump` and `loadAll`/`dumpAll` byte-for-byte identity round-trips across synthetic multi-stream RGSS-like payloads (`RubyObject` with `@ivars`, `RubyStruct`, `T_USERDEF` e.g. `RPG::Table`/`Color`/`Tone`, `T_USERMARSHAL`, `:E` UTF-8 & raw binary `Uint8Array` strings, `RubyHash` & `T_HASH_DEF`, `RubyRegexp`, `T_EXTENDED`, `T_BIGNUM`, `RubyFloat` `0`/`-0`/`NaN`/`Infinity`, shared `T_LINK` DAG nodes, and `T_SYMLINK`).
  - Verify security & bounds invariants: `< 64`-byte truncated header, negative/inflated `T_ARRAY`/`T_STRING`/`T_HASH` length (`0x04 0x08 0x5b 0x04 0xff 0xff 0xff 0x7f`) throwing `SaveCodecError` (`'PARSE_FAILED'`) without OOM, unknown Marshal type tag rejection, recursion exceeding `maxDepth`, `__proto__`/`constructor` hash & ivar key rejection, `shouldCancel: () => true`, `maxBufferSizeBytes` (`'DECOMPRESSION_FAILED'`), and `2,000`-key scale performance test (`O(N)` encoder ref tables).

## Acceptance Criteria
- [ ] `packages/yume-engine/src/save-codecs/ruby-marshal.ts` compiles cleanly with zero external runtime dependencies and explicit MIT attribution for `@hyrious/marshal`.
- [ ] `loadAllRubyMarshal` + `dumpAllRubyMarshal` round-trips synthetic multi-stream Ruby Marshal 4.8 fixtures (scalars, floats, bignums, `:E` strings, symbols, hashes, structs, `RubyObject`, `T_USERDEF`, `T_LINK`/`T_SYMLINK` DAGs) byte-for-byte identically.
- [ ] Negative/inflated counts, malformed headers, unknown tags, excessive recursion depth, cycle attacks, cancellation, buffer-size limits, and prototype-pollution keys fail deterministically with typed `SaveCodecError`.
- [ ] Execute automated verification command: `npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck`.

## Verification Command
```bash
npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck
```
