import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  FlashSolSaveCodec,
  FLASH_SOL_WIRE_META,
  SaveCodecError,
  YumeEngine,
  detectSaveStrategy,
  extractSaveSchema,
  applySaveUpdates,
  resolveFlashSave,
  type CanonicalSaveStrategy,
  type ShorthandSaveStrategy,
  type SupportedSaveStrategy,
} from '../dist/index.js';
import { MockFileSystemProvider } from './fixtures/mock-fs-provider.ts';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Programmatic LSO / AMF0 / AMF3 Buffer Builder Helpers
// ---------------------------------------------------------------------------

function buildLso(soName: string, amfVersion: number, bodyChunks: Buffer[]): Buffer {
  const soNameBuf = Buffer.from(soName, 'utf8');
  const body = Buffer.concat(bodyChunks);
  const headerLen = 2 + 4 + 4 + 6 + 2 + soNameBuf.length + 4;
  const totalLen = headerLen + body.length;
  const header = Buffer.alloc(headerLen);
  let pos = 0;
  header.writeUInt16BE(0x00bf, pos);
  pos += 2;
  header.writeUInt32BE(totalLen - 6, pos);
  pos += 4;
  header.write('TCSO', pos, 4, 'ascii');
  pos += 4;
  Buffer.from([0x00, 0x04, 0x00, 0x00, 0x00, 0x00]).copy(header, pos);
  pos += 6;
  header.writeUInt16BE(soNameBuf.length, pos);
  pos += 2;
  soNameBuf.copy(header, pos);
  pos += soNameBuf.length;
  header.writeUInt32BE(amfVersion >>> 0, pos);
  return Buffer.concat([header, body]);
}

function u29(value: number): Buffer {
  const v = value >>> 0;
  if (v < 0x80) return Buffer.from([v]);
  if (v < 0x4000) return Buffer.from([(v >> 7) | 0x80, v & 0x7f]);
  if (v < 0x200000) return Buffer.from([(v >> 14) | 0x80, ((v >> 7) | 0x80) & 0xff, v & 0x7f]);
  return Buffer.from([
    (v >> 22) | 0x80,
    ((v >> 15) | 0x80) & 0xff,
    ((v >> 8) | 0x80) & 0xff,
    v & 0xff,
  ]);
}

function amf3InlineStr(s: string): Buffer {
  if (s === '') return Buffer.from([0x01]);
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([u29((b.length << 1) | 1), b]);
}

function amf3StrRef(idx: number): Buffer {
  return u29(idx << 1);
}

function amf3Int29(n: number): Buffer {
  return Buffer.concat([Buffer.from([0x04]), u29(n & 0x1fffffff)]);
}

function amf3Double(n: number): Buffer {
  const b = Buffer.alloc(9);
  b[0] = 0x05;
  b.writeDoubleBE(n, 1);
  return b;
}

function amf3Date(ms: number): Buffer {
  const b = Buffer.alloc(10);
  b[0] = 0x08;
  b[1] = 0x01;
  b.writeDoubleBE(ms, 2);
  return b;
}

function amf3ObjRef(marker: number, idx: number): Buffer {
  return Buffer.concat([Buffer.from([marker]), u29(idx << 1)]);
}

function amf3Slot(nameBuf: Buffer, valBuf: Buffer): Buffer {
  return Buffer.concat([nameBuf, valBuf, Buffer.from([0x00])]);
}

function amf0ShortStr(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length, 0);
  return Buffer.concat([len, b]);
}

function amf0Number(n: number): Buffer {
  const b = Buffer.alloc(9);
  b[0] = 0x00;
  b.writeDoubleBE(n, 1);
  return b;
}

function amf0Bool(v: boolean): Buffer {
  return Buffer.from([0x01, v ? 0x01 : 0x00]);
}

function amf0String(s: string): Buffer {
  return Buffer.concat([Buffer.from([0x02]), amf0ShortStr(s)]);
}

function amf0LongString(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const hdr = Buffer.alloc(5);
  hdr[0] = 0x0c;
  hdr.writeUInt32BE(b.length, 1);
  return Buffer.concat([hdr, b]);
}

function amf0Date(ms: number, tzMinutes: number): Buffer {
  const b = Buffer.alloc(11);
  b[0] = 0x0b;
  b.writeDoubleBE(ms, 1);
  b.writeInt16BE(tzMinutes, 9);
  return b;
}

function amf0Slot(name: string, valBuf: Buffer): Buffer {
  return Buffer.concat([amf0ShortStr(name), valBuf, Buffer.from([0x00])]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FlashSolSaveCodec', () => {
  describe('sniff()', () => {
    it('detects valid LSO header and rejects undefined, empty, short, or malformed headers', () => {
      const valid = buildLso('save', 3, []);
      assert.equal(FlashSolSaveCodec.sniff(valid), true);
      assert.equal(FlashSolSaveCodec.sniff(undefined), false);
      assert.equal(FlashSolSaveCodec.sniff(Buffer.alloc(0)), false);
      assert.equal(FlashSolSaveCodec.sniff(valid.subarray(0, 9)), false);

      const wrongMagic = Buffer.from(valid);
      wrongMagic[1] = 0xbe;
      assert.equal(FlashSolSaveCodec.sniff(wrongMagic), false);

      const wrongTag = Buffer.from(valid);
      wrongTag[6] = 0x58; // 'XCSO'
      assert.equal(FlashSolSaveCodec.sniff(wrongTag), false);
    });
  });

  describe('LSO header & AMF3 byte-for-byte identity round-trips', () => {
    it('decodes uint32BE amfVersion === 3 at offset 18 + soNameLength and preserves wire meta', () => {
      const raw = buildLso('hero', 3, [
        amf3Slot(amf3InlineStr('hp'), amf3Int29(100)),
        amf3Slot(amf3InlineStr('ratio'), amf3Double(1.5)),
      ]);
      assert.equal(raw.readUInt32BE(18 + 4), 3);

      const decoded = FlashSolSaveCodec.decode(raw);
      assert.equal(decoded.hp, 100);
      assert.equal(decoded.ratio, 1.5);
      assert.equal(FLASH_SOL_WIRE_META, Symbol.for('yumeshelf.flashSolWireMeta'));

      const meta = (decoded as Record<symbol, { amfVersion: number; soName: string }>)[
        FLASH_SOL_WIRE_META
      ];
      assert.equal(meta.amfVersion, 3);
      assert.equal(meta.soName, 'hero');

      assert.deepEqual(Object.keys(decoded), ['hp', 'ratio']);
      assert.equal(JSON.stringify(decoded), '{"hp":100,"ratio":1.5}');

      const spread = { ...decoded };
      assert.equal(
        Buffer.compare(raw, FlashSolSaveCodec.encode(spread)),
        0,
        'Shallow spread should preserve FLASH_SOL_WIRE_META and round-trip identically'
      );
    });

    it('round-trips inline AMF3 Date (0x08) followed by shared amf3Objects reference', () => {
      const ts = 1700000000000;
      const raw = buildLso('dates', 3, [
        amf3Slot(amf3InlineStr('createdAt'), amf3Date(ts)), // amf3Objects[0]
        amf3Slot(amf3InlineStr('updatedAt'), amf3ObjRef(0x08, 0)), // ref to amf3Objects[0]
        amf3Slot(
          amf3InlineStr('meta'),
          Buffer.concat([
            Buffer.from([0x0a, 0x0b]), // inline dynamic empty-class object -> amf3Objects[1]
            amf3InlineStr(''),
            amf3InlineStr('stamp'),
            amf3ObjRef(0x08, 0),
            amf3InlineStr(''),
          ])
        ),
        amf3Slot(amf3InlineStr('metaRef'), amf3ObjRef(0x0a, 1)), // ref to amf3Objects[1]
      ]);

      const decoded = FlashSolSaveCodec.decode(raw);
      assert.ok(decoded.createdAt instanceof Date);
      assert.strictEqual(decoded.createdAt, decoded.updatedAt);
      assert.strictEqual((decoded.meta as Record<string, unknown>).stamp, decoded.createdAt);
      assert.strictEqual(decoded.metaRef, decoded.meta);

      const reencoded = FlashSolSaveCodec.encode(decoded);
      assert.equal(Buffer.compare(raw, reencoded), 0);
    });

    it('round-trips dense, associative, mixed, and sparse denseCount=0 key="0" AMF3 Arrays', () => {
      // 1. Pure associative array
      const pureAssoc = Buffer.concat([
        Buffer.from([0x09, 0x01]), // denseCount = 0
        amf3InlineStr('k1'),
        amf3Int29(10),
        amf3InlineStr('k2'),
        Buffer.concat([Buffer.from([0x06]), amf3InlineStr('v2')]),
        amf3InlineStr(''),
      ]);
      // 2. Mixed dense + associative
      const mixedArr = Buffer.concat([
        Buffer.from([0x09]),
        u29((2 << 1) | 1), // denseCount = 2
        amf3InlineStr('tag'),
        Buffer.from([0x03]), // true
        amf3InlineStr(''),
        amf3Int29(100),
        amf3Int29(200),
      ]);
      // 3. Sparse denseCount=0 with associative key '0'
      const sparseZero = Buffer.concat([
        Buffer.from([0x09, 0x01]), // denseCount = 0
        amf3InlineStr('0'),
        amf3Int29(42),
        amf3InlineStr(''),
      ]);

      const raw = buildLso('arrays', 3, [
        amf3Slot(amf3InlineStr('pureAssoc'), pureAssoc),
        amf3Slot(amf3InlineStr('mixed'), mixedArr),
        amf3Slot(amf3InlineStr('sparseZero'), sparseZero),
      ]);

      const decoded = FlashSolSaveCodec.decode(raw);
      const reencoded = FlashSolSaveCodec.encode(decoded);
      assert.equal(Buffer.compare(raw, reencoded), 0);
    });

    it('round-trips repeated dynamic objects sharing trait refs (0x0a 0x01) and sealed traits', () => {
      // Dynamic trait #0: className='', isDynamic=true, sealed=0 -> u29 = 0x0b
      const dynObj1 = Buffer.concat([
        Buffer.from([0x0a, 0x0b]),
        amf3InlineStr(''), // className
        amf3InlineStr('x'),
        amf3Int29(1),
        amf3InlineStr(''),
      ]);
      // Dynamic trait ref #0 -> u29 = (0 << 2) | 1 = 0x01
      const dynObj2 = Buffer.concat([
        Buffer.from([0x0a, 0x01]),
        amf3StrRef(1), // 'x'
        amf3Int29(2),
        amf3InlineStr(''),
      ]);
      // Sealed trait #1: className='Player', isDynamic=false, sealed=2 ('name', 'level') -> u29 = (2 << 4) | 0x03 = 0x23
      const sealedObj = Buffer.concat([
        Buffer.from([0x0a, 0x23]),
        amf3InlineStr('Player'),
        amf3InlineStr('name'),
        amf3InlineStr('level'),
        Buffer.concat([Buffer.from([0x06]), amf3InlineStr('Aria')]),
        amf3Int29(99),
      ]);

      const raw = buildLso('traits', 3, [
        amf3Slot(amf3InlineStr('d1'), dynObj1),
        amf3Slot(amf3InlineStr('d2'), dynObj2),
        amf3Slot(amf3InlineStr('hero'), sealedObj),
      ]);

      const decoded = FlashSolSaveCodec.decode(raw);
      assert.equal(Buffer.compare(raw, FlashSolSaveCodec.encode(decoded)), 0);

      // Scalar mutation on sealed trait preserves trait & round-trips
      (decoded.hero as Record<string, unknown>).level = 100;
      const mutated = FlashSolSaveCodec.decode(FlashSolSaveCodec.encode(decoded));
      assert.equal((mutated.hero as Record<string, unknown>).level, 100);
      assert.equal((mutated.hero as Record<string, unknown>).name, 'Aria');
    });

    it('round-trips large string table with 2,000 unique keys and shared DAG object references', () => {
      const slots: Buffer[] = [];
      for (let i = 0; i < 2000; i++) {
        slots.push(amf3Slot(amf3InlineStr(`key_${i}`), amf3Int29(i)));
      }
      // Shared non-cyclic DAG object
      const sharedObj = Buffer.concat([
        Buffer.from([0x0a, 0x0b]),
        amf3InlineStr(''),
        amf3InlineStr('sharedVal'),
        amf3Int29(777),
        amf3InlineStr(''),
      ]);
      slots.push(amf3Slot(amf3InlineStr('dagA'), sharedObj));
      slots.push(amf3Slot(amf3InlineStr('dagB'), amf3ObjRef(0x0a, 0)));

      const raw = buildLso('large', 3, slots);
      const decoded = FlashSolSaveCodec.decode(raw);
      assert.strictEqual(decoded.dagA, decoded.dagB);
      assert.equal(Buffer.compare(raw, FlashSolSaveCodec.encode(decoded)), 0);
    });

    it('retains opaque ByteArray (0x0C), XML (0x07/0x0B), Vector (0x0D..0x10), and Externalizable losslessly', () => {
      const byteArr = Buffer.concat([
        Buffer.from([0x0c]),
        u29((3 << 1) | 1),
        Buffer.from([0xde, 0xad, 0xbe]),
      ]);
      const xmlLegacy = Buffer.concat([
        Buffer.from([0x07]),
        u29((7 << 1) | 1),
        Buffer.from('<a/>', 'utf8').subarray(0, 4), // wait: 4 bytes
      ]);
      const xmlLegacyFixed = Buffer.concat([
        Buffer.from([0x07]),
        u29((4 << 1) | 1),
        Buffer.from('<a/>', 'utf8'),
      ]);
      const xmlE4x = Buffer.concat([
        Buffer.from([0x0b]),
        u29((5 << 1) | 1),
        Buffer.from('<b />', 'utf8'),
      ]);
      const vecInt = Buffer.concat([
        Buffer.from([0x0d]),
        u29((2 << 1) | 1),
        Buffer.from([0x01]), // fixed = true
        Buffer.from([0x00, 0x00, 0x00, 0x07, 0xff, 0xff, 0xff, 0xff]),
      ]);
      const vecObj = Buffer.concat([
        Buffer.from([0x10]),
        u29((1 << 1) | 1),
        Buffer.from([0x00]), // fixed = false
        amf3InlineStr('Item'),
        amf3Int29(12),
      ]);
      // ArrayCollection Externalizable (0x0a 0x07)
      const extArrayCollection = Buffer.concat([
        Buffer.from([0x0a, 0x07]),
        amf3InlineStr('flex.messaging.io.ArrayCollection'),
        Buffer.from([0x09, 0x03, 0x01]), // dense array [undefined] -> let's put int29(5)
      ]);
      const extArrayCollectionValid = Buffer.concat([
        Buffer.from([0x0a, 0x07]),
        amf3InlineStr('flex.messaging.io.ArrayCollection'),
        Buffer.from([0x09, 0x03, 0x01]),
        amf3Int29(5),
      ]);

      void xmlLegacy;
      void extArrayCollection;

      const raw = buildLso('opaque', 3, [
        amf3Slot(amf3InlineStr('ba'), byteArr),
        amf3Slot(amf3InlineStr('x1'), xmlLegacyFixed),
        amf3Slot(amf3InlineStr('x2'), xmlE4x),
        amf3Slot(amf3InlineStr('vi'), vecInt),
        amf3Slot(amf3InlineStr('vo'), vecObj),
        amf3Slot(amf3InlineStr('ac'), extArrayCollectionValid),
      ]);

      const decoded = FlashSolSaveCodec.decode(raw);
      assert.equal(Buffer.compare(raw, FlashSolSaveCodec.encode(decoded)), 0);
    });
  });

  describe('AMF0 byte-for-byte identity round-trips', () => {
    it('round-trips Number, Boolean, String, LongString, Null, Undefined, Object, ObjectRef, ECMAArray, StrictArray, Date, and AMF3 Switch', () => {
      const longStr = 'x'.repeat(70000);
      const objPayload = Buffer.concat([
        Buffer.from([0x03]),
        amf0ShortStr('inner'),
        amf0Number(42.5),
        amf0ShortStr(''),
        Buffer.from([0x09]),
      ]);
      const ecmaPayload = Buffer.concat([
        Buffer.from([0x08, 0x00, 0x00, 0x00, 0x01]),
        amf0ShortStr('k'),
        amf0Bool(true),
        amf0ShortStr(''),
        Buffer.from([0x09]),
      ]);
      const strictPayload = Buffer.concat([
        Buffer.from([0x0a, 0x00, 0x00, 0x00, 0x02]),
        amf0String('a'),
        amf0Number(1),
      ]);
      const amf3SwitchPayload = Buffer.concat([Buffer.from([0x11]), amf3Int29(123)]);

      const raw = buildLso('amf0test', 0, [
        amf0Slot('num', amf0Number(3.14)),
        amf0Slot('flag', amf0Bool(false)),
        amf0Slot('str', amf0String('hello')),
        amf0Slot('longStr', amf0LongString(longStr)),
        amf0Slot('nil', Buffer.from([0x05])),
        amf0Slot('undef', Buffer.from([0x06])),
        amf0Slot('obj', objPayload), // amf0Objects[0]
        amf0Slot('objRef', Buffer.from([0x07, 0x00, 0x00])),
        amf0Slot('ecma', ecmaPayload), // amf0Objects[1]
        amf0Slot('strict', strictPayload), // amf0Objects[2]
        amf0Slot('dt', amf0Date(1700000000000, -480)),
        amf0Slot('sw', amf3SwitchPayload),
      ]);

      const decoded = FlashSolSaveCodec.decode(raw);
      assert.strictEqual(decoded.objRef, decoded.obj);
      assert.equal(Buffer.compare(raw, FlashSolSaveCodec.encode(decoded)), 0);
    });
  });

  describe('Plain-object fallback defaults & CJS dual-format parity', () => {
    it('derives soName from context.fileName stem or defaults to "save" and amfVersion 3', () => {
      const fromHero = FlashSolSaveCodec.decode(
        FlashSolSaveCodec.encode({ a: 1 }, { fileName: 'dir/hero.sol' })
      );
      assert.equal(
        (fromHero as Record<symbol, { soName: string; amfVersion: number }>)[FLASH_SOL_WIRE_META]
          .soName,
        'hero'
      );
      assert.equal(
        (fromHero as Record<symbol, { amfVersion: number }>)[FLASH_SOL_WIRE_META].amfVersion,
        3
      );

      const fromDotSol = FlashSolSaveCodec.decode(
        FlashSolSaveCodec.encode({ a: 1 }, { fileName: '.sol' })
      );
      assert.equal(
        (fromDotSol as Record<symbol, { soName: string }>)[FLASH_SOL_WIRE_META].soName,
        'save'
      );

      const fromOmitted = FlashSolSaveCodec.decode(FlashSolSaveCodec.encode({ a: 1 }));
      assert.equal(
        (fromOmitted as Record<symbol, { soName: string }>)[FLASH_SOL_WIRE_META].soName,
        'save'
      );
    });

    it('matches CJS dist/index.cjs exports, Symbol identity, and SaveCodecError instanceof', () => {
      const cjs = require('../dist/index.cjs');
      assert.strictEqual(cjs.FLASH_SOL_WIRE_META, FLASH_SOL_WIRE_META);

      const encoded = cjs.FlashSolSaveCodec.encode({ gold: 500 }, { fileName: 'cjs.sol' });
      assert.equal(cjs.FlashSolSaveCodec.sniff(encoded), true);
      const decoded = cjs.FlashSolSaveCodec.decode(encoded);
      assert.equal(decoded.gold, 500);

      assert.throws(
        () => cjs.FlashSolSaveCodec.decode(Buffer.from('bad')),
        (err: unknown) => err instanceof cjs.SaveCodecError
      );
    });
  });

  describe('Mutation round-trips & int29/double boundaries', () => {
    it('preserves Date tags on scalar mutation and falls back from int29 to double outside signed 29-bit or on -0', () => {
      const ts = 1700000000000;
      const raw = buildLso('mut', 3, [
        amf3Slot(amf3InlineStr('hp'), amf3Int29(10)),
        amf3Slot(amf3InlineStr('minInt'), amf3Int29(0)),
        amf3Slot(amf3InlineStr('maxInt'), amf3Int29(0)),
        amf3Slot(amf3InlineStr('overMax'), amf3Int29(0)),
        amf3Slot(amf3InlineStr('underMin'), amf3Int29(0)),
        amf3Slot(amf3InlineStr('negZero'), amf3Int29(0)),
        amf3Slot(amf3InlineStr('savedAt'), amf3Date(ts)),
      ]);

      const decoded = FlashSolSaveCodec.decode(raw);
      decoded.hp = 99.5;
      decoded.minInt = -0x10000000;
      decoded.maxInt = 0x0fffffff;
      decoded.overMax = 0x10000000;
      decoded.underMin = -0x10000001;
      decoded.negZero = -0;

      const reencoded = FlashSolSaveCodec.encode(decoded);
      const redecoded = FlashSolSaveCodec.decode(reencoded);
      const meta = (redecoded as Record<symbol, { numberKinds: Map<string, string> }>)[
        FLASH_SOL_WIRE_META
      ];

      assert.equal(meta.numberKinds.get('hp'), 'double');
      assert.equal(meta.numberKinds.get('minInt'), 'int29');
      assert.equal(meta.numberKinds.get('maxInt'), 'int29');
      assert.equal(meta.numberKinds.get('overMax'), 'double');
      assert.equal(meta.numberKinds.get('underMin'), 'double');
      assert.equal(meta.numberKinds.get('negZero'), 'double');
      assert.ok(redecoded.savedAt instanceof Date);
      assert.equal((redecoded.savedAt as Date).getTime(), ts);
    });
  });

  describe('Negative, bounds, security & logger sanitization cases', () => {
    it('rejects truncated LSO headers including 21-byte and 25-byte soNameLength=4 truncated amfVersion', () => {
      const valid = buildLso('save', 3, []);
      assert.throws(
        () => FlashSolSaveCodec.decode(valid.subarray(0, 21)),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // 18 + 4 + 3 = 25 bytes (truncated inside 4-byte amfVersion)
      const truncVer = Buffer.alloc(25);
      truncVer.writeUInt16BE(0x00bf, 0);
      truncVer.writeUInt32BE(25 - 6, 2);
      truncVer.write('TCSO', 6, 4, 'ascii');
      truncVer.writeUInt16BE(4, 16);
      truncVer.write('hero', 18, 4, 'ascii');
      assert.throws(
        () => FlashSolSaveCodec.decode(truncVer),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects unsupported amfVersion and inflated lengths/counts without OOM', () => {
      const badVer = buildLso('save', 1, []);
      assert.throws(
        () => FlashSolSaveCodec.decode(badVer),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Inflated AMF3 String length 0x0FFFFFFF in <64-byte buffer
      const inflatedStr = buildLso('s', 3, [
        Buffer.concat([u29((0x0fffffff << 1) | 1)]),
      ]);
      assert.throws(
        () => FlashSolSaveCodec.decode(inflatedStr),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Inflated AMF3 Array denseCount 0x0FFFFFFF
      const inflatedArr = buildLso('s', 3, [
        amf3Slot(amf3InlineStr('a'), Buffer.concat([Buffer.from([0x09]), u29((0x0fffffff << 1) | 1)])),
      ]);
      assert.throws(
        () => FlashSolSaveCodec.decode(inflatedArr),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Inflated AMF3 Object inline trait sealedCount (u29 = 0x7FFFFFFF -> sealedCount = 0x07FFFFFF)
      const inflatedTrait = buildLso('s', 3, [
        amf3Slot(amf3InlineStr('o'), Buffer.concat([Buffer.from([0x0a]), u29(0x7fffffff)])),
      ]);
      assert.throws(
        () => FlashSolSaveCodec.decode(inflatedTrait),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Inflated AMF0 ECMAArray / StrictArray count 0x7FFFFFFF
      const inflatedEcma = buildLso('s', 0, [
        amf0Slot('e', Buffer.from([0x08, 0x7f, 0xff, 0xff, 0xff])),
      ]);
      assert.throws(
        () => FlashSolSaveCodec.decode(inflatedEcma),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const inflatedStrict = buildLso('s', 0, [
        amf0Slot('st', Buffer.from([0x0a, 0x7f, 0xff, 0xff, 0xff])),
      ]);
      assert.throws(
        () => FlashSolSaveCodec.decode(inflatedStrict),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects AMF3 Array associative "length" and sparse indices > 1_000_000 while allowing 1_000_000', () => {
      const lengthKey = buildLso('s', 3, [
        amf3Slot(
          amf3InlineStr('arr'),
          Buffer.concat([
            Buffer.from([0x09, 0x01]),
            amf3InlineStr('length'),
            amf3Int29(0x0fffffff),
            amf3InlineStr(''),
          ])
        ),
      ]);
      assert.throws(
        () => FlashSolSaveCodec.decode(lengthKey),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      for (const badIdx of ['268435455', '1000001']) {
        const badIdxBuf = buildLso('s', 3, [
          amf3Slot(
            amf3InlineStr('arr'),
            Buffer.concat([
              Buffer.from([0x09, 0x01]),
              amf3InlineStr(badIdx),
              amf3Int29(1),
              amf3InlineStr(''),
            ])
          ),
        ]);
        assert.throws(
          () => FlashSolSaveCodec.decode(badIdxBuf),
          (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
        );
      }

      const okIdxBuf = buildLso('s', 3, [
        amf3Slot(
          amf3InlineStr('arr'),
          Buffer.concat([
            Buffer.from([0x09, 0x01]),
            amf3InlineStr('1000000'),
            amf3Int29(1),
            amf3InlineStr(''),
          ])
        ),
      ]);
      const decodedOk = FlashSolSaveCodec.decode(okIdxBuf);
      assert.equal(Buffer.compare(okIdxBuf, FlashSolSaveCodec.encode(decodedOk)), 0);

      const sparse: unknown[] = [];
      sparse[1_000_001] = 1;
      assert.throws(
        () => FlashSolSaveCodec.encode({ arr: sparse }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('rejects prototype pollution keys, oversized AMF0 keys, cycles, maxBytes overflow, and shouldCancel', () => {
      for (const badKey of ['__proto__', 'constructor', 'prototype']) {
        const badDecode = buildLso('s', 3, [amf3Slot(amf3InlineStr(badKey), amf3Int29(1))]);
        assert.throws(
          () => FlashSolSaveCodec.decode(badDecode),
          (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
        );

        const badObj: Record<string, unknown> = {};
        Object.defineProperty(badObj, badKey, {
          value: 1,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        assert.throws(
          () => FlashSolSaveCodec.encode(badObj),
          (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
        );
      }

      assert.throws(
        () => FlashSolSaveCodec.encode(['not', 'plain']),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Oversized soName & AMF0 property name
      assert.throws(
        () => FlashSolSaveCodec.encode({ a: 1 }, { fileName: `${'x'.repeat(65536)}.sol` }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      const amf0Shell = FlashSolSaveCodec.decode(buildLso('s', 0, []));
      amf0Shell['k'.repeat(65536)] = 1;
      assert.throws(
        () => FlashSolSaveCodec.encode(amf0Shell),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Cyclic object
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      assert.throws(
        () => FlashSolSaveCodec.encode(cyclic),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // maxBufferSizeBytes overflow
      const valid = buildLso('save', 3, [amf3Slot(amf3InlineStr('hp'), amf3Int29(100))]);
      assert.throws(
        () => FlashSolSaveCodec.decode(valid, { options: { maxBufferSizeBytes: 10 } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'DECOMPRESSION_FAILED'
      );

      // shouldCancel in decode & encode
      assert.throws(
        () => FlashSolSaveCodec.decode(valid, { options: { shouldCancel: () => true } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      assert.throws(
        () => FlashSolSaveCodec.encode({ arr: [1, 2, 3] }, { options: { shouldCancel: () => true } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('sanitizes logger diagnostics without leaking raw savePath or user directories', () => {
      const loggedEntries: Array<{ level: string; message: string; context?: Record<string, unknown> }> = [];
      const logger = {
        warn: (message: string, context?: Record<string, unknown>) => {
          loggedEntries.push({ level: 'warn', message, context });
        },
        error: (message: string, context?: Record<string, unknown>) => {
          loggedEntries.push({ level: 'error', message, context });
        },
      };

      const secretPath = 'C:/Users/SecretPlayer/AppData/Roaming/save.sol';
      assert.throws(() =>
        FlashSolSaveCodec.decode(Buffer.from('corrupt'), {
          fileName: secretPath,
          savePath: secretPath,
          options: { logger },
        } as unknown as Parameters<typeof FlashSolSaveCodec.decode>[1])
      );

      assert.ok(loggedEntries.length > 0);
      const serialized = JSON.stringify(loggedEntries);
      assert.equal(serialized.includes('SecretPlayer'), false);
      assert.equal(serialized.includes(secretPath), false);
    });
  });

  describe('Strategy Registration, Schema Flattening & Delta Updates', () => {
    it('detects .sol files, sniffs LSO buffers, and enforces strategy type contracts', async () => {
      const canonical: CanonicalSaveStrategy = 'flash-sol';
      const shortSol: ShorthandSaveStrategy = 'sol';
      const shortFlash: ShorthandSaveStrategy = 'flash';
      // @ts-expect-error invalid strategy must not satisfy SupportedSaveStrategy
      const invalidStrategy: SupportedSaveStrategy = 'invalid-flash-sol';
      // @ts-expect-error decode requires Buffer, not string
      void (() => FlashSolSaveCodec.decode('not-a-buffer'));
      void canonical;
      void shortSol;
      void shortFlash;
      void invalidStrategy;

      const validLso = buildLso('hero', 3, [amf3Slot(amf3InlineStr('hp'), amf3Int29(100))]);
      assert.equal(detectSaveStrategy('game.sol'), 'flash-sol');
      assert.equal(detectSaveStrategy(undefined, validLso), 'flash-sol');
      assert.equal(detectSaveStrategy('save.dat', validLso), 'flash-sol');
      assert.equal(
        detectSaveStrategy('save.dat', undefined, { [FLASH_SOL_WIRE_META]: {} }),
        'flash-sol'
      );
      assert.equal(detectSaveStrategy('save.dat', Buffer.from('not-lso')), null);

      assert.equal(YumeEngine.normalizeSaveStrategy('sol'), 'flash-sol');
      assert.equal(YumeEngine.normalizeSaveStrategy('flash'), 'flash-sol');

      for (const strat of ['flash-sol', 'sol', 'flash'] as const) {
        const decoded = await YumeEngine.decodeSaveFile(strat, validLso);
        assert.equal(decoded.hp, 100);
        const reencoded = await YumeEngine.encodeSaveFile(strat, decoded);
        assert.equal(Buffer.compare(validLso, reencoded), 0);
      }
    });

    it('flattens nested objects, mixed arrays, and disambiguates root variables container', () => {
      const mixedArr = Buffer.concat([
        Buffer.from([0x09]),
        u29((2 << 1) | 1), // denseCount = 2
        amf3InlineStr('bonus'),
        amf3Int29(50),
        amf3InlineStr(''),
        amf3Int29(10),
        amf3Int29(20),
      ]);
      const varsObj = Buffer.concat([
        Buffer.from([0x0a, 0x0b]),
        amf3InlineStr(''),
        amf3InlineStr('hp'),
        amf3Int29(20),
        amf3InlineStr(''),
      ]);
      const byteArr = Buffer.concat([
        Buffer.from([0x0c]),
        u29((2 << 1) | 1),
        Buffer.from([0xaa, 0xbb]),
      ]);
      const raw = buildLso('schema', 3, [
        amf3Slot(amf3InlineStr('gold'), amf3Int29(10)),
        amf3Slot(amf3InlineStr('variables'), varsObj),
        amf3Slot(amf3InlineStr('mixedArr'), mixedArr),
        amf3Slot(amf3InlineStr('opaqueBlob'), byteArr),
      ]);

      const decoded = FlashSolSaveCodec.decode(raw);
      const schema = extractSaveSchema('flash-sol', {
        ...decoded,
        $type: 'flash-sol',
        _userMappings: [{ id: 'gold', name: 'Gold' }],
      });

      const byId = new Map(schema.fields.map((f) => [f.id, f]));
      assert.equal(byId.get('variables:gold')?.value, 10);
      assert.equal(byId.get('variables:variables.hp')?.value, 20);
      assert.equal(byId.get('mixedArr:0')?.value, 10);
      assert.equal(byId.get('mixedArr:1')?.value, 20);
      assert.equal(byId.get('mixedArr:bonus')?.value, 50);
      assert.equal(
        schema.fields.some((f) => f.id.includes('_userMappings') || f.id.includes('$type')),
        false
      );
      assert.equal(
        schema.fields.some((f) => f.id.includes('opaqueBlob')),
        false
      );
    });

    it('guards dangerous containers, cycles, shouldCancel, and shared-DAG amplification in extractSaveSchema', () => {
      const safeInput: Record<string, unknown> = { valid: 42 };
      for (const bad of ['__proto__', 'constructor', 'prototype']) {
        Object.defineProperty(safeInput, bad, {
          value: { leaked: 1 },
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      const schema = extractSaveSchema('flash-sol', safeInput);
      assert.deepEqual(
        schema.fields.map((f) => f.id),
        ['variables:valid']
      );

      // shouldCancel across empty nested objects
      assert.throws(
        () =>
          extractSaveSchema(
            'flash-sol',
            { emptyObj: {} },
            { shouldCancel: () => true }
          ),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // Cyclic object graph termination without stack overflow
      const cyclic: Record<string, unknown> = { ok: 1 };
      cyclic.self = cyclic;
      const cyclicSchema = extractSaveSchema('flash-sol', cyclic);
      assert.deepEqual(
        cyclicSchema.fields.map((f) => f.id),
        ['variables:ok']
      );

      // 22-level 2-way shared DAG amplification protection (< 500 bytes AMF3)
      // Construct leaf first (amf3Objects[0]), then each level references previous object twice.
      // Encode bottom-up in a single LSO slot.
      const dagNodes: Buffer[] = [];
      dagNodes.push(
        Buffer.concat([
          Buffer.from([0x0a, 0x0b]),
          amf3InlineStr(''),
          amf3InlineStr('leaf'),
          amf3Int29(1),
          amf3InlineStr(''),
        ])
      );
      for (let lvl = 1; lvl <= 22; lvl++) {
        // Object at index `lvl` references object at index `lvl - 1` for both 'l' and 'r'
        dagNodes.push(
          Buffer.concat([
            Buffer.from([0x0a, 0x01]), // trait ref 0
            amf3InlineStr('l'),
            amf3ObjRef(0x0a, lvl - 1),
            amf3InlineStr('r'),
            amf3ObjRef(0x0a, lvl - 1),
            amf3InlineStr(''),
          ])
        );
      }
      // Wait: top-down order is required for AMF3 forward references (parent must appear before child? No, in AMF3 parent is pushed onto amf3Objects BEFORE its children, so parent is at index 0 and child is at index 1!).
      // Let's build top-down: root (idx 0) -> level 1 (idx 1) -> ... -> level 22 (idx 22).
      const topDownChunks: Buffer[] = [];
      for (let lvl = 0; lvl < 22; lvl++) {
        topDownChunks.push(
          Buffer.concat([
            lvl === 0 ? Buffer.from([0x0a, 0x0b]) : Buffer.from([0x0a, 0x01]),
            ...(lvl === 0 ? [amf3InlineStr('')] : []),
            lvl === 0 ? amf3InlineStr('l') : amf3StrRef(2), // 'l' is string idx 2 ('dag' is 0, 'l' is 1? Let's just use inline strings!)
          ])
        );
      }
      void topDownChunks;

      // Clean top-down builder with inline strings:
      const dagPayloadParts: Buffer[] = [];
      for (let lvl = 0; lvl < 22; lvl++) {
        dagPayloadParts.push(
          Buffer.concat([
            lvl === 0 ? Buffer.from([0x0a, 0x0b]) : Buffer.from([0x0a, 0x01]),
            ...(lvl === 0 ? [amf3InlineStr('')] : []),
            amf3InlineStr('l'),
          ])
        );
      }
      // Leaf at index 22:
      dagPayloadParts.push(
        Buffer.concat([
          Buffer.from([0x0a, 0x01]),
          amf3InlineStr('v'),
          amf3Int29(1),
          amf3InlineStr(''),
        ])
      );
      // Close each level from 21 down to 0 by adding 'r' -> ref(lvl + 1) and ''
      for (let lvl = 21; lvl >= 0; lvl--) {
        dagPayloadParts.push(
          Buffer.concat([amf3InlineStr('r'), amf3ObjRef(0x0a, lvl + 1), amf3InlineStr('')])
        );
      }
      const dagRaw = buildLso('dag', 3, [
        amf3Slot(amf3InlineStr('dag'), Buffer.concat(dagPayloadParts)),
      ]);
      assert.ok(dagRaw.length < 500, `Expected <500 bytes, got ${dagRaw.length}`);
      const dagDecoded = FlashSolSaveCodec.decode(dagRaw);
      assert.throws(
        () => extractSaveSchema('flash-sol', dagDecoded),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    });

    it('applies surgical deltas, preserves associative array keys & wire meta, and guards invalid paths', async () => {
      const mixedArr = Buffer.concat([
        Buffer.from([0x09]),
        u29((2 << 1) | 1),
        amf3InlineStr('bonus'),
        amf3Int29(50),
        amf3InlineStr(''),
        amf3Int29(10),
        amf3Int29(20),
      ]);
      const pureAssoc = Buffer.concat([
        Buffer.from([0x09, 0x01]),
        amf3InlineStr('tag'),
        amf3Int29(1),
        amf3InlineStr(''),
      ]);
      const varsObj = Buffer.concat([
        Buffer.from([0x0a, 0x0b]),
        amf3InlineStr(''),
        amf3InlineStr('hp'),
        amf3Int29(20),
        amf3InlineStr(''),
      ]);
      const raw = buildLso('delta', 3, [
        amf3Slot(amf3InlineStr('gold'), amf3Int29(10)),
        amf3Slot(amf3InlineStr('variables'), varsObj),
        amf3Slot(amf3InlineStr('mixedArr'), mixedArr),
        amf3Slot(amf3InlineStr('pureAssoc'), pureAssoc),
        amf3Slot(amf3InlineStr('negZeroTest'), amf3Int29(5)),
        amf3Slot(amf3InlineStr('nanTest'), amf3Int29(5)),
      ]);

      const warnings: string[] = [];
      const logger = {
        warn: (msg: string) => {
          warnings.push(msg);
        },
      };

      const updatedBuf = await applySaveUpdates(
        'flash-sol',
        raw,
        {
          'variables:gold': 99,
          'variables:variables.hp': 50,
          'mixedArr:bonus': 77,
          'pureAssoc:tag': 88,
          'variables:negZeroTest': -0,
          'variables:nanTest': Number.NaN,
          'safe.__proto__:field': 1,
          'missing.child:field': 1,
          'gold.child:field': 2,
          'mixedArr:length': -1,
          'mixedArr:abc': 9,
          'mixedArr:-1': 9,
          'mixedArr:1.5': 9,
          'mixedArr:999': 9,
          'mixedArr:': 9,
          'mixedArr: 1 ': 9,
          'mixedArr:01': 9,
          'mixedArr:1e2': 9,
        },
        { logger }
      );

      assert.ok(warnings.length >= 3);
      const redecoded = FlashSolSaveCodec.decode(updatedBuf);
      assert.equal(redecoded.gold, 99);
      assert.equal((redecoded.variables as Record<string, unknown>).hp, 50);
      assert.equal((redecoded.mixedArr as unknown[])[0], 10);
      assert.equal((redecoded.mixedArr as unknown[])[1], 20);
      assert.equal((redecoded.mixedArr as unknown as Record<string, unknown>).bonus, 77);
      assert.equal((redecoded.mixedArr as unknown[]).length, 2);
      assert.equal((redecoded.pureAssoc as Record<string, unknown>).tag, 88);
      assert.equal(Object.is(redecoded.negZeroTest, 0), true);
      assert.equal(redecoded.nanTest, 0);

      // Non-blocking logger resilience
      const throwingLogger = {
        warn: () => {
          throw new Error('logger failure');
        },
      };
      const resilientBuf = await applySaveUpdates(
        'flash-sol',
        raw,
        {
          'safe.__proto__:field': 1,
          'mixedArr:999': 2,
          'variables:gold': 123,
        },
        { logger: throwingLogger }
      );
      assert.equal(FlashSolSaveCodec.decode(resilientBuf).gold, 123);
    });
  });

  describe('resolveFlashSave() multi-game localhost isolation', () => {
    it('prefers game-specific subdir over shared localhost file and isolates shared hosts', async () => {
      const fs = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      const root = 'C:/Users/Test/AppData/Roaming/Macromedia/Flash Player/#SharedObjects/ID123';
      fs.writeFile(`${root}/localhost/FlashGame/save.sol`, 'a');
      fs.writeFile(`${root}/localhost/FlashGame.sol`, 'b');
      fs.writeFile(`${root}/localhost/OtherGame.sol`, 'c');

      const res = await resolveFlashSave('D:/Games/FlashGame', 'FlashGame', fs);
      assert.ok(res);
      assert.equal(res.confidence, 'high');
      assert.equal(res.path, `${root}/localhost/FlashGame`);
      assert.deepEqual(res.files, ['save.sol']);
    });

    it('filters shared localhost and 127.0.0.1 files by stem with medium confidence and returns null when unmatched multi-file', async () => {
      const fs = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      const root = 'C:/Users/Test/AppData/Roaming/Macromedia/Flash Player/#SharedObjects/ID123';
      fs.writeFile(`${root}/localhost/HeroQuest.sol`, 'a');
      fs.writeFile(`${root}/localhost/OtherGame.sol`, 'b');

      const matched = await resolveFlashSave('D:/Games/Hero', 'HeroQuest', fs);
      assert.ok(matched);
      assert.equal(matched.confidence, 'medium');
      assert.deepEqual(matched.files, ['HeroQuest.sol']);

      const unmatched = await resolveFlashSave('D:/Games/Unknown', 'UnknownGame', fs);
      assert.equal(unmatched, null);

      const fs127 = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      fs127.writeFile(`${root}/127.0.0.1/SpaceShooter.sol`, 'a');
      fs127.writeFile(`${root}/127.0.0.1/Other.sol`, 'b');
      const matched127 = await resolveFlashSave('D:/Games/Space', 'SpaceShooter', fs127);
      assert.ok(matched127);
      assert.equal(matched127.confidence, 'medium');
      assert.deepEqual(matched127.files, ['SpaceShooter.sol']);
    });

    it('supports single non-shared-host fallback, excludes generic exeDir names, normalizes NFC/NFD, and guards ancestor & short-id collisions', async () => {
      // Single non-shared-host fallback
      const fsSingle = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      const root = 'C:/Users/Test/AppData/Roaming/Macromedia/Flash Player/#SharedObjects/ID123';
      fsSingle.writeFile(`${root}/example.com/save.sol`, 'a');
      const singleRes = await resolveFlashSave('D:/Games/Any', 'Unrelated', fsSingle);
      assert.ok(singleRes);
      assert.equal(singleRes.confidence, 'high');

      // Generic exeDir exclusion ('bin' / 'game')
      const fsGeneric = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      fsGeneric.writeFile(`${root}/localhost/bin.sol`, 'a');
      fsGeneric.writeFile(`${root}/localhost/MyFlash.sol`, 'b');
      const genericRes = await resolveFlashSave('D:/Games/MyFlash/bin', 'player', fsGeneric);
      assert.equal(genericRes, null);

      // Bidirectional NFC/NFD & case normalization
      const fsUnicode = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      const nfc = 'Caf\u00e9'.normalize('NFC');
      const nfd = 'Caf\u00e9'.normalize('NFD');
      fsUnicode.writeFile(`${root}/localhost/${nfd.toLowerCase()}.sol`, 'a');
      fsUnicode.writeFile(`${root}/localhost/other.sol`, 'b');
      const uniRes1 = await resolveFlashSave('D:/Games', nfc, fsUnicode);
      assert.ok(uniRes1);
      assert.deepEqual(uniRes1.files, [`${nfd.toLowerCase()}.sol`]);

      const fsUnicode2 = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      fsUnicode2.writeFile(`${root}/localhost/${nfc.toUpperCase()}/save.sol`, 'a');
      const uniRes2 = await resolveFlashSave('D:/Games', nfd, fsUnicode2);
      assert.ok(uniRes2);
      assert.equal(uniRes2.confidence, 'high');

      // Ancestor OS/Flash path-segment collision guard ('FlashPlayer' / 'Flash')
      const fsAncestor = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      fsAncestor.writeFile(`${root}/localhost/FlashPlayer.sol`, 'a');
      fsAncestor.writeFile(`${root}/localhost/OtherGame.sol`, 'b');
      const ancRes = await resolveFlashSave('D:/Games/Flash', 'FlashPlayer', fsAncestor);
      assert.ok(ancRes);
      assert.equal(ancRes.confidence, 'medium');
      assert.deepEqual(ancRes.files, ['FlashPlayer.sol']);

      // Short-identifier boundary (id.length <= 2)
      const fsShort = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      fsShort.writeFile(`${root}/localhost/ab.sol`, 'a');
      fsShort.writeFile(`${root}/localhost/about.sol`, 'b');
      const shortRes = await resolveFlashSave('D:/Games/x', 'ab', fsShort);
      assert.ok(shortRes);
      assert.equal(shortRes.confidence, 'medium');
      assert.deepEqual(shortRes.files, ['ab.sol']);

      const fsShortMiss = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      fsShortMiss.writeFile(`${root}/localhost/about.sol`, 'a');
      fsShortMiss.writeFile(`${root}/localhost/cab.sol`, 'b');
      assert.equal(await resolveFlashSave('D:/Games/x', 'ab', fsShortMiss), null);

      const fsShortSubdir = new MockFileSystemProvider({ appDataPath: 'C:/Users/Test/AppData/Roaming' });
      fsShortSubdir.writeFile(`${root}/localhost/about/save.sol`, 'a');
      fsShortSubdir.writeFile(`${root}/localhost/ab/save.sol`, 'b');
      const shortSubRes = await resolveFlashSave('D:/Games/x', 'ab', fsShortSubdir);
      assert.ok(shortSubRes);
      assert.equal(shortSubRes.confidence, 'high');
      assert.equal(shortSubRes.path, `${root}/localhost/ab`);
    });
  });
});
