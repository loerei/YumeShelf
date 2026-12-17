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
void [extractSaveSchema, applySaveUpdates, encodeSaveFile, decodeSaveFile, UNITY_AES_JSON_WIRE_META];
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
});
