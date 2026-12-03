import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { inspect } from 'node:util';
import { createRequire } from 'node:module';
import {
  UnityEs3SaveCodec,
  ES3_WIRE_META,
  SaveCodecError,
  YumeEngine,
  detectSaveStrategy,
  extractSaveSchema,
  applySaveUpdates,
  normalizeSaveStrategy,
  type CanonicalSaveStrategy,
  type ShorthandSaveStrategy,
  type SaveCodecErrorCode,
  type EngineLogger,
} from '../dist/index.js';

const require = createRequire(import.meta.url);

// Compile-time type contract assertions
const _canonicalEs3 = 'unity-es3' satisfies CanonicalSaveStrategy;
const _shorthandEs3 = 'es3' satisfies ShorthandSaveStrategy;
const _errRequired = 'ES3_KEY_REQUIRED' satisfies SaveCodecErrorCode;
const _errInvalid = 'ES3_KEY_INVALID' satisfies SaveCodecErrorCode;
// @ts-expect-error invalid strategy literal must be rejected
const _invalidCanonical: CanonicalSaveStrategy = 'not-a-strategy';
void [_canonicalEs3, _shorthandEs3, _errRequired, _errInvalid, _invalidCanonical];

function buildEncryptedEs3(plainBytes: Buffer, password: string, iv: Buffer, compress = false): Buffer {
  const payload = compress ? zlib.gzipSync(plainBytes) : plainBytes;
  const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(payload), cipher.final()]);
}

function createLoggerSpy(): {
  logger: EngineLogger;
  logs: Array<{ level: string; message: string; context?: Record<string, unknown> }>;
} {
  const logs: Array<{ level: string; message: string; context?: Record<string, unknown> }> = [];
  const push = (level: string) => (message: string, context?: Record<string, unknown>) => {
    logs.push({ level, message, context });
  };
  return {
    logger: {
      debug: push('debug'),
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
    },
    logs,
  };
}

describe('UnityEs3SaveCodec & Schema', () => {
  describe('strategy registration & detectSaveStrategy()', () => {
    it('normalizes unity-es3 and es3 strategies', () => {
      assert.equal(normalizeSaveStrategy('unity-es3'), 'unity-es3');
      assert.equal(normalizeSaveStrategy('es3'), 'unity-es3');
    });

    it('detects ES3 via ES3_WIRE_META, .es3 extension, and buffer markers', () => {
      const withMeta = { [ES3_WIRE_META]: { encrypted: false, compressed: false } };
      assert.equal(detectSaveStrategy('anything.json', undefined, withMeta), 'unity-es3');
      assert.equal(detectSaveStrategy('SaveFile.es3'), 'unity-es3');

      const es3JsonBuf = Buffer.from('{"gold":{"__type":"int","value":500}}', 'utf8');
      assert.equal(detectSaveStrategy('slot0.json', es3JsonBuf), 'unity-es3');

      const unquotedBuf = Buffer.from('{"items":{3200030:{"count":3},-1:{"count":1}}}', 'utf8');
      assert.equal(detectSaveStrategy('slot0', unquotedBuf), 'unity-es3');
    });

    it('does not misclassify 16-byte-aligned plain .json as unity-es3 even with engine=unity and CJK boundary straddling', () => {
      // Exact 48-byte plain JSON buffer (multiple of 16, >= 32)
      const plain48 = Buffer.from('{"hp":100,"mp":50,"name":"PlayerOne_1234567890"}', 'utf8');
      assert.equal(plain48.length, 48);
      assert.equal(
        detectSaveStrategy('save.json', plain48, undefined, { engine: 'unity' }),
        'pure-json'
      );

      // Multi-byte Japanese UTF-8 character straddling the 16_384-byte sniff prefix boundary
      const prefix = '{"note":"' + 'a'.repeat(16_384 - 10);
      const straddle = Buffer.from(prefix + 'あいうえお","hp":100}', 'utf8');
      // Pad to a multiple of 16 bytes
      const rem = straddle.length % 16;
      const padded =
        rem === 0
          ? straddle
          : Buffer.from(prefix + 'あいうえお","hp":100' + ' '.repeat(16 - rem) + '}', 'utf8');
      assert.equal(
        detectSaveStrategy('save.json', padded, undefined, { engine: 'unity' }),
        'pure-json'
      );
    });
  });

  describe('decode() & encode() across all 4 ES3 transport modes', () => {
    it('parses unquoted numeric keys (including negative and whitespace) while preserving string literals', async () => {
      const rawText =
        '{"dict":{3200030:{"hp":100},-1:{"hp":50}, 3100030 : {"note":"{999:123}"}}}';
      const decoded = await YumeEngine.decodeSaveFile('unity-es3', Buffer.from(rawText, 'utf8'));
      assert.equal(decoded.dict['3200030'].hp, 100);
      assert.equal(decoded.dict['-1'].hp, 50);
      assert.equal(decoded.dict['3100030'].note, '{999:123}');
      assert.deepEqual(decoded[ES3_WIRE_META].toJSON(), { encrypted: false, compressed: false });

      const reencoded = await YumeEngine.encodeSaveFile('unity-es3', decoded);
      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', reencoded);
      assert.equal(redecoded.dict['-1'].hp, 50);
      assert.equal(redecoded.dict['3100030'].note, '{999:123}');
    });

    it('decodes 16-byte-aligned plain .es3 with password=undefined and UTF-8 BOM across Modes 1-3', async () => {
      const plain48 = Buffer.from('{"hp":{"__type":"int","value":1234567890123456}}', 'utf8');
      assert.equal(plain48.length, 48);
      const decoded48 = await YumeEngine.decodeSaveFile('unity-es3', plain48, {
        options: { password: undefined },
      });
      assert.equal(decoded48.hp.value, 1234567890123456);

      const bom = Buffer.from([0xef, 0xbb, 0xbf]);
      const payload = Buffer.concat([bom, Buffer.from('{"gold":{"__type":"int","value":77}}', 'utf8')]);

      // Mode 1 BOM
      const m1 = await YumeEngine.decodeSaveFile('unity-es3', payload);
      assert.equal(m1.gold.value, 77);

      // Mode 2 BOM + GZip
      const m2 = await YumeEngine.decodeSaveFile('unity-es3', zlib.gzipSync(payload));
      assert.equal(m2.gold.value, 77);
      assert.equal(m2[ES3_WIRE_META].compressed, true);

      // Mode 3 BOM + AES
      const iv = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
      const m3 = await YumeEngine.decodeSaveFile(
        'unity-es3',
        buildEncryptedEs3(payload, 'secret', iv, false),
        { options: { password: 'secret' } }
      );
      assert.equal(m3.gold.value, 77);
      assert.equal(m3[ES3_WIRE_META].encrypted, true);
    });

    it('rejects non-object JSON roots (null, primitive, array) with PARSE_FAILED', async () => {
      for (const bad of ['null', '123', '[1, 2]']) {
        assert.throws(
          () => UnityEs3SaveCodec.decode(Buffer.from(bad, 'utf8')),
          (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
        );
      }
    });

    it('decodes and re-encodes Mode 2 (GZip), Mode 3 (AES with Hangul password), and Mode 4 (AES+GZip) with fresh IVs', async () => {
      const sample = Buffer.from('{"gold":{"__type":"int","value":999}}', 'utf8');

      // Mode 2
      const gz = zlib.gzipSync(sample);
      const decGz = await YumeEngine.decodeSaveFile('unity-es3', gz);
      assert.equal(decGz.gold.value, 999);
      assert.equal(decGz[ES3_WIRE_META].compressed, true);
      assert.equal(decGz[ES3_WIRE_META].encrypted, false);
      const encGz = await YumeEngine.encodeSaveFile('unity-es3', decGz);
      assert.equal(encGz[0], 0x1f);
      assert.equal(encGz[1], 0x8b);

      // Mode 3 with Hangul password
      const iv3 = Buffer.from('11112222333344445555666677778888', 'hex');
      const enc3 = buildEncryptedEs3(sample, '도로도로롱', iv3, false);
      const dec3 = await YumeEngine.decodeSaveFile('unity-es3', enc3, {
        options: { password: '도로도로롱' },
      });
      assert.equal(dec3.gold.value, 999);
      assert.equal(dec3[ES3_WIRE_META].encrypted, true);
      assert.equal(dec3[ES3_WIRE_META].compressed, false);

      // Consecutive encodes generate distinct fresh 16-byte IVs
      const out1 = await YumeEngine.encodeSaveFile('unity-es3', dec3);
      const out2 = await YumeEngine.encodeSaveFile('unity-es3', dec3);
      assert.equal(out1.subarray(0, 16).equals(out2.subarray(0, 16)), false);
      assert.equal(out1.subarray(0, 16).equals(iv3), false);
      assert.equal((await YumeEngine.decodeSaveFile('unity-es3', out1, { options: { password: '도로도로롱' } })).gold.value, 999);
      assert.equal((await YumeEngine.decodeSaveFile('unity-es3', out2, { options: { password: '도로도로롱' } })).gold.value, 999);

      // Mode 4 (AES + GZip)
      const iv4 = Buffer.from('aaaa2222bbbb4444cccc6666dddd8888', 'hex');
      const enc4 = buildEncryptedEs3(sample, 'pw4', iv4, true);
      const dec4 = await YumeEngine.decodeSaveFile('unity-es3', enc4, { options: { password: 'pw4' } });
      assert.equal(dec4.gold.value, 999);
      assert.equal(dec4[ES3_WIRE_META].encrypted, true);
      assert.equal(dec4[ES3_WIRE_META].compressed, true);
    });

    it('distinguishes ES3_KEY_REQUIRED, empty-string password, wrong password, and deterministic PKCS#7 collision', async () => {
      const sample = Buffer.from('{"hp":{"__type":"int","value":50}}', 'utf8');
      const iv = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
      const encNonEmpty = buildEncryptedEs3(sample, 'mySecret', iv, false);

      assert.throws(
        () => UnityEs3SaveCodec.decode(encNonEmpty, { options: { password: undefined } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'ES3_KEY_REQUIRED'
      );

      assert.throws(
        () => UnityEs3SaveCodec.decode(encNonEmpty, { options: { password: '' } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'ES3_KEY_INVALID'
      );

      const encEmpty = buildEncryptedEs3(sample, '', iv, false);
      const decEmpty = UnityEs3SaveCodec.decode(encEmpty, { options: { password: '' } });
      assert.equal((decEmpty.hp as { value: number }).value, 50);

      // Deterministic wrong-password PKCS#7 padding collision (decipher.final() passes, payload is non-JSON/non-gzip)
      const collisionIv = Buffer.from('0000000000000000000000000000007b', 'hex');
      const collisionCipher = buildEncryptedEs3(Buffer.from('not-json-at-all!'), 'right', collisionIv, false);
      assert.throws(
        () => UnityEs3SaveCodec.decode(collisionCipher, { options: { password: 'wrong' } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'ES3_KEY_INVALID'
      );
    });

    it('exercises >4096-byte 48-byte pre-check for invalid password, >16-byte leading whitespace, and Mode 4 GZip', async () => {
      const iv = Buffer.from('1234567890abcdef1234567890abcdef', 'hex');

      // >16 bytes of leading whitespace before '{' + large JSON (>4096 bytes)
      const largeJson =
        ' '.repeat(24) +
        JSON.stringify({ big: 'x'.repeat(5000), hp: { __type: 'int', value: 42 } });
      const encLarge = buildEncryptedEs3(Buffer.from(largeJson, 'utf8'), 'pass123', iv, false);
      assert.ok(encLarge.length - 16 > 4096);

      assert.throws(
        () => UnityEs3SaveCodec.decode(encLarge, { options: { password: 'wrong' } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'ES3_KEY_INVALID'
      );

      const decLarge = await YumeEngine.decodeSaveFile('unity-es3', encLarge, {
        options: { password: 'pass123' },
      });
      assert.equal(decLarge.hp.value, 42);

      // Valid Mode 4 (AES + GZip) with incompressible random data so ciphertext > 4096 bytes
      const obj: Record<string, string> = {};
      for (let i = 0; i < 160; i += 1) {
        obj[`k_${i}`] = crypto.randomBytes(24).toString('hex');
      }
      const encMode4 = buildEncryptedEs3(Buffer.from(JSON.stringify(obj), 'utf8'), 'mode4pw', iv, true);
      assert.ok(encMode4.length - 16 > 4096);
      const decMode4 = await YumeEngine.decodeSaveFile('unity-es3', encMode4, {
        options: { password: 'mode4pw' },
      });
      assert.equal(decMode4.k_0, obj.k_0);
    });

    it('enforces resolveMaxDecompressedBytes & allowLargeSaves across Mode 2 and Mode 4 without leaking secrets', async () => {
      const { logger, logs } = createLoggerSpy();
      const bigObj = { data: 'A'.repeat(4096) };
      const bigBuf = Buffer.from(JSON.stringify(bigObj), 'utf8');
      const gz = zlib.gzipSync(bigBuf);
      const iv = Buffer.from('fedcba9876543210fedcba9876543210', 'hex');
      const secretPw = 'superSecretPassword123!';
      const encGz = buildEncryptedEs3(bigBuf, secretPw, iv, true);

      // Mode 2 limit
      assert.throws(
        () => UnityEs3SaveCodec.decode(gz, { options: { maxBufferSizeBytes: 1024, logger } }),
        (err: unknown) =>
          err instanceof SaveCodecError &&
          err.code === 'DECOMPRESSION_FAILED' &&
          /^SAVE_TOO_LARGE:/.test(err.message)
      );

      // Mode 4 limit
      let caughtMode4: unknown;
      try {
        UnityEs3SaveCodec.decode(encGz, {
          options: { password: secretPw, maxBufferSizeBytes: 1024, logger },
        });
      } catch (err) {
        caughtMode4 = err;
      }
      assert.ok(caughtMode4 instanceof SaveCodecError);
      assert.equal(caughtMode4.code, 'DECOMPRESSION_FAILED');
      assert.match(caughtMode4.message, /^SAVE_TOO_LARGE:/);
      assert.equal(caughtMode4.message.includes(secretPw), false);

      // allowLargeSaves recovery
      const rec2 = UnityEs3SaveCodec.decode(gz, {
        options: { maxBufferSizeBytes: 1024, allowLargeSaves: true, logger },
      });
      assert.equal(rec2.data, bigObj.data);
      const rec4 = UnityEs3SaveCodec.decode(encGz, {
        options: { password: secretPw, maxBufferSizeBytes: 1024, allowLargeSaves: true, logger },
      });
      assert.equal(rec4.data, bigObj.data);

      // Verify password never appears in any logged message or context
      const serializedLogs = JSON.stringify(logs);
      assert.equal(serializedLogs.includes(secretPw), false);
    });

    it('enforces encode() boundary checks and redacts usedPassword on ES3_WIRE_META', async () => {
      assert.throws(
        () =>
          UnityEs3SaveCodec.encode({
            hp: 10,
            [ES3_WIRE_META]: { encrypted: true, compressed: false },
          }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'ES3_KEY_REQUIRED'
      );

      const emptyPwPayload = {
        hp: 77,
        _userMappings: [{ offset: 1, name: 'HP' }],
        $type: 'UnityEs3Save',
        [ES3_WIRE_META]: { encrypted: true, compressed: false, usedPassword: '' },
      };
      const encEmpty = await YumeEngine.encodeSaveFile('unity-es3', emptyPwPayload);
      const decEmpty = await YumeEngine.decodeSaveFile('unity-es3', encEmpty, {
        options: { password: '' },
      });
      assert.equal(decEmpty.hp, 77);
      assert.equal('_userMappings' in decEmpty, false);
      assert.equal('$type' in decEmpty, false);
      assert.throws(
        () => UnityEs3SaveCodec.decode(encEmpty, { options: { password: 'wrong' } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'ES3_KEY_INVALID'
      );

      // Redaction checks
      const iv = Buffer.from('01010101010101010101010101010101', 'hex');
      const secretPw = 'TopSecretPass!';
      const enc = buildEncryptedEs3(Buffer.from('{"hp":1}', 'utf8'), secretPw, iv, false);
      const decoded = await YumeEngine.decodeSaveFile('unity-es3', enc, {
        options: { password: secretPw },
      });
      const meta = decoded[ES3_WIRE_META];
      assert.equal(Object.keys(meta).includes('usedPassword'), false);
      assert.equal('usedPassword' in { ...meta }, false);
      const jsonStr = JSON.stringify(meta);
      const inspected = inspect(decoded);
      assert.equal(jsonStr.includes(secretPw), false);
      assert.equal(inspected.includes(secretPw), false);
      assert.equal(jsonStr.includes('[REDACTED]'), true);
      assert.equal(inspected.includes('[REDACTED]'), true);
    });
  });

  describe('extractSaveSchema() & applySaveUpdates()', () => {
    it('unwraps __type/value, routes tabs safely, preserves metadata, and round-trips dotted/array/variables keys', async () => {
      const fixture = {
        _userMappings: [{ offset: 1, name: 'Gold' }],
        $type: 'UnityEs3Save',
        gold: { __type: 'System.Int32', value: 100 },
        flag: { __type: 'System.Boolean', value: true },
        'Player Data': { __type: 'PlayerData', value: { level: 5 } },
        'save.slot': {
          __type: 'SlotData',
          value: { hp: 100, items: [10, 20] },
        },
        'dir/slot': { __type: 'SlotData', value: { mp: 30 } },
        ゲーム設定: { __type: 'Config', value: { volume: 80 } },
        variables: { __type: 'Vars', value: { quest: 2 } },
        partyItems: {
          __type: 'UnityEngine.GameObject[],UnityEngine.CoreModule',
          value: [
            { _ES3Ref: '12345', hp: 50 },
            { _ES3Ref: '67890', hp: 75 },
          ],
        },
      };

      const rawBuf = Buffer.from(JSON.stringify(fixture), 'utf8');
      const schema = extractSaveSchema('unity-es3', fixture);

      // Reserved keys excluded
      assert.equal(
        schema.fields.some((f) => f.key.includes('_userMappings') || f.key.includes('$type')),
        false
      );
      // __type never emitted as editable field
      assert.equal(
        schema.fields.some((f) => f.key.endsWith('__type') || f.key === '__type'),
        false
      );
      // All tabIds strictly match /^[a-zA-Z0-9_-]+$/
      for (const tab of schema.tabs) {
        assert.match(tab.id, /^[a-zA-Z0-9_-]+$/);
      }

      const byId = new Map(schema.fields.map((f) => [f.id, f]));
      assert.equal(byId.get('variables:gold')?.value, 100);
      assert.equal(byId.get('switches:flag')?.value, true);
      assert.equal(byId.get('variables:Player Data.level')?.value, 5);
      assert.equal(byId.get('variables:save.slot.hp')?.value, 100);
      assert.equal(byId.get('variables:save.slot.items[0]')?.value, 10);
      assert.equal(byId.get('variables:dir/slot.mp')?.value, 30);
      assert.equal(byId.get('variables:ゲーム設定.volume')?.value, 80);
      assert.equal(byId.get('variables:variables.quest')?.value, 2);
      assert.equal(byId.get('partyItems:[0].hp')?.value, 50);

      const updatedBuf = await applySaveUpdates('unity-es3', rawBuf, {
        'variables:gold': 250,
        'switches:flag': false,
        'variables:save.slot.hp': 999,
        'variables:save.slot.items[0]': 99,
        'variables:variables.quest': 9,
        'partyItems:[0].hp': 120,
      });

      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', updatedBuf);
      assert.equal(redecoded.gold.__type, 'System.Int32');
      assert.equal(redecoded.gold.value, 250);
      assert.equal(redecoded.flag.value, false);
      assert.equal(redecoded['save.slot'].__type, 'SlotData');
      assert.equal(redecoded['save.slot'].value.hp, 999);
      assert.equal(redecoded['save.slot'].value.items[0], 99);
      assert.equal('save' in redecoded, false);
      assert.equal(redecoded.variables.value.quest, 9);
      assert.equal(redecoded.partyItems.__type, 'UnityEngine.GameObject[],UnityEngine.CoreModule');
      assert.equal(redecoded.partyItems.value[0]._ES3Ref, '12345');
      assert.equal(redecoded.partyItems.value[0].hp, 120);
    });

    it('supports root-level ES3 array wrapper [0] bracket notation and in-place mutation', async () => {
      const fixture = {
        partyItems: { __type: 'System.Int32[]', value: [10, 20] },
      };
      const schema = extractSaveSchema('unity-es3', fixture);
      const ids = schema.fields.map((f) => f.id);
      assert.deepEqual(ids, ['partyItems:[0]', 'partyItems:[1]']);

      const updated = await applySaveUpdates(
        'unity-es3',
        Buffer.from(JSON.stringify(fixture), 'utf8'),
        { 'partyItems:[0]': 42 }
      );
      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', updated);
      assert.deepEqual(redecoded.partyItems.value, [42, 20]);
    });

    it('rejects cyclic objects, depth > 64, visits > 100_000, and shouldCancel with PARSE_FAILED', () => {
      // Cyclic
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      assert.throws(
        () => YumeEngine.extractSaveSchema('unity-es3', cyclic),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Depth > 64
      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 70; i += 1) {
        deep = { nested: deep };
      }
      assert.throws(
        () => YumeEngine.extractSaveSchema('unity-es3', deep),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Visits > 100_000 (wide shallow)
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

      // shouldCancel
      assert.throws(
        () => YumeEngine.extractSaveSchema('unity-es3', { a: 1 }, { shouldCancel: () => true }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects nested prototype-pollution keys in applySaveUpdates with logger warnings', async () => {
      const { logger, logs } = createLoggerSpy();
      const fixture = { PlayerData: { hp: 100 } };
      const rawBuf = Buffer.from(JSON.stringify(fixture), 'utf8');

      const outBuf = await YumeEngine.applySaveUpdates(
        'unity-es3',
        rawBuf,
        {
          'variables:PlayerData.__proto__.polluted': 1,
          'variables:PlayerData[constructor]': 1,
          'variables:PlayerData/prototype/x': 1,
        },
        { logger }
      );

      assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', outBuf);
      assert.deepEqual(JSON.parse(JSON.stringify(redecoded)), fixture);
      const warnLogs = logs.filter((l) => l.level === 'warn');
      assert.equal(warnLogs.length, 3);
    });
  });

  describe('Dual-format CJS smoke verification', () => {
    it('shares ES3_WIRE_META symbol and SaveCodecError prototype across ESM and CJS', () => {
      const cjs = require('../dist/index.cjs');
      assert.equal(cjs.ES3_WIRE_META, ES3_WIRE_META);

      let thrown: unknown;
      try {
        cjs.UnityEs3SaveCodec.decode(Buffer.from('null', 'utf8'));
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof cjs.SaveCodecError);
      assert.equal((thrown as { code: string }).code, 'PARSE_FAILED');
    });
  });
});
