import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  YumeEngine,
  RpgMakerRgssSaveCodec,
  RGSS_WIRE_META,
  SaveCodecError,
  applySaveUpdates,
  detectSaveStrategy,
  extractSaveSchema,
  loadAllRubyMarshal,
  dumpAllRubyMarshal,
  RubyObject,
  RubyHash,
  RubyStruct,
  RubyInteger,
  RubyFloat,
  RubyRegexp,
  type CanonicalSaveStrategy,
  type ShorthandSaveStrategy,
  type SaveMetadataDto,
  type EngineLogger,
} from '../dist/index.js';

const require = createRequire(import.meta.url);
const cjs = require('../dist/index.cjs') as typeof import('../dist/index.js');

function encodeMarshalLong(n: number): number[] {
  if (n === 0) return [0];
  if (n > 0 && n < 123) return [n + 5];
  if (n < 0 && n > -124) return [(n - 5) & 0xff];
  const bytes: number[] = [];
  if (n > 0) {
    let v = n;
    while (v !== 0) {
      bytes.push(v & 0xff);
      v = Math.floor(v / 256);
    }
    return [bytes.length, ...bytes];
  }
  let v = n;
  while (v !== -1) {
    bytes.push(v & 0xff);
    v >>= 8;
  }
  return [(-bytes.length) & 0xff, ...bytes];
}

function symBytes(name: string): number[] {
  const b = Buffer.from(name, 'utf8');
  return [0x3a, ...encodeMarshalLong(b.length), ...b];
}

function createSyntheticRgssSave(): Buffer {
  const sys = new RubyObject(Symbol.for('Game_System'));
  sys['@save_count'] = new RubyInteger(7);
  sys['@frame_count'] = new RubyInteger(3600);
  sys['@magic_number'] = new RubyInteger(123456);

  const switches = new RubyObject(Symbol.for('Game_Switches'));
  switches['@data'] = [null, true, false, true];

  const variables = new RubyObject(Symbol.for('Game_Variables'));
  const sjisRaw = new Uint8Array([0x82, 0xa0]); // "あ" in Shift_JIS, raw Ruby 1.8 T_STRING
  const sjisUntouched = new Uint8Array([0x82, 0xa2]); // "い" in Shift_JIS
  variables['@data'] = [null, new RubyInteger(100), sjisRaw, sjisUntouched, new RubyFloat(1, '1')];

  const selfSwitches = new RubyObject(Symbol.for('Game_SelfSwitches'));
  const ssHash = new RubyHash();
  ssHash.set([new RubyInteger(1), new RubyInteger(2), 'A'], true);
  selfSwitches['@data'] = ssHash;

  const party = new RubyObject(Symbol.for('Game_Party'));
  party['@gold'] = new RubyInteger(500);
  party['@steps'] = new RubyInteger(42);
  const items = new RubyHash();
  items.set(new RubyInteger(1), new RubyInteger(5));
  party['@items'] = items;
  party['@weapons'] = new RubyHash();
  party['@armors'] = new RubyHash();

  const actors = new RubyObject(Symbol.for('Game_Actors'));
  const tone = new RubyObject(Symbol.for('Tone'));
  tone['@raw_tag'] = new Uint8Array([1, 2, 3, 4]);
  const sharedArr = [tone, tone];
  actors['@shared'] = sharedArr;
  actors['@pattern'] = new RubyRegexp('(?i:test)', 2); // RE_EXTENDED

  return dumpAllRubyMarshal([sys, switches, variables, selfSwitches, party, actors]);
}

describe('RpgMakerRgssSaveCodec & Schema Projection', () => {
  describe('Dual-entrypoint parity and TypeScript strategy contracts', () => {
    it('shares RGSS_WIRE_META symbol across ESM and CJS and validates type contracts', () => {
      assert.equal(RGSS_WIRE_META, cjs.RGSS_WIRE_META);
      assert.equal(typeof cjs.RpgMakerRgssSaveCodec.decode, 'function');

      const canonical: CanonicalSaveStrategy = 'rpg-maker-rgss';
      const shorthand: ShorthandSaveStrategy = 'rvdata2';
      assert.equal(canonical satisfies CanonicalSaveStrategy, 'rpg-maker-rgss');
      assert.equal(shorthand satisfies ShorthandSaveStrategy, 'rvdata2');

      const meta: SaveMetadataDto = { variables: [null, 'Gold'], switches: [null, 'Intro'] };
      assert.ok(meta.variables);

      // @ts-expect-error invalid CanonicalSaveStrategy literal
      const _badCanonical: CanonicalSaveStrategy = 'rpg-maker-2000';
      // @ts-expect-error invalid SaveMetadataDto shape
      const _badMeta: SaveMetadataDto = { variables: 123 };
      void _badCanonical;
      void _badMeta;
    });
  });

  describe('Strategy detection, sniffing & aliases', () => {
    it('detects .rxdata, .rvdata, .rvdata2 and normalizes aliases without hijacking .bin/.dat/extensionless', () => {
      const marshalHeader = Buffer.from([0x04, 0x08, 0x30]);
      assert.equal(detectSaveStrategy('Save01.rxdata', marshalHeader), 'rpg-maker-rgss');
      assert.equal(detectSaveStrategy('Save01.rvdata', marshalHeader), 'rpg-maker-rgss');
      assert.equal(detectSaveStrategy('Save01.rvdata2', marshalHeader), 'rpg-maker-rgss');

      // Negative sniffing: 0x04 0x08 paired with .bin, .dat, or extensionless must NOT return rpg-maker-rgss
      assert.notEqual(YumeEngine.detectSaveStrategy('save.bin', marshalHeader), 'rpg-maker-rgss');
      assert.notEqual(YumeEngine.detectSaveStrategy('save.dat', marshalHeader), 'rpg-maker-rgss');
      assert.notEqual(YumeEngine.detectSaveStrategy('Save01', marshalHeader), 'rpg-maker-rgss');
      assert.equal(RpgMakerRgssSaveCodec.sniff(marshalHeader, 'save.bin'), false);
      assert.equal(RpgMakerRgssSaveCodec.sniff(marshalHeader), false);

      for (const alias of ['rxdata', 'rvdata', 'rvdata2', 'rpg-maker-xp', 'rpg-maker-vx', 'rpg-maker-vx-ace', 'rgss', 'marshal']) {
        assert.equal(YumeEngine.normalizeSaveStrategy(alias), 'rpg-maker-rgss');
      }
    });
  });

  describe('Multi-stream round-trip, surgical edits & schema projection', () => {
    it('round-trips unmodified multi-stream RGSS save byte-for-byte identically (preserving T_REGEXP as RubyRegexp)', async () => {
      const raw = createSyntheticRgssSave();
      const decoded = await YumeEngine.decodeSaveFile('rpg-maker-rgss', raw, { fileName: 'Save01.rvdata2' });
      const wireMeta = (decoded as Record<symbol, unknown>)[RGSS_WIRE_META] as { streams: unknown[] };
      const actorsStream = wireMeta.streams[5] as RubyObject;
      assert.ok(actorsStream['@pattern'] instanceof RubyRegexp);
      assert.equal(actorsStream['@pattern'] instanceof RegExp, false);

      const reencoded = await YumeEngine.encodeSaveFile('rpg-maker-rgss', decoded, { fileName: 'Save01.rvdata2' });
      assert.deepEqual(reencoded, raw);
    });

    it('applies surgical updates while preserving RubyInteger keys, RubyFloat, and untouched Uint8Array slots', async () => {
      const raw = createSyntheticRgssSave();
      const updated = await applySaveUpdates(
        'rpg-maker-rgss',
        raw,
        {
          'variables:1': 999,
          'variables:2': 'edited',
          'switches:2': true,
          'party:gold': 7777,
          'items:5': 3,
        },
        { fileName: 'Save01.rxdata' }
      );

      const streams = loadAllRubyMarshal(updated, { hash: 'wrap', numeric: 'wrap', regexp: 'wrap' });
      const vars = (streams[2] as RubyObject)['@data'] as unknown[];
      assert.equal((vars[1] as RubyInteger).value, 999);
      assert.equal(vars[2], 'edited');
      assert.ok(vars[3] instanceof Uint8Array);
      assert.deepEqual(vars[3], new Uint8Array([0x82, 0xa2])); // untouched raw Shift_JIS bytes
      assert.ok(vars[4] instanceof RubyFloat);
      assert.equal((vars[4] as RubyFloat).value, 1);

      const switches = (streams[1] as RubyObject)['@data'] as unknown[];
      assert.equal(switches[2], true);

      const party = streams[4] as RubyObject;
      assert.equal((party['@gold'] as RubyInteger).value, 7777);
      const itemsHash = party['@items'] as RubyHash;
      const entries = Array.from(itemsHash.entries());
      assert.equal(entries.length, 2);
      assert.ok(entries[0][0] instanceof RubyInteger);
      assert.equal((entries[0][0] as RubyInteger).value, 1);
      assert.equal((entries[0][1] as RubyInteger).value, 5);
      assert.ok(entries[1][0] instanceof RubyInteger);
      assert.equal((entries[1][0] as RubyInteger).value, 5);
      assert.equal((entries[1][1] as RubyInteger).value, 3);
    });

    it('projects schema tabs with options.metadata labels and _userMappings fallback', async () => {
      const raw = createSyntheticRgssSave();
      const decoded = await YumeEngine.decodeSaveFile('rpg-maker-rgss', raw);
      (decoded as Record<string, unknown>)._userMappings = { '2': 'Fallback Var 2' };

      const schema = extractSaveSchema('rpg-maker-rgss', decoded, {
        fileName: 'Save01.rvdata2',
        metadata: {
          variables: [null, 'Player Score'],
          switches: [null, 'Quest Started', 'Boss Defeated'],
          items: { '1': 'Potion' },
        },
      });

      const var1 = schema.fields.find((f) => f.id === 'variables:1');
      const var2 = schema.fields.find((f) => f.id === 'variables:2');
      const sw2 = schema.fields.find((f) => f.id === 'switches:2');
      const item1 = schema.fields.find((f) => f.id === 'items:1');
      const gold = schema.fields.find((f) => f.id === 'party:gold');
      const saveCount = schema.fields.find((f) => f.id === 'system:saveCount');

      assert.equal(var1?.label, 'Player Score');
      assert.equal(var2?.label, 'Fallback Var 2');
      assert.equal(sw2?.label, 'Boss Defeated');
      assert.equal(item1?.label, 'Potion');
      assert.equal(gold?.value, 500);
      assert.equal(saveCount?.value, 7);
    });
  });

  describe('Security, bounds & error handling', () => {
    it('rejects corrupt buffers and missing wire metadata with SaveCodecError', async () => {
      await assert.rejects(
        () => RpgMakerRgssSaveCodec.decode(Buffer.from('not-marshal')),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      await assert.rejects(
        () => RpgMakerRgssSaveCodec.encode({ gold: 100 }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects dangerous keys and out-of-bounds indices in YumeEngine.applySaveUpdates with warn logs', async () => {
      const raw = createSyntheticRgssSave();
      const warnings: string[] = [];
      const logger: EngineLogger = {
        warn: (msg) => warnings.push(msg),
      };

      const out = await YumeEngine.applySaveUpdates(
        'rpg-maker-rgss',
        raw,
        {
          'variables:__proto__': 1,
          'variables:constructor': 1,
          'variables:1000001': 99,
          'switches:1000001': true,
        },
        { logger }
      );
      assert.deepEqual(out, raw);
      assert.ok(warnings.length >= 4);
    });

    it('filters :@__proto__, :@constructor, and :@prototype ivars in generic fallback projection and schema', async () => {
      const malicious = Buffer.from([
        0x04, 0x08,
        0x6f, ...symBytes('CustomSave'), ...encodeMarshalLong(4),
        ...symBytes('@__proto__'), 0x69, ...encodeMarshalLong(1),
        ...symBytes('@constructor'), 0x69, ...encodeMarshalLong(2),
        ...symBytes('@prototype'), 0x69, ...encodeMarshalLong(3),
        ...symBytes('@safe_hp'), 0x69, ...encodeMarshalLong(99),
      ]);

      const decoded = await RpgMakerRgssSaveCodec.decode(malicious);
      assert.equal(Object.hasOwn(decoded, '__proto__'), false);
      assert.equal(Object.hasOwn(decoded, 'constructor'), false);
      assert.equal(Object.hasOwn(decoded, 'prototype'), false);
      assert.equal(decoded.safe_hp, 99);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);

      const schema = extractSaveSchema('rpg-maker-rgss', decoded);
      assert.ok(schema.fields.every((f) => !['__proto__', 'constructor', 'prototype'].includes(f.key)));
      assert.ok(schema.fields.some((f) => f.key === 'safe_hp' && f.value === 99));
    });

    it('enforces cycle, maxVisits, and shouldCancel bounds', async () => {
      // (a) Self-referential T_LINK cycle
      const cyclicWire = Buffer.from([0x04, 0x08, 0x5b, 0x06, 0x40, 0x00]);
      await assert.rejects(
        () => YumeEngine.decodeSaveFile('rpg-maker-rgss', cyclicWire),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // (b) Synthetic in-memory cyclic JS object in extractSaveSchema
      const cyclicObj: Record<string, unknown> = { gold: 100 };
      cyclicObj.self = cyclicObj;
      const schema = YumeEngine.extractSaveSchema('rpg-maker-rgss', cyclicObj);
      assert.ok(schema.fields.some((f) => f.key === 'gold' && f.value === 100));

      // (c) Valid non-cyclic T_LINK DAG exceeding maxVisits (50_000)
      // Build a DAG of 20 levels where each level has 2 references to the next level (2^20 > 50_000 visits)
      const leaf = [new RubyInteger(1)];
      let node: unknown = leaf;
      for (let i = 0; i < 18; i += 1) {
        node = [node, node];
      }
      const dagBuf = dumpAllRubyMarshal([node]);
      await assert.rejects(
        () => RpgMakerRgssSaveCodec.decode(dagBuf),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // shouldCancel aborts extractSaveSchema
      assert.throws(
        () => YumeEngine.extractSaveSchema('rpg-maker-rgss', { gold: 100 }, { shouldCancel: () => true }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('applies surgical updates across multi-stream generic RubyHash roots (.rvdata2)', async () => {
      const header = new RubyHash([['playtime_s', '01:23']]);
      const party = new RubyHash([['gold', new RubyInteger(1500)]]);
      const data = new RubyHash([['party', party]]);
      const raw = dumpAllRubyMarshal([header, data]);

      const mutated = await YumeEngine.applySaveUpdates(
        'rpg-maker-rgss',
        raw,
        { 'variables:value.1.party.gold': 9999 },
        { fileName: 'sample.rvdata2' }
      );
      const redecoded = await YumeEngine.decodeSaveFile('rpg-maker-rgss', mutated, { fileName: 'sample.rvdata2' });
      const schema = YumeEngine.extractSaveSchema('rpg-maker-rgss', redecoded, { fileName: 'sample.rvdata2' });
      assert.equal(schema.fields.find((f) => f.id === 'variables:value.1.party.gold')?.value, 9999);
      assert.equal(schema.fields.find((f) => f.id === 'variables:value.0.playtime_s')?.value, '01:23');
    });

    it('preserves RubyStruct types and symbol-keyed ivars on generic encode round-trip', async () => {
      const innerStruct = new RubyStruct(Symbol.for('Struct::Stats'));
      innerStruct.hp = new RubyInteger(120);

      const symObj = new RubyObject(Symbol.for('CustomActor'));
      Object.defineProperty(symObj, Symbol.for('@mp'), {
        value: new RubyInteger(35),
        writable: true,
        enumerable: true,
        configurable: true,
      });
      symObj['@stats'] = innerStruct;

      const rootStruct = new RubyStruct(Symbol.for('Struct::SaveRoot'));
      rootStruct.hero = symObj;
      rootStruct.score = new RubyInteger(500);

      const raw = dumpAllRubyMarshal([rootStruct]);
      const mutated = await YumeEngine.applySaveUpdates(
        'rpg-maker-rgss',
        raw,
        {
          'variables:score': 750,
          'variables:hero.stats.hp': 999,
          'variables:hero.mp': 88,
        },
        { fileName: 'struct_save.rxdata' }
      );

      const [reloadedRoot] = loadAllRubyMarshal(mutated, { hash: 'wrap', numeric: 'wrap', regexp: 'wrap' });
      assert.ok(reloadedRoot instanceof RubyStruct);
      assert.equal((reloadedRoot.score as RubyInteger).value, 750);
      const reloadedHero = reloadedRoot.hero as RubyObject;
      assert.ok(reloadedHero instanceof RubyObject);
      assert.equal((reloadedHero['@mp'] as RubyInteger).value, 88);
      const reloadedStats = reloadedHero['@stats'] as RubyStruct;
      assert.ok(reloadedStats instanceof RubyStruct);
      assert.equal((reloadedStats.hp as RubyInteger).value, 999);
    });

    it('does not misclassify generic saves with party key as standard mode and avoids dotted-key collisions', async () => {
      const party = new RubyHash([['gold', new RubyInteger(250)]]);
      const quests = new RubyHash([['stage', new RubyInteger(2)]]);
      const nestedMap = new RubyHash([['id', new RubyInteger(101)]]);
      const root = new RubyHash([
        ['party', party],
        ['quests', quests],
        ['map', nestedMap],
        ['map.id', new RubyInteger(7)],
      ]);
      const raw = dumpAllRubyMarshal([root]);

      const decoded = await YumeEngine.decodeSaveFile('rpg-maker-rgss', raw, { fileName: 'custom.rvdata2' });
      const schema = YumeEngine.extractSaveSchema('rpg-maker-rgss', decoded, { fileName: 'custom.rvdata2' });
      assert.equal(schema.fields.find((f) => f.id === 'variables:quests.stage')?.value, 2);
      assert.equal(schema.fields.find((f) => f.id === 'variables:map.id')?.value, 101);
      assert.equal(schema.fields.find((f) => f.id === 'variables:map\\.id')?.value, 7);

      const mutated = await YumeEngine.applySaveUpdates(
        'rpg-maker-rgss',
        raw,
        {
          'variables:quests.stage': 5,
          'variables:map.id': 202,
          'variables:map\\.id': 12,
        },
        { fileName: 'custom.rvdata2' }
      );
      const redecoded = await YumeEngine.decodeSaveFile('rpg-maker-rgss', mutated, { fileName: 'custom.rvdata2' });
      const reSchema = YumeEngine.extractSaveSchema('rpg-maker-rgss', redecoded, { fileName: 'custom.rvdata2' });
      assert.equal(reSchema.fields.find((f) => f.id === 'variables:quests.stage')?.value, 5);
      assert.equal(reSchema.fields.find((f) => f.id === 'variables:map.id')?.value, 202);
      assert.equal(reSchema.fields.find((f) => f.id === 'variables:map\\.id')?.value, 12);
    });

    it('preserves RubyInteger bigints, Array RubyRegexp slots, standard nil switches/non-scalar vars, and ignores reserved DTO keys', async () => {
      // 1. Out-of-safe-range RubyInteger(bigint) identity + mutation round-trip
      const bigSave = dumpAllRubyMarshal([new RubyHash([['big', new RubyInteger(18446744073709551616n)]])]);
      const decBig = await RpgMakerRgssSaveCodec.decode(bigSave, { fileName: 'big.rvdata2' });
      const idBig = await RpgMakerRgssSaveCodec.encode(decBig, { fileName: 'big.rvdata2' });
      assert.deepEqual(idBig, bigSave);

      const mutBig = await applySaveUpdates(
        'rpg-maker-rgss',
        bigSave,
        { 'variables:big': '18446744073709551617' },
        { fileName: 'big.rvdata2' }
      );
      const [reBig] = loadAllRubyMarshal(mutBig, { hash: 'wrap', numeric: 'wrap' });
      const reBigVal = (reBig as RubyHash).get('big');
      assert.ok(reBigVal instanceof RubyInteger);
      assert.equal(reBigVal.value, 18446744073709551617n);

      // 2. Generic Array containing omitted RubyRegexp + scalar mutation + single-stream scalar root
      const arrRaw = dumpAllRubyMarshal([[new RubyRegexp('^hp', 1), new RubyInteger(42)]]);
      const mutArr = await applySaveUpdates(
        'rpg-maker-rgss',
        arrRaw,
        { 'variables:value.1': 99 },
        { fileName: 'arr.rvdata2' }
      );
      const [reArr] = loadAllRubyMarshal(mutArr, { numeric: 'wrap', regexp: 'wrap' }) as [unknown[]];
      assert.ok(reArr[0] instanceof RubyRegexp);
      assert.equal((reArr[1] as RubyInteger).value, 99);

      const scalarRaw = dumpAllRubyMarshal([new RubyInteger(42)]);
      const mutScalar = await applySaveUpdates(
        'rpg-maker-rgss',
        scalarRaw,
        { 'variables:value': 84 },
        { fileName: 'scalar.rvdata2' }
      );
      const [reScalar] = loadAllRubyMarshal(mutScalar, { numeric: 'wrap' });
      assert.ok(reScalar instanceof RubyInteger);
      assert.equal(reScalar.value, 84);

      // 3. Standard mode nil switch at i >= 1 & non-scalar variable slot preservation + full standard mutations
      const baseStd = createSyntheticRgssSave();
      const baseStreams = loadAllRubyMarshal(baseStd, { hash: 'wrap', numeric: 'wrap', regexp: 'wrap' });
      const swArr = (baseStreams[1] as RubyObject)['@data'] as unknown[];
      swArr.push(null); // index 4 is nil
      const varArr = (baseStreams[2] as RubyObject)['@data'] as unknown[];
      varArr.push([new RubyInteger(7), new RubyInteger(8)]); // index 5 is non-scalar Array
      const partyObj = baseStreams[4] as RubyObject;
      (partyObj['@weapons'] as RubyHash).set(new RubyInteger(2), new RubyInteger(1));
      const extendedStd = dumpAllRubyMarshal(baseStreams);

      const decStdId = await RpgMakerRgssSaveCodec.decode(extendedStd, { fileName: 'std.rvdata2' });
      const encStdId = await RpgMakerRgssSaveCodec.encode(decStdId, { fileName: 'std.rvdata2' });
      assert.deepEqual(encStdId, extendedStd);

      const mutStd = await applySaveUpdates(
        'rpg-maker-rgss',
        extendedStd,
        {
          'system:saveCount': 15,
          'system:playtime': 4200,
          'party:steps': 123,
          'items:1': 9,
          'weapons:2': 4,
          'weapons:6': 2,
          'armors:3': 1,
          'variables:10': 555,
          'switches:10': true,
        },
        { fileName: 'std.rvdata2' }
      );
      const reStd = loadAllRubyMarshal(mutStd, { hash: 'wrap', numeric: 'wrap', regexp: 'wrap' });
      assert.equal(((reStd[0] as RubyObject)['@save_count'] as RubyInteger).value, 15);
      assert.equal(((reStd[0] as RubyObject)['@frame_count'] as RubyInteger).value, 4200);
      assert.equal(((reStd[1] as RubyObject)['@data'] as unknown[])[4], null);
      assert.equal(((reStd[1] as RubyObject)['@data'] as unknown[])[10], true);
      assert.deepEqual(
        (((reStd[2] as RubyObject)['@data'] as unknown[])[5] as RubyInteger[]).map((n) => n.value),
        [7, 8]
      );
      assert.equal((((reStd[2] as RubyObject)['@data'] as unknown[])[10] as RubyInteger).value, 555);
      assert.equal(((reStd[4] as RubyObject)['@steps'] as RubyInteger).value, 123);
      const getHashNumVal = (hash: RubyHash, id: number) => {
        for (const [k, v] of hash.entries()) {
          if ((k instanceof RubyInteger ? Number(k.value) : k) === id) {
            return (v as RubyInteger).value;
          }
        }
        return undefined;
      };
      const reParty = reStd[4] as RubyObject;
      assert.equal(getHashNumVal(reParty['@items'] as RubyHash, 1), 9);
      assert.equal(getHashNumVal(reParty['@weapons'] as RubyHash, 2), 4);
      assert.equal(getHashNumVal(reParty['@weapons'] as RubyHash, 6), 2);
      assert.equal(getHashNumVal(reParty['@armors'] as RubyHash, 3), 1);

      // 4. Generic single-stream root does not leak _userMappings or $type into AST
      const objRoot = new RubyObject(Symbol.for('CustomRoot'));
      objRoot['@gold'] = new RubyInteger(100);
      objRoot['@list'] = [new RubyInteger(1), new RubyInteger(2)];
      objRoot['@sjis'] = new Uint8Array([0x82, 0xa0]);
      const objRaw = dumpAllRubyMarshal([objRoot]);
      const decGen = await RpgMakerRgssSaveCodec.decode(objRaw, { fileName: 'gen.rxdata' });
      (decGen as Record<string, unknown>)._userMappings = { gold: 'Gold' };
      (decGen as Record<string, unknown>).$type = 'CustomRoot';
      const encGen = await RpgMakerRgssSaveCodec.encode(decGen, { fileName: 'gen.rxdata' });
      const [reObj] = loadAllRubyMarshal(encGen, { hash: 'wrap', numeric: 'wrap' });
      assert.deepEqual(Object.keys(reObj as RubyObject).sort(), ['@gold', '@list', '@sjis']);

      // Generic nested Array & raw Uint8Array edit round-trip
      const mutGen = await applySaveUpdates(
        'rpg-maker-rgss',
        objRaw,
        {
          'variables:list.1': 77,
          'variables:sjis': 'UpdatedName',
        },
        { fileName: 'gen.rxdata' }
      );
      const [reMutGen] = loadAllRubyMarshal(mutGen, { numeric: 'wrap' });
      assert.equal((((reMutGen as RubyObject)['@list'] as RubyInteger[])[1]).value, 77);
      assert.equal((reMutGen as RubyObject)['@sjis'], 'UpdatedName');
    });

    it('synthesizes named unowned RGSS catalog entries in standard mode without polluting generic saves', async () => {
      const stdRaw = createSyntheticRgssSave();
      const stdDecoded = await RpgMakerRgssSaveCodec.decode(stdRaw, { fileName: 'Save01.rvdata2' });
      const metadata: SaveMetadataDto = {
        variables: [null, 'Hero HP', '', '   ', null, '   ', 'Secret Counter'],
        switches: [null, 'Intro Done', '', 'Boss Defeated', '', 'Hidden Flag'],
        items: { '0': 'Zero Ignored', '1': 'Potion', '5': 'Rare Elixir', '6': '   ', ['__proto__']: 'Bad' },
        weapons: { '1': 'Bronze Sword', '2': 'Excalibur' },
        armors: { '2': 'Iron Shield', '4': '' },
      };

      const stdDto = extractSaveSchema('rpg-maker-rgss', stdDecoded, { metadata });
      const stdMap = new Map(stdDto.fields.map((f) => [f.id, f]));

      // Owned entries preserve save values and metadata labels without duplication
      assert.equal(stdMap.get('items:1')?.value, 5);
      assert.equal(stdMap.get('items:1')?.label, 'Potion');
      assert.equal(stdDto.fields.filter((f) => f.id === 'items:1').length, 1);
      assert.equal(stdMap.get('switches:3')?.value, true);
      assert.equal(stdMap.get('switches:3')?.label, 'Boss Defeated');

      // Unowned / unset named entries are synthesized across all 5 categories
      assert.equal(stdMap.get('items:5')?.value, 0);
      assert.equal(stdMap.get('items:5')?.label, 'Rare Elixir');
      assert.equal(stdMap.get('weapons:1')?.value, 0);
      assert.equal(stdMap.get('weapons:1')?.label, 'Bronze Sword');
      assert.equal(stdMap.get('weapons:2')?.value, 0);
      assert.equal(stdMap.get('weapons:2')?.label, 'Excalibur');
      assert.equal(stdMap.get('armors:2')?.value, 0);
      assert.equal(stdMap.get('armors:2')?.label, 'Iron Shield');
      assert.equal(stdMap.get('variables:6')?.value, 0);
      assert.equal(stdMap.get('variables:6')?.label, 'Secret Counter');
      assert.equal(stdMap.get('switches:5')?.value, false);
      assert.equal(stdMap.get('switches:5')?.label, 'Hidden Flag');

      // Blank, zero, and dangerous metadata entries are skipped
      assert.equal(stdMap.has('items:0'), false);
      assert.equal(stdMap.has('items:6'), false);
      assert.equal(stdMap.has('items:__proto__'), false);
      assert.equal(stdMap.has('armors:4'), false);
      assert.equal(stdMap.has('variables:5'), false);
      assert.equal(stdMap.has('switches:4'), false);

      // Generic-mode RGSS saves are never polluted with catalog entries
      const genericRoot = new RubyObject(Symbol.for('CustomConfig'));
      genericRoot['@volume'] = new RubyInteger(80);
      const genericRaw = dumpAllRubyMarshal([genericRoot]);
      const genericDecoded = await RpgMakerRgssSaveCodec.decode(genericRaw, { fileName: 'Config.rvdata2' });
      const genericDto = extractSaveSchema('rpg-maker-rgss', genericDecoded, { metadata });
      const genericMap = new Map(genericDto.fields.map((f) => [f.id, f]));
      assert.equal(genericMap.get('variables:volume')?.value, 80);
      assert.equal(genericMap.has('items:5'), false);
      assert.equal(genericMap.has('weapons:2'), false);
      assert.equal(genericMap.has('armors:2'), false);
      assert.equal(genericMap.has('variables:6'), false);
      assert.equal(genericMap.has('switches:5'), false);
    });

    it('truncates RGSS inventory quantities and deletes keys from RubyHash when updated to <= 0', async () => {
      const baseStd = createSyntheticRgssSave();
      const baseStreams = loadAllRubyMarshal(baseStd, { hash: 'wrap', numeric: 'wrap' });
      const baseParty = baseStreams[4] as RubyObject;
      (baseParty['@weapons'] as RubyHash).set(new RubyInteger(2), new RubyInteger(1));
      (baseParty['@armors'] as RubyHash).set(new RubyInteger(3), new RubyInteger(2));
      const seededRaw = dumpAllRubyMarshal(baseStreams);

      const updatedRaw = await applySaveUpdates(
        'rpg-maker-rgss',
        seededRaw,
        {
          'items:1': 0, // existing owned item -> delete from RubyHash
          'items:5': 3.9, // unowned item -> insert integer key 5 with truncated qty 3
          'items:7': 0.9, // unowned item truncated to 0 -> do not insert
          'weapons:2': -4, // negative qty -> delete from RubyHash
          'armors:3': 0, // zero qty -> delete from RubyHash
          'armors:4': 2.5, // unowned armor -> insert integer key 4 with truncated qty 2
        },
        { fileName: 'Save01.rvdata2' }
      );

      const reStreams = loadAllRubyMarshal(updatedRaw, { hash: 'wrap', numeric: 'wrap' });
      const reParty = reStreams[4] as RubyObject;
      const getHashEntry = (hash: RubyHash, id: number): { key: unknown; val: unknown } | undefined => {
        for (const [k, v] of hash.entries()) {
          if ((k instanceof RubyInteger ? Number(k.value) : k) === id) {
            return { key: k, val: v };
          }
        }
        return undefined;
      };

      const reItems = reParty['@items'] as RubyHash;
      assert.equal(getHashEntry(reItems, 1), undefined);
      assert.equal(getHashEntry(reItems, 7), undefined);
      const item5 = getHashEntry(reItems, 5);
      assert.ok(item5);
      assert.ok(item5.key instanceof RubyInteger);
      assert.equal(item5.key.value, 5);
      assert.ok(item5.val instanceof RubyInteger);
      assert.equal(item5.val.value, 3);

      const reWeapons = reParty['@weapons'] as RubyHash;
      assert.equal(getHashEntry(reWeapons, 2), undefined);

      const reArmors = reParty['@armors'] as RubyHash;
      assert.equal(getHashEntry(reArmors, 3), undefined);
      const armor4 = getHashEntry(reArmors, 4);
      assert.ok(armor4);
      assert.ok(armor4.key instanceof RubyInteger);
      assert.equal(armor4.key.value, 4);
      assert.ok(armor4.val instanceof RubyInteger);
      assert.equal(armor4.val.value, 2);

      // Re-decoding via codec confirms deleted entries are absent from DTO
      const reDecoded = await RpgMakerRgssSaveCodec.decode(updatedRaw, { fileName: 'Save01.rvdata2' });
      const rePartyDto = reDecoded.party as Record<string, Record<string, unknown>>;
      assert.equal(Object.hasOwn(rePartyDto.items, '1'), false);
      assert.equal(Object.hasOwn(rePartyDto.items, '7'), false);
      assert.equal(rePartyDto.items['5'], 3);
      assert.equal(Object.hasOwn(rePartyDto.weapons, '2'), false);
      assert.equal(Object.hasOwn(rePartyDto.armors, '3'), false);
      assert.equal(rePartyDto.armors['4'], 2);
    });
  });
});
