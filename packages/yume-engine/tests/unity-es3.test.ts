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
  normalizeEs3Json,
  isCandidateSaveFile,
  isUnitySniffableSaveName,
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

  describe('non-string ES3 dictionary keys, edge cases & serialization parity', () => {
    it('round-trips ES3 Dictionary<Vector2Int, T> object keys unquoted through schema & updates', async () => {
      const rawText = '{"grid":{{"x":0,"y":0}:{"hp":100,"visited":false},{"x":1,"y":-2}:{"hp":50,"visited":true}}}';
      const rawBuf = Buffer.from(rawText, 'utf8');

      assert.equal(detectSaveStrategy('GameRunData.dat', rawBuf, undefined, { engine: 'unity' }), 'unity-es3');

      const decoded = await YumeEngine.decodeSaveFile('unity-es3', rawBuf);
      assert.equal(decoded.grid['{"x":0,"y":0}'].hp, 100);
      assert.equal(decoded.grid['{"x":1,"y":-2}'].visited, true);

      const schema = extractSaveSchema('unity-es3', decoded);
      const byId = new Map(schema.fields.map((f) => [f.id, f]));
      assert.equal(byId.get('grid:{"x":0,"y":0}.hp')?.value, 100);
      assert.equal(byId.get('grid:{"x":1,"y":-2}.visited')?.value, true);

      const updatedBuf = await applySaveUpdates('unity-es3', rawBuf, {
        'grid:{"x":0,"y":0}.hp': 777,
        'grid:{"x":1,"y":-2}.visited': false,
      });

      const wireText = updatedBuf.toString('utf8');
      assert.equal(wireText.includes('{"x":0,"y":0}:'), true);
      assert.equal(wireText.includes('{"x":1,"y":-2}:'), true);
      assert.equal(wireText.includes('"{\\"x\\":0,\\"y\\":0}":'), false);

      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', updatedBuf);
      assert.equal(redecoded.grid['{"x":0,"y":0}'].hp, 777);
      assert.equal(redecoded.grid['{"x":1,"y":-2}'].visited, false);
    });

    it('round-trips ES3 array, boolean, and null keys unquoted through schema & updates', async () => {
      const rawText = '{"dict":{[1,2]:{"hp":10},true:{"mp":20},false:{"mp":30},null:{"sp":40}}}';
      const rawBuf = Buffer.from(rawText, 'utf8');

      const decoded = await YumeEngine.decodeSaveFile('unity-es3', rawBuf);
      assert.equal(decoded.dict['[1,2]'].hp, 10);
      assert.equal(decoded.dict['true'].mp, 20);
      assert.equal(decoded.dict['false'].mp, 30);
      assert.equal(decoded.dict['null'].sp, 40);

      const schema = extractSaveSchema('unity-es3', decoded);
      const byId = new Map(schema.fields.map((f) => [f.id, f]));
      assert.equal(byId.get('dict:[1,2].hp')?.value, 10);
      assert.equal(byId.get('dict:true.mp')?.value, 20);
      assert.equal(byId.get('dict:false.mp')?.value, 30);
      assert.equal(byId.get('dict:null.sp')?.value, 40);

      const updatedBuf = await applySaveUpdates('unity-es3', rawBuf, {
        'dict:[1,2].hp': 11,
        'dict:true.mp': 22,
        'dict:false.mp': 33,
        'dict:null.sp': 44,
      });

      const wireText = updatedBuf.toString('utf8');
      assert.equal(wireText.includes('[1,2]:'), true);
      assert.equal(wireText.includes('true:'), true);
      assert.equal(wireText.includes('false:'), true);
      assert.equal(wireText.includes('null:'), true);
      assert.equal(wireText.includes('"[1,2]":'), false);
      assert.equal(wireText.includes('"true":'), false);
      assert.equal(wireText.includes('"false":'), false);
      assert.equal(wireText.includes('"null":'), false);

      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', updatedBuf);
      assert.equal(redecoded.dict['[1,2]'].hp, 11);
      assert.equal(redecoded.dict['true'].mp, 22);
      assert.equal(redecoded.dict['false'].mp, 33);
      assert.equal(redecoded.dict['null'].sp, 44);
    });

    it('preserves colliding quoted and unquoted keys on the same object without overwriting across decode and round-trip', async () => {
      const payloads = [
        '{"dict":{"{\\"x\\":0,\\"y\\":0}":{"label":"quoted","hp":10},{"x":0,"y":0}:{"label":"unquoted","hp":20}}}',
        '{"dict":{{"x":0,"y":0}:{"label":"unquoted","hp":20},"{\\"x\\":0,\\"y\\":0}":{"label":"quoted","hp":10}}}',
      ];

      for (const rawText of payloads) {
        const decoded = await YumeEngine.decodeSaveFile('unity-es3', Buffer.from(rawText, 'utf8'));
        assert.deepEqual(decoded.dict['{"x":0,"y":0}'], { label: 'quoted', hp: 10 });
        const entries = Object.entries(decoded.dict as Record<string, { label: string; hp: number }>);
        assert.equal(entries.length, 2);
        const unquotedEntry = entries.find(([k]) => k !== '{"x":0,"y":0}');
        assert.ok(unquotedEntry);
        assert.deepEqual(unquotedEntry[1], { label: 'unquoted', hp: 20 });

        const reencoded = await YumeEngine.encodeSaveFile('unity-es3', decoded);
        const wire = reencoded.toString('utf8');
        assert.equal(wire.includes('"{\\"x\\":0,\\"y\\":0}":'), true);
        assert.equal(wire.includes(',{"x":0,"y":0}:') || wire.includes('{{"x":0,"y":0}:'), true);

        const redecoded = await YumeEngine.decodeSaveFile('unity-es3', reencoded);
        assert.deepEqual(redecoded.dict['{"x":0,"y":0}'], { label: 'quoted', hp: 10 });
        const redecodedUnquoted = Object.entries(
          redecoded.dict as Record<string, { label: string; hp: number }>
        ).find(([k]) => k !== '{"x":0,"y":0}');
        assert.ok(redecodedUnquoted);
        assert.deepEqual(redecodedUnquoted[1], { label: 'unquoted', hp: 20 });
      }
    });

    it('normalizes nested unquoted keys inside rawKey for DTO projection and re-encodes outer key unquoted', async () => {
      const rawKey = '{"pos":{1:2}}';
      assert.equal(normalizeEs3Json(rawKey), '{"pos":{"1":2}}');

      const rawText = `{"grid":{${rawKey}:{"hp":100}}}`;
      const rawBuf = Buffer.from(rawText, 'utf8');
      const decoded = await YumeEngine.decodeSaveFile('unity-es3', rawBuf);
      assert.equal(decoded.grid['{"pos":{"1":2}}'].hp, 100);

      const schema = extractSaveSchema('unity-es3', decoded);
      assert.equal(schema.fields.find((f) => f.id === 'grid:{"pos":{"1":2}}.hp')?.value, 100);

      const updatedBuf = await applySaveUpdates('unity-es3', rawBuf, {
        'grid:{"pos":{"1":2}}.hp': 250,
      });
      const wire = updatedBuf.toString('utf8');
      assert.equal(wire.includes('{"pos":{1:2}}:{"hp":250}'), true);

      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', updatedBuf);
      assert.equal(redecoded.grid['{"pos":{"1":2}}'].hp, 250);
    });

    it('round-trips Mode 4 (AES+GZip) with non-string keys, preserving unquoted wire keys and redacting ES3_WIRE_META', async () => {
      const rawText = '{"grid":{{"x":0,"y":0}:{"hp":50},[1,2]:{"mp":10},true:{"active":true}}}';
      const iv = Buffer.from('0f1e2d3c4b5a69788796a5b4c3d2e1f0', 'hex');
      const password = 'Mode4NonStringKeyPw!';
      const enc4 = buildEncryptedEs3(Buffer.from(rawText, 'utf8'), password, iv, true);

      const decoded = await YumeEngine.decodeSaveFile('unity-es3', enc4, {
        options: { password },
      });
      const meta = decoded[ES3_WIRE_META];
      assert.deepEqual(meta.toJSON(), {
        encrypted: true,
        compressed: true,
        usedPassword: '[REDACTED]',
      });
      assert.deepEqual(Object.keys(meta), ['encrypted', 'compressed', 'toJSON']);
      assert.equal(JSON.stringify(meta).includes('rawKeys'), false);
      assert.equal(JSON.stringify(meta).includes(password), false);
      assert.equal(inspect(decoded).includes(password), false);

      const schema = extractSaveSchema('unity-es3', decoded);
      assert.equal(schema.fields.find((f) => f.id === 'grid:{"x":0,"y":0}.hp')?.value, 50);

      const updatedEnc = await applySaveUpdates(
        'unity-es3',
        enc4,
        {
          'grid:{"x":0,"y":0}.hp': 999,
          'grid:[1,2].mp': 88,
          'grid:true.active': false,
        },
        { password }
      );

      // Verify decrypted Mode 4 wire payload retains unquoted keys
      const outIv = updatedEnc.subarray(0, 16);
      const outKey = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), outIv, 100, 16, 'sha1');
      const decipher = crypto.createDecipheriv('aes-128-cbc', outKey, outIv);
      const decryptedGz = Buffer.concat([decipher.update(updatedEnc.subarray(16)), decipher.final()]);
      const decryptedWire = zlib.gunzipSync(decryptedGz).toString('utf8');
      assert.equal(decryptedWire.includes('{"x":0,"y":0}:{"hp":999}'), true);
      assert.equal(decryptedWire.includes('[1,2]:{"mp":88}'), true);
      assert.equal(decryptedWire.includes('true:{"active":false}'), true);

      const redecoded = await YumeEngine.decodeSaveFile('unity-es3', updatedEnc, {
        options: { password },
      });
      assert.equal(redecoded.grid['{"x":0,"y":0}'].hp, 999);
      assert.equal(redecoded.grid['[1,2]'].mp, 88);
      assert.equal(redecoded.grid['true'].active, false);
    });

    it('supports shallow-cloned root raw-key lookup and strips __proto__, _userMappings, and $type in serializeEs3Json', async () => {
      const rawText = '{{"x":0,"y":0}:{"hp":100},"gold":50}';
      const decoded = await YumeEngine.decodeSaveFile('unity-es3', Buffer.from(rawText, 'utf8'));

      const cloned: Record<string, unknown> = {
        ...decoded,
        _userMappings: [{ offset: 1 }],
        $type: 'UnityEs3Save',
        [ES3_WIRE_META]: decoded[ES3_WIRE_META],
      };
      Object.defineProperty(cloned, '__proto__', {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
        writable: true,
      });

      const encoded = UnityEs3SaveCodec.encode(cloned);
      const wire = encoded.toString('utf8');
      assert.equal(wire.includes('{"x":0,"y":0}:{"hp":100}'), true);
      assert.equal(wire.includes('__proto__'), false);
      assert.equal(wire.includes('_userMappings'), false);
      assert.equal(wire.includes('$type'), false);
      assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
    });

    it('fails fast with SaveCodecError(PARSE_FAILED) on cycles and depth > 64 in serializeEs3Json', async () => {
      const decoded = await YumeEngine.decodeSaveFile(
        'unity-es3',
        Buffer.from('{{"x":0,"y":0}:{"hp":100}}', 'utf8')
      );

      // Cycle
      const cyclic: Record<string, unknown> = { ...decoded, [ES3_WIRE_META]: decoded[ES3_WIRE_META] };
      cyclic.self = cyclic;
      assert.throws(
        () => UnityEs3SaveCodec.encode(cyclic),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Depth 64 succeeds
      let ok64: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 63; i += 1) {
        ok64 = { nested: ok64 };
      }
      const atBoundary: Record<string, unknown> = {
        ...decoded,
        deep: ok64,
        [ES3_WIRE_META]: decoded[ES3_WIRE_META],
      };
      assert.doesNotThrow(() => UnityEs3SaveCodec.encode(atBoundary));

      // Depth > 64 throws PARSE_FAILED
      const overBoundary: Record<string, unknown> = {
        ...decoded,
        deep: { nested: ok64 },
        [ES3_WIRE_META]: decoded[ES3_WIRE_META],
      };
      assert.throws(
        () => UnityEs3SaveCodec.encode(overBoundary),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('matches JSON.stringify semantics for undefined, function, symbol, non-finite numbers, and -0 in serializeEs3Json', async () => {
      const decoded = await YumeEngine.decodeSaveFile(
        'unity-es3',
        Buffer.from('{{"x":0,"y":0}:{"hp":100}}', 'utf8')
      );
      decoded.undefProp = undefined;
      decoded.fnProp = () => 42;
      decoded.symProp = Symbol('ignored');
      decoded.nanProp = Number.NaN;
      decoded.infProp = Number.POSITIVE_INFINITY;
      decoded.negInfProp = Number.NEGATIVE_INFINITY;
      decoded.negZeroProp = -0;
      decoded.arr = [1, undefined, () => 2, Symbol('el'), Number.NaN, Number.POSITIVE_INFINITY, -0, 'ok'];

      const encoded = UnityEs3SaveCodec.encode(decoded);
      const wire = encoded.toString('utf8');
      assert.equal(wire.includes('{"x":0,"y":0}:{"hp":100}'), true);
      assert.equal(wire.includes('undefProp'), false);
      assert.equal(wire.includes('fnProp'), false);
      assert.equal(wire.includes('symProp'), false);

      const parsed = JSON.parse(normalizeEs3Json(wire));
      assert.equal(Object.hasOwn(parsed, 'undefProp'), false);
      assert.equal(Object.hasOwn(parsed, 'fnProp'), false);
      assert.equal(Object.hasOwn(parsed, 'symProp'), false);
      assert.equal(parsed.nanProp, null);
      assert.equal(parsed.infProp, null);
      assert.equal(parsed.negInfProp, null);
      assert.equal(Object.is(parsed.negZeroProp, 0), true);
      assert.deepEqual(parsed.arr, [1, null, null, null, null, null, 0, 'ok']);
      assert.equal(Object.is(parsed.arr[6], 0), true);
    });

    it('preserves unquoted numeric dictionary keys (int, negative, decimal, scientific) across decode, edit, and encode', async () => {
      const payload = '{"dict":{1:{"hp":10},-2:{"hp":20},3.5:{"hp":30},1e2:{"hp":40}},"label":"ok"}';
      const rawBuf = Buffer.from(payload, 'utf8');
      const decoded = await YumeEngine.decodeSaveFile('unity-es3', rawBuf);
      assert.equal(decoded.dict['1'].hp, 10);
      assert.equal(decoded.dict['-2'].hp, 20);
      assert.equal(decoded.dict['3.5'].hp, 30);
      assert.equal(decoded.dict['1e2'].hp, 40);

      const updatedBuf = await applySaveUpdates('unity-es3', rawBuf, {
        'dict:1.hp': 99,
        'dict:-2.hp': 22,
      });
      const wire = updatedBuf.toString('utf8');
      assert.equal(wire.includes('1:{"hp":99}'), true);
      assert.equal(wire.includes('-2:{"hp":22}'), true);
      assert.equal(wire.includes('3.5:{"hp":30}'), true);
      assert.equal(wire.includes('1e2:{"hp":40}'), true);
      assert.equal(wire.includes('"1":'), false);
      assert.equal(wire.includes('"-2":'), false);
    });

    it('handles deeply nested ES3 payloads in restoreRawKeysInTree without overflowing the call stack', async () => {
      const depth = 1500;
      const deepPayload = '['.repeat(depth) + '{true:{"hp":1}}' + ']'.repeat(depth);
      const wrapped = `{"deep":${deepPayload}}`;
      const decoded = await YumeEngine.decodeSaveFile('unity-es3', Buffer.from(wrapped, 'utf8'));
      let cursor: unknown = decoded.deep;
      for (let i = 0; i < depth; i += 1) {
        assert.ok(Array.isArray(cursor));
        cursor = cursor[0];
      }
      assert.deepEqual(cursor, { true: { hp: 1 } });
    });

    it('does not alter or misclassify standard plain JSON with nested objects, arrays, booleans, null, or key-like strings', () => {
      const plainJson =
        '{"note":"{{\\"x\\":0}:1}","arr":[{"x":0},true,false,null,123],"nested":{"ok":true,"empty":null}}';
      assert.equal(normalizeEs3Json(plainJson), plainJson);

      const rem = Buffer.byteLength(plainJson, 'utf8') % 16;
      const alignedPlainJson =
        rem === 0 ? plainJson : plainJson.slice(0, -1) + ' '.repeat(16 - rem) + '}';
      const alignedBuf = Buffer.from(alignedPlainJson, 'utf8');
      assert.equal(alignedBuf.length % 16, 0);
      assert.equal(normalizeEs3Json(alignedPlainJson), alignedPlainJson);
      assert.equal(detectSaveStrategy('save.json', alignedBuf, undefined, { engine: 'unity' }), 'pure-json');
      assert.equal(UnityEs3SaveCodec.sniff(alignedBuf, { engine: 'unity' }), false);
    });

    it('rejects 16-byte-aligned plain text and Base64 payloads instead of misclassifying them as encrypted ES3', () => {
      const base64Ciphertext = Buffer.from(crypto.randomBytes(384).toString('base64'), 'utf8');
      assert.equal(base64Ciphertext.length, 512);
      assert.equal(base64Ciphertext.length % 16, 0);
      assert.equal(UnityEs3SaveCodec.sniff(base64Ciphertext, { engine: 'unity' }), false);
      assert.equal(
        detectSaveStrategy('Option_Data.json', base64Ciphertext, undefined, { engine: 'unity' }),
        'unity-aes-json'
      );
      assert.equal(
        detectSaveStrategy('Save01.dat', base64Ciphertext, undefined, { engine: 'unity' }),
        'unity-aes-json'
      );
      assert.equal(
        isCandidateSaveFile('Save01.dat', base64Ciphertext, {
          engine: 'unity',
          byteLength: base64Ciphertext.length,
        }),
        true
      );

      const plainTextAligned = Buffer.from('This is a 48-byte plain text file, not AES-CBC!!', 'utf8');
      assert.equal(plainTextAligned.length, 48);
      assert.equal(UnityEs3SaveCodec.sniff(plainTextAligned, { engine: 'unity' }), false);
      assert.equal(
        isCandidateSaveFile('Save01.dat', plainTextAligned, {
          engine: 'unity',
          byteLength: plainTextAligned.length,
        }),
        false
      );

      const whitespaceAligned = Buffer.from(' '.repeat(32), 'utf8');
      assert.equal(UnityEs3SaveCodec.sniff(whitespaceAligned, { engine: 'unity' }), false);

      // Valid UTF-8 containing a literal U+FFFD (EF BF BD) is still plain text, not binary ciphertext
      const literalReplacementCharAligned = Buffer.from('Plain text with \uFFFD replacement!', 'utf8');
      assert.equal(literalReplacementCharAligned.length, 32);
      assert.equal(UnityEs3SaveCodec.sniff(literalReplacementCharAligned, { engine: 'unity' }), false);

      // Invalid UTF-8 bytes remain eligible for the binary AES-CBC heuristic
      const invalidUtf8Aligned = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.alloc(30, 0x41)]);
      assert.equal(invalidUtf8Aligned.length, 32);
      assert.equal(UnityEs3SaveCodec.sniff(invalidUtf8Aligned, { engine: 'unity' }), true);
    });

    it('completes normalizeEs3Json and sniff in bounded O(N) linear time on unclosed and non-key bracket floods', () => {
      const unclosed = '{'.repeat(16_384);
      const nonKeyBraces = '{ ' + '{1} '.repeat(2_048) + '}';
      const t0 = performance.now();
      assert.equal(normalizeEs3Json(unclosed), unclosed);
      assert.equal(UnityEs3SaveCodec.sniff(Buffer.alloc(16_384, 0x7b), { engine: 'unity' }), false);
      assert.equal(normalizeEs3Json(nonKeyBraces), nonKeyBraces);
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 500, `Expected O(N) normalization < 500ms, took ${elapsedMs}ms`);
    });
  });

  describe('scoped Unity .dat detection, engine normalization & binary magic exclusion', () => {
    it('normalizes options.engine case-insensitively and trims whitespace across sniff, detectSaveStrategy, and isCandidateSaveFile', () => {
      const iv = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
      const encryptedBuf = buildEncryptedEs3(Buffer.from('{"hp":100}', 'utf8'), 'pw', iv, false);
      const gzipBuf = zlib.gzipSync(Buffer.from('{"hp":100}', 'utf8'));

      assert.equal(UnityEs3SaveCodec.sniff(encryptedBuf, { engine: '  Unity  ' }), true);
      assert.equal(UnityEs3SaveCodec.sniff(gzipBuf, { engine: '  Unity  ' }), true);
      assert.equal(UnityEs3SaveCodec.sniff(gzipBuf, { engine: 'rpg-maker' }), false);
      assert.equal(
        detectSaveStrategy('ConfigData.dat', encryptedBuf, undefined, { engine: '  Unity  ' }),
        'unity-es3'
      );
      assert.equal(
        isCandidateSaveFile('ConfigData.dat', encryptedBuf, { engine: '  Unity  ', byteLength: 384 }),
        true
      );
      assert.equal(
        isCandidateSaveFile('ConfigData.dat', encryptedBuf, { engine: 'Unity', byteLength: 384 }),
        true
      );
    });

    it('accepts Unity .dat candidates while rejecting non-Unity .dat and all 8 non-ES3 binary magic families', () => {
      const iv = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
      const encryptedBuf = buildEncryptedEs3(Buffer.from('{"hp":100}', 'utf8'), 'pw', iv, false);

      assert.equal(
        isCandidateSaveFile('ConfigData.dat', encryptedBuf, { engine: 'unity', byteLength: 384 }),
        true
      );
      assert.equal(
        isCandidateSaveFile('ConfigData.dat', encryptedBuf, { engine: 'rpg-maker', byteLength: 384 }),
        false
      );

      const makeAligned32 = (header: Buffer | number[]): Buffer => {
        const buf = Buffer.alloc(32, 0x00);
        Buffer.from(header).copy(buf, 0);
        return buf;
      };

      const nonEs3Samples: Array<{ label: string; buf: Buffer }> = [
        { label: '.NET BinaryFormatter', buf: makeAligned32([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]) },
        { label: 'SQLite format 3', buf: makeAligned32(Buffer.from('SQLite format 3\x00', 'ascii')) },
        { label: 'UnityFS', buf: makeAligned32(Buffer.from('UnityFS\x00', 'ascii')) },
        { label: 'UnityWeb', buf: makeAligned32(Buffer.from('UnityWeb\x00', 'ascii')) },
        { label: 'UnityRaw', buf: makeAligned32(Buffer.from('UnityRaw\x00', 'ascii')) },
        { label: 'ZIP (PK\\x03\\x04)', buf: makeAligned32([0x50, 0x4b, 0x03, 0x04]) },
        { label: 'RGSSAD\\0', buf: makeAligned32(Buffer.from('RGSSAD\x00', 'ascii')) },
        { label: 'Ruby Marshal (04 08 + type tag)', buf: makeAligned32([0x04, 0x08, 0x7b]) },
        {
          label: 'Flash LSO (00 bf + TCSO)',
          buf: makeAligned32([0x00, 0xbf, 0x00, 0x00, 0x00, 0x16, 0x54, 0x43, 0x53, 0x4f]),
        },
        { label: 'Unreal GVAS', buf: makeAligned32(Buffer.from('GVAS', 'ascii')) },
      ];

      for (const { label, buf } of nonEs3Samples) {
        assert.equal(
          isCandidateSaveFile('Probe.dat', buf, { engine: 'unity', byteLength: 32 }),
          false,
          `${label}: isCandidateSaveFile should be false`
        );
        assert.equal(
          UnityEs3SaveCodec.sniff(buf, { engine: 'unity' }),
          false,
          `${label}: UnityEs3SaveCodec.sniff should be false`
        );
        if (
          label === 'Ruby Marshal (04 08 + type tag)' ||
          label === 'Flash LSO (00 bf + TCSO)' ||
          label === 'Unreal GVAS'
        ) {
          assert.notEqual(
            detectSaveStrategy('Probe.dat', buf, undefined, { engine: 'unity' }),
            'unity-es3',
            `${label}: detectSaveStrategy should not return unity-es3`
          );
        } else if (label === '.NET BinaryFormatter') {
          assert.equal(
            detectSaveStrategy('Probe.dat', buf, undefined, { engine: 'unity' }),
            'unity-binary-formatter',
            `${label}: detectSaveStrategy should return unity-binary-formatter`
          );
        } else {
          assert.equal(
            detectSaveStrategy('Probe.dat', buf, undefined, { engine: 'unity' }),
            null,
            `${label}: detectSaveStrategy should return null`
          );
        }
      }

      // Exact 8-byte truncated .NET BinaryFormatter header must NOT trigger Tier-2 BinaryFormatter magic
      const truncatedBf = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff]);
      assert.equal(detectSaveStrategy('Probe.dat', truncatedBf, undefined, { engine: 'unity' }), null);

      // Non-engine sentinels resolve to null in normalizeSaveEngineFamily (GZip ES3 still sniffs, raw AES does not)
      const gzipBuf = zlib.gzipSync(Buffer.from('{"hp":{"__type":"int","value":100}}', 'utf8'));
      const nonEngineSentinels = ['user-override', '  USER-OVERRIDE  ', 'unknown', '  Unknown  ', '', '   '];
      for (const sentinel of nonEngineSentinels) {
        assert.equal(
          UnityEs3SaveCodec.sniff(gzipBuf, { engine: sentinel }),
          true,
          `sentinel ${JSON.stringify(sentinel)}: GZip ES3 sniff`
        );
        assert.equal(
          detectSaveStrategy('Save01.dat', gzipBuf, undefined, { engine: sentinel }),
          'unity-es3',
          `sentinel ${JSON.stringify(sentinel)}: GZip ES3 detectSaveStrategy`
        );
        assert.equal(
          UnityEs3SaveCodec.sniff(encryptedBuf, { engine: sentinel }),
          false,
          `sentinel ${JSON.stringify(sentinel)}: encrypted ES3 sniff`
        );
        assert.equal(
          detectSaveStrategy('Save01.dat', encryptedBuf, undefined, { engine: sentinel }),
          null,
          `sentinel ${JSON.stringify(sentinel)}: encrypted ES3 detectSaveStrategy`
        );
      }

      // Symmetric non-Buffer ingress rejection on UnityEs3SaveCodec.sniff & decode
      assert.equal(UnityEs3SaveCodec.sniff('not-a-buffer' as unknown as Buffer, { engine: 'unity' }), false);
      assert.throws(
        () => UnityEs3SaveCodec.decode('not-a-buffer' as unknown as Buffer),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Encrypted ES3 saves whose random 16-byte IV starts with `00 bf` (without TCSO) or `04 08` + non-tag byte are NOT excluded
      const ivCollidingLsoPrefix = Buffer.from('00bf0102030405060708090a0b0c0d0e', 'hex');
      const encLsoLikeIv = buildEncryptedEs3(Buffer.from('{"hp":100}', 'utf8'), 'pw', ivCollidingLsoPrefix, false);
      assert.equal(isCandidateSaveFile('Save01.dat', encLsoLikeIv, { engine: 'unity', byteLength: encLsoLikeIv.length }), true);
      assert.equal(UnityEs3SaveCodec.sniff(encLsoLikeIv, { engine: 'unity' }), true);

      const ivCollidingMarshalPrefix = Buffer.from('04080002030405060708090a0b0c0d0e', 'hex');
      const encMarshalLikeIv = buildEncryptedEs3(Buffer.from('{"hp":100}', 'utf8'), 'pw', ivCollidingMarshalPrefix, false);
      assert.equal(isCandidateSaveFile('Save02.dat', encMarshalLikeIv, { engine: 'unity', byteLength: encMarshalLikeIv.length }), true);
      assert.equal(UnityEs3SaveCodec.sniff(encMarshalLikeIv, { engine: 'unity' }), true);

      // Boundary checks for isUnitySniffableSaveName & isCandidateSaveFile
      const nameCases: Array<[string, boolean]> = [
        ['ConfigData.DAT', true],
        ['  Save.dat  ', true],
        ['dir/subdir\\Slot.dat', true],
        ['GameSaveSlot_0', true],
        ['.dat', false],
        ['a.dat.bak', false],
        ['a.dat.tmp.123', false],
        ['', false],
      ];
      for (const [name, expected] of nameCases) {
        assert.equal(isUnitySniffableSaveName(name), expected, `isUnitySniffableSaveName(${JSON.stringify(name)})`);
        assert.equal(
          YumeEngine.isUnitySniffableSaveName(name),
          expected,
          `YumeEngine.isUnitySniffableSaveName(${JSON.stringify(name)})`
        );
        assert.equal(
          isCandidateSaveFile(name, encryptedBuf, { engine: 'unity', byteLength: 384 }),
          expected,
          `isCandidateSaveFile(${JSON.stringify(name)})`
        );
      }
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

      assert.equal(typeof cjs.isUnitySniffableSaveName, 'function');
      assert.equal(typeof cjs.YumeEngine.isUnitySniffableSaveName, 'function');
      for (const sample of ['ConfigData.dat', 'ConfigData.DAT', 'Slot0', '.dat', 'a.dat.bak', '']) {
        assert.equal(cjs.isUnitySniffableSaveName(sample), isUnitySniffableSaveName(sample));
        assert.equal(
          cjs.YumeEngine.isUnitySniffableSaveName(sample),
          YumeEngine.isUnitySniffableSaveName(sample)
        );
      }
    });
  });
});
