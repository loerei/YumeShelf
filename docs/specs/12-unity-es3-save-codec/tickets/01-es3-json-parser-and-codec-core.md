# 01 — ES3 JSON Parser, Cipher Envelopes & Schema Codec (`@yumeshelf/engine`)

## Epic
PRD: Unity Easy Save 3 (ES3) Codec, Local Key Extractor & Manual Key Fallback

## Status
planned

## Blocked by
- `None — can start immediately`

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve all existing save codecs (`pure-json`, `keyed-json`, `tinc-double-aes-json`, etc.), existing schema extractors, and initial intended behavior. Do NOT alter unrelated codecs or UI files.

- [x] 1. **Register `unity-es3` Strategy & Structured Key Errors**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/types.ts), **[MODIFY]** [`packages/yume-engine/src/saves/errors.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/saves/errors.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts)
  - Add `'unity-es3'` to `CanonicalSaveStrategy`, `'es3'` to `ShorthandSaveStrategy`, and map `'es3'` / `'unity-es3'` in `STRATEGY_CANONICAL_MAP`.
  - Define typed `SaveCodecError` codes `'ES3_KEY_REQUIRED'` and `'ES3_KEY_INVALID'` (preserving backward compatibility with existing error classes) so callers distinguish missing passwords from failed decryption attempts.
  - Extend `SaveCodecOptions` / `SaveCodecContext` cleanly with optional `password?: string;` and `engine?: string;`.
  - In `detectSaveStrategy(fileName, rawBuffer, jsonData, options)` (`packages/yume-engine/src/save-codecs/index.ts`), check `ES3_WIRE_META` on `jsonData` (Step 1), `.es3` extension (Step 2), and ES3 buffer sniffing (plain ES3 JSON markers / GZip `1f 8b` / AES-128-CBC block alignment when `options?.engine === 'unity'` for `.json` or extensionless files) (Step 3). In `UnityEs3SaveCodec.sniff`, AES-128-CBC block-alignment sniffing (`raw.length >= 32 && (raw.length - 16) % 16 === 0` when `options?.engine === 'unity'`) MUST NOT match buffers whose trimmed/BOM-stripped prefix starts with `{` or `[` with printable UTF-8 text (plain JSON); bound both the printable UTF-8 check and the `"__type"` / unquoted-numeric-key plain JSON marker scan to a fixed prefix slice (e.g., `16_384` bytes), trimming back any incomplete trailing multi-byte UTF-8 sequence at the slice boundary (up to 3 trailing lead/continuation bytes) so CJK/Japanese characters straddling the slice boundary do not produce `\uFFFD` and falsely fail the printable-UTF-8 check. Plain JSON buffers must match ES3 only when explicit ES3 markers (`"__type"` or unquoted numeric object keys) are present; otherwise `.json` files fall through to Step 4 (`pure-json` / `keyed-json`).
- [x] 2. **Implement `UnityEs3SaveCodec` (Parser, GZip, AES-128-CBC & Round-Trip Preservation)**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/unity-es3.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/unity-es3.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts), **[MODIFY]** [`packages/yume-engine/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/index.ts)
  - Reuse `safeLog` from `./safe-log.js` for diagnostic logging (avoiding circular imports with `schema/index.ts`).
  - Build a dedicated ES3 JSON pre-parser/tokenizer converting ES3 unquoted numeric dictionary keys (including optional leading `-` and surrounding whitespace, e.g. `{3200030:{...},-1:{...}, 3100030 : {...}}`) into valid JSON without altering string literals, accumulating unchanged spans with `chunks.push(src.slice(lastIdx, idx))` + `chunks.join('')` (returning `src` directly when zero unquoted numeric keys are found), and stripping forbidden prototype keys (`__proto__`, `constructor`, `prototype`) via `sanitizeDeep`.
  - Implement ES3 buffer sniff/decode/encode handling all 4 ES3 transport modes with explicit branch ordering in `UnityEs3SaveCodec.decode` (sharing the bounded printable-UTF-8 + trimmed/BOM-stripped `{` / `[` prefix helper used by `UnityEs3SaveCodec.sniff`):
    1. Check GZip (`rawData[0] === 0x1f && rawData[1] === 0x8b && rawData[2] === 0x08` -> `zlib.gunzipSync`; if `zlib.gunzipSync` throws a non-limit `Z_DATA_ERROR` or `Z_BUF_ERROR` on a block-aligned buffer `rawData.length >= 32 && (rawData.length - 16) % 16 === 0`, fall through to the AES-128-CBC decryption branch so a random 16-byte IV starting with `0x1f 0x8b` is not misclassified as corrupt GZip) (Mode 2).
    2. Else check plain-JSON UTF-8 prefix (trimmed/BOM-stripped prefix starts with `{` or `[` and bounded slice is printable UTF-8, Mode 1) **before** entering the AES-128-CBC branch so 16-byte-aligned plain JSON `.es3` files (`(len - 16) % 16 === 0`) are not misclassified as encrypted.
    3. Else if `rawData.length >= 32 && (rawData.length - 16) % 16 === 0`, enter AES-128-CBC decryption (16-byte IV prefix, `PBKDF2-HMAC-SHA1(password, iv, 100, 16)`) yielding plain JSON (Mode 3) or GZip-compressed JSON (Mode 4).
    4. Else throw `SaveCodecError(..., 'PARSE_FAILED')`.
  - Strip a leading UTF-8 BOM (`if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);`) after `toString('utf8')` in all text-decode paths (Modes 1–4) before running the ES3 unquoted-key pre-parser and `safeJsonParse`. Immediately after `safeJsonParse` (before attaching `decoded[ES3_WIRE_META] = wireMeta`), validate that the parsed root is a plain JSON object via `isPlainObject(parsed)`:
    ```ts
    if (!isPlainObject(parsed)) {
      throw new SaveCodecError('Decoded ES3 save payload must be a JSON object', 'PARSE_FAILED');
    }
    ```
    In Mode 1/2 (plain JSON / GZip), this fails fast with `SaveCodecError(..., 'PARSE_FAILED')` rather than throwing an unhandled `TypeError` on `null`/primitive roots or propagating an `Array` root to `extractUnityEs3Schema` / `applySaveUpdates`; inside Mode 3/4 (AES-128-CBC `try/catch`), it is caught and mapped to `'ES3_KEY_INVALID'`.
  - Inside the AES-128-CBC decryption branch (Modes 3 and 4) of `UnityEs3SaveCodec.decode`, explicitly check `if (password === undefined) throw new SaveCodecError('ES3 save is encrypted and requires a password', 'ES3_KEY_REQUIRED');` **before** entering the `try/catch` block (otherwise `ES3_KEY_REQUIRED` would be caught and remapped to `'ES3_KEY_INVALID'`). Wrap the decryption sequence in `try/catch` so any decryption, non-limit decompression, or JSON parse failure on the decrypted payload throws `new SaveCodecError('Invalid ES3 password or corrupted encrypted payload', 'ES3_KEY_INVALID', { cause: err })` (preserving `DECOMPRESSION_FAILED` for `isZlibBufferLimitError(err)` and `plainBytes.length > maxDecompressedBytes`, and never logging `password`). Whenever `ciphertext.length > 4096`, perform an $O(1)$ 48-byte pre-check **inside** that AES-128-CBC `try/catch` block before decrypting the full `ciphertext`:
    - **Tail PKCS#7 check (32 bytes)**: Decrypt only the final 16-byte block (`rawData.subarray(rawData.length - 16)`) using the penultimate block (`rawData.subarray(rawData.length - 32, rawData.length - 16)`) as the IV with default PKCS#7 padding enabled (`tailDecipher.update(lastBlock); tailDecipher.final();`), rejecting ~255/256 wrong keys immediately.
    - **Header magic check (16 bytes)**: Decrypt only the first 16-byte ciphertext block (`ciphertext.subarray(0, 16)`) using the file IV with `setAutoPadding(false)` (`headDecipher.update(ciphertext.subarray(0, 16)); headDecipher.final();`), and throw `SaveCodecError(..., 'ES3_KEY_INVALID')` unless the block starts with GZip magic (`0x1f 0x8b`), UTF-8 BOM (`0xef 0xbb 0xbf`), optional ASCII whitespace (`0x20`/`0x09`/`0x0a`/`0x0d`) followed by `{` (`0x7b`) or `[` (`0x5b`), or all 16 bytes are ASCII whitespace.
    - Only if both pre-checks pass, proceed to full-buffer `decipher.update(ciphertext)` + `decipher.final()`, `zlib.gunzipSync` (with `maxOutputLength`), ES3 pre-parsing, and `safeJsonParse`.
  - In `UnityEs3SaveCodec.encode()`, read `const meta = jsonData?.[ES3_WIRE_META];` **before** calling `sanitizeDeep(jsonData)` (since `sanitizeDeep` drops Symbol properties), delete `_userMappings` and `$type` from `cleanData` (matching `PureJsonSaveCodec.encode`), and when `meta?.encrypted === true`, resolve `const password = context?.options?.password !== undefined ? context.options.password : meta.usedPassword;` (using `!== undefined`, never `||`, so `''` is preserved) and throw `new SaveCodecError('ES3 save is encrypted and requires a password', 'ES3_KEY_REQUIRED')` if `password === undefined` before calling `crypto.pbkdf2Sync`.
  - Attach envelope metadata via `ES3_WIRE_META = Symbol.for('yumeshelf.es3WireMeta')` (matching `FLASH_SOL_WIRE_META` in `flash-sol.ts`, never `WeakMap` or unregistered `Symbol()`) on the decoded root object recording `{ encrypted: boolean; compressed: boolean; usedPassword?: string }` with `toJSON()` and `[Symbol.for('nodejs.util.inspect.custom')]()` redacting `usedPassword`, and defining `usedPassword` as non-enumerable (`enumerable: false`) so `JSON.stringify`, `util.inspect`, `{ ...decoded[ES3_WIRE_META] }`, `Object.keys`, and `Object.entries` never expose it while `UnityEs3SaveCodec.encode()` continues reading `meta.usedPassword` directly and `SaveDataEngine.sanitizeSaveData` preserves `ES3_WIRE_META` via `Object.getOwnPropertySymbols`:
    ```ts
    const wireMeta: {
      encrypted: boolean;
      compressed: boolean;
      usedPassword?: string;
      toJSON: () => { encrypted: boolean; compressed: boolean; usedPassword?: string };
      [key: symbol]: () => { encrypted: boolean; compressed: boolean; usedPassword?: string };
    } = {
      encrypted,
      compressed,
      toJSON() {
        return {
          encrypted: this.encrypted,
          compressed: this.compressed,
          ...(this.usedPassword !== undefined ? { usedPassword: '[REDACTED]' } : {}),
        };
      },
      [Symbol.for('nodejs.util.inspect.custom')]() {
        return this.toJSON();
      },
    };
    if (usedPassword !== undefined) {
      Object.defineProperty(wireMeta, 'usedPassword', {
        value: usedPassword,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    ```
  - Resolve the decompressed byte ceiling via `const maxDecompressedBytes = resolveMaxDecompressedBytes(context?.options);` (matching `RpgMakerMzSaveCodec`) and enforce it across all ES3 decode paths:
    - Enforce `if (maxDecompressedBytes !== undefined && rawData.length > maxDecompressedBytes)` before parsing/decrypting, throwing `new SaveCodecError(formatSaveTooLargeCodecMessage(rawData.length, maxDecompressedBytes, 'ES3 save'), 'DECOMPRESSION_FAILED')`.
    - Pass `maxDecompressedBytes !== undefined ? { maxOutputLength: maxDecompressedBytes } : undefined` to `zlib.gunzipSync(...)` for both Mode 2 (GZip) and Mode 4 (AES-128-CBC + GZip).
    - Catch `isZlibBufferLimitError(err)` and throw `new SaveCodecError(formatSaveTooLargeCodecMessage(null, maxDecompressedBytes!, 'Decompressed ES3 save'), 'DECOMPRESSION_FAILED', { cause: err })`.
    - Check `if (maxDecompressedBytes !== undefined && plainBytes.length > maxDecompressedBytes)` before ES3 JSON pre-parsing and `safeJsonParse`, throwing `new SaveCodecError(formatSaveTooLargeCodecMessage(plainBytes.length, maxDecompressedBytes, 'ES3 save'), 'DECOMPRESSION_FAILED')`.
    - Never pass `password`, `usedPassword`, or raw `context.options` into `safeLog` or `SaveCodecError` messages, and guard any `debug`/`info` `safeLog` context object allocation behind `if (context?.options?.logger)`.
    - Symmetrically verify `applySaveUpdates` in `packages/yume-engine/src/save-codecs/index.ts` enforces `resolveMaxDecompressedBytes` on `rawBuffer` and passes `maxBufferSizeBytes` into `decodeSaveFile`.
  - Expose `UnityEs3SaveCodec` and `ES3_WIRE_META` from `save-codecs/index.ts`, `src/index.ts`, and `YumeEngine` dispatch (`decodeSaveFile` / `encodeSaveFile`).
- [x] 3. **ES3 Wrapper Schema Extraction & Surgical Updates**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/schema/unity-es3.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/unity-es3.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/schema/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/index.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts)
  - Extract `extractUnityEs3Schema` and `applyUnityEs3Delta` into `schema/unity-es3.ts` (reusing `safeLog` from `../safe-log.js`, `AddSaveFieldFn` from `./index.js`, and `isPlainObject`/`normalizeScalarValue`/`inferScalarTargetType` from `../sanitize.js`), dispatch `'unity-es3'` from `schema/index.ts`, and dispatch `applySaveUpdates` to `applyUnityEs3Delta` for `'unity-es3'` in `packages/yume-engine/src/save-codecs/index.ts`. Define `const ES3_RESERVED_ROOT_KEYS = new Set(['$type', '_userMappings']);` (matching `FLASH_SOL_RESERVED_KEYS` in `packages/yume-engine/src/save-codecs/schema/flash-sol.ts`) and skip `ES3_RESERVED_ROOT_KEYS.has(propKey)` at the top-level root loop of `extractUnityEs3Schema` (and reject/skip `ES3_RESERVED_ROOT_KEYS` in `applyUnityEs3Delta` when resolving root keys).
  - Unwrap top-level ES3 entries (`{"__type": "...", "value": <T>}` including scalar wrappers and nested object/array containers such as `UnityEngine.GameObject[]` with `_ES3Ref` fields) cleanly so users see editable fields without exposing raw `"__type"` rows as editable strings, while writing updated scalar values back inside `.value` and preserving original `"__type"` and `_ES3Ref` metadata verbatim. When `extractUnityEs3Schema` traverses an `Array.isArray(node)` container (both root-level ES3 array wrappers under their own `tabId` and nested arrays inside objects or arrays), format dense array indices `0..node.length - 1` using bracket notation without a leading dot (`const childKey = keyPrefix ? `${keyPrefix}[${i}]` : `[${i}]`;`, producing `[0]`, `[0].hp`, `items[0]`, `matrix[0][1]`) rather than `extractFlashSolSchema`'s dot-joined `${keyPrefix}.${k}`. Constrain `extractUnityEs3Schema` so every emitted `tabId` strictly satisfies `/^[a-zA-Z0-9_-]+$/` (required by `QUALIFIED_KEY_REGEX` in `src/main/ipc/controllers/save-editor.controller.ts`): route scalars and nested ES3 objects/arrays into `'variables'` (numbers/strings) and `'switches'` (booleans), or only emit a custom `tabId` when `/^[a-zA-Z0-9_-]+$/` matches the top-level ES3 key and fall back to `'variables'`/`'switches'` with the top-level key preserved as the `key` prefix for any key containing spaces, dots, slashes, or non-ASCII characters (e.g. `"Player Data"`, `"save.slot"`, `"ゲーム設定"`); when a top-level ES3 key is literally `'variables'` or `'switches'` and wraps a nested object/array routed into `'variables'`/`'switches'`, preserve `'variables.'`/`'switches.'` as the `key` prefix so it cannot collide with top-level scalars routed to `'variables'`/`'switches'`.
  - In `applyUnityEs3Delta` (`packages/yume-engine/src/save-codecs/schema/unity-es3.ts`), do NOT resolve nested paths via naive `key.split('.')`. Implement greedy own-property prefix traversal so dotted top-level keys wrapping nested objects/arrays (e.g., `"save.slot": { "__type": "...", "value": { "hp": 100 } }` -> `variables:save.slot.hp`) resolve symmetrically back into the corresponding `.value` wrapper:
    - If `tabId === 'variables' || tabId === 'switches'`, resolve `key` against `decoded` first; if not found and `Object.hasOwn(decoded, tabId)`, resolve against `decoded[tabId]` (unwrapping `.value` if wrapper). If `tabId !== 'variables' && tabId !== 'switches'`, resolve `decoded[tabId]` (`!isDangerousKey(tabId) && Object.hasOwn(decoded, tabId)`) and traverse `key` inside it.
    - At each node (unwrapping ES3 `{ __type, value }` wrappers when `isEs3Wrapper(node)`):
      - If `Array.isArray(current)` at the start of the traversal step (supporting root-level ES3 array containers emitted under their own `tabId` as well as nested arrays), parse `const idxMatch = /^\[(0|[1-9]\d*)\](?:\.(.+)|(\[.+))?$/.exec(remaining);`, verify bounds `idx >= 0 && idx < current.length`, and either mutate the leaf element (preserving ES3 wrapper `.value` if wrapped) when `!rest` or descend into `current[idx]` with `remaining = rest`.
      - For plain objects: first check `!isDangerousKey(remaining) && Object.hasOwn(node, remaining)` for direct leaf mutation; otherwise select the longest own key `k` of `node` (`!isDangerousKey(k)`) where `remaining.length > k.length && remaining.startsWith(k) && (remaining[k.length] === '.' || remaining[k.length] === '[')` (avoiding intermediate string concatenations), descend into `node[k]` (unwrapping `.value` if wrapper), and continue with the remainder (supporting `[index]` array bounds with `Number.isInteger(idx) && idx >= 0 && idx < arr.length`, rejecting `length` and non-own keys).
  - Enforce explicit structural traversal bounds in `extractUnityEs3Schema`:
    ```ts
    const MAX_ES3_SCHEMA_DEPTH = 64;
    const MAX_ES3_SCHEMA_VISITS = 100_000;
    // Track activeStack = new WeakSet<object>() (add on entry, delete in finally) to reject cyclic references,
    // cap recursion at depth > MAX_ES3_SCHEMA_DEPTH and node visits > MAX_ES3_SCHEMA_VISITS,
    // and invoke shouldCancel?.() before descending.
    // Unlike extractFlashSolSchema (which silently returns on depth/cycle bounds), explicitly
    // throw new SaveCodecError(..., 'PARSE_FAILED') on activeStack.has(node), depth > MAX_ES3_SCHEMA_DEPTH,
    // state.visits > MAX_ES3_SCHEMA_VISITS, and shouldCancel?.().
    ```
  - Harden nested prototype-pollution checks at the `@yumeshelf/engine` library boundary:
    - In `packages/yume-engine/src/save-codecs/index.ts` (`applySaveUpdates`), broaden the dangerous-key segment check from `key.split('.').some((seg) => isDangerousKey(seg))` to `key.split(/[.:/\\[\]]/).some((seg) => isDangerousKey(seg))` (matching `QUALIFIED_KEY_REGEX` in `src/main/ipc/controllers/save-editor.controller.ts`).
    - Inside `applyUnityEs3Delta`, validate every resolved path segment with `isDangerousKey(seg)` and `Object.hasOwn(current, seg)` (for plain objects) or bounded non-negative integer index checks (for arrays, rejecting `length` and non-own keys) before traversing or mutating `.value`.
- [x] 4. **ES3 Codec & Schema Unit Tests**:
  - **Files:** **[NEW]** [`packages/yume-engine/tests/unity-es3.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/unity-es3.test.ts)
  - Import all tested symbols exclusively from `'../dist/index.js'` (matching `flash-sol.test.ts` and `headless-save-codecs.test.ts`), never from `'../src/...'`.
  - Construct encrypted Mode 3 (AES-128-CBC) and Mode 4 (AES-128-CBC + GZip) test fixtures via an independent programmatic `node:crypto` helper (matching `buildLso` in `packages/yume-engine/tests/flash-sol.test.ts`), rather than calling `UnityEs3SaveCodec.encode()` to generate inputs for `decode()`:
    ```ts
    function buildEncryptedEs3(plainBytes: Buffer, password: string, iv: Buffer, compress = false): Buffer {
      const payload = compress ? zlib.gzipSync(plainBytes) : plainBytes;
      const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([iv, cipher.update(payload), cipher.final()]);
    }
    ```
  - Assert that two consecutive `YumeEngine.encodeSaveFile('unity-es3', ...)` calls on a decoded encrypted payload generate distinct 16-byte IV prefixes (`!out1.subarray(0, 16).equals(out2.subarray(0, 16))` and `!out1.subarray(0, 16).equals(sourceIv)`) while both still decode cleanly via `buildEncryptedEs3` / `decodeSaveFile`.
  - Cover plain JSON with unquoted numeric keys (including negative keys `{-1:{...}}` and whitespace `{ 3200030 : {...} }`), GZip, AES-only (including multi-byte UTF-8 Hangul password `'도로도로롱'`), AES+GZip, missing password (`password: undefined` throws `SaveCodecError` with `code: 'ES3_KEY_REQUIRED'`), empty-string vs. wrong password (`password: ''` throws `SaveCodecError` with `code: 'ES3_KEY_INVALID'` on a non-empty-password save and decodes cleanly when encrypted with `''`), deterministic wrong-password AES-128-CBC PKCS#7 padding collision (using a fixed IV and non-JSON/non-gzip payload via `buildEncryptedEs3` with no unseeded random search loop, verifying `decipher.final()` passing on random bytes still throws `SaveCodecError` with `code === 'ES3_KEY_INVALID'` rather than `'PARSE_FAILED'`), `__type` + `value` unwrapping (both scalar wrappers and `UnityEngine.GameObject[]` / `_ES3Ref` array wrappers), ES3 top-level keys with spaces, dots (including `"save.slot": { "__type": "...", "value": { "hp": 100 } }` wrapping a nested object), slashes, non-ASCII characters, and a literal `"variables"` top-level ES3 wrapper/object entry emitting `tabId` matching `/^[a-zA-Z0-9_-]+$/` and round-tripping through `extractSaveSchema` + `applySaveUpdates` (verifying `decoded["save.slot"].value.hp` and `decoded.variables` mutate in-place without creating a spurious `decoded.save` object), surgical delta round-trip, prototype-pollution key rejection, non-ES3 plain JSON `.json` buffer whose byte length is a multiple of 16 (`>= 32`, e.g. 48 bytes) with `options: { engine: 'unity' }` (including a case where a multi-byte CJK/Japanese UTF-8 character straddles the bounded prefix-sniffing slice boundary) detecting as `'pure-json'` rather than `'unity-es3'`.
  - Add adversarial schema & update boundary tests in `unity-es3.test.ts`:
    - Assert `YumeEngine.extractSaveSchema('unity-es3', ...)` rejects cyclic objects, payloads exceeding `MAX_ES3_SCHEMA_DEPTH`, payloads exceeding `MAX_ES3_SCHEMA_VISITS` (`100_000`), and `{ shouldCancel: () => true }` with `SaveCodecError` (`code === 'PARSE_FAILED'`) instead of throwing `RangeError: Maximum call stack size exceeded`:
      ```ts
      // Wide shallow ES3 payload exceeding MAX_ES3_SCHEMA_VISITS (100_000) without exceeding MAX_ES3_SCHEMA_DEPTH (64)
      const widePayload: Record<string, Record<string, number>> = {};
      for (let i = 0; i < 200; i += 1) {
        const bucket: Record<string, number> = {};
        for (let j = 0; j < 501; j += 1) {
          bucket[`k_${j}`] = j;
        }
        widePayload[`group_${i}`] = bucket;
      }
      assert.throws(
        () => YumeEngine.extractSaveSchema('unity-es3', widePayload),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      ```
    - Assert `YumeEngine.applySaveUpdates('unity-es3', ...)` with an injected `logger` spy in `options` ignores/rejects nested prototype-pollution keys (e.g. `variables:PlayerData.__proto__.polluted`, `variables:PlayerData[constructor]`, `variables:PlayerData/prototype/x`): (a) `Object.prototype` has no injected properties, (b) re-decoding the returned `Buffer` via `YumeEngine.decodeSaveFile('unity-es3', ...)` matches the original fixture data unchanged, and (c) `logger.warn` recorded the dangerous-key rejection for each attempted segment.
  - Assert `SaveCodecError` (`code === 'DECOMPRESSION_FAILED'`, `/^SAVE_TOO_LARGE:/` message) and `allowLargeSaves: true` recovery for both Mode 2 (GZip) and Mode 4 (AES-128-CBC + GZip) payloads exceeding a small `maxBufferSizeBytes` (e.g. `1024`), and assert via an injected `logger` spy in `context.options` that neither `password` nor `usedPassword` appears in logged messages or `err.message`.
  - Add unit tests in `unity-es3.test.ts` covering:
    - A plain JSON `.es3` buffer whose byte length is a multiple of 16 (`>= 32`, e.g. 48 bytes) decoded with `password: undefined`, plus UTF-8 BOM-prefixed (`0xEF 0xBB 0xBF`) ES3 payloads across both Mode 1 (plain JSON) and Mode 2/3 (`zlib.gzipSync` / `buildEncryptedEs3`).
    - Multi-block encrypted ES3 payloads (`> 4096` bytes) exercising the 48-byte pre-check for: (a) an invalid password (`ES3_KEY_INVALID`), (b) a valid password with `> 16` bytes of leading whitespace before `{`, and (c) a valid GZip-compressed Mode 4 payload constructed with varied/incompressible JSON data explicitly asserting `encryptedMode4.length - 16 > 4096` before calling `YumeEngine.decodeSaveFile`.
    - `UnityEs3SaveCodec.encode` boundary checks: (a) `encodeSaveFile('unity-es3', ...)` with `ES3_WIRE_META: { encrypted: true, compressed: false }` and `usedPassword: undefined` (without `options.password`) throws `SaveCodecError` (`code === 'ES3_KEY_REQUIRED'`), (b) `usedPassword: ''` re-encrypts cleanly such that `YumeEngine.decodeSaveFile('unity-es3', out, { options: { password: '' } })` succeeds while a wrong password throws `ES3_KEY_INVALID`, and (c) re-decoding the encoded output confirms both `_userMappings` and `$type` are absent.
    - `ES3_WIRE_META` redaction: assert using `node:util` `inspect(decoded)` and `JSON.stringify(decoded[ES3_WIRE_META])` (plus `Object.keys(decoded[ES3_WIRE_META])` and `{ ...decoded[ES3_WIRE_META] }`) on an encrypted decoded payload that the plaintext password does not appear in any of them and `'[REDACTED]'` is emitted by `inspect` and `JSON.stringify`.
    - Root-level and nested ES3 array container round-trip: extract and update elements inside a top-level ES3 array wrapper (e.g. `"partyItems": { "__type": "System.Int32[]", "value": [10, 20] }` or `UnityEngine.GameObject[]`) and a nested array inside a dotted object (`"save.slot": { "__type": "...", "value": { "items": [10, 20] } }`) via `extractSaveSchema` + `applySaveUpdates`, asserting the emitted bracketed key format (`partyItems:[0]` and `variables:save.slot.items[0]`, not dot-joined `partyItems:0` / `items.0`) and verifying `applySaveUpdates` mutates `.value[0]` in-place.
    - Non-object JSON root guard: Mode 1 plain `.es3` payloads whose JSON root is `null`, a primitive (`123`), or a JSON array (`[1, 2]`) throw `SaveCodecError` with `code === 'PARSE_FAILED'`.
    - Reserved root key exclusion: pass a decoded ES3 root object containing `_userMappings: [{ offset: 1, name: 'Gold' }]` and `$type: 'UnityEs3Save'` to `YumeEngine.extractSaveSchema('unity-es3', ...)` and assert neither `_userMappings` nor `$type` is emitted as a tab or field.
  - Add dual-format CJS smoke verification via `createRequire(import.meta.url)` importing `'../dist/index.cjs'`, asserting `err instanceof cjs.SaveCodecError` against an error thrown by `cjs.UnityEs3SaveCodec.decode` (matching `flash-sol.test.ts`) and `cjs.ES3_WIRE_META === esm.ES3_WIRE_META` across ESM/CJS boundaries, plus compile-time type contract assertions (`'unity-es3' satisfies CanonicalSaveStrategy`, `'es3' satisfies ShorthandSaveStrategy`, `'ES3_KEY_REQUIRED' satisfies SaveCodecErrorCode`, `'ES3_KEY_INVALID' satisfies SaveCodecErrorCode`, and `// @ts-expect-error` for an invalid `CanonicalSaveStrategy` literal).

## Acceptance Criteria
- [x] `UnityEs3SaveCodec` decodes and faithfully re-encodes plain (including 16-byte-aligned plain JSON `.es3` and UTF-8 BOM-prefixed payloads across Modes 1–4), GZip, AES-128-CBC, and AES+GZip ES3 payloads without altering original encryption/compression envelope flags, validates `isPlainObject(parsed)` before attaching `ES3_WIRE_META` (throwing `SaveCodecError` with `code === 'PARSE_FAILED'` on `null`/primitive/array Mode 1/2 roots), executes the 48-byte tail PKCS#7 + header magic pre-check inside the AES-128-CBC `try/catch` for `ciphertext.length > 4096`, enforces `resolveMaxDecompressedBytes` / `maxOutputLength` (`SAVE_TOO_LARGE:` `DECOMPRESSION_FAILED`) across Mode 2 and Mode 4, strips `_userMappings` and `$type` on `encode()` while throwing `ES3_KEY_REQUIRED` when `encrypted: true` and password is `undefined` (preserving `''`), and redacts `usedPassword` on `ES3_WIRE_META` via `toJSON()`, `nodejs.util.inspect.custom`, and `enumerable: false` with zero password/secret leakage in `safeLog` or `SaveCodecError`.
- [x] Non-ES3 plain JSON `.json` buffers whose byte length is a multiple of 16 (`>= 32`, including CJK/Japanese UTF-8 characters straddling the prefix-sniffing slice boundary) with `options: { engine: 'unity' }` detect as `'pure-json'` rather than `'unity-es3'`.
- [x] Unquoted numeric object keys inside ES3 payloads (including negative keys `{-1:{...}}` and surrounding whitespace) parse cleanly and survive round-trip writes without `SyntaxError`.
- [x] Attempting to decode an encrypted ES3 buffer with `password: undefined` throws `SaveCodecError` (`ES3_KEY_REQUIRED`), while explicit `password: ''` on a non-empty-password save, an incorrect password, or a wrong password that happens to pass AES-128-CBC PKCS#7 padding throws `SaveCodecError` (`ES3_KEY_INVALID`, never `PARSE_FAILED`) and `password: ''` decodes saves encrypted with `''`.
- [x] `extractSaveSchema` enforces `MAX_ES3_SCHEMA_DEPTH`, `MAX_ES3_SCHEMA_VISITS`, cycle detection, and `shouldCancel` (throwing `SaveCodecError` with `code === 'PARSE_FAILED'`), skips `ES3_RESERVED_ROOT_KEYS` (`'$type'`, `'_userMappings'`) at the root in both `extractUnityEs3Schema` and `applyUnityEs3Delta`, unwraps `{"__type", "value"}` wrappers without emitting `"__type"` as an editable field, formats dense array indices using bracket notation (`[0]`, `items[0]`, `matrix[0][1]`), emits `tabId` values strictly matching `/^[a-zA-Z0-9_-]+$/` (even for top-level ES3 keys with spaces, dots, slashes, or non-ASCII characters, and preserving `'variables.'`/`'switches.'` prefixes for literal `'variables'`/`'switches'` nested containers), and `applySaveUpdates` / `applyUnityEs3Delta` reject nested prototype-pollution segments (`[.:/\\[\]]`) and non-own keys while resolving root-level ES3 array containers (`partyItems:[0]`), nested arrays (`variables:save.slot.items[0]`), dotted top-level keys (`"save.slot"`), and literal `"variables"`/`"switches"` entries symmetrically via longest-own-key prefix traversal and preserving `"__type"`.
- [x] `unity-es3.test.ts` constructs encrypted Mode 3 and Mode 4 test fixtures independently of `UnityEs3SaveCodec.encode()`, verifies fresh 16-byte IV generation across consecutive encrypted writes, imports strictly from `'../dist/index.js'`, passes dual-format `'../dist/index.cjs'` smoke (`err instanceof cjs.SaveCodecError`, `cjs.ES3_WIRE_META === esm.ES3_WIRE_META`), and passes `pnpm --filter @yumeshelf/engine typecheck` (`tsconfig.test.json`).
- [x] Execute automated verification command: `npm run build:engine && node --experimental-strip-types --test packages/yume-engine/tests/unity-es3.test.ts && pnpm --filter @yumeshelf/engine typecheck; if ($?) { npm run typecheck }`.

## Verification Command
```bash
npm run build:engine && node --experimental-strip-types --test packages/yume-engine/tests/unity-es3.test.ts && pnpm --filter @yumeshelf/engine typecheck; if ($?) { npm run typecheck }
```
