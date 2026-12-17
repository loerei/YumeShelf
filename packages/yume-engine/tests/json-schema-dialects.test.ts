import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esmEngine from '../dist/index.js';
import {
  YumeEngine,
  SaveCodecError,
  JSON_SCHEMA_DIALECTS,
  GenericJsonDialect,
  resolveJsonSchemaDialect,
  extractGenericJsonSchema,
  applyGenericJsonDelta,
  extractSaveSchema,
  applySaveUpdates,
  encodeSaveFile,
  decodeSaveFile,
  UNITY_AES_JSON_WIRE_META,
  type AddSaveFieldFn,
  type SetSaveTabLabelFn,
  type JsonDialectExtractContext,
  type JsonSchemaDeltaEntry,
  type JsonSchemaDialect,
  type GenericJsonExtractOptions,
  type GenericJsonDeltaOptions,
  type SaveSchemaOptions,
  type SaveCodecOptions,
  type EngineLogger,
  type UnityAesKeyDescriptor,
} from '../dist/index.js';
import type {
  AddSaveFieldFn as SubpathAddSaveFieldFn,
  SetSaveTabLabelFn as SubpathSetSaveTabLabelFn,
  JsonDialectExtractContext as SubpathJsonDialectExtractContext,
  JsonSchemaDeltaEntry as SubpathJsonSchemaDeltaEntry,
  JsonSchemaDialect as SubpathJsonSchemaDialect,
  GenericJsonExtractOptions as SubpathGenericJsonExtractOptions,
  GenericJsonDeltaOptions as SubpathGenericJsonDeltaOptions,
  SaveSchemaOptions as SubpathSaveSchemaOptions,
  SaveCodecOptions as SubpathSaveCodecOptions,
} from '../dist/types.js';

const require = createRequire(import.meta.url);
const cjsEngine = require('../dist/index.cjs') as typeof esmEngine;

// Non-executed compile-time contract checks enforced by `tsc --noEmit -p tsconfig.test.json`
const _assertDialectContracts = (
  addField: AddSaveFieldFn,
  setTabLabel: SetSaveTabLabelFn,
  ctx: JsonDialectExtractContext,
  entry: JsonSchemaDeltaEntry,
  dialect: JsonSchemaDialect,
  extractOpts: GenericJsonExtractOptions,
  deltaOpts: GenericJsonDeltaOptions,
  schemaOpts: SaveSchemaOptions,
  codecOpts: SaveCodecOptions,
  logger: EngineLogger
): void => {
  // Subpath type equivalence (bidirectional assignability)
  const _subAddField: SubpathAddSaveFieldFn = addField;
  const _mainAddField: AddSaveFieldFn = _subAddField;
  const _subSetTabLabel: SubpathSetSaveTabLabelFn = setTabLabel;
  const _mainSetTabLabel: SetSaveTabLabelFn = _subSetTabLabel;
  const _subCtx: SubpathJsonDialectExtractContext = ctx;
  const _mainCtx: JsonDialectExtractContext = _subCtx;
  const _subEntry: SubpathJsonSchemaDeltaEntry = entry;
  const _mainEntry: JsonSchemaDeltaEntry = _subEntry;
  const _subDialect: SubpathJsonSchemaDialect = dialect;
  const _mainDialect: JsonSchemaDialect = _subDialect;
  const _subExtractOpts: SubpathGenericJsonExtractOptions = extractOpts;
  const _mainExtractOpts: GenericJsonExtractOptions = _subExtractOpts;
  const _subDeltaOpts: SubpathGenericJsonDeltaOptions = deltaOpts;
  const _mainDeltaOpts: GenericJsonDeltaOptions = _subDeltaOpts;
  const _subSchemaOpts: SubpathSaveSchemaOptions = schemaOpts;
  const _mainSchemaOpts: SaveSchemaOptions = _subSchemaOpts;
  const _subCodecOpts: SubpathSaveCodecOptions = codecOpts;
  const _mainCodecOpts: SaveCodecOptions = _subCodecOpts;

  // satisfies checks
  const _validCtx = {
    addField: _mainAddField,
    setTabLabel: _mainSetTabLabel,
    shouldCancel: () => false,
    logger,
  } satisfies JsonDialectExtractContext;
  const _validEntry = {
    tabId: 'variables',
    key: 'hp',
    rawVal: 10,
  } satisfies JsonSchemaDeltaEntry;
  const _validDialect = {
    id: 'custom',
    match: () => true,
    extract: () => {},
    applyDelta: () => {},
    applyDeltas: () => {},
  } satisfies JsonSchemaDialect;
  const _validExtractOpts = {
    excludedRootKeys: new Set(['meta']),
    reservedTabIds: new Set(['save-info']),
    initialVisits: 10,
  } satisfies GenericJsonExtractOptions;
  const _validDeltaOpts = {
    excludedRootKeys: new Set(['meta']),
    reservedTabIds: new Set(['save-info']),
  } satisfies GenericJsonDeltaOptions;
  const _validSchemaOpts = {
    dialects: [_validDialect],
  } satisfies SaveSchemaOptions;
  const _validCodecOpts = {
    dialects: [_validDialect],
  } satisfies SaveCodecOptions;

  // readonly mutation checks
  // @ts-expect-error: JSON_SCHEMA_DIALECTS is readonly
  JSON_SCHEMA_DIALECTS.push(_validDialect);
  // @ts-expect-error: JsonSchemaDialect.id is readonly
  _mainDialect.id = 'mutated';
  // @ts-expect-error: JsonDialectExtractContext.addField is readonly
  _mainCtx.addField = addField;
  // @ts-expect-error: JsonDialectExtractContext.setTabLabel is readonly
  _mainCtx.setTabLabel = setTabLabel;
  // @ts-expect-error: JsonSchemaDeltaEntry.tabId is readonly
  _mainEntry.tabId = 'x';
  // @ts-expect-error: GenericJsonExtractOptions.initialVisits is readonly
  _mainExtractOpts.initialVisits = 5;
  // @ts-expect-error: GenericJsonDeltaOptions.reservedTabIds is readonly
  _mainDeltaOpts.reservedTabIds = new Set();
  // @ts-expect-error: SaveSchemaOptions.dialects is readonly
  _mainSchemaOpts.dialects = [];
  // @ts-expect-error: SaveCodecOptions.dialects is readonly
  _mainCodecOpts.dialects = [];

  // excess-property checks (zero loose index signatures)
  const _badCtx: JsonDialectExtractContext = {
    addField,
    setTabLabel,
    // @ts-expect-error: excess property on JsonDialectExtractContext
    extraProp: 1,
  };
  const _badEntry: JsonSchemaDeltaEntry = {
    tabId: 'variables',
    key: 'hp',
    rawVal: 1,
    // @ts-expect-error: excess property on JsonSchemaDeltaEntry
    extraProp: 1,
  };
  const _badDialect: JsonSchemaDialect = {
    id: 'x',
    match: () => false,
    extract: () => {},
    applyDelta: () => {},
    // @ts-expect-error: excess property on JsonSchemaDialect
    extraProp: 1,
  };
  const _badExtractOpts: GenericJsonExtractOptions = {
    // @ts-expect-error: excess property on GenericJsonExtractOptions
    extraProp: 1,
  };
  const _badDeltaOpts: GenericJsonDeltaOptions = {
    // @ts-expect-error: excess property on GenericJsonDeltaOptions
    extraProp: 1,
  };
  const _badSchemaOpts: SaveSchemaOptions = {
    dialects: [_validDialect],
    // @ts-expect-error: excess property on SaveSchemaOptions
    extraProp: 1,
  };
  const _badCodecOpts: SaveCodecOptions = {
    dialects: [_validDialect],
    // @ts-expect-error: excess property on SaveCodecOptions
    extraProp: 1,
  };

  // Optional 3rd logger?: EngineLogger parameter checks on both resolveJsonSchemaDialect & YumeEngine facade
  const _r1: JsonSchemaDialect = resolveJsonSchemaDialect({}, [_validDialect], logger);
  const _r2: JsonSchemaDialect = YumeEngine.resolveJsonSchemaDialect({}, [_validDialect], logger);
  // @ts-expect-error: 3rd argument to resolveJsonSchemaDialect must be EngineLogger | undefined
  resolveJsonSchemaDialect({}, [_validDialect], 123);
  // @ts-expect-error: 3rd argument to YumeEngine.resolveJsonSchemaDialect must be EngineLogger | undefined
  YumeEngine.resolveJsonSchemaDialect({}, [_validDialect], 123);

  void [
    _validCtx,
    _validEntry,
    _validExtractOpts,
    _validDeltaOpts,
    _validSchemaOpts,
    _validCodecOpts,
    _badCtx,
    _badEntry,
    _badDialect,
    _badExtractOpts,
    _badDeltaOpts,
    _badSchemaOpts,
    _badCodecOpts,
    _r1,
    _r2,
  ];
};
void _assertDialectContracts;

interface LogCall {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  context?: Record<string, unknown>;
}

function createSpyLogger(): {
  logger: EngineLogger;
  debugCalls: LogCall[];
  infoCalls: LogCall[];
  warnCalls: LogCall[];
  errorCalls: LogCall[];
  reset: () => void;
} {
  const debugCalls: LogCall[] = [];
  const infoCalls: LogCall[] = [];
  const warnCalls: LogCall[] = [];
  const errorCalls: LogCall[] = [];
  const logger: EngineLogger = {
    debug(message, context) {
      debugCalls.push({ level: 'debug', message, context });
    },
    info(message, context) {
      infoCalls.push({ level: 'info', message, context });
    },
    warn(message, context) {
      warnCalls.push({ level: 'warn', message, context });
    },
    error(message, context) {
      errorCalls.push({ level: 'error', message, context });
    },
  };
  return {
    logger,
    debugCalls,
    infoCalls,
    warnCalls,
    errorCalls,
    reset() {
      debugCalls.length = 0;
      infoCalls.length = 0;
      warnCalls.length = 0;
      errorCalls.length = 0;
    },
  };
}

function assertNoSecretLeak(calls: readonly LogCall[], secrets: readonly string[]): void {
  const serialized = JSON.stringify(calls, (_k, v) => (typeof v === 'symbol' ? String(v) : v));
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, `Log unexpectedly leaked "${secret}"`);
  }
}

void [encodeSaveFile];
type _UnusedUnityAesKeyDescriptor = UnityAesKeyDescriptor;
void (undefined as unknown as _UnusedUnityAesKeyDescriptor);

describe('JsonSchemaDialect Pipeline & Scoping Contracts (Ticket 01.1.1)', () => {
  describe('ESM / CJS / Subpath & Type Contracts', () => {
    it('exports frozen JSON_SCHEMA_DIALECTS, frozen GenericJsonDialect, resolver, and generic helpers identically across ESM and CJS', () => {
      assert.equal(Object.isFrozen(JSON_SCHEMA_DIALECTS), true);
      assert.equal(Object.isFrozen(cjsEngine.JSON_SCHEMA_DIALECTS), true);
      assert.equal(Object.isFrozen(GenericJsonDialect), true);
      assert.equal(Object.isFrozen(cjsEngine.GenericJsonDialect), true);

      assert.equal(JSON_SCHEMA_DIALECTS.length, 1);
      assert.equal(JSON_SCHEMA_DIALECTS[0], GenericJsonDialect);
      assert.equal(cjsEngine.JSON_SCHEMA_DIALECTS.length, 1);
      assert.equal(cjsEngine.JSON_SCHEMA_DIALECTS[0], cjsEngine.GenericJsonDialect);
      assert.equal(GenericJsonDialect.id, 'generic-json');
      assert.equal(cjsEngine.GenericJsonDialect.id, 'generic-json');

      assert.equal(typeof resolveJsonSchemaDialect, 'function');
      assert.equal(typeof cjsEngine.resolveJsonSchemaDialect, 'function');
      assert.equal(typeof YumeEngine.resolveJsonSchemaDialect, 'function');
      assert.equal(typeof cjsEngine.YumeEngine.resolveJsonSchemaDialect, 'function');
      assert.equal(typeof extractGenericJsonSchema, 'function');
      assert.equal(typeof cjsEngine.extractGenericJsonSchema, 'function');
      assert.equal(typeof applyGenericJsonDelta, 'function');
      assert.equal(typeof cjsEngine.applyGenericJsonDelta, 'function');

      assert.equal(resolveJsonSchemaDialect({ hp: 10 }), GenericJsonDialect);
      assert.equal(YumeEngine.resolveJsonSchemaDialect({ hp: 10 }), GenericJsonDialect);
      assert.equal(cjsEngine.resolveJsonSchemaDialect({ hp: 10 }), cjsEngine.GenericJsonDialect);
      assert.equal(
        cjsEngine.YumeEngine.resolveJsonSchemaDialect({ hp: 10 }),
        cjsEngine.GenericJsonDialect
      );

      // readSafeDialectId MUST remain package-private
      assert.equal('readSafeDialectId' in esmEngine, false);
      assert.equal('readSafeDialectId' in cjsEngine, false);
    });

    it('throws cjs.SaveCodecError with PARSE_FAILED on cjs.extractGenericJsonSchema initialVisits overflow', () => {
      assert.throws(
        () => {
          cjsEngine.extractGenericJsonSchema({}, () => {}, undefined, { initialVisits: 100_001 });
        },
        (err: unknown) =>
          err instanceof cjsEngine.SaveCodecError && err.code === 'PARSE_FAILED'
      );

      assert.throws(
        () => {
          extractGenericJsonSchema({}, () => {}, undefined, { initialVisits: 100_001 });
        },
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });
  });

  describe('Brownfield Parity, Six-Label Routing, Priority & Malformed/Non-Plain/Non-String Ingress Guards', () => {
    it('preserves 100% brownfield GenericJsonDialect parity across pure-json, keyed-json, unity-aes-json, and generic', () => {
      const payload = {
        hp: 100,
        name: 'Hero',
        bool_map: { cleared: true },
        player: { level: 5 },
      };

      const strategies = ['pure-json', 'keyed-json', 'unity-aes-json', 'generic'] as const;
      const baseline = extractSaveSchema('pure-json', payload);
      assert.deepEqual(
        baseline.tabs.map((t) => ({ id: t.id, label: t.label, count: t.count })),
        [
          { id: 'switches', label: 'Switches', count: 1 },
          { id: 'variables', label: 'Variables', count: 2 },
          { id: 'player', label: 'player', count: 1 },
        ]
      );
      assert.deepEqual(
        baseline.fields.map((f) => ({ id: f.id, value: f.value, type: f.type })),
        [
          { id: 'switches:cleared', value: true, type: 'boolean' },
          { id: 'variables:hp', value: 100, type: 'number' },
          { id: 'variables:name', value: 'Hero', type: 'string' },
          { id: 'player:level', value: 5, type: 'number' },
        ]
      );

      for (const strategy of strategies) {
        const dto = extractSaveSchema(strategy, payload);
        assert.deepEqual(dto.tabs, baseline.tabs, `Tabs mismatch for ${strategy}`);
        assert.deepEqual(dto.fields, baseline.fields, `Fields mismatch for ${strategy}`);
      }
    });

    it('routes all six JSON-routing switch labels through injected dialects', () => {
      const sentinelDialect: JsonSchemaDialect = {
        id: 'sentinel-dialect',
        match: () => true,
        extract(_root, ctx) {
          ctx.setTabLabel('sentinel_tab', 'Sentinel Tab');
          ctx.addField('sentinel_tab', 'marker', 'OK', '', 'string', 'Sentinel Marker');
        },
        applyDelta() {},
      };

      const sixLabels = [
        'pure-json',
        'keyed-json',
        'unity-aes-json',
        'unity-binary-formatter',
        'generic',
        'unknown-strategy',
      ] as const;

      for (const strategy of sixLabels) {
        const dto = extractSaveSchema(
          strategy,
          { hp: 10 },
          { dialects: [sentinelDialect] }
        );
        assert.deepEqual(dto.tabs, [{ id: 'sentinel_tab', label: 'Sentinel Tab', count: 1 }]);
        assert.equal(dto.fields.length, 1);
        assert.equal(dto.fields[0].id, 'sentinel_tab:marker');
        assert.equal(dto.fields[0].value, 'OK');
        assert.equal(dto.fields[0].label, 'Sentinel Marker');
      }
    });

    it('enforces first-match priority short-circuit in resolveJsonSchemaDialect', () => {
      let secondMatchCalls = 0;
      const nonMatching: JsonSchemaDialect = {
        id: 'non-matching',
        match: () => false,
        extract() {},
        applyDelta() {},
      };
      const firstMatch: JsonSchemaDialect = {
        id: 'first-match',
        match: () => true,
        extract() {},
        applyDelta() {},
      };
      const secondMatch: JsonSchemaDialect = {
        id: 'second-match',
        match: () => {
          secondMatchCalls += 1;
          return true;
        },
        extract() {},
        applyDelta() {},
      };

      const resolved = resolveJsonSchemaDialect({ hp: 1 }, [nonMatching, firstMatch, secondMatch]);
      assert.equal(resolved, firstMatch);
      assert.equal(secondMatchCalls, 0);
    });

    it('guards non-plain roots, empty/non-matching dialects, and emits single value-free BYOL warnings for non-array dialects', () => {
      const nonMatching: JsonSchemaDialect = {
        id: 'non-matching',
        match: () => false,
        extract() {},
        applyDelta() {},
      };

      assert.equal(resolveJsonSchemaDialect(null), GenericJsonDialect);
      assert.equal(resolveJsonSchemaDialect([]), GenericJsonDialect);
      assert.equal(resolveJsonSchemaDialect('str'), GenericJsonDialect);
      assert.equal(resolveJsonSchemaDialect({}, []), GenericJsonDialect);
      assert.equal(resolveJsonSchemaDialect({}, [nonMatching]), GenericJsonDialect);
      assert.equal(
        resolveJsonSchemaDialect({}, {} as unknown as readonly JsonSchemaDialect[]),
        GenericJsonDialect
      );

      const spy = createSpyLogger();

      spy.reset();
      const res1 = resolveJsonSchemaDialect(
        {},
        { secret: 'SECRET_SENTINEL' } as unknown as readonly JsonSchemaDialect[],
        spy.logger
      );
      assert.equal(res1, GenericJsonDialect);
      assert.equal(spy.warnCalls.length, 1);
      assert.equal(
        spy.warnCalls[0].message,
        '[resolveJsonSchemaDialect] Ignoring non-array dialects; falling back to default dialects'
      );
      assert.deepEqual(spy.warnCalls[0].context, { rawType: 'object' });
      assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL']);

      spy.reset();
      const res2 = YumeEngine.resolveJsonSchemaDialect(
        {},
        null as unknown as readonly JsonSchemaDialect[],
        spy.logger
      );
      assert.equal(res2, GenericJsonDialect);
      assert.equal(spy.warnCalls.length, 1);
      assert.equal(
        spy.warnCalls[0].message,
        '[resolveJsonSchemaDialect] Ignoring non-array dialects; falling back to default dialects'
      );
      assert.deepEqual(spy.warnCalls[0].context, { rawType: 'null' });
      assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL']);

      // Valid resolution emits zero warnings
      spy.reset();
      assert.equal(resolveJsonSchemaDialect({ hp: 1 }, [GenericJsonDialect], spy.logger), GenericJsonDialect);
      assert.equal(spy.warnCalls.length, 0);
    });

    it('skips sparse holes and malformed/partial dialect candidates uniformly with lazy id-getter short-circuit across all four entrypoints', async () => {
      let idReads = 0;

      const spyCandidate = {
        get id(): string {
          idReads += 1;
          return 'spy-id';
        },
        match: () => true,
      };

      const throwingIdCandidate = {
        get id(): string {
          throw new Error('boom');
        },
        match: () => true,
      };

      const malformed = new Array<unknown>(13);
      malformed[0] = { id: 'match-only', match: () => true };
      malformed[1] = { id: 'no-extract', match: () => true, applyDelta: () => {} };
      malformed[2] = { id: 'no-apply', match: () => true, extract: () => {} };
      malformed[3] = { id: 'no-match', extract: () => {}, applyDelta: () => {} };
      // index 4 intentionally left as a true sparse hole
      malformed[5] = undefined;
      malformed[6] = null;
      malformed[7] = [];
      malformed[8] = {};
      malformed[9] = { id: '', match: () => true };
      malformed[10] = { id: Symbol('secret_dialect_id') as unknown as string, match: () => true };
      malformed[11] = throwingIdCandidate;
      malformed[12] = spyCandidate;

      const malformedDialects = malformed as unknown as readonly JsonSchemaDialect[];

      const expectedWarnContexts: Array<Record<string, unknown>> = [
        { index: 0, candidateType: 'object', dialectId: 'match-only', hasMatch: true, hasExtract: false, hasApplyDelta: false },
        { index: 1, candidateType: 'object', dialectId: 'no-extract', hasMatch: true, hasExtract: false, hasApplyDelta: true },
        { index: 2, candidateType: 'object', dialectId: 'no-apply', hasMatch: true, hasExtract: true, hasApplyDelta: false },
        { index: 3, candidateType: 'object', dialectId: 'no-match', hasMatch: false, hasExtract: true, hasApplyDelta: true },
        { index: 4, candidateType: 'hole', hasMatch: false, hasExtract: false, hasApplyDelta: false },
        { index: 5, candidateType: 'undefined', hasMatch: false, hasExtract: false, hasApplyDelta: false },
        { index: 6, candidateType: 'null', hasMatch: false, hasExtract: false, hasApplyDelta: false },
        { index: 7, candidateType: 'array', hasMatch: false, hasExtract: false, hasApplyDelta: false },
        { index: 8, candidateType: 'object', hasMatch: false, hasExtract: false, hasApplyDelta: false },
        { index: 9, candidateType: 'object', hasMatch: true, hasExtract: false, hasApplyDelta: false },
        { index: 10, candidateType: 'object', hasMatch: true, hasExtract: false, hasApplyDelta: false },
        { index: 11, candidateType: 'object', hasMatch: true, hasExtract: false, hasApplyDelta: false },
        { index: 12, candidateType: 'object', dialectId: 'spy-id', hasMatch: true, hasExtract: false, hasApplyDelta: false },
      ];

      const assertMalformedWarnings = (warnCalls: readonly LogCall[]): void => {
        assert.equal(warnCalls.length, expectedWarnContexts.length);
        for (let i = 0; i < expectedWarnContexts.length; i += 1) {
          assert.equal(
            warnCalls[i].message,
            '[resolveJsonSchemaDialect] Skipping malformed dialect candidate'
          );
          assert.deepEqual(warnCalls[i].context, expectedWarnContexts[i]);
        }
        assert.equal(Object.hasOwn(warnCalls[9].context ?? {}, 'dialectId'), false);
        assert.equal(Object.hasOwn(warnCalls[10].context ?? {}, 'dialectId'), false);
        assert.equal(Object.hasOwn(warnCalls[11].context ?? {}, 'dialectId'), false);
        assertNoSecretLeak(warnCalls, ['secret_dialect_id']);
      };

      const spy = createSpyLogger();

      // 1. resolveJsonSchemaDialect
      idReads = 0;
      assert.equal(resolveJsonSchemaDialect({ hp: 42 }, malformedDialects), GenericJsonDialect);
      assert.equal(idReads, 0);

      idReads = 0;
      spy.reset();
      assert.equal(
        resolveJsonSchemaDialect({ hp: 42 }, malformedDialects, spy.logger),
        GenericJsonDialect
      );
      assert.equal(idReads, 1);
      assertMalformedWarnings(spy.warnCalls);

      // 2. YumeEngine.resolveJsonSchemaDialect
      idReads = 0;
      assert.equal(
        YumeEngine.resolveJsonSchemaDialect({ hp: 42 }, malformedDialects),
        GenericJsonDialect
      );
      assert.equal(idReads, 0);

      idReads = 0;
      spy.reset();
      assert.equal(
        YumeEngine.resolveJsonSchemaDialect({ hp: 42 }, malformedDialects, spy.logger),
        GenericJsonDialect
      );
      assert.equal(idReads, 1);
      assertMalformedWarnings(spy.warnCalls);

      // 3. extractSaveSchema
      idReads = 0;
      const dtoNoLog = extractSaveSchema('pure-json', { hp: 42 }, { dialects: malformedDialects });
      assert.equal(idReads, 0);
      assert.equal(dtoNoLog.fields.find((f) => f.id === 'variables:hp')?.value, 42);

      idReads = 0;
      spy.reset();
      const dtoWithLog = extractSaveSchema(
        'pure-json',
        { hp: 42 },
        { dialects: malformedDialects, logger: spy.logger }
      );
      assert.equal(idReads, 1);
      assert.equal(dtoWithLog.fields.find((f) => f.id === 'variables:hp')?.value, 42);
      assertMalformedWarnings(spy.warnCalls);

      // 4. applySaveUpdates
      const buf = Buffer.from(JSON.stringify({ hp: 42 }), 'utf8');
      idReads = 0;
      const updatedNoLog = await applySaveUpdates(
        'pure-json',
        buf,
        { 'variables:hp': 99 },
        { dialects: malformedDialects }
      );
      assert.equal(idReads, 0);
      assert.equal((await decodeSaveFile('pure-json', updatedNoLog)).hp, 99);

      idReads = 0;
      spy.reset();
      const updatedWithLog = await applySaveUpdates(
        'pure-json',
        buf,
        { 'variables:hp': 123 },
        { dialects: malformedDialects, logger: spy.logger }
      );
      assert.equal(idReads, 1);
      assert.equal((await decodeSaveFile('pure-json', updatedWithLog)).hp, 123);
      assertMalformedWarnings(spy.warnCalls);
    });

    it('guards non-plain-object payloads across extractGenericJsonSchema, applyGenericJsonDelta, and GenericJsonDialect', () => {
      const emitted: unknown[] = [];
      const addField: AddSaveFieldFn = (tabId, key, rawVal) => {
        emitted.push({ tabId, key, rawVal });
      };
      const ctx: JsonDialectExtractContext = {
        addField,
        setTabLabel: () => {},
      };

      const arr = ['a', 'b'];
      const nonPlain = Object.assign(new Map<string, number>(), { hp: 1 });
      const nonPlainInputs: unknown[] = [null, undefined, 'str', 123, arr, nonPlain];

      for (const input of nonPlainInputs) {
        extractGenericJsonSchema(input as Record<string, unknown>, addField);
        GenericJsonDialect.extract(input as Record<string, unknown>, ctx);
      }
      assert.equal(emitted.length, 0);

      const spy = createSpyLogger();
      for (const fn of [applyGenericJsonDelta, GenericJsonDialect.applyDelta]) {
        spy.reset();
        fn(null as unknown as Record<string, unknown>, 'variables', 'hp', 99, spy.logger);
        fn(undefined as unknown as Record<string, unknown>, 'variables', 'hp', 99, spy.logger);
        fn('str' as unknown as Record<string, unknown>, 'variables', '0', 'MUTATED', spy.logger);
        fn(123 as unknown as Record<string, unknown>, 'variables', 'hp', 99, spy.logger);
        fn(arr as unknown as Record<string, unknown>, 'variables', '0', 'MUTATED', spy.logger);
        fn(nonPlain as unknown as Record<string, unknown>, 'variables', 'hp', 99, spy.logger);

        assert.deepEqual(arr, ['a', 'b']);
        assert.equal((nonPlain as unknown as { hp: number }).hp, 1);
        assert.equal(spy.warnCalls.length, 6);
        assert.deepEqual(
          spy.warnCalls.map((c) => c.context?.rawType),
          ['null', 'undefined', 'string', 'number', 'array', 'object']
        );
        for (const call of spy.warnCalls) {
          assert.equal(
            call.message,
            '[applyGenericJsonDelta] Non-plain-object decoded payload passed to applyGenericJsonDelta'
          );
        }
      }
    });

    it('guards non-string tabId/key and compound non-plain payloads without coercion errors or secret/Symbol leakage', () => {
      const spy = createSpyLogger();
      const throwingToString = {
        toString(): string {
          throw new Error('boom');
        },
      };

      for (const fn of [applyGenericJsonDelta, GenericJsonDialect.applyDelta]) {
        // 1. UNITY_AES_JSON_WIRE_META Symbol tabId
        const wireMeta = { keyHex: 'deadbeef' };
        const aesPayload: Record<string, unknown> = { hp: 10 };
        Object.defineProperty(aesPayload, UNITY_AES_JSON_WIRE_META, {
          value: wireMeta,
          enumerable: false,
        });
        spy.reset();
        fn(
          aesPayload,
          UNITY_AES_JSON_WIRE_META as unknown as string,
          'keyHex',
          'SECRET_SENTINEL',
          spy.logger
        );
        assert.equal(wireMeta.keyHex, 'deadbeef');
        assert.equal(spy.warnCalls.length, 1);
        assert.equal(
          spy.warnCalls[0].message,
          '[applyGenericJsonDelta] Rejected dangerous or reserved tab'
        );
        assert.deepEqual(spy.warnCalls[0].context, { tabIdType: 'symbol', key: 'keyHex' });
        assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'tabId'), false);
        assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL', 'unityAesJson.wireMeta']);

        // 2. Array key
        const arrKeyPayload: Record<string, unknown> = { ab: 1 };
        spy.reset();
        fn(
          arrKeyPayload,
          'variables',
          ['a', 'b'] as unknown as string,
          'SECRET_SENTINEL',
          spy.logger
        );
        assert.equal(arrKeyPayload.ab, 1);
        assert.equal(spy.warnCalls.length, 1);
        assert.equal(
          spy.warnCalls[0].message,
          '[applyGenericJsonDelta] Rejected dangerous or reserved tab'
        );
        assert.deepEqual(spy.warnCalls[0].context, { tabId: 'variables', keyType: 'object' });
        assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'key'), false);
        assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL']);

        // 3. Plain object tabId
        const objTabPayload: Record<string, unknown> = { '[object Object]': { x: 1 } };
        spy.reset();
        fn(objTabPayload, {} as unknown as string, 'x', 'SECRET_SENTINEL', spy.logger);
        assert.equal((objTabPayload['[object Object]'] as { x: number }).x, 1);
        assert.equal(spy.warnCalls.length, 1);
        assert.deepEqual(spy.warnCalls[0].context, { tabIdType: 'object', key: 'x' });
        assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'tabId'), false);
        assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL']);

        // 4. Non-coercible tabId (Object.create(null) and throwing toString) and non-coercible key
        spy.reset();
        fn(
          { hp: 1 },
          Object.create(null) as unknown as string,
          'x',
          'SECRET_SENTINEL',
          spy.logger
        );
        assert.equal(spy.warnCalls.length, 1);
        assert.deepEqual(spy.warnCalls[0].context, { tabIdType: 'object', key: 'x' });

        spy.reset();
        fn(
          { hp: 1 },
          throwingToString as unknown as string,
          'x',
          'SECRET_SENTINEL',
          spy.logger
        );
        assert.equal(spy.warnCalls.length, 1);
        assert.deepEqual(spy.warnCalls[0].context, { tabIdType: 'object', key: 'x' });

        spy.reset();
        fn(
          { hp: 1 },
          'variables',
          throwingToString as unknown as string,
          'SECRET_SENTINEL',
          spy.logger
        );
        assert.equal(spy.warnCalls.length, 1);
        assert.deepEqual(spy.warnCalls[0].context, { tabId: 'variables', keyType: 'object' });
        assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL']);

        // 5. Symbol key on 'variables' and 'switches'
        const secretSym = Symbol('secret');
        const symPayload: Record<PropertyKey, unknown> = {
          [secretSym]: 'orig',
          bool_map: { [secretSym]: false },
        };
        for (const tabId of ['variables', 'switches'] as const) {
          spy.reset();
          fn(
            symPayload as Record<string, unknown>,
            tabId,
            secretSym as unknown as string,
            'SECRET_SENTINEL',
            spy.logger
          );
          assert.equal(symPayload[secretSym], 'orig');
          assert.equal((symPayload.bool_map as Record<PropertyKey, unknown>)[secretSym], false);
          assert.equal(spy.warnCalls.length, 1);
          assert.deepEqual(spy.warnCalls[0].context, { tabId, keyType: 'symbol' });
          assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'key'), false);
          assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL', 'secret']);
        }

        // 6. Compound non-plain decoded + non-string tabId/key
        spy.reset();
        fn(
          null as unknown as Record<string, unknown>,
          UNITY_AES_JSON_WIRE_META as unknown as string,
          throwingToString as unknown as string,
          'SECRET_SENTINEL',
          spy.logger
        );
        assert.equal(spy.warnCalls.length, 1);
        assert.equal(
          spy.warnCalls[0].message,
          '[applyGenericJsonDelta] Non-plain-object decoded payload passed to applyGenericJsonDelta'
        );
        assert.deepEqual(spy.warnCalls[0].context, {
          rawType: 'null',
          tabIdType: 'symbol',
          keyType: 'object',
        });
        assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'tabId'), false);
        assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'key'), false);
        assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL', 'unityAesJson.wireMeta']);

        spy.reset();
        fn(
          null as unknown as Record<string, unknown>,
          Symbol('secret_tab') as unknown as string,
          null as unknown as string,
          'SECRET_SENTINEL',
          spy.logger
        );
        assert.equal(spy.warnCalls.length, 1);
        assert.equal(
          spy.warnCalls[0].message,
          '[applyGenericJsonDelta] Non-plain-object decoded payload passed to applyGenericJsonDelta'
        );
        assert.deepEqual(spy.warnCalls[0].context, {
          rawType: 'null',
          tabIdType: 'symbol',
          keyType: 'null',
        });
        assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'tabId'), false);
        assert.equal(Object.hasOwn(spy.warnCalls[0].context ?? {}, 'key'), false);
        assertNoSecretLeak(spy.warnCalls, ['SECRET_SENTINEL', 'secret_tab']);
      }
    });
  });

  describe('extractGenericJsonSchema & applyGenericJsonDelta Scoping Seam', () => {
    it('skips excludedRootKeys across all extraction branches and guards delta writes while preserving non-excluded siblings', () => {
      const payload: Record<string, unknown> = {
        int_map: { coins: 10 },
        float_map: { ratio: 1.5 },
        string_map: { title: 'Ch1' },
        bool_map: { done: false },
        variables: { varA: 1 },
        switches: { swA: false },
        ownedTable: [{ key: 'Love', val: 5 }],
        ownedMeta: '2026-01-01',
        siblingBox: { hp: 50 },
        siblingScalar: 7,
      };

      const excludedAll = new Set([
        'int_map',
        'float_map',
        'string_map',
        'bool_map',
        'variables',
        'switches',
        'ownedTable',
        'ownedMeta',
      ]);

      const emitted: Array<{ tabId: string; key: string; rawVal: unknown }> = [];
      extractGenericJsonSchema(
        payload,
        (tabId, key, rawVal) => {
          emitted.push({ tabId, key, rawVal });
        },
        undefined,
        { excludedRootKeys: excludedAll }
      );

      assert.deepEqual(emitted, [
        { tabId: 'siblingBox', key: 'hp', rawVal: 50 },
        { tabId: 'variables', key: 'siblingScalar', rawVal: 7 },
      ]);

      // Delta writes targeting excluded keys are rejected with warnings while non-excluded siblings still mutate
      const spy = createSpyLogger();
      const deltaOpts: GenericJsonDeltaOptions = { excludedRootKeys: excludedAll };

      // Direct root-tab rejection for excluded container
      spy.reset();
      applyGenericJsonDelta(payload, 'ownedTable', '[0].val', 999, spy.logger, deltaOpts);
      assert.equal((payload.ownedTable as Array<{ val: number }>)[0].val, 5);
      assert.equal(spy.warnCalls.length, 1);

      // variables:<excluded>... intermediate and leaf rejection
      spy.reset();
      applyGenericJsonDelta(payload, 'variables', 'ownedTable[0].val', 999, spy.logger, deltaOpts);
      assert.equal((payload.ownedTable as Array<{ val: number }>)[0].val, 5);
      assert.ok(spy.warnCalls.length >= 1);

      spy.reset();
      applyGenericJsonDelta(payload, 'variables', 'ownedMeta', 'MUTATED', spy.logger, deltaOpts);
      assert.equal(payload.ownedMeta, '2026-01-01');
      assert.ok(spy.warnCalls.length >= 1);

      // Excluded flat maps and scoped containers cannot be written via variables/switches
      spy.reset();
      applyGenericJsonDelta(payload, 'variables', 'coins', 99, spy.logger, deltaOpts);
      applyGenericJsonDelta(payload, 'variables', 'ratio', 9.9, spy.logger, deltaOpts);
      applyGenericJsonDelta(payload, 'variables', 'title', 'Bad', spy.logger, deltaOpts);
      applyGenericJsonDelta(payload, 'variables', 'varA', 99, spy.logger, deltaOpts);
      applyGenericJsonDelta(payload, 'switches', 'done', true, spy.logger, deltaOpts);
      applyGenericJsonDelta(payload, 'switches', 'swA', true, spy.logger, deltaOpts);
      assert.equal((payload.int_map as { coins: number }).coins, 10);
      assert.equal((payload.float_map as { ratio: number }).ratio, 1.5);
      assert.equal((payload.string_map as { title: string }).title, 'Ch1');
      assert.equal((payload.variables as { varA: number }).varA, 1);
      assert.equal((payload.bool_map as { done: boolean }).done, false);
      assert.equal((payload.switches as { swA: boolean }).swA, false);
      assert.ok(spy.warnCalls.length >= 6);

      // Non-excluded siblings still route normally through variables and root tab
      applyGenericJsonDelta(payload, 'variables', 'siblingScalar', 42, spy.logger, deltaOpts);
      applyGenericJsonDelta(payload, 'siblingBox', 'hp', 88, spy.logger, deltaOpts);
      assert.equal(payload.siblingScalar, 42);
      assert.equal((payload.siblingBox as { hp: number }).hp, 88);

      // bool_map fallback when excludedRootKeys.has('switches') and switches is a container
      const switchFallbackPayload: Record<string, unknown> = {
        bool_map: { existingFlag: false },
        switches: { swA: false },
        $type: 'keep-type',
        _userMappings: 'keep-mappings',
        rootFlag: false,
      };
      applyGenericJsonDelta(
        switchFallbackPayload,
        'switches',
        'newFlag',
        true,
        spy.logger,
        { excludedRootKeys: new Set(['switches']) }
      );
      assert.equal((switchFallbackPayload.bool_map as Record<string, boolean>).newFlag, true);
      assert.equal((switchFallbackPayload.switches as { swA: boolean }).swA, false);

      // Block $type and _userMappings on switches direct root fallback
      const rootSwitchPayload: Record<string, unknown> = {
        $type: 'keep-type',
        _userMappings: 'keep-mappings',
        rootFlag: false,
      };
      spy.reset();
      applyGenericJsonDelta(rootSwitchPayload, 'switches', '$type', true, spy.logger);
      applyGenericJsonDelta(rootSwitchPayload, 'switches', '_userMappings', true, spy.logger);
      assert.equal(rootSwitchPayload.$type, 'keep-type');
      assert.equal(rootSwitchPayload._userMappings, 'keep-mappings');
      assert.equal(spy.warnCalls.length, 2);

      // Non-excluded root scalar still works on switches direct root fallback
      applyGenericJsonDelta(rootSwitchPayload, 'switches', 'rootFlag', true, spy.logger);
      assert.equal(rootSwitchPayload.rootFlag, true);
    });

    it('remaps reservedTabIds colliding root containers to variables:<tab>.<leaf> and blocks direct writes', () => {
      const payload: Record<string, unknown> = {
        'save-info': { chapter: 2 },
        flow_Main: { love: 1.5 },
        inventory: { potions: 3 },
      };
      const reservedTabIds = new Set(['save-info', 'flow_Main']);

      const emitted: Array<{ tabId: string; key: string; rawVal: unknown }> = [];
      extractGenericJsonSchema(
        payload,
        (tabId, key, rawVal) => {
          emitted.push({ tabId, key, rawVal });
        },
        undefined,
        { reservedTabIds }
      );

      assert.deepEqual(emitted, [
        { tabId: 'variables', key: 'save-info.chapter', rawVal: 2 },
        { tabId: 'variables', key: 'flow_Main.love', rawVal: 1.5 },
        { tabId: 'inventory', key: 'potions', rawVal: 3 },
      ]);

      // Round-trip write-back via remapped variables:<tab>.<leaf> keys succeeds
      const spy = createSpyLogger();
      applyGenericJsonDelta(payload, 'variables', 'save-info.chapter', 5, spy.logger, { reservedTabIds });
      applyGenericJsonDelta(payload, 'variables', 'flow_Main.love', 9.5, spy.logger, { reservedTabIds });
      assert.equal((payload['save-info'] as { chapter: number }).chapter, 5);
      assert.equal((payload.flow_Main as { love: number }).love, 9.5);
      assert.equal(spy.warnCalls.length, 0);

      // Direct writes to reserved tab IDs are rejected with warning and untouched state
      spy.reset();
      applyGenericJsonDelta(payload, 'save-info', 'chapter', 99, spy.logger, { reservedTabIds });
      applyGenericJsonDelta(payload, 'flow_Main', 'love', 99, spy.logger, { reservedTabIds });
      assert.equal((payload['save-info'] as { chapter: number }).chapter, 5);
      assert.equal((payload.flow_Main as { love: number }).love, 9.5);
      assert.equal(spy.warnCalls.length, 2);
      assert.equal(
        spy.warnCalls[0].message,
        '[applyGenericJsonDelta] Rejected dangerous or reserved tab'
      );
      assert.deepEqual(spy.warnCalls[0].context, { tabId: 'save-info', key: 'chapter' });
      assert.deepEqual(spy.warnCalls[1].context, { tabId: 'flow_Main', key: 'love' });
    });

    it('enforces exact initialVisits clamping and overflow boundaries', () => {
      const singleScalar = { hp: 10 };

      // Number.NaN and -1 clamp to 0 and extract cleanly
      for (const initVal of [Number.NaN, -1]) {
        const fields: string[] = [];
        extractGenericJsonSchema(
          singleScalar,
          (tabId, key) => {
            fields.push(`${tabId}:${key}`);
          },
          undefined,
          { initialVisits: initVal }
        );
        assert.deepEqual(fields, ['variables:hp']);
      }

      // 99_999 succeeds on a 1-scalar root (total visits = 100_000)
      const okFields: string[] = [];
      extractGenericJsonSchema(
        singleScalar,
        (tabId, key) => {
          okFields.push(`${tabId}:${key}`);
        },
        undefined,
        { initialVisits: 99_999 }
      );
      assert.deepEqual(okFields, ['variables:hp']);

      // 100_000 with 1 scalar overflows (visit 100_001)
      assert.throws(
        () => {
          extractGenericJsonSchema(singleScalar, () => {}, undefined, { initialVisits: 100_000 });
        },
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // 100_001 and Number.POSITIVE_INFINITY fail fast immediately even on {}
      for (const overflowVal of [100_001, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () => {
            extractGenericJsonSchema({}, () => {}, undefined, { initialVisits: overflowVal });
          },
          (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
        );
      }
    });
  });
});
