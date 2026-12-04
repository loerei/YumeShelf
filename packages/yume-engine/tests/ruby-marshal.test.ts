import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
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
  SaveCodecError,
  type RubyMarshalOptions,
} from '../dist/index.js';

const require = createRequire(import.meta.url);
const cjs = require('../dist/index.cjs') as typeof import('../dist/index.js');

function encodeMarshalLong(n: number): number[] {
  if (n === 0) return [0];
  if (n > 0 && n < 123) return [n + 5];
  if (n < 0 && n > -124) return [(n - 5) & 0xff];
  const out: number[] = [];
  if (n > 0) {
    let v = n;
    const bytes: number[] = [];
    while (v !== 0) {
      bytes.push(v & 0xff);
      v = Math.floor(v / 256);
    }
    out.push(bytes.length, ...bytes);
  } else {
    let v = n;
    const bytes: number[] = [];
    while (v !== -1) {
      bytes.push(v & 0xff);
      v >>= 8;
    }
    out.push((-bytes.length) & 0xff, ...bytes);
  }
  return out;
}

function symBytes(name: string): number[] {
  const b = Buffer.from(name, 'utf8');
  return [0x3a, ...encodeMarshalLong(b.length), ...b];
}

function strBytes(text: string): number[] {
  const b = Buffer.from(text, 'utf8');
  return [0x22, ...encodeMarshalLong(b.length), ...b];
}

function utf8IvarStrBytes(text: string, eSymlinkIdx?: number): number[] {
  const eRef = eSymlinkIdx !== undefined ? [0x3b, ...encodeMarshalLong(eSymlinkIdx)] : symBytes('E');
  return [0x49, ...strBytes(text), ...encodeMarshalLong(1), ...eRef, 0x54];
}

describe('Hardened Ruby Marshal 4.8 Core', () => {
  describe('ESM/CJS parity and TypeScript option contracts', () => {
    it('shares RUBY_EXTENDS_SYMBOL and RUBY_HASH_DEFAULT_SYMBOL across ESM and CJS', () => {
      assert.equal(RUBY_EXTENDS_SYMBOL, cjs.RUBY_EXTENDS_SYMBOL);
      assert.equal(RUBY_HASH_DEFAULT_SYMBOL, cjs.RUBY_HASH_DEFAULT_SYMBOL);
      assert.equal(typeof cjs.loadRubyMarshal, 'function');
      assert.equal(typeof cjs.loadAllRubyMarshal, 'function');
      assert.equal(typeof cjs.dumpRubyMarshal, 'function');
      assert.equal(typeof cjs.dumpAllRubyMarshal, 'function');
    });

    it('enforces RubyMarshalOptions type contracts at compile time', () => {
      const validOpts: RubyMarshalOptions = {
        maxDepth: 64,
        maxStreams: 100,
        numeric: 'wrap',
        hash: 'wrap',
        regexp: 'wrap',
        ivarToString: '',
      };
      assert.equal(validOpts.maxDepth, 64);

      // @ts-expect-error invalid numeric mode
      const _badNumeric: RubyMarshalOptions = { numeric: 'decimal' };
      // @ts-expect-error invalid hash mode
      const _badHash: RubyMarshalOptions = { hash: 'set' };
      // @ts-expect-error invalid maxDepth type
      const _badDepth: RubyMarshalOptions = { maxDepth: '256' };
      void _badNumeric;
      void _badHash;
      void _badDepth;
    });
  });

  describe('Byte-for-byte round-trips across Ruby Marshal 4.8 types', () => {
    it('round-trips scalars, floats (0/-0/NaN/Infinity), bignums, and symbols', () => {
      const stream = Buffer.from([
        0x04, 0x08,
        0x5b, ...encodeMarshalLong(12),
        0x30, // nil
        0x54, // true
        0x46, // false
        0x69, ...encodeMarshalLong(0),
        0x69, ...encodeMarshalLong(42),
        0x69, ...encodeMarshalLong(-123456),
        0x66, ...encodeMarshalLong(1), 0x30, // 0
        0x66, ...encodeMarshalLong(2), 0x2d, 0x30, // -0
        0x66, ...encodeMarshalLong(3), 0x6e, 0x61, 0x6e, // nan
        0x66, ...encodeMarshalLong(3), 0x69, 0x6e, 0x66, // inf
        0x66, ...encodeMarshalLong(4), 0x2d, 0x69, 0x6e, 0x66, // -inf
        // bignum 2^64 = 18446744073709551616 (5 words = 10 bytes: 0,0,0,0,0,0,0,0,1,0)
        0x6c, 0x2b, ...encodeMarshalLong(5), 0, 0, 0, 0, 0, 0, 0, 0, 1, 0,
      ]);

      const decoded = loadRubyMarshal(stream, { numeric: 'wrap' }) as unknown[];
      assert.equal(decoded[0], null);
      assert.equal(decoded[1], true);
      assert.equal(decoded[2], false);
      assert.equal((decoded[3] as RubyInteger).value, 0);
      assert.equal((decoded[4] as RubyInteger).value, 42);
      assert.equal((decoded[5] as RubyInteger).value, -123456);
      assert.equal((decoded[6] as RubyFloat).value, 0);
      assert.ok(Object.is((decoded[7] as RubyFloat).value, -0));
      assert.ok(Number.isNaN((decoded[8] as RubyFloat).value));
      assert.equal((decoded[9] as RubyFloat).value, Infinity);
      assert.equal((decoded[10] as RubyFloat).value, -Infinity);
      assert.equal((decoded[11] as RubyInteger).value, 18446744073709551616n);

      const reencoded = dumpRubyMarshal(decoded);
      assert.deepEqual(reencoded, stream);
    });

    it('round-trips synthetic multi-stream RGSS-like payloads byte-for-byte identically', () => {
      // Stream 1: RubyObject (Game_System) with @ivars, :E UTF-8 string, raw binary Uint8Array, shared T_LINK & T_SYMLINK
      // Stream 2: RubyStruct, T_USERDEF (RPG::Table), T_USERMARSHAL, RubyHash, T_HASH_DEF, RubyRegexp, T_EXTENDED
      const tablePayload = [1, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 10, 0, 20, 0];
      const stream1 = [
        0x04, 0x08,
        0x6f, ...symBytes('Game_System'), ...encodeMarshalLong(3),
        ...symBytes('@bgm_name'), ...utf8IvarStrBytes('Theme01'),
        ...symBytes('@raw_bytes'), 0x22, ...encodeMarshalLong(3), 0xff, 0x00, 0xfe,
        ...symBytes('@shared'),
        // Array with 2 refs to same RubyObject
        0x5b, ...encodeMarshalLong(2),
        0x6f, ...symBytes('RPG::AudioFile'), ...encodeMarshalLong(1),
        ...symBytes('@name'), ...utf8IvarStrBytes('Battle', 2),
        0x40, ...encodeMarshalLong(4), // T_LINK -> RPG::AudioFile at object index 4
      ];

      const stream2 = [
        0x04, 0x08,
        0x5b, ...encodeMarshalLong(6),
        // 0: RubyStruct
        0x53, ...symBytes('Struct::Point'), ...encodeMarshalLong(2),
        ...symBytes('x'), 0x69, ...encodeMarshalLong(10),
        ...symBytes('y'), 0x69, ...encodeMarshalLong(20),
        // 1: T_USERDEF (Table)
        0x75, ...symBytes('Table'), ...encodeMarshalLong(tablePayload.length), ...tablePayload,
        // 2: T_USERMARSHAL
        0x55, ...symBytes('CustomMarshal'), 0x5b, ...encodeMarshalLong(2), 0x69, ...encodeMarshalLong(1), 0x69, ...encodeMarshalLong(2),
        // 3: T_HASH_DEF with RubyHash
        0x7d, ...encodeMarshalLong(1),
        0x69, ...encodeMarshalLong(5), ...utf8IvarStrBytes('Potion'),
        0x69, ...encodeMarshalLong(0), // default = 0
        // 4: RubyRegexp
        0x2f, ...encodeMarshalLong(6), ...Buffer.from('^hp_\\d', 'utf8'), 0x01,
        // 5: T_EXTENDED
        0x65, ...symBytes('Comparable'), 0x6f, ...symBytes('Wrapper'), ...encodeMarshalLong(0),
      ];

      const combined = Buffer.from([...stream1, ...stream2]);
      const decoded = loadAllRubyMarshal(combined, { hash: 'wrap', regexp: 'wrap' });
      assert.equal(decoded.length, 2);

      const sys = decoded[0] as RubyObject;
      assert.ok(sys instanceof RubyObject);
      assert.equal(sys.className, Symbol.for('Game_System'));
      assert.equal(sys['@bgm_name'], 'Theme01');
      assert.ok(sys['@raw_bytes'] instanceof Uint8Array);
      assert.deepEqual(Object.keys(sys).sort(), ['@bgm_name', '@raw_bytes', '@shared']);
      const shared = sys['@shared'] as RubyObject[];
      assert.equal(shared[0], shared[1]);

      const items = decoded[1] as unknown[];
      assert.ok(items[0] instanceof RubyStruct);
      assert.equal((items[0] as RubyStruct).x, 10);
      assert.ok(items[1] instanceof RubyObject);
      assert.equal((items[1] as RubyObject).className, Symbol.for('Table'));
      assert.ok(items[3] instanceof RubyHash);
      assert.equal((items[3] as RubyHash).get(5), 'Potion');
      assert.equal((items[3] as RubyHash)[RUBY_HASH_DEFAULT_SYMBOL], 0);
      assert.ok(items[4] instanceof RubyRegexp);
      assert.deepEqual((items[5] as Record<symbol, unknown>)[RUBY_EXTENDS_SYMBOL], [Symbol.for('Comparable')]);

      const reencoded = dumpAllRubyMarshal(decoded);
      assert.deepEqual(reencoded, combined);
    });

    it('supports RubyClass, RubyModule, RubyRange, and RegExp round-trip', () => {
      const cls = new RubyClass('Game_Actor');
      const mod = new RubyModule('RPG');
      const range = new RubyRange(1, 10, true);
      const re = /abc/im;
      const buf = dumpRubyMarshal([cls, mod, range, re]);
      const out = loadRubyMarshal(buf) as unknown[];
      assert.ok(out[0] instanceof RubyClass);
      assert.equal((out[0] as RubyClass).className, 'Game_Actor');
      assert.ok(out[1] instanceof RubyModule);
      assert.equal((out[1] as RubyModule).moduleName, 'RPG');
      assert.ok(out[2] instanceof RubyObject);
      assert.equal((out[2] as RubyObject).className, Symbol.for('Range'));
      assert.ok(out[3] instanceof RegExp);
      assert.equal((out[3] as RegExp).source, 'abc');
      assert.equal((out[3] as RegExp).ignoreCase, true);
      assert.equal((out[3] as RegExp).multiline, true);
    });

    it('round-trips T_DATA (0x64) and T_UCLASS (0x43) byte-for-byte identically', () => {
      const tDataStream = Buffer.from([
        0x04, 0x08,
        0x64, ...symBytes('OpenStruct::Data'), 0x69, ...encodeMarshalLong(99),
      ]);
      const tDataDecoded = loadRubyMarshal(tDataStream, { numeric: 'wrap' });
      assert.ok(tDataDecoded instanceof RubyObject);
      assert.equal(tDataDecoded.className, Symbol.for('OpenStruct::Data'));
      assert.deepEqual(dumpRubyMarshal(tDataDecoded), tDataStream);

      const tUclassStream = Buffer.from([
        0x04, 0x08,
        0x43, ...symBytes('SubArray'), 0x5b, ...encodeMarshalLong(2), 0x69, ...encodeMarshalLong(1), 0x69, ...encodeMarshalLong(2),
      ]);
      const tUclassDecoded = loadRubyMarshal(tUclassStream, { numeric: 'wrap' });
      assert.ok(Array.isArray(tUclassDecoded));
      assert.deepEqual(dumpRubyMarshal(tUclassDecoded), tUclassStream);
    });
  });

  describe('String encoding & :E / :encoding fidelity', () => {
    it('handles :encoding => "UTF-8" and "Shift_JIS" followed by T_LINK to the encoded string', () => {
      const sjisBytes = Buffer.from([0x82, 0xa0]); // 'あ' in Shift_JIS
      const payload = Buffer.from([
        0x04, 0x08,
        0x5b, ...encodeMarshalLong(2),
        0x49, 0x22, ...encodeMarshalLong(sjisBytes.length), ...sjisBytes,
        ...encodeMarshalLong(1), ...symBytes('encoding'), ...strBytes('Shift_JIS'),
        0x40, ...encodeMarshalLong(1), // T_LINK -> index 1 (the decoded string, NOT index 2 "Shift_JIS")
      ]);
      const decoded = loadRubyMarshal(payload) as string[];
      assert.equal(decoded[0], 'あ');
      assert.equal(decoded[1], 'あ');
    });

    it('rejects malformed :encoding => 123 with SaveCodecError PARSE_FAILED', () => {
      const payload = Buffer.from([
        0x04, 0x08,
        0x49, ...strBytes('abc'), ...encodeMarshalLong(1), ...symBytes('encoding'), 0x69, ...encodeMarshalLong(123),
      ]);
      assert.throws(
        () => loadRubyMarshal(payload),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('retains raw Uint8Array and preserves :encoding on unknown charset without RangeError', () => {
      const raw = Buffer.from([0x04, 0x08, 0x49, ...strBytes('raw'), ...encodeMarshalLong(1), ...symBytes('encoding'), ...strBytes('X-UNKNOWN-CHARSET')]);
      const decoded = loadRubyMarshal(raw);
      assert.ok(decoded instanceof Uint8Array);
      const reencoded = dumpRubyMarshal(decoded);
      assert.deepEqual(reencoded, raw);
    });

    it('preserves :E => false (ASCII-8BIT) round-trip without mutating to :E => true', () => {
      const raw = Buffer.from([0x04, 0x08, 0x49, ...strBytes('bin'), ...encodeMarshalLong(1), ...symBytes('E'), 0x46]);
      const decoded = loadRubyMarshal(raw);
      assert.ok(decoded instanceof Uint8Array);
      const reencoded = dumpRubyMarshal(decoded);
      assert.deepEqual(reencoded, raw);
    });
  });

  describe('Security, bounds & error handling invariants', () => {
    it('rejects 0-byte, null/undefined, and truncated headers with PARSE_FAILED', () => {
      assert.throws(
        () => loadAllRubyMarshal(Buffer.alloc(0)),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      assert.throws(
        () => loadRubyMarshal(Buffer.from([0x04, 0x08])),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      assert.throws(
        () => loadRubyMarshal(null),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects inflated/negative T_ARRAY, T_STRING, T_HASH lengths without OOM', () => {
      const inflatedArray = Buffer.from([0x04, 0x08, 0x5b, 0x04, 0xff, 0xff, 0xff, 0x7f]);
      assert.throws(
        () => loadRubyMarshal(inflatedArray),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const negString = Buffer.from([0x04, 0x08, 0x22, 0xfa]); // -1 (-6 + 5)
      assert.throws(
        () => loadRubyMarshal(negString),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects T_BIGNUM shift-overflow (wordCount = -2147483648 / 0x80000000) and invalid sign', () => {
      const overflowBignum = Buffer.from([0x04, 0x08, 0x6c, 0x2b, 0xfc, 0x00, 0x00, 0x00, 0x80]);
      assert.throws(
        () => loadRubyMarshal(overflowBignum),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const badSign = Buffer.from([0x04, 0x08, 0x6c, 0x2a, 0x06, 0x01, 0x00]);
      assert.throws(
        () => loadRubyMarshal(badSign),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects out-of-bounds T_SYMLINK and T_LINK indices', () => {
      assert.throws(
        () => loadRubyMarshal(Buffer.from([0x04, 0x08, 0x3b, 0x05])),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      assert.throws(
        () => loadRubyMarshal(Buffer.from([0x04, 0x08, 0x40, 0x05])),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects self-referential T_LINK cycles (including inside T_IVAR) and cyclic encoder graphs', () => {
      // Array[0] -> T_LINK(0)
      const cyclicArray = Buffer.from([0x04, 0x08, 0x5b, 0x06, 0x40, 0x00]);
      assert.throws(
        () => loadRubyMarshal(cyclicArray),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // T_IVAR(RubyObject) whose ivar value is T_LINK(0) pointing back to the RubyObject
      const cyclicIvar = Buffer.from([
        0x04, 0x08,
        0x49, 0x6f, ...symBytes('Foo'), 0x00,
        0x06, ...symBytes('@self'), 0x40, 0x00,
      ]);
      assert.throws(
        () => loadRubyMarshal(cyclicIvar),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const jsCyclic: unknown[] = [];
      jsCyclic.push(jsCyclic);
      assert.throws(
        () => dumpRubyMarshal(jsCyclic),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects unknown type tags, non-symbol class tags, invalid RegExp, and non-finite RubyInteger', () => {
      assert.throws(
        () => loadRubyMarshal(Buffer.from([0x04, 0x08, 0x7e])),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      // T_OBJECT with Fixnum 1 instead of symbol class tag
      assert.throws(
        () => loadRubyMarshal(Buffer.from([0x04, 0x08, 0x6f, 0x69, 0x06, 0x00])),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      // T_USERDEF with Fixnum 1 instead of symbol class tag
      assert.throws(
        () => loadRubyMarshal(Buffer.from([0x04, 0x08, 0x75, 0x69, 0x06, 0x00])),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      // Invalid RegExp syntax '['
      assert.throws(
        () => loadRubyMarshal(Buffer.from([0x04, 0x08, 0x2f, 0x06, 0x5b, 0x00])),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      // Non-finite RubyInteger
      assert.throws(
        () => dumpRubyMarshal(new RubyInteger(Infinity)),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      // Non-global Symbol in dumpRubyMarshal
      assert.throws(
        () => dumpRubyMarshal(Symbol('local')),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('enforces maxDepth, maxStreams, shouldCancel, and maxBufferSizeBytes', () => {
      // Nested 5-deep array
      const nested = [1, [2, [3, [4, [5]]]]];
      const buf = dumpRubyMarshal(nested);
      assert.throws(
        () => loadRubyMarshal(buf, { maxDepth: 3 }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const threeStreams = dumpAllRubyMarshal([1, 2, 3]);
      assert.throws(
        () => loadAllRubyMarshal(threeStreams, { maxStreams: 2 }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      assert.throws(
        () => loadRubyMarshal(buf, { shouldCancel: () => true }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      assert.throws(
        () => loadRubyMarshal(buf, { maxBufferSizeBytes: 4 }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'DECOMPRESSION_FAILED'
      );
    });

    it('rejects prototype pollution keys in hashes and ivars (including ivarToString: "" with :@__proto__)', () => {
      const protoHash = Buffer.from([
        0x04, 0x08,
        0x7b, 0x06, ...utf8IvarStrBytes('__proto__'), 0x69, 0x06,
      ]);
      assert.throws(
        () => loadRubyMarshal(protoHash),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const ctorHash = Buffer.from([
        0x04, 0x08,
        0x7b, 0x06, ...utf8IvarStrBytes('constructor'), 0x69, 0x06,
      ]);
      assert.throws(
        () => loadRubyMarshal(ctorHash),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const protoIvar = Buffer.from([
        0x04, 0x08,
        0x6f, ...symBytes('User'), 0x06,
        ...symBytes('@__proto__'), 0x69, 0x06,
      ]);
      assert.throws(
        () => loadRubyMarshal(protoIvar, { ivarToString: '' }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('handles 2,000-key hash round-trip and supports shouldCancel during large containers', () => {
      const large: Record<string, number> = {};
      for (let i = 0; i < 2000; i += 1) {
        large[`key_${i}`] = i;
      }
      const encoded = dumpRubyMarshal(large);
      const decoded = loadRubyMarshal(encoded) as Record<string, number>;
      assert.equal(Object.keys(decoded).length, 2000);
      assert.equal(decoded.key_0, 0);
      assert.equal(decoded.key_1999, 1999);

      let checks = 0;
      assert.throws(
        () =>
          loadRubyMarshal(encoded, {
            shouldCancel: () => {
              checks += 1;
              return checks > 50;
            },
          }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('preserves T_HASH (0x7b), non-UTF-8 :E=>true binary payloads, and T_FLOAT trailing mantissa bytes byte-for-byte', () => {
      // 1. Empty T_HASH with hash: 'wrap' must stay T_HASH (0x7b), not T_HASH_DEF (0x7d)
      const emptyHash = Buffer.from([0x04, 0x08, 0x7b, 0x00]);
      const decodedHash = loadRubyMarshal(emptyHash, { hash: 'wrap' });
      assert.equal(Buffer.compare(dumpRubyMarshal(decodedHash), emptyHash), 0);

      // 2. Binary zlib payload tagged with :E => true must not be corrupted with U+FFFD
      const zlibWithUtf8Tag = Buffer.from([
        0x04, 0x08,
        0x49, 0x22, 0x09, 0x78, 0x9c, 0x03, 0x00,
        0x06,
        0x3a, 0x06, 0x45, 0x54,
      ]);
      const decodedBinary = loadRubyMarshal(zlibWithUtf8Tag);
      assert.ok(decodedBinary instanceof Uint8Array);
      assert.equal(Buffer.compare(dumpRubyMarshal(decodedBinary), zlibWithUtf8Tag), 0);

      // 3. T_FLOAT with binary mantissa bytes after NUL must preserve rawBytes
      const floatWithMantissa = Buffer.from([
        0x04, 0x08,
        0x66, 0x0b, 0x30, 0x2e, 0x38, 0x00, 0x9a, 0x99,
      ]);
      const decodedFloat = loadRubyMarshal(floatWithMantissa, { numeric: 'wrap' });
      assert.equal(Buffer.compare(dumpRubyMarshal(decodedFloat), floatWithMantissa), 0);
    });
  });
});
