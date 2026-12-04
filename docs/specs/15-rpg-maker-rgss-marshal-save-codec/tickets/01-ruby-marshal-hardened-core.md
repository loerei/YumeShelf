# 01 — Hardened Ruby Marshal 4.8 Core (`@hyrious/marshal` Port) (`@yumeshelf/engine`)

## Epic
PRD: RPG Maker XP / VX / VX Ace (`.rxdata` / `.rvdata` / `.rvdata2`) Save Codec & Archive Auto-Labeling

## Status
done

## Blocked by
- None — can start immediately

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve all existing behaviors in other codecs and shared helpers. Do NOT add external npm runtime dependencies (such as `is-plain-obj`).

- [x] 1. **Port & Harden Ruby Marshal 4.8 Reader/Writer Core**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/ruby-marshal.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/ruby-marshal.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts)
  - Port and refactor MIT-licensed `@hyrious/marshal` (including explicit MIT header attribution `Derived from @hyrious/marshal — MIT License, Copyright (c) 2021 hyrious`) with zero runtime dependencies, importing `isPlainObject` / `isDangerousKey` from `./sanitize.js`, `safeLog` from `./safe-log.js`, and `SaveCodecError` / `formatSaveTooLargeCodecMessage` / `resolveMaxDecompressedBytes` from `./errors.js`. Use erasable TypeScript syntax (`import type` for type-only imports; no `enum`, `namespace`, or constructor parameter properties) for `node --experimental-strip-types` compatibility.
  - Expose `RubyObject`, `RubyStruct`, `RubyClass`, `RubyModule`, `RubyRegexp`, `RubyHash`, `RubyRange`, `RubyInteger`, `RubyFloat`, `RUBY_EXTENDS_SYMBOL = Symbol.for('yumeshelf.rubyMarshalExtends')`, `RUBY_HASH_DEFAULT_SYMBOL = Symbol.for('yumeshelf.rubyMarshalHashDefault')`, plus `loadRubyMarshal(data, options)`, `loadAllRubyMarshal(data, options)`, `dumpRubyMarshal(value, options)`, `dumpAllRubyMarshal(values, options)` accepting `{ logger?, maxBufferSizeBytes?, allowLargeSaves?, maxDepth?, maxStreams?, shouldCancel?, string?, numeric?, hash?, hashSymbolKeysToString?, regexp?, ivarToString?, hashStringKeysToSymbol? }`.
  - Add explicit named re-exports in `packages/yume-engine/src/save-codecs/index.ts` (avoiding wildcard `export *` barrels):
    ```ts
    export {
      loadRubyMarshal,
      loadAllRubyMarshal,
      dumpRubyMarshal,
      dumpAllRubyMarshal,
      RubyObject,
      RubyStruct,
      RubyClass,
      RubyModule,
      RubyRegexp,
      RubyHash,
      RubyRange,
      RubyInteger,
      RubyFloat,
      RUBY_EXTENDS_SYMBOL,
      RUBY_HASH_DEFAULT_SYMBOL,
      type RubyMarshalOptions,
    } from './ruby-marshal.js';
    ```
  - **Bounds, Cycle & Security Hardening**:
    - Validate input type in `toDataView` (`data !== null && data !== undefined && (typeof data === 'string' || data instanceof ArrayBuffer || ArrayBuffer.isView(data))`, throwing `SaveCodecError(..., 'PARSE_FAILED')` rather than raw `TypeError` on `data.buffer`), validate minimum Marshal header (`remaining >= 3` and exact major/minor version `0x04 0x08`) per stream in `load`/`loadAll` (and reject `view.byteLength < 3`, including `0`-byte buffers, upfront in `loadAllRubyMarshal` with `SaveCodecError(..., 'PARSE_FAILED')`); enforce `maxBufferSizeBytes` via `resolveMaxDecompressedBytes` before reading and fail-fast on encoder output growth.
    - Guard every `readFixnum`-derived length/count (`n < 0 || !Number.isSafeInteger(n) || n > view.byteLength - pos`, including `T_IVAR`, `T_OBJECT`, `T_HASH`, `T_HASH_DEF`, `T_STRUCT`, `Array(n)`, and `readBytes(n)`) before allocating or iterating (preventing negative-length pointer rewind and <64-byte OOM amplification), throwing `SaveCodecError(..., 'PARSE_FAILED')`.
    - In `readBignum`, explicitly reject unexpected sign bytes (`sign !== B_POSITIVE && sign !== B_NEGATIVE`) with `SaveCodecError(..., 'PARSE_FAILED')`, and replace `n = readFixnum(p) << 1` (which overflows signed 32-bit `-2147483648 << 1 === 0`) with explicit pre-multiplication bounds checking:
      ```ts
      const wordCount = readFixnum(p);
      if (wordCount < 0 || wordCount > Math.floor((view.byteLength - pos) / 2)) {
        throw new SaveCodecError('Invalid Ruby Marshal bignum length', 'PARSE_FAILED');
      }
      const byteCount = wordCount * 2;
      ```
    - In `T_SYMLINK` and `T_LINK`, bounds-check the decoded index (`if (idx < 0 || idx >= p.symbols.length)` / `if (idx < 0 || idx >= p.objects.length)`) and throw `SaveCodecError(..., 'PARSE_FAILED')` rather than returning `undefined`.
    - Enforce `maxDepth` (default `256`) and active cycle guard on recursive object/ivar deserialization and encoder serialization (tracking `activeStack` vs completed `objects` table; allowing valid Ruby `T_LINK` DAG reuse while rejecting unresolved/self-referential `T_LINK` loops or encoder cycles without infinite recursion; in `T_IVAR`, when `o = readAny(p)` is an object/array, retain `o` in `activeStack` while reading its ivar `(k, v)` pairs so a self-referential `T_LINK` inside `o`'s ivar list is also rejected as a cycle). Also validate `Number.isInteger(obj.value)` for `obj instanceof RubyInteger` in `dumpRubyMarshal` (throwing `SaveCodecError(..., 'PARSE_FAILED')` if non-finite or non-integer) so `Infinity`/`-Infinity` cannot loop infinitely in `w_bignum`.
    - Enforce `isDangerousKey` (`__proto__`, `constructor`, `prototype`) in `hashSet`, `ivarSet`, and `Object.hasOwn(known, klass)` lookups (rejecting prototype pollution with `SaveCodecError(..., 'PARSE_FAILED')`). In `ivarSet`, reject non-symbol ivar keys (unless `typeof k === 'symbol'`), and check `isDangerousKey(resolvedKey)` *after* `Symbol.keyFor(k)` and `ivarToString` `@`-prefix replacement (e.g. `Symbol.for('@__proto__')` with `ivarToString: ''` resolves to `'__proto__'`). Never store `__ruby_extends__` or `__ruby_default__` as plain string properties; use `RUBY_EXTENDS_SYMBOL` and `RUBY_HASH_DEFAULT_SYMBOL` (or `WeakMap`) so `Object.keys()` stays clean.
    - In `dumpRubyMarshal`, skip `RUBY_EXTENDS_SYMBOL`, `RUBY_HASH_DEFAULT_SYMBOL`, and `Symbol.for('yumeshelf.rpgMakerRgssWireMeta')` when iterating `Object.getOwnPropertySymbols(obj)` (`symKeys`) so internal metadata symbols are never serialized as Ruby symbols.
    - Add explicit `default:` branch in tag `switch` throwing `SaveCodecError(..., 'PARSE_FAILED')` with sanitized byte tag hex (never silently returning `undefined`).
    - Assert `typeof klass === 'symbol' && Symbol.keyFor(klass) !== undefined` on `T_OBJECT`, `T_STRUCT`, `T_EXTENDED`, `T_DATA`, `T_UCLASS`, `T_USERDEF`, and `T_USERMARSHAL` (throwing `SaveCodecError(..., 'PARSE_FAILED')` instead of `TypeError` from `Symbol.keyFor(nonSymbol)`), guard `Symbol.keyFor(sym) === undefined` in `w_symbol` with `SaveCodecError(..., 'PARSE_FAILED')` (rather than letting `TextEncoder.encode(undefined)` fail implicitly), and wrap `new RegExp(s, f)` (when `regexp !== 'wrap'`) in `try/catch` to normalize `SyntaxError` into `new SaveCodecError(..., 'PARSE_FAILED', { cause: err })`.
    - Enforce `maxStreams` (default e.g. `10_000`) and `shouldCancel?.()` on stream/container boundaries, logging failures via `safeLog(options?.logger, ...)`.
  - **Fidelity & Performance**:
    - In `T_IVAR`, capture `const prevObjCount = p.objects.length; let o = readAny(p); const origO = o; const targetObjIndex = p.objects.length > prevObjCount ? prevObjCount : -1;` before reading ivar `(k, v)` pairs; when decoding `o` via `:E` or `:encoding`, update `if (targetObjIndex >= 0 && p.objects[targetObjIndex] === origO) p.objects[targetObjIndex] = o;` instead of `p.objects[p.objects.length - 1] = o` (preventing `:encoding` `T_STRING` pushes or `T_LINK` non-pushes from corrupting unrelated `p.objects` slots). Validate `v instanceof Uint8Array || typeof v === 'string'` before decoding `:encoding` (throwing `SaveCodecError('Invalid Ruby Marshal encoding tag', 'PARSE_FAILED')` if malformed), wrap `new TextDecoder(encName)` in `try/catch` (retaining raw `Uint8Array` + encoding metadata on unknown encodings instead of throwing `RangeError`, optionally emitting `safeLog(options?.logger, 'debug', ...)` guarded by `if (options?.logger)`), and for `k === _E`, only decode `o` as UTF-8 when `v === true`; track `:E => false` (ASCII-8BIT) and fallback un-decoded `:encoding` names on retained `Uint8Array` instances in a module-scoped `WeakMap<Uint8Array, string | false>` inside `ruby-marshal.ts` so `dumpRubyMarshal` emits the exact `T_IVAR` wrapper on round-trip without mutating `:E => false` into `:E => true` or polluting `Object.keys()`.
    - Export a package-internal helper `decodeRubyStringValue(val: unknown): string | undefined` from `packages/yume-engine/src/save-codecs/ruby-marshal.ts` (kept internal to `save-codecs/`, NOT re-exported in `save-codecs/index.ts`) that returns `val` if `typeof val === 'string'`, or decodes `Uint8Array` using module-level lazy singleton `TextDecoder` instances (`TextDecoder('utf-8', { fatal: true })`, `TextDecoder('shift_jis', { fatal: false })`, and `TextDecoder('utf-8', { fatal: false })` fallback).
    - Preserve `T_FLOAT` (`-0`, `0`, `inf`, `-inf`, `nan`, IEEE-754 decimal round-trip), `T_BIGNUM`, `T_USERDEF` (`u`), `T_USERMARSHAL` (`U`), `T_STRUCT` (`S`), `T_HASH_DEF` (`}`), and `T_EXTENDED` (`e`).
    - Use `Map<unknown, number>` and `Map<symbol, number>` for $O(1)$ encoder object/symbol reference deduplication (`T_LINK` / `T_SYMLINK`), cache `TextDecoder` instances by encoding label, reuse a single 5-byte `Uint8Array` scratch buffer on the `Dumper` instance for `w_long()`, and use a geometric-growth `Uint8Array` buffer writer (`d.data_.byteLength * 2`, avoiding 32-bit `<< 1` signed overflow when `allowLargeSaves: true`) returning a `Buffer` copy (`Buffer.from(...)`).

- [x] 2. **Add Comprehensive Ruby Marshal 4.8 Unit & Security Test Suite**:
  - **Files:** **[NEW]** [`packages/yume-engine/tests/ruby-marshal.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/ruby-marshal.test.ts)
  - Import exclusively from `'../dist/index.js'` (verifying the public `dist/index.js`, `dist/index.cjs`, and `dist/index.d.ts` contract) plus `createRequire(import.meta.url)('../dist/index.cjs')` to assert `RUBY_EXTENDS_SYMBOL === cjs.RUBY_EXTENDS_SYMBOL` and `RUBY_HASH_DEFAULT_SYMBOL === cjs.RUBY_HASH_DEFAULT_SYMBOL`, alongside `@ts-expect-error` compile-time checks on invalid `RubyMarshalOptions`.
  - Verify `load`/`dump` and `loadAll`/`dumpAll` byte-for-byte identity round-trips across synthetic multi-stream RGSS-like payloads (`RubyObject` with `@ivars`, `RubyStruct`, `T_USERDEF` e.g. `RPG::Table`/`Color`/`Tone`, `T_USERMARSHAL`, `:E` UTF-8 & raw binary `Uint8Array` strings, `RubyHash` & `T_HASH_DEF`, `RubyRegexp`, `T_EXTENDED`, `T_BIGNUM`, `RubyFloat` `0`/`-0`/`NaN`/`Infinity`, shared `T_LINK` DAG nodes, and `T_SYMLINK`).
  - Verify security & bounds invariants: `0`-byte and `< 64`-byte truncated header, negative/inflated `T_ARRAY`/`T_STRING`/`T_HASH` length (`0x04 0x08 0x5b 0x04 0xff 0xff 0xff 0x7f`) throwing `SaveCodecError` (`'PARSE_FAILED'`) without OOM, `T_BIGNUM` with `wordCount = -2147483648` (`0x80000000`), out-of-bounds `T_SYMLINK`/`T_LINK` indices, self-referential `T_LINK` decoder cycle and cyclic JS object/array encoder rejection, `:encoding => "UTF-8"` / `"Shift_JIS"` followed by a `T_LINK` to the encoded string, malformed `:encoding => 123` (`SaveCodecError(..., 'PARSE_FAILED')`), `:encoding => "X-UNKNOWN-CHARSET"` (returns `Uint8Array` without throwing `RangeError` and round-trips preserving `:encoding`), `:E => false` round-trip parity, unknown Marshal type tag rejection, non-symbol class tag rejection on `T_OBJECT`/`T_USERDEF`, invalid `new RegExp` syntax normalization to `SaveCodecError(..., 'PARSE_FAILED')`, recursion exceeding `maxDepth`, `__proto__`/`constructor` hash & ivar key rejection (including `ivarToString: ''` with `:@__proto__`), `maxStreams: 2` rejecting a 3-stream payload (`'PARSE_FAILED'`), `shouldCancel: () => true`, `maxBufferSizeBytes` (`'DECOMPRESSION_FAILED'`), and `2,000`-key scale test verifying structural round-trip correctness and `shouldCancel` / bounded completion without tight wall-clock timing thresholds.

## Acceptance Criteria
- [x] `packages/yume-engine/src/save-codecs/ruby-marshal.ts` compiles cleanly with zero external runtime dependencies, explicit MIT attribution for `@hyrious/marshal`, and public named re-exports via `packages/yume-engine/src/save-codecs/index.ts` (`dist/index.js`, `dist/index.cjs`, `dist/index.d.ts`).
- [x] `loadAllRubyMarshal` + `dumpAllRubyMarshal` round-trips synthetic multi-stream Ruby Marshal 4.8 fixtures (scalars, floats, bignums, `:E` strings, symbols, hashes, structs, `RubyObject`, `T_USERDEF`, `T_LINK`/`T_SYMLINK` DAGs) byte-for-byte identically.
- [x] Negative/inflated counts, `T_BIGNUM` shift-overflow (`0x80000000`), out-of-bounds `T_SYMLINK`/`T_LINK` indices, malformed headers, unknown tags, non-symbol class tags, invalid `RegExp` patterns, excessive recursion depth, cycle attacks, cancellation, buffer-size limits, and prototype-pollution keys (including `ivarToString: ''` with `:@__proto__`) fail deterministically with typed `SaveCodecError`.
- [x] `tests/ruby-marshal.test.ts` imports exclusively from `'../dist/index.js'`, verifies ESM/CJS symbol parity (`RUBY_EXTENDS_SYMBOL`, `RUBY_HASH_DEFAULT_SYMBOL`) and `@ts-expect-error` option contracts.
- [x] Execute automated verification command: `npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck`.

## Verification Command
```bash
npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck
```
