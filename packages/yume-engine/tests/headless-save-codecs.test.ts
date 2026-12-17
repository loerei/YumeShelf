import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as child_process from 'node:child_process';
import * as crypto from 'node:crypto';
import {
  YumeEngine,
  SaveCodecError,
  PureJsonSaveCodec,
  KeyedJsonSaveCodec,
  RpgMakerMvSaveCodec,
  RpgMakerMzSaveCodec,
  WolfSavSaveCodec,
  RenpyPickleSaveCodec,
  BakinSgsSaveCodec,
  SandboxedPickleParser,
  StalenessTracker,
  StalenessError,
  PickleGlobal,
  PickleInstance,
  ZipContainer,
  LZString,
  safeJsonParse,
  sanitizeDeep,
  TincDoubleAesJsonSaveCodec,
  decodeSaveFile,
  encodeSaveFile,
  detectSaveStrategy,
} from '../dist/index.js';

describe('Headless Save Codecs & Sandboxing (@yumeshelf/engine)', () => {
  describe('SaveCodecError Domain Error Hierarchy', () => {
    it('instantiates typed SaveCodecError with specific codes', () => {
      const err1 = new SaveCodecError('Checksum failure', 'CHECKSUM_FAILED');
      assert.equal(err1.name, 'SaveCodecError');
      assert.equal(err1.code, 'CHECKSUM_FAILED');
      assert.ok(err1 instanceof Error);
      assert.ok(err1 instanceof SaveCodecError);

      const err2 = new SaveCodecError('Decompression error', 'DECOMPRESSION_FAILED');
      assert.equal(err2.code, 'DECOMPRESSION_FAILED');

      const err3 = new SaveCodecError('Parse syntax error', 'PARSE_FAILED');
      assert.equal(err3.code, 'PARSE_FAILED');

      const err4 = new SaveCodecError('Unsupported format', 'UNSUPPORTED_FORMAT');
      assert.equal(err4.code, 'UNSUPPORTED_FORMAT');
    });
  });

  describe('Prototype Pollution Defense', () => {
    it('strips __proto__, constructor, and prototype from parsed JSON objects', () => {
      const maliciousJson =
        '{"title":"Hero","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"hacked":true}},"nested":{"prototype":"bad","score":100}}';

      const parsed = safeJsonParse(maliciousJson);
      assert.equal(parsed.title, 'Hero');
      assert.equal(parsed.nested.score, 100);
      assert.equal((parsed as any).__proto__?.polluted, undefined);
      assert.equal((parsed as any).constructor?.prototype?.hacked, undefined);
      assert.equal(parsed.nested.prototype, undefined);

      // Verify global Object.prototype was NOT polluted
      assert.equal(({} as any).polluted, undefined);
      assert.equal(({} as any).hacked, undefined);
    });

    it('sanitizeDeep recursively strips dangerous keys across nested structures and arrays', () => {
      const complexObject: any = {
        name: 'GameSave',
        items: [
          { id: 1, __proto__: { evil: true } },
          { id: 2, constructor: 'evil' },
        ],
        stats: {
          hp: 100,
          prototype: 'corrupt',
        },
      };

      const sanitized = sanitizeDeep(complexObject);
      assert.equal(sanitized.name, 'GameSave');
      assert.equal(sanitized.items[0].id, 1);
      assert.equal(sanitized.items[0].evil, undefined);
      assert.equal(sanitized.items[1].id, 2);
      assert.equal(sanitized.items[1].constructor, Object);
      assert.equal(sanitized.stats.hp, 100);
      assert.equal(sanitized.stats.prototype, undefined);
      assert.equal(({} as any).evil, undefined);
    });

    it('sanitizeDeep handles cyclic references, preserves sparse array holes, and visits in left-to-right DFS order', () => {
      // Cyclic graph
      const cyclic: any = { name: 'loop' };
      cyclic.self = cyclic;
      const sanitizedCyclic = sanitizeDeep(cyclic);
      assert.equal(sanitizedCyclic.name, 'loop');
      assert.equal(sanitizedCyclic.self, sanitizedCyclic);
      assert.notEqual(sanitizedCyclic, cyclic);

      // Sparse array holes
      // eslint-disable-next-line no-sparse-arrays
      const sparse = [1, , 3];
      const sanitizedSparse = sanitizeDeep(sparse);
      assert.equal(sanitizedSparse.length, 3);
      assert.equal(0 in sanitizedSparse, true);
      assert.equal(1 in sanitizedSparse, false);
      assert.equal(2 in sanitizedSparse, true);
      assert.equal(sanitizedSparse[2], 3);

      // Left-to-right depth-first order when earlier child getter mutates later sibling
      const order: string[] = [];
      const root: any = {
        first: {
          get trigger() {
            order.push('first.trigger');
            root.second = 'mutated';
            return 'ok';
          },
        },
        second: 'initial',
      };
      const sanitizedOrder = sanitizeDeep(root);
      assert.deepEqual(order, ['first.trigger']);
      assert.equal(sanitizedOrder.first.trigger, 'ok');
      assert.equal(sanitizedOrder.second, 'mutated');
    });
  });

  describe('Pure JSON Codec (pure-json)', () => {
    it('decodes and encodes pure JSON save files with roundtrip fidelity', async () => {
      const sampleData = {
        player: 'Alice',
        level: 42,
        gold: 9999,
        inventory: ['Potion', 'Elixir'],
      };

      const rawBuffer = Buffer.from(JSON.stringify(sampleData), 'utf8');

      // Decode
      const decoded = await YumeEngine.decodeSaveFile('pure-json', rawBuffer);
      assert.equal(decoded.player, 'Alice');
      assert.equal(decoded.level, 42);
      assert.equal(decoded.gold, 9999);
      assert.equal(decoded.$type, 'PureJsonSave');

      // Modify
      decoded.gold = 50000;

      // Encode
      const encodedBuffer = await YumeEngine.encodeSaveFile('pure-json', decoded);
      const reDecoded = JSON.parse(encodedBuffer.toString('utf8'));
      assert.equal(reDecoded.gold, 50000);
      assert.equal(reDecoded.player, 'Alice');
      assert.equal(reDecoded.$type, undefined); // Internal $type stripped on encode
    });

    it('throws typed SaveCodecError on corrupted JSON', async () => {
      const corruptBuffer = Buffer.from('{ player: "Alice", invalid_json }', 'utf8');

      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('pure-json', corruptBuffer);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });
  });

  describe('Keyed JSON Codec (keyed-json)', () => {
    it('decodes and encodes reverse base64 key-wrapped JSON with 100% fidelity', async () => {
      const sample = { partyGold: 12345, character: 'Sora', flags: [true, false, true] };
      const secretKey = 'SpecialSecretKey99';

      // Manually construct keyed json
      const payload = secretKey + JSON.stringify(sample) + secretKey;
      const b64 = Buffer.from(payload, 'utf8').toString('base64');
      const reversed = b64.split('').reverse().join('');
      const rawBuffer = Buffer.from(reversed, 'utf8');

      // Decode
      const decoded = await YumeEngine.decodeSaveFile('keyed-json', rawBuffer, {
        gameKey: secretKey,
      });
      assert.equal(decoded.partyGold, 12345);
      assert.equal(decoded.character, 'Sora');
      assert.equal(decoded.$type, 'SimpleKeyedSave');

      // Modify and re-encode
      decoded.partyGold = 99999;
      const encodedBuffer = await YumeEngine.encodeSaveFile('keyed-json', decoded, {
        gameKey: secretKey,
      });

      // Decode again
      const reDecoded = await YumeEngine.decodeSaveFile('keyed-json', encodedBuffer, {
        gameKey: secretKey,
      });
      assert.equal(reDecoded.partyGold, 99999);
      assert.equal(reDecoded.character, 'Sora');
    });

    it('throws SaveCodecError when keyed payload is unparseable', async () => {
      const corruptBuffer = Buffer.from('NOT_VALID_BASE64_AT_ALL!!!', 'utf8');
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('keyed-json', corruptBuffer);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          return true;
        }
      );
    });
  });

  describe('Tinc Double AES JSON Codec (tinc-double-aes-json)', () => {
    const DEFAULT_OUTER_KEY = Buffer.from('d5wAqPJLlmJCZowMt1phICUyBSA9wErz', 'utf8');
    const DEFAULT_OUTER_IV = Buffer.from('d5wAqPJLlmJCZowM', 'utf8');
    const DEFAULT_INNER_KEY = Buffer.from('PJC7HnliwcxXw4FM8Ep3sX9NIL3R5CZn', 'utf8');
    const DEFAULT_INNER_IV = Buffer.from('PJC7HnliwcxXw4FM', 'utf8');

    function makeSyntheticTincSave(options?: {
      outerKey?: Buffer | string;
      outerIv?: Buffer | string;
      innerKey?: Buffer | string;
      innerIv?: Buffer | string;
      rawPayload?: any;
    }): Buffer {
      const oKey = options?.outerKey
        ? Buffer.isBuffer(options.outerKey)
          ? options.outerKey
          : Buffer.from(options.outerKey, 'utf8')
        : DEFAULT_OUTER_KEY;
      const oIv = options?.outerIv
        ? Buffer.isBuffer(options.outerIv)
          ? options.outerIv
          : Buffer.from(options.outerIv, 'utf8')
        : (options?.outerKey ? Buffer.from(oKey).subarray(0, 16) : DEFAULT_OUTER_IV);
      const iKey = options?.innerKey
        ? Buffer.isBuffer(options.innerKey)
          ? options.innerKey
          : Buffer.from(options.innerKey, 'utf8')
        : DEFAULT_INNER_KEY;
      const iIv = options?.innerIv
        ? Buffer.isBuffer(options.innerIv)
          ? options.innerIv
          : Buffer.from(options.innerIv, 'utf8')
        : (options?.innerKey ? Buffer.from(iKey).subarray(0, 16) : DEFAULT_INNER_IV);

      function enc(plain: string) {
        const c = crypto.createCipheriv('aes-256-cbc', iKey, iIv);
        return Buffer.concat([c.update(Buffer.from(plain, 'utf8')), c.final()]).toString('base64');
      }

      const rawJson = options?.rawPayload || {
        creationDate: '2026-09-23T12:00:00Z',
        creationUpdate: '1.0.0',
        data_resource_money: enc('60'),
        data_playerName: enc('Hero'),
        data_emptyStr: enc(''),
        data_nullVal: null,
        data_ownedItems: ['item_1', 'item_2'],
        data_userTierData: { tier: 'gold', count: 5 },
        data_nested: {
          data_childString: enc('child'),
        },
      };

      const cOuter = crypto.createCipheriv('aes-256-cbc', oKey, oIv);
      const outerEnc = Buffer.concat([
        cOuter.update(
          Buffer.from(typeof rawJson === 'string' ? rawJson : JSON.stringify(rawJson), 'utf8')
        ),
        cOuter.final(),
      ]);
      return Buffer.from(outerEnc.toString('base64'), 'utf8');
    }

    it('decodes correct structure and preserves plaintext metadata', async () => {
      const fixture = makeSyntheticTincSave();
      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture);

      assert.equal(decoded.$type, 'TincDoubleAesJsonSave');
      assert.equal(decoded.creationDate, '2026-09-23T12:00:00Z');
      assert.equal(decoded.creationUpdate, '1.0.0');
      assert.equal(decoded.data_resource_money, '60');
      assert.equal(decoded.data_playerName, 'Hero');
      assert.equal(decoded.data_emptyStr, '');
      assert.equal(decoded.data_nullVal, null);
      assert.deepEqual(decoded.data_ownedItems, ['item_1', 'item_2']);
      assert.deepEqual(decoded.data_userTierData, { tier: 'gold', count: 5 });
      assert.equal(decoded.data_nested.data_childString, 'child');
    });

    it('performs bit-for-bit roundtrip on in-memory fixture', async () => {
      const fixture = makeSyntheticTincSave();
      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture);
      const reEncoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', decoded);
      const reDecoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', reEncoded);

      assert.deepEqual(reDecoded, decoded);
    });

    it('modifies values and verifies reverse decoding accuracy with numeric coercion', async () => {
      const fixture = makeSyntheticTincSave();
      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture);

      // Modify money as a number
      decoded.data_resource_money = 61;
      decoded.data_playerName = 'UpdatedHero';

      const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', decoded);
      const reDecoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', encoded);

      // Numeric value is coerced to string in inner ciphertext
      assert.equal(reDecoded.data_resource_money, '61');
      assert.equal(reDecoded.data_playerName, 'UpdatedHero');
    });

    it('supports custom key/IV seam via context.options with complete isolation', async () => {
      const customOuterKey = 'customOuterKey123456789012345678';
      const customOuterIv = 'customOuterIv123';
      const customInnerKey = 'customInnerKey123456789012345678';
      const customInnerIv = 'customInnerIv123';

      const options = {
        outerKey: customOuterKey,
        outerIv: customOuterIv,
        innerKey: customInnerKey,
        innerIv: customInnerIv,
      };

      const fixture = makeSyntheticTincSave({
        outerKey: customOuterKey,
        outerIv: customOuterIv,
        innerKey: customInnerKey,
        innerIv: customInnerIv,
      });

      // Default keys fail to decode custom payload
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );

      // Custom options decode successfully
      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture, { options });
      assert.equal(decoded.data_resource_money, '60');

      const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', decoded, { options });
      const reDecoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', encoded, {
        options,
      });
      assert.equal(reDecoded.data_resource_money, '60');
    });

    it('derives dynamic IV automatically when custom key is provided without IV', async () => {
      const customOuterKey = 'dynamicOuterKey12345678901234567';
      const customInnerKey = 'dynamicInnerKey12345678901234567';

      const options = {
        outerKey: customOuterKey,
        innerKey: customInnerKey,
      };

      const fixture = makeSyntheticTincSave({
        outerKey: customOuterKey,
        innerKey: customInnerKey,
      });

      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture, { options });
      assert.equal(decoded.data_resource_money, '60');

      const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', decoded, { options });
      const reDecoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', encoded, {
        options,
      });
      assert.equal(reDecoded.data_resource_money, '60');
    });

    it('throws SaveCodecError with code PARSE_FAILED on corrupted Base64 or invalid AES padding', async () => {
      const corruptedB64 = Buffer.from('not_valid_base64_payload_at_all!!', 'utf8');
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('tinc-double-aes-json', corruptedB64);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );

      // Truncated valid ciphertext
      const validFixture = makeSyntheticTincSave();
      const truncated = validFixture.subarray(0, 30);
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('tinc-double-aes-json', truncated);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });

    it('fails fast in decode() when outer JSON payload is primitive or array', async () => {
      const payloads = ['null', '123', '"string"', 'true', '[]'];
      for (const payload of payloads) {
        const fixture = makeSyntheticTincSave({ rawPayload: payload });
        await assert.rejects(
          async () => {
            await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture);
          },
          (err: any) => {
            assert.ok(err instanceof SaveCodecError);
            assert.equal(err.code, 'PARSE_FAILED');
            return true;
          }
        );
      }
    });

    it('automatically detects format when strategy is empty string', async () => {
      const fixture = makeSyntheticTincSave();
      const decoded = await decodeSaveFile('', fixture);
      assert.equal(decoded.$type, 'TincDoubleAesJsonSave');
      assert.equal(decoded.data_resource_money, '60');

      const encoded = await encodeSaveFile('', decoded);
      assert.ok(Buffer.isBuffer(encoded));
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(encoded), true);
    });

    it('returns null safely when fileName is empty and buffer is non-TINC', () => {
      const nonTincBuffer = Buffer.from('hello world non tinc', 'utf8');
      const strategy = detectSaveStrategy(undefined, nonTincBuffer);
      assert.equal(strategy, null);
    });

    it('bypasses TINC sniffing for dedicated non-JSON formats', () => {
      const fixture = makeSyntheticTincSave();
      assert.equal(detectSaveStrategy('SaveData01.sav', fixture), 'wolf-sav');
      assert.equal(detectSaveStrategy('data.rmmzsave', fixture), 'rpg-maker-mz');
      assert.equal(detectSaveStrategy('file.rpgsave', fixture), 'rpg-maker-mv');
      assert.equal(detectSaveStrategy('game.sgs', fixture), 'bakin-sgs');
      assert.equal(detectSaveStrategy('save.bin', fixture), 'unity-binary-formatter');
    });

    it('handles edge cases and sniffing exceptions correctly', () => {
      const valid = makeSyntheticTincSave();
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(valid), true);

      // Leading ASCII whitespace / CRLF
      const withWhitespace = Buffer.from('\r\n  \t ' + valid.toString('utf8'), 'utf8');
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(withWhitespace), true);

      // Multiline Base64 data
      const b64Str = valid.toString('utf8');
      const multiline = Buffer.from(b64Str.slice(0, 30) + '\n' + b64Str.slice(30), 'utf8');
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(multiline), true);

      // Encrypted empty JSON object {}
      const emptyJsonFixture = makeSyntheticTincSave({ rawPayload: {} });
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(emptyJsonFixture), true);

      // Plain JSON {
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(Buffer.from('{"hello":"world"}', 'utf8')), false);

      // JSON array [
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(Buffer.from('[1, 2, 3]', 'utf8')), false);

      // UTF-8 BOM
      const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]);
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(withBom), false);

      // Truncated buffer < 24 bytes
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(valid.subarray(0, 20)), false);

      // Invalid Base64
      assert.equal(
        TincDoubleAesJsonSaveCodec.sniff(Buffer.from('???@@@!!!$$$%%%^^^&&&***(((', 'utf8')),
        false
      );

      // Cipher block containing NULL byte 0x00 or control bytes after '{'
      const nullBlock = Buffer.alloc(16);
      nullBlock[0] = 0x7b; // '{'
      nullBlock[1] = 0x00; // NULL
      const c = crypto.createCipheriv('aes-256-cbc', DEFAULT_OUTER_KEY, DEFAULT_OUTER_IV);
      c.setAutoPadding(false);
      const encNullBlock = Buffer.concat([c.update(nullBlock), c.final()]);
      const nullFixture = Buffer.from(encNullBlock.toString('base64'), 'utf8');
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(nullFixture), false);

      const ctrlBlock = Buffer.alloc(16);
      ctrlBlock[0] = 0x7b;
      ctrlBlock[1] = 0x01; // SOH
      const c2 = crypto.createCipheriv('aes-256-cbc', DEFAULT_OUTER_KEY, DEFAULT_OUTER_IV);
      c2.setAutoPadding(false);
      const encCtrlBlock = Buffer.concat([c2.update(ctrlBlock), c2.final()]);
      const ctrlFixture = Buffer.from(encCtrlBlock.toString('base64'), 'utf8');
      assert.equal(TincDoubleAesJsonSaveCodec.sniff(ctrlFixture), false);
    });

    it('fails fast on invalid encode payload', async () => {
      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('tinc-double-aes-json', null);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('tinc-double-aes-json', undefined);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('tinc-double-aes-json', 'scalar string' as any);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('tinc-double-aes-json', [1, 2, 3] as any);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });

    it('fails fast on invalid numbers (NaN, Infinity, -Infinity) in encode()', async () => {
      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('tinc-double-aes-json', { data_num: NaN });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('tinc-double-aes-json', { data_num: Infinity });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('tinc-double-aes-json', { data_num: -Infinity });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });

    it('preserves null and undefined values during encode without coercing to strings', async () => {
      const data = {
        data_null: null,
        data_undef: undefined,
      };
      const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', data);
      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', encoded);
      assert.equal(decoded.data_null, null);
      assert.equal(decoded.data_undef, undefined);
    });

    it('roundtrips empty string to exact Base64 ciphertext "/Zq44ZgmrXlSSDeJjeApPA=="', async () => {
      const data = {
        data_empty: '',
      };
      const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', data);

      // Decrypt outer cipher to inspect inner string directly
      const b64Str = encoded.toString('utf8');
      const cOuter = crypto.createDecipheriv('aes-256-cbc', DEFAULT_OUTER_KEY, DEFAULT_OUTER_IV);
      const outerDec = Buffer.concat([cOuter.update(Buffer.from(b64Str, 'base64')), cOuter.final()]);
      const parsedOuter = JSON.parse(outerDec.toString('utf8'));

      assert.equal(parsedOuter.data_empty, '/Zq44ZgmrXlSSDeJjeApPA==');

      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', encoded);
      assert.equal(decoded.data_empty, '');
    });

    it('preserves raw plaintext fields and downward context inheritance additively', async () => {
      const data = {
        data_ownedItems: ['item_1', 'item_2'],
        data_userTierData: { tier: 'gold' },
        data_custom: { nested: 'plaintext_val', list: ['a', 'b'] },
        data_secret: 'encrypted_val',
      };

      const options = {
        rawPlaintextFields: ['data_custom'],
      };

      const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', data, { options });

      // Inspect inner JSON
      const b64Str = encoded.toString('utf8');
      const cOuter = crypto.createDecipheriv('aes-256-cbc', DEFAULT_OUTER_KEY, DEFAULT_OUTER_IV);
      const outerDec = Buffer.concat([cOuter.update(Buffer.from(b64Str, 'base64')), cOuter.final()]);
      const parsedOuter = JSON.parse(outerDec.toString('utf8'));

      // Both default fields and custom field are preserved in plaintext
      assert.deepEqual(parsedOuter.data_ownedItems, ['item_1', 'item_2']);
      assert.deepEqual(parsedOuter.data_userTierData, { tier: 'gold' });
      assert.equal(parsedOuter.data_custom.nested, 'plaintext_val');
      assert.deepEqual(parsedOuter.data_custom.list, ['a', 'b']);
      // data_secret is encrypted
      assert.notEqual(parsedOuter.data_secret, 'encrypted_val');

      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', encoded, { options });
      assert.equal(decoded.data_custom.nested, 'plaintext_val');
      assert.equal(decoded.data_secret, 'encrypted_val');
    });

    it('handles non-iterable or invalid types for rawPlaintextFields defensively', async () => {
      const invalidTypes = [123, {}, 'single_string', undefined];
      for (const val of invalidTypes) {
        const data = {
          data_ownedItems: ['item_a'],
          data_field: 'secret',
        };
        const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', data, {
          options: { rawPlaintextFields: val as any },
        });
        const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', encoded, {
          options: { rawPlaintextFields: val as any },
        });
        assert.deepEqual(decoded.data_ownedItems, ['item_a']);
        assert.equal(decoded.data_field, 'secret');
      }
    });

    it('returns buffer containing UTF-8 Base64 string from encode()', async () => {
      const fixture = makeSyntheticTincSave();
      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture);
      const encoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', decoded);

      assert.ok(Buffer.isBuffer(encoded));
      const str = encoded.toString('utf8');
      assert.ok(/^[A-Za-z0-9+/=]+$/.test(str.replace(/\s+/g, '')));
    });

    it('protects against Prototype Pollution during decode()', async () => {
      const cInner = crypto.createCipheriv('aes-256-cbc', DEFAULT_INNER_KEY, DEFAULT_INNER_IV);
      const encVal = Buffer.concat([cInner.update(Buffer.from('safe', 'utf8')), cInner.final()]).toString('base64');
      const maliciousJson = JSON.stringify({
        creationDate: '2026-09-23T12:00:00Z',
        __proto__: { polluted: 'yes' },
        constructor: { prototype: { hacked: true } },
        data_safe: encVal,
      });
      const cOuter = crypto.createCipheriv('aes-256-cbc', DEFAULT_OUTER_KEY, DEFAULT_OUTER_IV);
      const outerEnc = Buffer.concat([
        cOuter.update(Buffer.from(maliciousJson, 'utf8')),
        cOuter.final(),
      ]);
      const fixture = Buffer.from(outerEnc.toString('base64'), 'utf8');

      const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', fixture);
      assert.equal((decoded as any).__proto__?.polluted, undefined);
      assert.equal((decoded as any).constructor?.prototype?.hacked, undefined);
      assert.equal(({} as any).polluted, undefined);
      assert.equal(({} as any).hacked, undefined);
    });

    it('guards host physical save file inspection if file exists', async () => {
      const hostSavePath =
        'C:\\Users\\sayus\\AppData\\LocalLow\\314g-on\\Chrono Ecstasy\\saves\\saveSlot1.json';
      if (fs.existsSync(hostSavePath)) {
        const rawBuf = fs.readFileSync(hostSavePath);
        const decoded = await YumeEngine.decodeSaveFile('tinc-double-aes-json', rawBuf);
        assert.ok(decoded);
        assert.equal(decoded.$type, 'TincDoubleAesJsonSave');
        const reEncoded = await YumeEngine.encodeSaveFile('tinc-double-aes-json', decoded);
        assert.ok(reEncoded.length > 0);
      }
    });
  });

  describe('RPG Maker MV Codec (lz-string / .rpgsave)', () => {
    it('decodes and encodes LZString base64 compressed RPG Maker MV save data', async () => {
      const mvData = {
        actors: { _data: [{ name: 'Harold', level: 10, hp: 450 }] },
        party: { _gold: 1500, _steps: 320 },
        system: { _saveCount: 4, _versionId: 101 },
      };

      const compressedBase64 = LZString.compressToBase64(JSON.stringify(mvData));
      const rawBuffer = Buffer.from(compressedBase64, 'utf8');

      // Decode
      const decoded = await YumeEngine.decodeSaveFile('rpg-maker-mv', rawBuffer);
      assert.equal(decoded.party._gold, 1500);
      assert.equal(decoded.actors._data[0].name, 'Harold');

      // Modify and re-encode
      decoded.party._gold = 999999;
      const encodedBuffer = await YumeEngine.encodeSaveFile('rpg-maker-mv', decoded);

      // Re-decode
      const reDecoded = await YumeEngine.decodeSaveFile('rpg-maker-mv', encodedBuffer);
      assert.equal(reDecoded.party._gold, 999999);
    });

    it('throws SaveCodecError on empty RPG Maker MV save file', async () => {
      const emptyBuffer = Buffer.from('', 'utf8');
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('rpg-maker-mv', emptyBuffer);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });
  });

  describe('RPG Maker MZ Codec (zlib / .rmmzsave)', () => {
    it('decodes and encodes zlib-compressed RPG Maker MZ saves', async () => {
      const mzData = {
        party: { _gold: 7777 },
        system: { _saveCount: 1 },
        variables: { _data: [0, 10, 20, 30] },
      };

      const jsonStr = JSON.stringify(mzData);
      const deflated = zlib.deflateSync(Buffer.from(jsonStr, 'utf8'));

      // Convert to MZ UTF-8 string format
      let str = '';
      for (const byte of deflated) {
        str += String.fromCodePoint(byte);
      }
      const rawBuffer = Buffer.from(str, 'utf8');

      // Decode
      const decoded = await YumeEngine.decodeSaveFile('rpg-maker-mz', rawBuffer);
      assert.equal(decoded.party._gold, 7777);
      assert.deepEqual(decoded.variables._data, [0, 10, 20, 30]);

      // Modify and re-encode
      decoded.party._gold = 88888;
      const encodedBuffer = await YumeEngine.encodeSaveFile('rpg-maker-mz', decoded);

      // Re-decode
      const reDecoded = await YumeEngine.decodeSaveFile('rpg-maker-mz', encodedBuffer);
      assert.equal(reDecoded.party._gold, 88888);
    });

    it('throws SaveCodecError on corrupt zlib stream', async () => {
      const corruptBuffer = Buffer.from([0x78, 0x9c, 0xff, 0xff, 0x00, 0x00]);
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('rpg-maker-mz', corruptBuffer);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'DECOMPRESSION_FAILED');
          return true;
        }
      );
    });

    it('routes MZ zlib-encoded .rpgsave files (e.g. drill_global.rpgsave) to rpg-maker-mz without misclassifying MV LZ-String saves', async () => {
      const payload = { GVa: { global_switchTank: [null, true] } };
      // 1. Standard MZ pako-string UTF-8 encoding (level 1 -> 0x78 0x01; default level -> 0x78 0x9c -> 0x78 0xc2 0x9c)
      const mzLevel1Buf = await YumeEngine.encodeSaveFile('rpg-maker-mz', payload);
      const rawDeflateDefault = zlib.deflateSync(Buffer.from(JSON.stringify(payload), 'utf8'));
      let pakoDefaultStr = '';
      for (const byte of rawDeflateDefault) {
        pakoDefaultStr += String.fromCodePoint(byte);
      }
      const mzDefaultBuf = Buffer.from(pakoDefaultStr, 'utf8');

      assert.equal(detectSaveStrategy('drill_global.rpgsave', mzLevel1Buf), 'rpg-maker-mz');
      assert.equal(detectSaveStrategy('drill_global.rpgsave', mzDefaultBuf), 'rpg-maker-mz');
      assert.equal(detectSaveStrategy('drill_global.rpgsave', rawDeflateDefault), 'rpg-maker-mz');

      // 2. Authentic MV LZ-String Base64 .rpgsave (including strings starting with 'x' = 0x78) stay rpg-maker-mv
      const mvBuf = await YumeEngine.encodeSaveFile('rpg-maker-mv', { party: { _gold: 100 } });
      assert.equal(detectSaveStrategy('file1.rpgsave', mvBuf), 'rpg-maker-mv');
      assert.equal(detectSaveStrategy('file1.rpgsave', Buffer.from('xAbCdEf12345==', 'utf8')), 'rpg-maker-mv');
      assert.equal(detectSaveStrategy('file1.rpgsave'), 'rpg-maker-mv');
    });
  });

  describe('Wolf RPG Save Codec (wolf-sav)', () => {
    function encryptWolfPayload(payload: Buffer, seeds: [number, number, number]): Buffer {
      let sum = 0;
      for (const byte of payload) {
        sum = (sum + byte) & 0xff;
      }

      const header = Buffer.alloc(20);
      header[0] = seeds[0];
      header[2] = sum;
      header[3] = seeds[1];
      header[9] = seeds[2];

      const intervals = [1, 2, 5];
      const encrypted = Buffer.from(payload);
      for (let s = 0; s < seeds.length; s++) {
        const interval = intervals[s];
        let currentSeed = seeds[s];
        for (let i = 0; i < encrypted.length; i += interval) {
          currentSeed = Math.imul(currentSeed, 0x343fd) + 0x269ec3;
          currentSeed >>>= 0;
          const keystream = (currentSeed >>> 28) & 7;
          encrypted[i] ^= keystream;
        }
      }

      return Buffer.concat([header, encrypted]);
    }

    function createSyntheticWolfSave(variables: Record<string, number>): Buffer {
      // 1. Build decrypted payload with Tag 10 system variables block
      const sysVarCount = 50;
      const payload = Buffer.alloc(8 + sysVarCount * 4 + 10);

      // Title header
      payload.writeUInt8(1, 0);
      payload.writeUInt16LE(8, 1);
      payload.write('WolfGame', 3, 8, 'utf8');

      const sysVarOffset = 12;
      payload.writeInt32LE(10, sysVarOffset - 8); // Tag 10
      payload.writeInt32LE(sysVarCount, sysVarOffset - 4); // Count 50

      for (const [k, v] of Object.entries(variables)) {
        const idx = Number.parseInt(k.replace('sys_', ''), 10);
        if (!Number.isNaN(idx) && idx >= 0 && idx < sysVarCount) {
          payload.writeInt32LE(v, sysVarOffset + idx * 4);
        }
      }

      return encryptWolfPayload(payload, [0x41, 0x5a, 0x1f]);
    }

    function createSyntheticFlatWolfSave(variables: Record<string, number>): Buffer {
      const sysVarCount = 50;
      const payload = Buffer.alloc(4 + sysVarCount * 4);
      payload.writeInt32LE(sysVarCount, 0);
      for (const [k, v] of Object.entries(variables)) {
        const idx = Number.parseInt(k, 10);
        if (!Number.isNaN(idx) && idx >= 0 && idx < sysVarCount) {
          payload.writeInt32LE(v, 4 + idx * 4);
        }
      }
      return encryptWolfPayload(payload, [0x21, 0x32, 0x43]);
    }

    function createSyntheticMatrixWolfSave(tableIndex: number, varIndex: number, value: number): Buffer {
      const numTables = 10;
      const delimiter = Buffer.from('save/system.sav\0', 'utf8');
      const matrixHeader = Buffer.alloc(5);
      matrixHeader.writeInt32LE(numTables, 0);
      matrixHeader.writeUInt8(100, 4);
      const matrixBody = Buffer.alloc(numTables * 401);
      matrixBody.writeInt32LE(value, tableIndex * 401 + varIndex * 4);
      for (let t = 0; t < numTables - 1; t++) {
        matrixBody.writeUInt8(100, t * 401 + 400);
      }
      return encryptWolfPayload(Buffer.concat([delimiter, matrixHeader, matrixBody]), [0xaa, 0x55, 0x33]);
    }

    it('decodes and encodes Wolf RPG save files with 3-seed LCG stream cipher and checksum', async () => {
      const initialVars: Record<string, number> = {
        '0': 100,
        '1': 250,
        '5': 9999,
      };

      const rawBuffer = createSyntheticWolfSave(initialVars);

      // Decode
      const decoded = await YumeEngine.decodeSaveFile('wolf-sav', rawBuffer);
      assert.equal(decoded.$type, 'RpgWolfSavBinaryInspection');
      assert.equal(decoded.variables['0'], 100);
      assert.equal(decoded.variables['1'], 250);
      assert.equal(decoded.variables['5'], 9999);

      // Modify variables and re-encode
      decoded.variables['5'] = 88888;
      const encodedBuffer = await YumeEngine.encodeSaveFile('wolf-sav', decoded);

      // Verify checksum byte calculated in header[2]
      assert.ok(encodedBuffer.length >= 20);
      assert.notEqual(encodedBuffer[2], 0);

      // Re-decode encoded save
      const reDecoded = await YumeEngine.decodeSaveFile('wolf-sav', encodedBuffer);
      assert.equal(reDecoded.variables['5'], 88888);
      assert.equal(reDecoded.variables['0'], 100);
    });

    it('throws SaveCodecError("PARSE_FAILED") on truncated Wolf SAV buffer (< 20 bytes)', async () => {
      const truncated = Buffer.from([0x01, 0x02, 0x03]);
      assert.equal(WolfSavSaveCodec.sniff(truncated), false);
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('wolf-sav', truncated);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });

    it('sniffs valid Tag-10, flat variable-array, and matrix Wolf SAV buffers (and re-encoded buffers) and rejects invalid/non-Wolf inputs fail-fast', async () => {
      // 1. Valid Tag-10 fixture + re-encoded buffer
      const tag10Buf = createSyntheticWolfSave({ '7': 1234 });
      assert.equal(WolfSavSaveCodec.sniff(tag10Buf), true);
      const tag10Decoded = await YumeEngine.decodeSaveFile('wolf-sav', tag10Buf);
      const tag10ReEncoded = await YumeEngine.encodeSaveFile('wolf-sav', tag10Decoded);
      assert.equal(WolfSavSaveCodec.sniff(tag10ReEncoded), true);

      // 2. Valid flat variable-array (non-Tag-10) fixture + re-encoded buffer
      const flatBuf = createSyntheticFlatWolfSave({ '3': 4567 });
      assert.equal(WolfSavSaveCodec.sniff(flatBuf), true);
      const flatDecoded = await YumeEngine.decodeSaveFile('wolf-sav', flatBuf);
      assert.equal(flatDecoded.variables['3'], 4567);
      const flatReEncoded = await YumeEngine.encodeSaveFile('wolf-sav', flatDecoded);
      assert.equal(WolfSavSaveCodec.sniff(flatReEncoded), true);

      // 3. Valid matrix fixture + re-encoded buffer
      const matrixBuf = createSyntheticMatrixWolfSave(2, 4, 7890);
      assert.equal(WolfSavSaveCodec.sniff(matrixBuf), true);
      const matrixDecoded = await YumeEngine.decodeSaveFile('wolf-sav', matrixBuf);
      assert.equal(matrixDecoded.variables['204'], 7890);
      const matrixReEncoded = await YumeEngine.encodeSaveFile('wolf-sav', matrixDecoded);
      assert.equal(WolfSavSaveCodec.sniff(matrixReEncoded), true);

      // 4. Corrupted checksum on an otherwise valid Wolf save
      const corruptedChecksumBuf = Buffer.from(tag10Buf);
      corruptedChecksumBuf[2] = (corruptedChecksumBuf[2] + 1) & 0xff;
      assert.equal(WolfSavSaveCodec.sniff(corruptedChecksumBuf), false);
      await assert.rejects(
        () => YumeEngine.decodeSaveFile('wolf-sav', corruptedChecksumBuf),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'CHECKSUM_FAILED'
      );

      // 5. Checksum mismatch: crypt(Buffer.alloc(44, 0), [0, 0, 0]) sums to 0x8c (140) !== header[2] (0)
      const allZeroBuf = Buffer.alloc(64, 0);
      assert.equal(WolfSavSaveCodec.sniff(allZeroBuf), false);
      assert.equal(WolfSavSaveCodec.sniff(undefined), false);
      await assert.rejects(
        () => YumeEngine.decodeSaveFile('wolf-sav', undefined as unknown as Buffer),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      await assert.rejects(
        () => YumeEngine.decodeSaveFile('wolf-sav', allZeroBuf),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'CHECKSUM_FAILED'
      );

      // 6. Checksum matches (header[2] === 0x8c === 140), but decrypted 44B payload has neither Tag-10/flat sysVars nor matrix
      const checksumValidNoTables = Buffer.alloc(64, 0);
      checksumValidNoTables[2] = 0x8c;
      assert.equal(WolfSavSaveCodec.sniff(checksumValidNoTables), false);
      await assert.rejects(
        () => YumeEngine.decodeSaveFile('wolf-sav', checksumValidNoTables),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // 7. Base64 ASCII payload (e.g. Unity encrypted JSON .sav)
      const base64Payload = Buffer.from(
        Buffer.from('{"hp":100,"gold":500,"player":"Hero"}', 'utf8').toString('base64').repeat(4),
        'utf8'
      );
      assert.equal(WolfSavSaveCodec.sniff(base64Payload), false);
    });
  });

  describe('Ren\'Py Pure TypeScript Sandboxed Pickle Parser (renpy-pickle)', () => {
    it('decodes primitive pickle values (integers, strings, booleans, lists, dicts, sets, tuples)', () => {
      // Create pickle protocol 2 stream
      const storeObj = {
        'store.money': 5000,
        'store.playerName': 'Protagonist',
        'store.cleared': true,
        'store.skills': ['Fireball', 'Heal'],
        'store.affinity': { hero: 90, companion: 75 },
      };

      const pickleBuf = SandboxedPickleParser.serialize([storeObj]);
      const parsed = SandboxedPickleParser.parse(pickleBuf);

      assert.ok(Array.isArray(parsed));
      assert.equal(parsed[0]['store.money'], 5000);
      assert.equal(parsed[0]['store.playerName'], 'Protagonist');
      assert.equal(parsed[0]['store.cleared'], true);
      assert.deepEqual(parsed[0]['store.skills'], ['Fireball', 'Heal']);
      assert.equal(parsed[0]['store.affinity'].hero, 90);
    });

    it('decodes and encodes full Ren\'Py .save ZIP containers round-trip', async () => {
      const saveState = {
        'store.money': 12000,
        'store.chapter': 3,
        'store.unlocked_gallery': true,
      };

      // Encode into zip
      const zipBuffer = RenpyPickleSaveCodec.encode(saveState, true);
      assert.ok(zipBuffer.length > 30);
      assert.equal(zipBuffer.readUInt32LE(0), 0x04034b50); // ZIP signature

      // Decode
      const decoded = await YumeEngine.decodeSaveFile('renpy-pickle', zipBuffer);
      assert.equal(decoded.$type, 'RenpySave');
      assert.equal(decoded['store.money'], 12000);
      assert.equal(decoded['store.chapter'], 3);
      assert.equal(decoded['store.unlocked_gallery'], true);

      // Modify and re-encode
      decoded['store.money'] = 999999;
      const modifiedZip = await YumeEngine.encodeSaveFile('renpy-pickle', decoded);

      // Re-decode
      const reDecoded = await YumeEngine.decodeSaveFile('renpy-pickle', modifiedZip);
      assert.equal(reDecoded['store.money'], 999999);
      assert.equal(reDecoded['store.chapter'], 3);
    });

    it('safely deserializes callable and reduction opcodes (GLOBAL, STACK_GLOBAL, NEWOBJ, REDUCE, BUILD) into sandbox instances without code execution', () => {
      // 1. GLOBAL opcode 0x63 ('c') - os.system deserializes to PickleGlobal('os', 'system')
      const globalBuf = Buffer.from([
        0x80, 0x02, 0x63, 0x6f, 0x73, 0x0a, 0x73, 0x79, 0x73, 0x74, 0x65, 0x6d, 0x0a, 0x2e,
      ]);
      const globalParsed = SandboxedPickleParser.parse(globalBuf);
      assert.ok(globalParsed instanceof PickleGlobal);
      assert.equal(globalParsed.module, 'os');
      assert.equal(globalParsed.name, 'system');

      // 2. STACK_GLOBAL opcode 0x93 (protocol 4)
      const stackGlobalBuf = Buffer.from([
        0x80, 0x04, 0x8c, 0x02, 0x6f, 0x73, 0x8c, 0x06, 0x73, 0x79, 0x73, 0x74, 0x65, 0x6d, 0x93, 0x2e,
      ]);
      const stackGlobalParsed = SandboxedPickleParser.parse(stackGlobalBuf);
      assert.ok(stackGlobalParsed instanceof PickleGlobal);
      assert.equal(stackGlobalParsed.module, 'os');
      assert.equal(stackGlobalParsed.name, 'system');

      // 3. renpy.rollback.deleted maps to { $renpy_deleted: true }
      const deletedBuf = Buffer.from([
        0x80, 0x04, 0x8c, 0x0e, 0x72, 0x65, 0x6e, 0x70, 0x79, 0x2e, 0x72, 0x6f, 0x6c, 0x6c, 0x62,
        0x61, 0x63, 0x6b, 0x8c, 0x07, 0x64, 0x65, 0x6c, 0x65, 0x74, 0x65, 0x64, 0x93, 0x2e,
      ]);
      const deletedParsed = SandboxedPickleParser.parse(deletedBuf);
      assert.deepEqual(deletedParsed, { $renpy_deleted: true });

      // 4. NEWOBJ opcode 0x81 on custom class constructs safe PickleInstance
      const newObjBuf = Buffer.from([
        0x80, 0x02, 0x63, 0x6d, 0x79, 0x6d, 0x6f, 0x64, 0x0a, 0x4d, 0x79, 0x43, 0x6c, 0x61, 0x73,
        0x73, 0x0a, 0x29, 0x81, 0x2e,
      ]);
      const newObjParsed = SandboxedPickleParser.parse(newObjBuf);
      assert.ok(newObjParsed instanceof PickleInstance);
      assert.equal(newObjParsed.cls.module, 'mymod');
      assert.equal(newObjParsed.cls.name, 'MyClass');

      // 5. REDUCE opcode 0x52 on callable
      const reduceBuf = Buffer.from([
        0x80, 0x02, 0x63, 0x6d, 0x79, 0x6d, 0x6f, 0x64, 0x0a, 0x6d, 0x79, 0x66, 0x75, 0x6e, 0x63,
        0x0a, 0x28, 0x4b, 0x01, 0x4b, 0x02, 0x74, 0x52, 0x2e,
      ]);
      const reduceParsed = SandboxedPickleParser.parse(reduceBuf);
      assert.ok(reduceParsed instanceof PickleInstance);
      assert.deepEqual(reduceParsed.args, [1, 2]);

      // 6. BUILD opcode 0x62 on PickleInstance populates dict safely and blocks prototype pollution
      const buildBuf = Buffer.from([
        0x80, 0x02, 0x63, 0x6d, 0x79, 0x6d, 0x6f, 0x64, 0x0a, 0x4d, 0x79, 0x43, 0x6c, 0x61, 0x73,
        0x73, 0x0a, 0x29, 0x81, 0x7d, 0x28, 0x8c, 0x05, 0x73, 0x63, 0x6f, 0x72, 0x65, 0x4b, 0x64,
        0x8c, 0x09, 0x5f, 0x5f, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x5f, 0x5f, 0x8c, 0x03, 0x62, 0x61,
        0x64, 0x75, 0x62, 0x2e,
      ]);
      const buildParsed = SandboxedPickleParser.parse(buildBuf);
      assert.ok(buildParsed instanceof PickleInstance);
      assert.equal(buildParsed.dict.score, 100);
      assert.equal((buildParsed.dict as any).__proto__?.polluted, undefined);
    });

    it('safely handles protocol 4/5 extended opcodes (BINUNICODE8, BINBYTES8, BYTEARRAY8, PERSID, BINPERSID)', () => {
      // 1. BINUNICODE8 (0x8d)
      const u8Payload = Buffer.from('hello_unicode_8', 'utf8');
      const u8Buf = Buffer.alloc(11 + u8Payload.length + 1);
      u8Buf[0] = 0x80;
      u8Buf[1] = 0x05;
      u8Buf[2] = 0x8d;
      u8Buf.writeBigUInt64LE(BigInt(u8Payload.length), 3);
      u8Payload.copy(u8Buf, 11);
      u8Buf[u8Buf.length - 1] = 0x2e;
      assert.equal(SandboxedPickleParser.parse(u8Buf), 'hello_unicode_8');

      // 2. BINBYTES8 (0x8e)
      const b8Payload = Buffer.from([0x01, 0x02, 0x03, 0x04]);
      const b8Buf = Buffer.alloc(11 + b8Payload.length + 1);
      b8Buf[0] = 0x80;
      b8Buf[1] = 0x05;
      b8Buf[2] = 0x8e;
      b8Buf.writeBigUInt64LE(BigInt(b8Payload.length), 3);
      b8Payload.copy(b8Buf, 11);
      b8Buf[b8Buf.length - 1] = 0x2e;
      assert.deepEqual(SandboxedPickleParser.parse(b8Buf), b8Payload);

      // 3. BYTEARRAY8 (0x96)
      const ba8Payload = Buffer.from([0xaa, 0xbb, 0xcc]);
      const ba8Buf = Buffer.alloc(11 + ba8Payload.length + 1);
      ba8Buf[0] = 0x80;
      ba8Buf[1] = 0x05;
      ba8Buf[2] = 0x96;
      ba8Buf.writeBigUInt64LE(BigInt(ba8Payload.length), 3);
      ba8Payload.copy(ba8Buf, 11);
      ba8Buf[ba8Buf.length - 1] = 0x2e;
      assert.deepEqual(SandboxedPickleParser.parse(ba8Buf), ba8Payload);

      // 4. PERSID (0x50) & BINPERSID (0x51)
      const persidBuf = Buffer.from([0x80, 0x02, 0x50, 0x6d, 0x79, 0x5f, 0x70, 0x69, 0x64, 0x0a, 0x2e]);
      assert.deepEqual(SandboxedPickleParser.parse(persidBuf), { $persid: 'my_pid' });

      const binpersidBuf = Buffer.from([
        0x80, 0x02, 0x8c, 0x07, 0x62, 0x69, 0x6e, 0x5f, 0x70, 0x69, 0x64, 0x51, 0x2e,
      ]);
      assert.deepEqual(SandboxedPickleParser.parse(binpersidBuf), { $persid: 'bin_pid' });
    });

    it('scanRootsOffsets accurately skips nested marks and only targets root store variables', () => {
      const storeWithNested = {
        'store.count': 42,
        'store.nested_items': ['sub_a', 'sub_b'],
        'store.nested_map': { inner_key: 'inner_val' },
        'store.player': 'Hero',
      };
      const logBuf = SandboxedPickleParser.serialize([storeWithNested]);
      const scan = SandboxedPickleParser.scanRootsOffsets(logBuf);

      assert.ok(scan.rootsOffsets.has('store.count'));
      assert.ok(scan.rootsOffsets.has('store.player'));
      // Internal list elements and inner_key must NOT be top-level roots
      assert.equal(scan.rootsOffsets.has('sub_a'), false);
      assert.equal(scan.rootsOffsets.has('sub_b'), false);
      assert.equal(scan.rootsOffsets.has('inner_key'), false);
      assert.equal(scan.rootsOffsets.has('inner_val'), false);
    });

    it('preserves hadMemoize opcode when primitive types change during surgical encode', () => {
      const numBuf = SandboxedPickleParser.serializePrimitiveValue(100, true);
      assert.equal(numBuf[numBuf.length - 1], 0x94);

      const boolBuf = SandboxedPickleParser.serializePrimitiveValue(true, true);
      assert.equal(boolBuf[boolBuf.length - 1], 0x94);

      const nullBuf = SandboxedPickleParser.serializePrimitiveValue(null, true);
      assert.equal(nullBuf[nullBuf.length - 1], 0x94);

      const strBuf = SandboxedPickleParser.serializePrimitiveValue('hello', true);
      assert.equal(strBuf[strBuf.length - 1], 0x94);

      // Without memoize
      const unmemoizedNum = SandboxedPickleParser.serializePrimitiveValue(100, false);
      assert.notEqual(unmemoizedNum[unmemoizedNum.length - 1], 0x94);
    });

    it('preserves multi-entry ZIP containers (screenshot.png, json, extra_info, signatures) and performs surgical variable patching', async () => {
      // 1. Build a multi-entry synthetic ZIP matching Ren'Py container structure
      const initialStore = {
        'store.money': 500,
        'store.chapter': 1,
        'store.character_name': 'Protagonist',
      };
      const initialLogPickle = SandboxedPickleParser.serialize([initialStore]);
      const fakeScreenshot = Buffer.from('FAKE_PNG_IMAGE_DATA_BYTES');
      const fakeJson = Buffer.from('{"_version": "1.0", "_save_name": "Test Save"}', 'utf8');
      const fakeExtraInfo = Buffer.from('extra_game_info', 'utf8');
      const fakeRenpyVersion = Buffer.from("Ren'Py 8.3.0", 'utf8');
      const fakeSignatures = Buffer.from('signature test_signature_data\n', 'utf8');

      const originalZip = ZipContainer.buildZip([
        { fileName: 'screenshot.png', data: fakeScreenshot, compressionMethod: 8 },
        { fileName: 'extra_info', data: fakeExtraInfo, compressionMethod: 8 },
        { fileName: 'json', data: fakeJson, compressionMethod: 8 },
        { fileName: 'renpy_version', data: fakeRenpyVersion, compressionMethod: 8 },
        { fileName: 'log', data: initialLogPickle, compressionMethod: 8 },
        { fileName: 'signatures', data: fakeSignatures, compressionMethod: 8 },
      ]);

      // 2. Decode save via YumeEngine
      const decoded = await YumeEngine.decodeSaveFile('renpy-pickle', originalZip);
      assert.equal(decoded.$type, 'RenpySave');
      assert.equal(decoded['store.money'], 500);
      assert.equal(decoded['store.chapter'], 1);
      assert.equal(decoded['store.character_name'], 'Protagonist');

      // 3. Modify existing variable and insert a new variable
      decoded['store.money'] = 999999;
      decoded['store.new_bonus_item'] = 'DragonSword';

      // 4. Encode save with original buffer context
      const modifiedZip = await YumeEngine.encodeSaveFile('renpy-pickle', decoded, {
        options: { originalBuffer: originalZip },
      });

      // 5. Verify all non-log entries are preserved
      const extractedEntries = ZipContainer.extractEntries(modifiedZip);
      const fileNames = extractedEntries.map((e) => e.fileName);
      assert.ok(fileNames.includes('screenshot.png'));
      assert.ok(fileNames.includes('extra_info'));
      assert.ok(fileNames.includes('json'));
      assert.ok(fileNames.includes('renpy_version'));
      assert.ok(fileNames.includes('log'));
      assert.ok(fileNames.includes('signatures'));

      const screenshotEntry = extractedEntries.find((e) => e.fileName === 'screenshot.png')!;
      assert.deepEqual(screenshotEntry.data, fakeScreenshot);
      const jsonEntry = extractedEntries.find((e) => e.fileName === 'json')!;
      assert.deepEqual(jsonEntry.data, fakeJson);

      // 6. Decode modified save and verify variables
      const reDecoded = await YumeEngine.decodeSaveFile('renpy-pickle', modifiedZip);
      assert.equal(reDecoded['store.money'], 999999);
      assert.equal(reDecoded['store.chapter'], 1);
      assert.equal(reDecoded['store.new_bonus_item'], 'DragonSword');
    });

    it('loads, surgically modifies, and verifies real Sukidara save files without corruption', async () => {
      const sukidaraSaveDir = 'D:\\Games\\H Games\\Sukidara-v1.70-pc\\Sukidara-v1.70-pc\\game\\saves';
      const sampleSavePath = path.join(sukidaraSaveDir, '3-4-LT1.save');
      const pythonExe = 'D:\\Games\\H Games\\Sukidara-v1.70-pc\\Sukidara-v1.70-pc\\lib\\py3-windows-x86_64\\python.exe';

      if (!fs.existsSync(sampleSavePath)) {
        return; // Skip if game directory is not mounted on the current machine
      }

      const originalSaveBuf = fs.readFileSync(sampleSavePath);

      // 1. Decode real Ren'Py save
      const decoded = await YumeEngine.decodeSaveFile('renpy-pickle', originalSaveBuf, {
        fileName: '3-4-LT1.save',
        options: { savePath: sampleSavePath },
      });

      assert.equal(decoded.$type, 'RenpySave');
      assert.ok(typeof decoded['store.money'] === 'number');
      const originalMoney = decoded['store.money'];

      // 2. Modify money and insert new variable
      decoded['store.money'] = 987654;
      decoded['store.yumeshelf_test_token'] = 424242;

      // 3. Surgically encode modified save
      const modifiedSaveBuf = await YumeEngine.encodeSaveFile('renpy-pickle', decoded, {
        fileName: '3-4-LT1.save',
        options: { originalBuffer: originalSaveBuf },
      });

      assert.ok(modifiedSaveBuf.length > 30);
      assert.equal(modifiedSaveBuf.readUInt32LE(0), 0x04034b50); // ZIP magic

      // 4. Verify round-trip decoding in YumeEngine
      const reDecoded = await YumeEngine.decodeSaveFile('renpy-pickle', modifiedSaveBuf, {
        fileName: '3-4-LT1.save',
      });
      assert.equal(reDecoded['store.money'], 987654);
      assert.equal(reDecoded['store.yumeshelf_test_token'], 424242);

      // 5. Verify unpickling with Sukidara bundled CPython runtime if available
      if (fs.existsSync(pythonExe)) {
        const tempTestPath = path.join(sukidaraSaveDir, '_headless_test_temp.save');
        try {
          fs.writeFileSync(tempTestPath, modifiedSaveBuf);
          const pyScript = `
import zipfile, pickle, io, sys

with zipfile.ZipFile(r'${tempTestPath.replace(/\\/g, '\\\\')}') as z:
    log_data = z.read('log')

class SafeUnpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if name == 'RevertableList':
            class RL(list):
                def __setstate__(self, s): pass
            return RL
        if name == 'RevertableDict':
            class RD(dict):
                def __setstate__(self, s): pass
            return RD
        if name == 'RevertableSet':
            class RS(set):
                def __setstate__(self, s): pass
            return RS
        class St:
            def __init__(self, *a): pass
            def __setstate__(self, s): pass
        return St

roots, rollback = SafeUnpickler(io.BytesIO(log_data)).load()
assert roots['store.money'] == 987654, f"store.money mismatch: {roots.get('store.money')}"
assert roots['store.yumeshelf_test_token'] == 424242, f"new var mismatch: {roots.get('store.yumeshelf_test_token')}"
print("PYTHON_UNPICKLE_OK")
`;
          const result = child_process.execFileSync(pythonExe, ['-c', pyScript], {
            encoding: 'utf8',
            timeout: 10000,
          });
          assert.ok(result.includes('PYTHON_UNPICKLE_OK'));
        } finally {
          try {
            if (fs.existsSync(tempTestPath)) fs.unlinkSync(tempTestPath);
          } catch {}
        }
      }
    });

    it('loads, surgically modifies, and verifies multi-frame real Sukidara save files (_tracesave-1-LT1.save)', async () => {
      const sukidaraSaveDir = 'D:\\Games\\H Games\\Sukidara-v1.70-pc\\Sukidara-v1.70-pc\\game\\saves';
      const sampleSavePath = path.join(sukidaraSaveDir, '_tracesave-1-LT1.save');
      const pythonExe =
        'D:\\Games\\H Games\\Sukidara-v1.70-pc\\Sukidara-v1.70-pc\\lib\\py3-windows-x86_64\\python.exe';

      if (!fs.existsSync(sampleSavePath)) {
        return; // Skip if game directory is not mounted
      }

      const originalSaveBuf = fs.readFileSync(sampleSavePath);

      // 1. Decode multi-frame save
      const decoded = await YumeEngine.decodeSaveFile('renpy-pickle', originalSaveBuf, {
        fileName: '_tracesave-1-LT1.save',
        options: { savePath: sampleSavePath },
      });

      assert.equal(decoded.$type, 'RenpySave');
      assert.ok(typeof decoded['store.current_inset_id'] === 'number');

      // 2. Modify existing variable in frame 0 and insert new variable before SETITEMS in frame 1
      decoded['store.current_inset_id'] = 777888;
      decoded['store.yumeshelf_multiframe_token'] = 'MultiFrameSuccess';

      // 3. Surgically encode modified save
      const modifiedSaveBuf = await YumeEngine.encodeSaveFile('renpy-pickle', decoded, {
        fileName: '_tracesave-1-LT1.save',
        options: { originalBuffer: originalSaveBuf },
      });

      assert.ok(modifiedSaveBuf.length > 30);
      assert.equal(modifiedSaveBuf.readUInt32LE(0), 0x04034b50);

      // 4. Verify round-trip decoding in YumeEngine
      const reDecoded = await YumeEngine.decodeSaveFile('renpy-pickle', modifiedSaveBuf, {
        fileName: '_tracesave-1-LT1.save',
      });
      assert.equal(reDecoded['store.current_inset_id'], 777888);
      assert.equal(reDecoded['store.yumeshelf_multiframe_token'], 'MultiFrameSuccess');

      // 5. Verify unpickling with Sukidara bundled CPython runtime
      if (fs.existsSync(pythonExe)) {
        const tempTestPath = path.join(sukidaraSaveDir, '_headless_multiframe_temp.save');
        try {
          fs.writeFileSync(tempTestPath, modifiedSaveBuf);
          const pyScript = `
import zipfile, pickle, io, sys

with zipfile.ZipFile(r'${tempTestPath.replace(/\\/g, '\\\\')}') as z:
    log_data = z.read('log')

class SafeUnpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if name == 'RevertableList':
            class RL(list):
                def __setstate__(self, s): pass
            return RL
        if name == 'RevertableDict':
            class RD(dict):
                def __setstate__(self, s): pass
            return RD
        if name == 'RevertableSet':
            class RS(set):
                def __setstate__(self, s): pass
            return RS
        class St:
            def __init__(self, *a): pass
            def __setstate__(self, s): pass
        return St

roots, rollback = SafeUnpickler(io.BytesIO(log_data)).load()
assert roots['store.current_inset_id'] == 777888, f"current_inset_id mismatch: {roots.get('store.current_inset_id')}"
assert roots['store.yumeshelf_multiframe_token'] == 'MultiFrameSuccess', f"new token mismatch: {roots.get('store.yumeshelf_multiframe_token')}"
print("MULTIFRAME_PYTHON_UNPICKLE_OK")
`;
          const result = child_process.execFileSync(pythonExe, ['-c', pyScript], {
            encoding: 'utf8',
            timeout: 10000,
          });
          assert.ok(result.includes('MULTIFRAME_PYTHON_UNPICKLE_OK'));
        } finally {
          try {
            if (fs.existsSync(tempTestPath)) fs.unlinkSync(tempTestPath);
          } catch {}
        }
      }
    });

    it('enforces memory and recursion limit protections', () => {
      // Pickle with infinite nested marks exceeding MAX_STACK_SIZE
      const depth = 25000;
      const stackOverflowBuf = Buffer.alloc(depth + 3);
      stackOverflowBuf[0] = 0x80;
      stackOverflowBuf[1] = 0x02;
      for (let i = 0; i < depth; i++) {
        stackOverflowBuf[2 + i] = 0x28; // MARK
      }
      stackOverflowBuf[depth + 2] = 0x2e; // STOP

      assert.throws(
        () => SandboxedPickleParser.parse(stackOverflowBuf),
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });

    it('decodes large Electric Sheep save (1-3-LT1.save, 5MB log, 1M+ opcodes) with early exit and surgically modifies without corruption', async () => {
      const sheepSaveDir = 'D:\\Games\\H Games\\ElectricSheep-0.8.10-pc\\game\\saves';
      const sampleSavePath = path.join(sheepSaveDir, '1-3-LT1.save');
      const pythonExe = 'D:\\Games\\H Games\\ElectricSheep-0.8.10-pc\\lib\\py3-windows-x86_64\\python.exe';

      if (!fs.existsSync(sampleSavePath)) {
        return; // Skip if game directory is not mounted
      }

      const originalSaveBuf = fs.readFileSync(sampleSavePath);

      // 1. Decode real 5MB save via YumeEngine (must finish quickly via early exit)
      const startTime = Date.now();
      const decoded = await YumeEngine.decodeSaveFile('renpy-pickle', originalSaveBuf, {
        fileName: '1-3-LT1.save',
        options: { savePath: sampleSavePath },
      });
      const decodeDuration = Date.now() - startTime;

      assert.equal(decoded.$type, 'RenpySave');
      assert.ok(typeof decoded['store.nightpasscost'] === 'number');
      assert.ok(decodeDuration < 5000, `Decode took too long: ${decodeDuration}ms`);

      // 2. Modify existing store variable and add a new store variable
      decoded['store.nightpasscost'] = 777888;
      decoded['store.yumeshelf_early_exit_token'] = 'EarlyExitBoostSuccess';

      // 3. Surgically encode modified save
      const modifiedSaveBuf = await YumeEngine.encodeSaveFile('renpy-pickle', decoded, {
        fileName: '1-3-LT1.save',
        options: { originalBuffer: originalSaveBuf },
      });

      assert.ok(modifiedSaveBuf.length > 30);
      assert.equal(modifiedSaveBuf.readUInt32LE(0), 0x04034b50); // ZIP magic

      // 4. Verify round-trip decoding in YumeEngine
      const reDecoded = await YumeEngine.decodeSaveFile('renpy-pickle', modifiedSaveBuf, {
        fileName: '1-3-LT1.save',
      });
      assert.equal(reDecoded['store.nightpasscost'], 777888);
      assert.equal(reDecoded['store.yumeshelf_early_exit_token'], 'EarlyExitBoostSuccess');

      // 5. Verify unpickling with Electric Sheep bundled CPython runtime
      if (fs.existsSync(pythonExe)) {
        const tempTestPath = path.join(sheepSaveDir, '_headless_sheep_test_temp.save');
        try {
          fs.writeFileSync(tempTestPath, modifiedSaveBuf);
          const pyScript = `
import zipfile, pickle, io, sys

with zipfile.ZipFile(r'${tempTestPath.replace(/\\/g, '\\\\')}') as z:
    log_data = z.read('log')

class SafeUnpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if name == 'RevertableList':
            class RL(list):
                def __setstate__(self, s): pass
            return RL
        if name == 'RevertableDict':
            class RD(dict):
                def __setstate__(self, s): pass
            return RD
        if name == 'RevertableSet':
            class RS(set):
                def __setstate__(self, s): pass
            return RS
        class St:
            def __init__(self, *a, **k): pass
            def __setstate__(self, s): pass
        return St

roots, rollback = SafeUnpickler(io.BytesIO(log_data)).load()
assert roots['store.nightpasscost'] == 777888, f"nightpasscost mismatch: {roots.get('store.nightpasscost')}"
assert roots['store.yumeshelf_early_exit_token'] == 'EarlyExitBoostSuccess', f"token mismatch: {roots.get('store.yumeshelf_early_exit_token')}"
print("SHEEP_PYTHON_UNPICKLE_OK")
`;
          const result = child_process.execFileSync(pythonExe, ['-c', pyScript], {
            encoding: 'utf8',
            timeout: 15000,
          });
          assert.ok(result.includes('SHEEP_PYTHON_UNPICKLE_OK'));
        } finally {
          try {
            if (fs.existsSync(tempTestPath)) fs.unlinkSync(tempTestPath);
          } catch {}
        }
      }
    });

    it('supports chunked asynchronous parsing with progress reporting and cancellation', async () => {
      // Create a multi-item pickle buffer
      const testObj = {
        'store.gold': 1000,
        'store.name': 'Alice',
        'store.items': [1, 2, 3],
      };
      const pickleBuf = SandboxedPickleParser.serialize([testObj]);

      const progressSnapshots: any[] = [];
      const parsed = await SandboxedPickleParser.parseAsync(pickleBuf, {
        onProgress: (p) => progressSnapshots.push(p),
      });

      assert.ok(Array.isArray(parsed));
      assert.equal(parsed[0]['store.gold'], 1000);

      // Verify standardized progress format with unit: bytes
      if (progressSnapshots.length > 0) {
        const last = progressSnapshots[progressSnapshots.length - 1];
        assert.equal(typeof last.current, 'number');
        assert.equal(typeof last.total, 'number');
        assert.equal(typeof last.percent, 'number');
        assert.equal(last.unit, 'bytes');
        assert.equal(last.pos, last.current);
        assert.equal(last.totalBytes, last.total);
      }

      // Verify cancellation
      await assert.rejects(
        async () => {
          await SandboxedPickleParser.parseAsync(pickleBuf, {
            shouldCancel: () => true,
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.ok(err.message.includes('cancelled'));
          return true;
        }
      );
    });

    it('enforces staleness timeout when parsing stalls without byte progress', async () => {
      const infiniteLoopBuf = Buffer.from([0x80, 0x02, 0x7d, 0x2e]);
      await assert.rejects(
        async () => {
          await SandboxedPickleParser.parseAsync(infiniteLoopBuf, {
            stalenessTimeoutMs: -1, // Force immediate staleness timeout
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.ok(err.message.includes('stalled'));
          return true;
        }
      );
    });

    it('early exits cleanly without parsing trailing rollback log even when globals or instances precede roots dict', () => {
      // Stream structure: PROTO 2, GLOBAL foo.bar, MARK, POP_MARK, EMPTY_DICT (roots), MARK, 'store.key', 123, SETITEMS, trailing unpickled opcodes
      const prefixOpcodes = [
        0x80, 0x02,
        0x63, ...Buffer.from('foo\nbar\n', 'latin1'), // GLOBAL foo.bar
        0x28, // MARK
        0x31, // POP_MARK
        0x7d, // EMPTY_DICT (roots dict)
        0x28, // MARK (roots dict items)
        0x58, 0x09, 0x00, 0x00, 0x00, ...Buffer.from('store.key'), // BINUNICODE
        0x4b, 0x7b, // BININT1 123
        0x75, // SETITEMS
      ];
      // Append 1,000 POP opcodes to simulate a large trailing rollback history
      const trailing = new Array(1000).fill(0x30);
      const fullStream = Buffer.concat([
        Buffer.from(prefixOpcodes),
        Buffer.from(trailing),
        Buffer.from([0x2e]), // STOP
      ]);

      // Verify early exit extracts roots dict immediately
      const parsed = SandboxedPickleParser.parse(fullStream, { earlyExitRoots: true });
      assert.ok(parsed && typeof parsed === 'object');
      assert.equal(parsed['store.key'], 123);

      // Verify scanRootsOffsets correctly identifies rootsOffsets and setitemsPos
      const scan = SandboxedPickleParser.scanRootsOffsets(fullStream);
      assert.notEqual(scan.setitemsPos, -1);
      assert.ok(scan.rootsOffsets.has('store.key'));
      assert.equal(scan.rootsOffsets.get('store.key')?.oldVal, 123);
    });

    it('supports context.options.earlyExit to choose between fast early exit and full rollback parsing', async () => {
      // Stream: PROTO 2, EMPTY_DICT (roots), MARK, 'store.val', 10, SETITEMS, trailing MARK/POP_MARK pairs, STOP
      const trailing = [];
      for (let i = 0; i < 500; i++) {
        trailing.push(0x28, 0x31); // MARK (0x28), POP_MARK (0x31)
      }
      const stream = Buffer.concat([
        Buffer.from([0x80, 0x02, 0x7d, 0x28]),
        Buffer.from([0x58, 0x09, 0x00, 0x00, 0x00]),
        Buffer.from('store.val'),
        Buffer.from([0x4b, 0x0a]),
        Buffer.from([0x75]),
        Buffer.from(trailing),
        Buffer.from([0x2e]), // STOP
      ]);

      // 1. Default (earlyExit: true) fast path with progress completion reporting
      let defaultProgressCalled = false;
      const decodedDefault = await RenpyPickleSaveCodec.decode(stream, {
        fileName: 'test.save',
        options: {
          onProgress: (p) => {
            defaultProgressCalled = true;
            assert.equal(p.unit, 'bytes');
            assert.equal(p.percent, 100);
          },
        },
      });
      assert.equal(decodedDefault['store.val'], 10);
      assert.ok(defaultProgressCalled);

      // 2. Explicit earlyExit: true
      const decodedEarly = await RenpyPickleSaveCodec.decode(stream, {
        fileName: 'test.save',
        options: { earlyExit: true },
      });
      assert.equal(decodedEarly['store.val'], 10);

      // 3. Explicit earlyExit: false parses full history, reports progress, and exposes _rollback non-enumerably
      const streamWithRollback = Buffer.concat([
        Buffer.from([0x80, 0x02, 0x28]), // PROTO 2, MARK
        Buffer.from([0x7d, 0x28, 0x58, 0x09, 0x00, 0x00, 0x00]),
        Buffer.from('store.val'),
        Buffer.from([0x4b, 0x0a, 0x75]), // SETITEMS for roots
        Buffer.from([0x58, 0x08, 0x00, 0x00, 0x00]),
        Buffer.from('rollback'), // second item in tuple: rollback history
        Buffer.from([0x74, 0x2e]), // TUPLE, STOP
      ]);

      let progressReported = false;
      const decodedFull = await RenpyPickleSaveCodec.decode(streamWithRollback, {
        fileName: 'test.save',
        options: {
          earlyExit: false,
          onProgress: (p) => {
            progressReported = true;
            assert.equal(p.unit, 'bytes');
          },
        },
      });
      assert.equal(decodedFull['store.val'], 10);
      assert.ok(progressReported);
      assert.equal((decodedFull as any)._rollback, 'rollback');
      assert.equal(Object.keys(decodedFull).includes('_rollback'), false);
    });

    it('configures staleness timeout via context.options.stalenessTimeoutMs and does not hardcode 10s', async () => {
      const infiniteLoopBuf = Buffer.from([0x80, 0x02, 0x7d, 0x2e]);

      // 1. When stalenessTimeoutMs is configured with earlyExit: false
      await assert.rejects(
        async () => {
          await RenpyPickleSaveCodec.decode(infiniteLoopBuf, {
            fileName: 'test.save',
            options: { earlyExit: false, stalenessTimeoutMs: -1 },
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.ok(err.message.includes('stalled'));
          return true;
        }
      );

      // 2. When stalenessTimeoutMs is configured with earlyExit: true (default) - must NOT swallow stall error
      await assert.rejects(
        async () => {
          await RenpyPickleSaveCodec.decode(infiniteLoopBuf, {
            fileName: 'test.save',
            options: { earlyExit: true, stalenessTimeoutMs: -1 },
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.ok(err.message.includes('stalled'));
          return true;
        }
      );

      // 3. When custom stalenessTracker instance is provided via context.options
      const customTracker = new StalenessTracker({
        timeoutMs: -1,
        operationName: 'CustomRenpyTracker',
      });
      await assert.rejects(
        async () => {
          await RenpyPickleSaveCodec.decode(infiniteLoopBuf, {
            fileName: 'test.save',
            options: { stalenessTracker: customTracker },
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.ok(err.message.includes('CustomRenpyTracker stalled'));
          return true;
        }
      );

      // 4. When custom stalenessTracker has custom formatErrorMessage without 'stalled', it aborts earlyExit directly
      let earlyUpdateCount = 0;
      const customFormatTracker = new StalenessTracker({
        timeoutMs: -1,
        operationName: 'NonStalledCustomTracker',
        formatErrorMessage: () => 'Watchdog timeout triggered',
      });
      const origUpdate = customFormatTracker.update.bind(customFormatTracker);
      customFormatTracker.update = function(pos, now) {
        earlyUpdateCount++;
        return origUpdate(pos, now);
      };

      await assert.rejects(
        async () => {
          await RenpyPickleSaveCodec.decode(infiniteLoopBuf, {
            fileName: 'test.save',
            options: { stalenessTracker: customFormatTracker },
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.equal(err.message, 'Watchdog timeout triggered');
          assert.equal(earlyUpdateCount, 1, 'Must abort directly on earlyExit without redundant fallback parse');
          assert.equal(customFormatTracker.isStale, true);
          return true;
        }
      );

      // 5. In decodeSync with custom errorFactory, it aborts earlyExit directly
      let syncUpdateCount = 0;
      const syncCustomTracker = new StalenessTracker({
        timeoutMs: -1,
        operationName: 'SyncCustomTracker',
        errorFactory: (ms, op, unit) =>
          new SaveCodecError(`Custom watchdog halted on ${unit}`, 'PARSE_FAILED'),
      });
      const origSyncUpdate = syncCustomTracker.update.bind(syncCustomTracker);
      syncCustomTracker.update = function(pos, now) {
        syncUpdateCount++;
        return origSyncUpdate(pos, now);
      };

      assert.throws(
        () => {
          RenpyPickleSaveCodec.decodeSync(infiniteLoopBuf, {
            fileName: 'test.save',
            options: { stalenessTracker: syncCustomTracker },
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.equal(err.message, 'Custom watchdog halted on unit');
          assert.equal(syncUpdateCount, 1, 'Must abort directly on decodeSync earlyExit');
          assert.equal(syncCustomTracker.isStale, true);
          return true;
        }
      );

      // 6. When stalenessTimeoutMs is undefined, it does not fail with stalled error
      const validBuf = Buffer.from([0x80, 0x02, 0x7d, 0x2e]);
      const result = await RenpyPickleSaveCodec.decode(validBuf, {
        fileName: 'test.save',
        // No stalenessTimeoutMs provided -> no hardcoded 10s timeout enforced
      });
      assert.ok(result && result.$type === 'RenpySave');
    });

    it('throws typed SaveCodecError(PARSE_FAILED) on truncated pickle buffers without leaking RangeError', async () => {
      // 1. Truncated 4-byte int opcode (0x4a)
      const truncatedIntBuf = Buffer.from([0x80, 0x02, 0x4a, 0x01]);
      assert.throws(
        () => SandboxedPickleParser.parse(truncatedIntBuf),
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.ok(err.message.includes('Corrupted or truncated'));
          return true;
        }
      );

      // 2. Truncated frame header (0x95) in parseAsync
      const truncatedFrameBuf = Buffer.from([0x80, 0x04, 0x95, 0x01]);
      await assert.rejects(
        async () => {
          await SandboxedPickleParser.parseAsync(truncatedFrameBuf);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );

      // 3. Truncated frame header in scanRootsOffsets
      assert.throws(
        () => SandboxedPickleParser.scanRootsOffsets(truncatedFrameBuf),
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );

      // 4. decodeSaveFile facade rejects with SaveCodecError(PARSE_FAILED)
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('renpy-pickle', truncatedIntBuf);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          return true;
        }
      );
    });

    it('preserves Python 2 opcode parity by encoding strings with BINUNICODE (0x58) in Protocol 2 streams', () => {
      // serialize outputs Protocol 2 stream without Protocol 4 opcode 0x8c
      const serialized = SandboxedPickleParser.serialize([{ 'store.short': 'abc' }]);
      assert.equal(serialized[0], 0x80);
      assert.equal(serialized[1], 0x02);
      // Opcode 0x8c (SHORT_BINUNICODE) must NOT appear in protocol 2 stream
      assert.equal(serialized.indexOf(0x8c), -1);
      // Opcode 0x58 (BINUNICODE) must be used
      assert.notEqual(serialized.indexOf(0x58), -1);

      // Verify decodeSync parses it correctly
      const decodedSync = RenpyPickleSaveCodec.decodeSync(serialized);
      assert.equal(decodedSync['store.short'], 'abc');
    });

    it('supports decodeSync with cooperative cancellation', () => {
      const testBuf = SandboxedPickleParser.serialize([{ 'store.money': 500 }]);
      assert.throws(
        () => {
          RenpyPickleSaveCodec.decodeSync(testBuf, {
            options: { shouldCancel: () => true },
          });
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.ok(err.message.includes('cancelled'));
          return true;
        }
      );
    });
  });

  describe('RPG Developer Bakin Codec (bakin-sgs)', () => {
    it('throws SaveCodecError("UNSUPPORTED_FORMAT") on decode and encode', async () => {
      const dummyBuf = Buffer.from('BAKIN_SGS_DATA');

      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('bakin-sgs', dummyBuf);
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'UNSUPPORTED_FORMAT');
          return true;
        }
      );

      await assert.rejects(
        async () => {
          await YumeEngine.encodeSaveFile('bakin-sgs', {});
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'UNSUPPORTED_FORMAT');
          return true;
        }
      );
    });
  });

  describe('YumeEngine Automatic Strategy Matching via fileName Context', () => {
    it('dispatches to correct codec based on fileName extension', async () => {
      // .rpgsave
      const mvBuf = Buffer.from(LZString.compressToBase64(JSON.stringify({ gold: 100 })), 'utf8');
      const decodedMv = await YumeEngine.decodeSaveFile('', mvBuf, { fileName: 'file1.rpgsave' });
      assert.equal(decodedMv.gold, 100);

      // .save (Ren'Py)
      const renpyBuf = RenpyPickleSaveCodec.encode({ 'store.val': 42 });
      const decodedRenpy = await YumeEngine.decodeSaveFile('', renpyBuf, { fileName: '1-1-LT1.save' });
      assert.equal(decodedRenpy['store.val'], 42);

      // unknown strategy throws UNSUPPORTED_FORMAT
      await assert.rejects(
        async () => {
          await YumeEngine.decodeSaveFile('non_existent_engine_strategy', Buffer.from('data'));
        },
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'UNSUPPORTED_FORMAT');
          return true;
        }
      );
    });

    it('detectSaveStrategy correctly identifies canonical strategy IDs', () => {
      assert.equal(YumeEngine.detectSaveStrategy('file.rpgsave'), 'rpg-maker-mv');
      assert.equal(YumeEngine.detectSaveStrategy('C:\\Games\\save\\file.RPGSAVE'), 'rpg-maker-mv');
      assert.equal(YumeEngine.detectSaveStrategy('save01.rmmzsave'), 'rpg-maker-mz');
      assert.equal(YumeEngine.detectSaveStrategy('SaveData01.sav'), 'wolf-sav');
      assert.equal(YumeEngine.detectSaveStrategy('1-LT1.save'), 'renpy-pickle');
      assert.equal(YumeEngine.detectSaveStrategy('slot1.sgs'), 'bakin-sgs');
      assert.equal(YumeEngine.detectSaveStrategy('GameSave.bin'), 'unity-binary-formatter');
      assert.equal(YumeEngine.detectSaveStrategy('savedata0.json'), 'keyed-json');
      assert.equal(YumeEngine.detectSaveStrategy('config.json'), 'pure-json');
      assert.equal(YumeEngine.detectSaveStrategy('save_01.json'), 'pure-json');

      // Invalid / unsupported
      assert.equal(YumeEngine.detectSaveStrategy(''), null);
      assert.equal(YumeEngine.detectSaveStrategy('   '), null);
      assert.equal(YumeEngine.detectSaveStrategy(null as any), null);
      assert.equal(YumeEngine.detectSaveStrategy(undefined as any), null);
      assert.equal(YumeEngine.detectSaveStrategy('game.exe'), null);
      assert.equal(YumeEngine.detectSaveStrategy('screenshot.png'), null);
    });

    it('isSupportedSaveFile returns true for supported formats and false otherwise', () => {
      assert.equal(YumeEngine.isSupportedSaveFile('save.rmmzsave'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.rpgsave'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.sav'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.save'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.sgs'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.bin'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.json'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('savedata.json'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.sol'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('save.es3'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('Save01.rxdata'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('Save01.rvdata'), true);
      assert.equal(YumeEngine.isSupportedSaveFile('Save01.rvdata2'), true);

      assert.equal(YumeEngine.isSupportedSaveFile('save.txt'), false);
      assert.equal(YumeEngine.isSupportedSaveFile('save.dat'), false);
      assert.equal(YumeEngine.isSupportedSaveFile(''), false);
    });

    it('listSupportedSaveExtensions returns sorted canonical extension list', () => {
      const extensions = YumeEngine.listSupportedSaveExtensions();
      assert.deepEqual(extensions, [
        '.bin',
        '.es3',
        '.json',
        '.rmmzsave',
        '.rpgsave',
        '.rvdata',
        '.rvdata2',
        '.rxdata',
        '.sav',
        '.save',
        '.sgs',
        '.sol',
      ]);
    });

    it('isCandidateSaveFile recognizes extensionless Unity ES3 files and rejects non-saves', () => {
      assert.equal(YumeEngine.isCandidateSaveFile('save.es3'), true);
      assert.equal(
        YumeEngine.isCandidateSaveFile('GameSaveSlot_0', Buffer.from('{"hp":100}', 'utf8'), {
          engine: 'unity',
          byteLength: 10,
        }),
        true
      );
      assert.equal(
        YumeEngine.isCandidateSaveFile('GameSaveSlot_0', Buffer.from([0x1f, 0x8b, 0x08, 0x00]), {
          engine: 'unity',
          byteLength: 40,
        }),
        true
      );
      assert.equal(
        YumeEngine.isCandidateSaveFile('GameSaveSlot_0', Buffer.alloc(32, 0xff), {
          engine: 'unity',
          byteLength: 48,
        }),
        true
      );
      // Reject non-unity engine, hidden files, files with non-save extensions, plain README, 17-byte blob
      assert.equal(
        YumeEngine.isCandidateSaveFile('GameSaveSlot_0', Buffer.from('{"hp":100}', 'utf8'), {
          engine: 'rpgmaker',
          byteLength: 10,
        }),
        false
      );
      assert.equal(
        YumeEngine.isCandidateSaveFile('.DS_Store', Buffer.alloc(32, 0xff), {
          engine: 'unity',
          byteLength: 32,
        }),
        false
      );
      assert.equal(
        YumeEngine.isCandidateSaveFile('Player.log', Buffer.from('{"hp":100}', 'utf8'), {
          engine: 'unity',
          byteLength: 10,
        }),
        false
      );
      assert.equal(
        YumeEngine.isCandidateSaveFile('README', Buffer.from('This is a 48-byte plain text readme file here!!', 'utf8'), {
          engine: 'unity',
          byteLength: 47,
        }),
        false
      );
      assert.equal(
        YumeEngine.isCandidateSaveFile('blob', Buffer.alloc(17, 0xff), {
          engine: 'unity',
          byteLength: 17,
        }),
        false
      );
    });
  });

  describe('StalenessTracker Reusable Utility (@yumeshelf/engine)', () => {
    it('initializes with default options or number', () => {
      const tracker1 = new StalenessTracker();
      assert.equal(tracker1.isEnabled, false);
      assert.equal(tracker1.timeoutMs, undefined);
      assert.equal(tracker1.operationName, 'Operation');
      assert.equal(tracker1.lastPos, 0);

      const tracker2 = new StalenessTracker(5000);
      assert.equal(tracker2.isEnabled, true);
      assert.equal(tracker2.timeoutMs, 5000);
      assert.equal(tracker2.operationName, 'Operation');

      const tracker3 = new StalenessTracker({ timeoutMs: 10000, operationName: 'Pickle parser' });
      assert.equal(tracker3.isEnabled, true);
      assert.equal(tracker3.timeoutMs, 10000);
      assert.equal(tracker3.operationName, 'Pickle parser');
    });

    it('advances position and updates timestamp on positive progress', () => {
      const tracker = new StalenessTracker({ timeoutMs: 5000 });
      const initialTime = tracker.lastTime;
      tracker.update(100, initialTime + 1000);
      assert.equal(tracker.lastPos, 100);
      assert.equal(tracker.lastTime, initialTime + 1000);

      tracker.update(200, initialTime + 2000);
      assert.equal(tracker.lastPos, 200);
      assert.equal(tracker.lastTime, initialTime + 2000);
    });

    it('throws StalenessError when progress stalls beyond timeoutMs', () => {
      const tracker = new StalenessTracker({ timeoutMs: 2000, operationName: 'Save codec' });
      const baseTime = 10000;
      tracker.reset(50, baseTime);

      // Same position, within timeout -> no throw
      tracker.update(50, baseTime + 1500);

      // Same position, exceeds timeout -> throws
      assert.throws(
        () => tracker.update(50, baseTime + 2500),
        (err: any) => {
          assert.ok(err instanceof StalenessError);
          assert.equal(err.name, 'StalenessError');
          assert.ok(err.message.includes('Save codec stalled'));
          assert.ok(err.message.includes('2s'));
          return true;
        }
      );
    });

    it('triggers immediately when timeoutMs <= 0 and no progress is made even in the same millisecond', () => {
      const tracker = new StalenessTracker({ timeoutMs: 0 });
      assert.throws(
        () => tracker.update(0, tracker.lastTime),
        (err: any) => {
          assert.ok(err instanceof StalenessError);
          assert.equal(err.name, 'StalenessError');
          assert.ok(err.message.includes('stalled (no unit progress detected)'));
          return true;
        }
      );
    });

    it('supports custom unit option in StalenessTrackerOptions', () => {
      const tracker = new StalenessTracker({
        timeoutMs: 1000,
        operationName: 'RecordProcessor',
        unit: 'records',
      });
      assert.equal(tracker.unit, 'records');
      assert.throws(
        () => tracker.update(0, tracker.lastTime + 1500),
        (err: any) => {
          assert.ok(err instanceof StalenessError);
          assert.equal(err.name, 'StalenessError');
          assert.ok(err.message.includes('RecordProcessor stalled (no records progress for 1s)'));
          return true;
        }
      );
    });

    it('does not throw when disabled (timeoutMs undefined)', () => {
      const tracker = new StalenessTracker();
      tracker.update(0, tracker.lastTime + 999999);
      assert.equal(tracker.lastPos, 0);
    });

    it('supports custom formatErrorMessage callback', () => {
      const tracker = new StalenessTracker({
        timeoutMs: 1000,
        operationName: 'CustomOp',
        formatErrorMessage: (timeout, op) => `Custom error: ${op} timed out after ${timeout}ms`,
      });
      assert.throws(
        () => tracker.update(0, tracker.lastTime + 2000),
        (err: any) => {
          assert.ok(err instanceof StalenessError);
          assert.equal(err.name, 'StalenessError');
          assert.equal(err.message, 'Custom error: CustomOp timed out after 1000ms');
          return true;
        }
      );
    });

    it('supports custom errorFactory callback to throw domain-specific errors', () => {
      const tracker = new StalenessTracker({
        timeoutMs: 1000,
        operationName: 'Pickle parser',
        unit: 'item',
        errorFactory: (timeoutMs, operationName, unit) =>
          new SaveCodecError(
            `Custom error: ${operationName} stalled on ${unit} (${timeoutMs}ms)`,
            'PARSE_FAILED'
          ),
      });
      assert.throws(
        () => tracker.update(0, tracker.lastTime + 2000),
        (err: any) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'PARSE_FAILED');
          assert.equal(err.message, 'Custom error: Pickle parser stalled on item (1000ms)');
          return true;
        }
      );
    });

    it('tracks isStale state and clears on reset', () => {
      const tracker = new StalenessTracker({ timeoutMs: 1000 });
      assert.equal(tracker.isStale, false);

      tracker.update(10, 1000);
      assert.equal(tracker.isStale, false);

      assert.throws(() => tracker.update(10, 3000));
      assert.equal(tracker.isStale, true);

      tracker.reset(0, 4000);
      assert.equal(tracker.isStale, false);
    });

    it('passes unit to formatErrorMessage callback', () => {
      const tracker = new StalenessTracker({
        timeoutMs: 1000,
        operationName: 'BatchWorker',
        unit: 'frames',
        formatErrorMessage: (timeoutMs, operationName, unit) =>
          `Halt: ${operationName} stalled on ${unit} (${timeoutMs}ms)`,
      });
      assert.throws(
        () => tracker.update(0, tracker.lastTime + 1500),
        (err: any) => {
          assert.ok(err instanceof StalenessError);
          assert.equal(err.message, 'Halt: BatchWorker stalled on frames (1000ms)');
          return true;
        }
      );
    });

    it('exports StalenessTracker, StalenessError, and defaultStalenessErrorMessage as runtime values from types entrypoint', async () => {
      const typesModule = await import('../dist/types.js');
      assert.equal(typeof typesModule.StalenessTracker, 'function');
      assert.equal(typeof typesModule.StalenessError, 'function');
      assert.equal(typeof typesModule.defaultStalenessErrorMessage, 'function');
      assert.equal(typeof typesModule.SaveCodecError, 'function');

      const instantiatedFromTypes = new typesModule.StalenessTracker({ timeoutMs: 500 });
      assert.equal(instantiatedFromTypes.timeoutMs, 500);
      assert.equal(instantiatedFromTypes.isStale, false);
    });

    it('resets progress position and timestamp', () => {
      const tracker = new StalenessTracker(5000);
      tracker.update(500, 12345);
      assert.equal(tracker.lastPos, 500);
      assert.equal(tracker.lastTime, 12345);

      tracker.reset(0, 50000);
      assert.equal(tracker.lastPos, 0);
      assert.equal(tracker.lastTime, 50000);
    });
  });
});
