# 02 — Strategy Registration, Schema Flattening & `localhost` Isolation (`@yumeshelf/engine`)

## Epic
PRD: Adobe Flash `.sol` (LSO / AMF0 & AMF3) Save Codec

## Status
planned

## Blocked by
- `01` — Flash `.sol` (LSO / AMF0 & AMF3) Codec & Reference Tables (`@yumeshelf/engine`)

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve all non-Flash strategies and resolvers, and test resolver isolation strictly via `MockFileSystemProvider`.

- [x] 1. **Extract Shared Scalar/Type Helpers, `safeLog` Re-Export & `AddSaveFieldFn` (`sanitize.ts` & `schema/index.ts`)**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/save-codecs/sanitize.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/sanitize.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/schema/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/index.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts)
  - Export `normalizeScalarValue`, `inferScalarTargetType`, and `isPlainObject` from `packages/yume-engine/src/save-codecs/sanitize.ts` (acyclic leaf utility with zero internal imports), and update `packages/yume-engine/src/save-codecs/index.ts` to import them from `./sanitize.js` instead of keeping private duplicates.
  - Update `packages/yume-engine/src/save-codecs/schema/index.ts` to import and re-export `safeLog` from `../safe-log.js` (preserving existing external/sibling exports) and export `AddSaveFieldFn` matching `addField` (`(tabId: string, key: string, rawVal: unknown, defaultScalar: number | string | boolean, defaultType: 'number' | 'string' | 'boolean', customLabel?: string, readOnly?: boolean) => void`).
- [x] 2. **Register `'flash-sol'` Strategy & LSO Sniffing**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/types.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts)
  - Add `'flash-sol'` to `CanonicalSaveStrategy`, `'sol'` and `'flash'` to `ShorthandSaveStrategy`, and register aliases in `STRATEGY_CANONICAL_MAP`.
  - Add `.sol` to `listSupportedSaveExtensions()` and update `detectSaveStrategy()` to match `Boolean(jsonData?.[FLASH_SOL_WIRE_META])`, `baseName.endsWith('.sol')`, and `FlashSolSaveCodec.sniff(rawBuffer)`, wiring `'flash-sol'` through `decodeSaveFile` / `encodeSaveFile` (reusing `FlashSolSaveCodec` already exported in Ticket `01`).
- [x] 3. **Schema Projection & Nested Array/Object Updates (`schema/flash-sol.ts`)**:
  - **Files:** **[NEW]** [`packages/yume-engine/src/save-codecs/schema/flash-sol.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/flash-sol.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/schema/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/schema/index.ts), **[MODIFY]** [`packages/yume-engine/src/save-codecs/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-codecs/index.ts)
  - Extract `packages/yume-engine/src/save-codecs/schema/flash-sol.ts` importing `isDangerousKey`, `normalizeScalarValue`, `inferScalarTargetType`, and `isPlainObject` from `../sanitize.js` (zero import from `../index.js`), `SaveCodecError` from `../errors.js`, `safeLog` from `../safe-log.js`, and type-only `AddSaveFieldFn` from `./index.js` (`import type { AddSaveFieldFn } from './index.js';` — eliminating any runtime circular import between `schema/index.ts` and `schema/flash-sol.ts`), exporting:
    ```ts
    export function extractFlashSolSchema(
      rawData: Record<string, unknown>,
      addField: AddSaveFieldFn,
      shouldCancel?: () => boolean
    ): void;
    export function applyFlashSolDelta(
      decoded: Record<string, unknown>,
      tabId: string,
      key: string,
      rawVal: unknown,
      logger?: EngineLogger
    ): void;
    ```
    enforcing the shared `(tabId, key)` path-encoding contract between `extractFlashSolSchema` and `applyFlashSolDelta`:
    - **Path-Encoding Contract (`extractFlashSolSchema`)**:
      - Root scalar properties (`number | string | boolean`) MUST emit `tabId = 'variables'`, `key = propKey`.
      - Root nested plain objects and dense arrays MUST emit `tabId = propKey` (for `propKey !== 'variables'`) with relative dotted `key` paths (`child.leaf` or `0`), EXCEPT when `propKey === 'variables'`, which MUST emit `tabId = 'variables'` and `key = 'variables.<childPath>'` so a literal `decoded.variables` container never collides with root scalars under `tabId = 'variables'`.
      - Explicitly skip reserved internal keys `'_userMappings'` and `'$type'` at root traversal (`FLASH_SOL_RESERVED_KEYS = new Set(['$type', '_userMappings'])`), skip `isDangerousKey(propKey)` before descending into nested objects/arrays (not only at leaf `addField` calls), check `shouldCancel?.()` periodically during object/array traversal (even across empty objects or opaque fallback blobs), enforce `maxDepth`, an ancestor `activeStack: WeakSet<object>` cycle guard, and `const MAX_FLASH_SOL_SCHEMA_VISITS = 50_000;` using a mutable counter `{ visits: 0 }` passed through recursive traversal (incrementing `state.visits` before descending into any object/array or emitting a field and throwing `new SaveCodecError('Flash .sol schema traversal exceeded maximum node visit limit', 'PARSE_FAILED')` if `state.visits > MAX_FLASH_SOL_SCHEMA_VISITS`), and project root scalars (`number`, `string`, `boolean`), nested dynamic objects, and `Array` elements (iterating `Object.keys(arr)` and filtering `isDangerousKey` so both dense indices and associative own string properties on mixed AMF3 arrays are projected) directly as editable fields (no artificial `{ dense: { "0": ... } }` wrapper nodes) while skipping opaque fallback binary blobs cleanly (represented as `Buffer`, non-plain class instances, or `WeakSet`/`Symbol`-tagged wrappers so `isPlainObject()` never misclassifies an opaque wrapper as an editable nested object).
    - **Path-Decoding & Mutation Contract (`applyFlashSolDelta`)**:
      - Mutate `decoded` in-place (preserving root `FLASH_SOL_WIRE_META` enumerable `Symbol` metadata).
      - Validate every `.`-split segment of `tabId` and `key` with `isDangerousKey(seg)` before traversing, routing diagnostic warnings through `safeLog(logger, 'warn', '[applyFlashSolDelta] Rejected dangerous key segment', { tabId, key })` (never calling `logger?.warn` directly).
      - If `tabId === 'variables'`, traverse starting at `decoded` with `remainingPath = key` (checking `Object.hasOwn(current, remainingPath)` before splitting on `.`).
      - Otherwise (`tabId !== 'variables'`), traverse `tabId` from `decoded` (checking `Object.hasOwn(decoded, tabId)` before splitting `tabId` on `.`), then traverse `key` from that resolved container (checking `Object.hasOwn(current, remainingPath)` before splitting `key` on `.`).
      - Verify container ownership via `Object.hasOwn` / plain-object checks before descending, routing missing or non-plain intermediate container no-ops (e.g., `'missing.child:field'` or `'scalarRoot.child:field'`) through `safeLog(logger, 'warn', ...)` alongside dangerous-key and array-bounds warnings while preserving the no-op return. Whenever `Array.isArray(current)` during either intermediate container descent or leaf mutation, support both canonical dense indices (`/^(0|[1-9]\d*)$/.test(seg)` with `0 <= idx < current.length`) and existing enumerable associative own properties on mixed/associative AMF3 arrays (excluding `'length'`), routing all invalid/out-of-bounds rejections through `safeLog(logger, 'warn', ...)`:
        ```ts
        if (Array.isArray(current)) {
          if (/^(0|[1-9]\d*)$/.test(seg)) {
            const idx = Number.parseInt(seg, 10);
            if (idx < 0 || idx >= current.length) {
              safeLog(logger, 'warn', '[applyFlashSolDelta] Out-of-bounds dense array index', { tabId, key, seg, length: current.length });
              return;
            }
            // descend into current[idx] or mutate current[idx]
          } else if (
            seg !== 'length' &&
            !isDangerousKey(seg) &&
            Object.hasOwn(current, seg) &&
            Object.prototype.propertyIsEnumerable.call(current, seg)
          ) {
            // descend into or mutate existing enumerable associative own property current[seg] on mixed/associative AMF3 Array
          } else {
            safeLog(logger, 'warn', '[applyFlashSolDelta] Invalid array index or missing associative key', { tabId, key, seg });
            return;
          }
        }
        ```
        and normalize `-0` / non-finite numbers via `normalizeScalarValue` imported from `../sanitize.js`.
  - Dispatch `case 'flash-sol':` in `extractSaveSchema` (`packages/yume-engine/src/save-codecs/schema/index.ts`, passing `options?.shouldCancel`) to `extractFlashSolSchema(...)`, and dispatch `case 'flash-sol':` in `applySaveUpdates` (`packages/yume-engine/src/save-codecs/index.ts`, passing `options?.logger`) to `applyFlashSolDelta(...)`.
- [x] 4. **Harden Multi-Game `localhost` Scoping in `resolveFlashSave()`**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/src/save-resolvers/engine-save-resolvers.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-resolvers/engine-save-resolvers.ts)
  - Reuse the existing `baseName` and `normalizePath` helpers from [`packages/yume-engine/src/save-resolvers/path-utils.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/src/save-resolvers/path-utils.ts) for `exeDir` and `solDir` path normalization and basename extraction so `resolveFlashSave()` remains 100% free of `node:path` dependencies.
  - Implement deterministic matching precedence and `files` filtering in `resolveFlashSave()`:
    1. Collect `identifiers` from `exeStem`, `exeDir` basename (excluding generic names like `bin`/`game`), and `.swf` stems in `exeDir`, normalizing all identifiers, directory names, and `.sol` filenames with `.normalize('NFC').toLowerCase()` before comparison.
    2. Execute game-specific subdirectory matching as a full first pass over `allSolDirs` *before* shared-host file filtering, scoping Pass 1 strictly to non-host subdirectory segments below `flashObjectsRoot` (`#SharedObjects/<id>/`) and explicitly excluding the `<id>` hash folder, ancestor OS/Flash directories (`Users/<user>`, `AppData`, `Roaming`, `Macromedia`, `Flash Player`, `#SharedObjects`), and shared host segments (`localhost`, `127.0.0.1`):
       ```ts
       const SHARED_HOST_NAMES = new Set(['localhost', '127.0.0.1']);
       const solDirBase = baseName(solDir).normalize('NFC').toLowerCase();
       const isSharedHostDir = SHARED_HOST_NAMES.has(solDirBase);
       const relAfterRoot = normalizePath(solDir).slice(normalizePath(flashObjectsRoot).length + 1);
       const relSegments = relAfterRoot.split('/').slice(1); // drop the <id> hash folder
       const gameSubdirSegments = relSegments
         .filter((seg) => !SHARED_HOST_NAMES.has(seg.normalize('NFC').toLowerCase()))
         .map((seg) => seg.normalize('NFC').toLowerCase());
       ```
       In Pass 1, match `identifiers` ONLY against `gameSubdirSegments` (`gameSubdirSegments.some((seg) => (id.length > 2 ? seg.includes(id) : seg === id))`) when `gameSubdirSegments.length > 0` (or `!isSharedHostDir`); if matched (e.g. `.../localhost/FlashGame/save.sol` or `.../localhost/ab/save.sol`), return `{ path: solDir, confidence: 'high', source: 'deterministic', matchedStrategy: 'flash-sol', files: allSolFilesInDir }`.
    3. Only if no game-specific directory matched, scan shared host directories (e.g. `basename(solDir)` is `localhost` or `127.0.0.1`) containing `.sol` files from multiple games: filter `files` to `.sol` filenames whose normalized stem matches an identifier (requiring `id.length > 2` for substring matching or exact stem equality for `id.length <= 2` so 1–2 character stems do not substring-match unrelated `.sol` files); if `matchedFiles.length > 0`, return `{ path: solDir, confidence: 'medium', source: 'deterministic', matchedStrategy: 'flash-sol', files: matchedFiles }`.
    4. Only fall back to single-directory return (`allSolDirs.length === 1`) when `solDir` is not an unmatched multi-file shared host directory; otherwise return `null`.
- [x] 5. **Schema & Resolver Tests**:
  - **Files:** **[MODIFY]** [`packages/yume-engine/tests/flash-sol.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/flash-sol.test.ts), **[MODIFY]** [`packages/yume-engine/tests/headless-save-codecs.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-engine/tests/headless-save-codecs.test.ts)
  - Import `YumeEngine`, `detectSaveStrategy`, `extractSaveSchema`, `applySaveUpdates`, `resolveFlashSave`, `CanonicalSaveStrategy`, `ShorthandSaveStrategy`, and `SupportedSaveStrategy` from `../dist/index.js`, and `MockFileSystemProvider` from `./fixtures/mock-fs-provider.ts` (`node:test` + `node:assert/strict`).
  - Cover `detectSaveStrategy('game.sol')`, buffer content-sniffing (`detectSaveStrategy(undefined, validLsoBuffer) === 'flash-sol'`, `detectSaveStrategy('save.dat', validLsoBuffer) === 'flash-sol'`, `detectSaveStrategy('save.dat', undefined, { [FLASH_SOL_WIRE_META]: {} }) === 'flash-sol'`, and `detectSaveStrategy('save.dat', nonLsoBuffer) === null`), and compile-time type-contract assertions (checked by `tsc --noEmit -p tsconfig.test.json`):
    ```ts
    const canonical: CanonicalSaveStrategy = 'flash-sol';
    const shortSol: ShorthandSaveStrategy = 'sol';
    const shortFlash: ShorthandSaveStrategy = 'flash';
    // @ts-expect-error invalid strategy must not satisfy SupportedSaveStrategy
    const invalidStrategy: SupportedSaveStrategy = 'invalid-flash-sol';
    // @ts-expect-error decode requires Buffer, not string
    void (() => FlashSolSaveCodec.decode('not-a-buffer'));
    ```
  - Cover `YumeEngine.decodeSaveFile(strategy, raw)` and `YumeEngine.encodeSaveFile(strategy, decoded)` round-trip dispatch for canonical `'flash-sol'` and shorthand aliases `'sol'` and `'flash'` (plus `YumeEngine.normalizeSaveStrategy('sol') === 'flash-sol'` and `'flash'`).
  - Cover `extractSaveSchema` flattening of nested objects + dense/mixed arrays (including associative own string properties on mixed AMF3 arrays) and `variables` root-key collision disambiguation (a `.sol` payload containing both a root scalar `gold: 10` and a nested `variables` container `variables: { hp: 20 }` emits `fields` containing `{ id: 'variables:gold', tabId: 'variables', key: 'gold', value: 10 }` and `{ id: 'variables:variables.hp', tabId: 'variables', key: 'variables.hp', value: 20 }`), reserved-key exclusion (`extractSaveSchema('flash-sol', { ...decoded, $type: 'flash-sol', _userMappings: [{ id: 'gold', name: 'Gold' }] })` emits neither `_userMappings.*` nor `$type` fields), dangerous container-descent guard (`extractSaveSchema('flash-sol', ...)` given own `['__proto__']`, `constructor`, `prototype` container properties holding nested scalars emits zero fields from those containers while projecting valid sibling fields), `shouldCancel: () => true` traversal abort (even across empty nested objects or opaque fallback blobs), cyclic object graph / `maxDepth` termination without stack overflow, shared-DAG amplification protection (decode a small `< 500`-byte AMF3 `.sol` payload encoding a 22-level 2-way shared DAG via `amf3Objects` references, assert `FlashSolSaveCodec.decode()` succeeds, and assert `extractSaveSchema('flash-sol', decoded)` throws `SaveCodecError` with `code === 'PARSE_FAILED'` rather than expanding $2^{22}$ paths), and skipping of opaque fallback blobs (`ByteArray`/`XML`/`Vector`/`Externalizable`) without emitting broken fields.
  - Cover `applySaveUpdates` surgical delta round-trips (including in-place `FLASH_SOL_WIRE_META` preservation, `applySaveUpdates('flash-sol', raw, { 'variables:gold': 99, 'variables:variables.hp': 50 })` producing `decoded.gold === 99` and `decoded.variables.hp === 50` on re-decode, and updating an associative own string property such as `mixedArr:bonus` on a mixed AMF3 `Array` and a pure associative AMF3 `Array` while asserting that re-decoding preserves dense elements alongside the updated associative property), dotted dangerous `tabId` segment guard (`'safe.__proto__:field'` rejected without mutating `Object.prototype`), missing/non-plain container guards (`applySaveUpdates('flash-sol', raw, { 'missing.child:field': 1, 'scalarRoot.child:field': 2 }, { logger })` safely no-ops without throwing `TypeError` or mutating non-plain/inherited containers, and asserts `logger.warn` diagnostic telemetry is emitted on at least one missing/non-plain container no-op), array-key/index boundary rejections (`'length'` e.g. `'arr:length': -1` preserving `arr.length`, non-existent keys `'abc'`, and `-1`, `1.5`, `999`, `""`, `" 1 "`, `"01"`, `"1e2"` leaving the array unchanged, plus passing an injected `logger: { warn }` seam on at least `999` and `'abc'` to assert both unchanged array state and the corresponding `warn` diagnostic message), non-blocking logger resilience (`applySaveUpdates('flash-sol', raw, { 'safe.__proto__:field': 1, 'arr:999': 2, 'variables:gold': 99 }, { logger: { warn: () => { throw new Error('logger failure'); } } })` does not throw and still applies `decoded.gold === 99`), and scalar normalization coercing `-0` -> `0` and non-finite numbers (`NaN`, `Infinity`) cleanly.
  - Cover all `resolveFlashSave()` branches via `MockFileSystemProvider`:
    - Game-specific subdir (`.../localhost/FlashGame/save.sol`) wins with `confidence: 'high'` and `files` containing all `.sol` files in that subdir even when shared `.../localhost/FlashGame.sol` also exists.
    - Shared-host isolation (`localhost` & `127.0.0.1`) returns `confidence: 'medium'` with `files` filtered strictly to stem-matching `.sol` files, excluding unrelated `.sol` files.
    - Unmatched multi-file shared-host guard: when `allSolDirs.length === 1` and that directory is `localhost` or `127.0.0.1` containing multiple `.sol` files with zero identifier matches, `resolveFlashSave()` returns `null`.
    - Single non-shared-host fallback: when `allSolDirs.length === 1` and the directory is non-shared-host (e.g. `.../example.com/save.sol`), fallback returns `confidence: 'high'`.
    - Generic `exeDir` exclusion: `exeDir` ending in `/bin` or `/game` (e.g. `/Games/MyFlash/bin/player.exe`) MUST NOT treat `bin` or `game` as an identifier matching `bin.sol` / `game.sol`.
    - Bidirectional Unicode & case normalization: `NFC` `exeStem` matches `NFD` `.sol`/subdir name AND `NFD` `exeStem` matches `NFC` `.sol`/subdir name across mixed casing.
    - Ancestor OS/Flash path-segment collision guard: when `exeStem = 'FlashPlayer'` or `exeDir = '/Games/Flash/player.exe'` with `.../Macromedia/Flash Player/#SharedObjects/KUF3K5Z8/localhost/FlashPlayer.sol` and `OtherGame.sol`, `resolveFlashSave()` MUST NOT falsely match `localhost` in Pass 1 and MUST instead filter to `['FlashPlayer.sol']` with `confidence: 'medium'` via Pass 3.
    - Short-identifier boundary (`id.length <= 2`): when `exeStem` is `'ab'` (or `'xy'`) with `.../localhost/ab.sol` and `.../localhost/about.sol`, `resolveFlashSave()` matches only `['ab.sol']` via exact stem equality (`confidence: 'medium'`) and does not substring-match `'about.sol'` (and returns `null` when only `'about.sol'` and `'cab.sol'` exist); similarly, in Pass 1 game-subdir matching, `.../localhost/ab/save.sol` matches `'ab'` via exact segment equality (`confidence: 'high'`) while `.../localhost/about/save.sol` does not.
  - Update `listSupportedSaveExtensions` assertion in `packages/yume-engine/tests/headless-save-codecs.test.ts` to include `'.sol'` (`['.bin', '.json', '.rmmzsave', '.rpgsave', '.sav', '.save', '.sgs', '.sol']`), and add `assert.equal(YumeEngine.isSupportedSaveFile('save.sol'), true);` to the `isSupportedSaveFile` test block.

## Acceptance Criteria
- [x] `.sol` is listed by `listSupportedSaveExtensions()`, matched by `detectSaveStrategy()` on both `.sol` filename and `0x00BF...TCSO` buffer sniffing (returning `null` on non-LSO non-`.sol` buffers), and dispatched through `YumeEngine.decodeSaveFile` / `encodeSaveFile`, with `@ts-expect-error` type-contract assertions passing under `tsconfig.test.json`.
- [x] `extractSaveSchema('flash-sol', ...)` delegates to `extractFlashSolSchema`, enforces the `(tabId, key)` path-encoding and `variables` root-key disambiguation contract (emitting `tabId = 'variables', key = 'variables.<childPath>'` for a literal `decoded.variables` container vs. `tabId = 'variables', key = propKey` for root scalars), excludes reserved `$type`/`_userMappings` keys, dangerous container keys (`__proto__`, `constructor`, `prototype`), and opaque fallback blobs, enforces `shouldCancel`, cycle/`maxDepth` bounds, and `MAX_FLASH_SOL_SCHEMA_VISITS = 50_000` (throwing `SaveCodecError(..., 'PARSE_FAILED')` on shared-DAG amplification), and exposes scalars, nested objects, and array elements (including associative own string properties on mixed arrays) directly without wrapper noise, while `applySaveUpdates('flash-sol', ...)` delegates to `applyFlashSolDelta` (with acyclic `../sanitize.js` and `../safe-log.js` imports and type-only `./index.js` import, `safeLog(logger, 'warn', ...)` non-blocking telemetry that never crashes on throwing `EngineLogger`s), supports both canonical dense indices and existing enumerable associative own string properties (excluding `'length'`) on mixed/associative AMF3 `Array`s while preserving dense elements, rejects dotted dangerous `tabId` segments, `'length'`, non-existent associative keys, and non-canonical/out-of-bounds dense array indices, safely no-ops (with `safeLog` warning) on missing or non-plain containers, normalizes `-0`/non-finite numbers, and mutates `decoded` in-place preserving `FLASH_SOL_WIRE_META`.
- [x] `resolveFlashSave` enforces segment-scoped game-subdir-first precedence (matching strictly below `#SharedObjects/<id>/` and never against ancestor OS/Flash directories or `localhost`/`127.0.0.1`), bidirectional `NFC`/`NFD` + case normalization, generic `exeDir` (`bin`/`game`) exclusion, shared `localhost`/`127.0.0.1` file-stem filtering with `1–2 character exact-stem-only matching`, `null` return on unmatched multi-file shared hosts, and single non-shared-host fallback without breaking single-game `#SharedObjects` lookup.
- [x] Execute automated verification command: `npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck`.

## Verification Command
```bash
npm run test:engine && pnpm --filter @yumeshelf/engine typecheck && npm run typecheck
```
