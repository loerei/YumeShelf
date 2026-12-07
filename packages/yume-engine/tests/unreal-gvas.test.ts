import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  UnrealGvasSaveCodec,
  GVAS_WIRE_META,
  type GvasWireMeta,
} from '../src/save-codecs/unreal-gvas.ts';
import { SaveCodecError } from '../src/save-codecs/errors.ts';

// --- Binary Builder Helpers for Synthetic GVAS Fixtures ---

function fstr(s: string, forceUtf16 = false): Buffer {
  if (s.length === 0) {
    const b = Buffer.alloc(4);
    b.writeInt32LE(0, 0);
    return b;
  }
  const utf16 = forceUtf16 || /[^\x00-\x7f]/.test(s);
  if (utf16) {
    const body = Buffer.from(s + '\0', 'utf16le');
    const len = Buffer.alloc(4);
    len.writeInt32LE(-(body.length / 2), 0);
    return Buffer.concat([len, body]);
  }
  const body = Buffer.from(s + '\0', 'utf8');
  const len = Buffer.alloc(4);
  len.writeInt32LE(body.length, 0);
  return Buffer.concat([len, body]);
}

function i32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(v, 0);
  return b;
}

function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v, 0);
  return b;
}

function u16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v, 0);
  return b;
}

function u8(v: number): Buffer {
  return Buffer.from([v & 0xff]);
}

function i64(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(v, 0);
  return b;
}

function u64(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v, 0);
  return b;
}

function f32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeFloatLE(v, 0);
  return b;
}

function f64(v: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v, 0);
  return b;
}

function typeNameNode(name: string, inner: Buffer[] = []): Buffer {
  return Buffer.concat([fstr(name), i32(inner.length), ...inner]);
}

function buildGvasHeader(opts: {
  saveGameFileVersion: number;
  packageVersionUE4?: number;
  packageVersionUE5?: number;
  customVersions?: Array<{ guid: Buffer; version: number }>;
  className?: string;
  rootSerializationControl?: number;
}): Buffer {
  const parts: Buffer[] = [
    Buffer.from('GVAS', 'ascii'),
    i32(opts.saveGameFileVersion),
    i32(opts.packageVersionUE4 ?? 522),
  ];
  if (opts.saveGameFileVersion >= 3) {
    parts.push(i32(opts.packageVersionUE5 ?? 1012));
  }
  parts.push(u16(5), u16(4), u16(0), u32(33043543), fstr('++UE5+Release-5.4'));
  const cvs = opts.customVersions ?? [
    { guid: Buffer.from('11223344556677889900aabbccddeeff', 'hex'), version: 1 },
  ];
  parts.push(i32(3), i32(cvs.length));
  for (const cv of cvs) {
    parts.push(cv.guid, i32(cv.version));
  }
  parts.push(fstr(opts.className ?? '/Game/Blueprints/BP_MySaveGame.BP_MySaveGame_C'));
  if (opts.rootSerializationControl !== undefined) {
    parts.push(u8(opts.rootSerializationControl));
  }
  return Buffer.concat(parts);
}

function v3Tag(
  name: string,
  typeBuf: Buffer,
  payload: Buffer,
  flags = 0,
  extra?: { arrayIndex?: number; guid?: Buffer }
): Buffer {
  const parts: Buffer[] = [fstr(name), typeBuf, i32(payload.length), u8(flags)];
  if ((flags & 0x01) !== 0) {
    parts.push(i32(extra?.arrayIndex ?? 0));
  }
  if ((flags & 0x02) !== 0) {
    parts.push(extra?.guid ?? Buffer.alloc(16));
  }
  if (payload.length > 0) {
    parts.push(payload);
  }
  return Buffer.concat(parts);
}

function v2Tag(
  name: string,
  type: string,
  payload: Buffer,
  opts?: {
    arrayIndex?: number;
    structName?: string;
    structGuid?: Buffer;
    boolVal?: boolean;
    enumName?: string;
    innerType?: string;
    keyType?: string;
    valueType?: string;
  }
): Buffer {
  const parts: Buffer[] = [fstr(name), fstr(type), i32(payload.length), i32(opts?.arrayIndex ?? 0)];
  if (type === 'StructProperty') {
    parts.push(fstr(opts?.structName ?? 'CustomStruct'), opts?.structGuid ?? Buffer.alloc(16));
  } else if (type === 'BoolProperty') {
    parts.push(u8(opts?.boolVal ? 1 : 0));
  } else if (type === 'ByteProperty' || type === 'EnumProperty') {
    parts.push(fstr(opts?.enumName ?? 'None'));
  } else if (type === 'ArrayProperty' || type === 'SetProperty') {
    parts.push(fstr(opts?.innerType ?? 'IntProperty'));
  } else if (type === 'MapProperty') {
    parts.push(fstr(opts?.keyType ?? 'StrProperty'), fstr(opts?.valueType ?? 'IntProperty'));
  }
  parts.push(u8(0));
  if (payload.length > 0) {
    parts.push(payload);
  }
  return Buffer.concat(parts);
}

function assertParseFailed(fn: () => unknown, label: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof SaveCodecError, `${label}: expected SaveCodecError, got ${String(caught)}`);
  assert.equal(caught.code, 'PARSE_FAILED', `${label}: expected PARSE_FAILED, got ${caught.code}`);
}

describe('UnrealGvasSaveCodec', () => {
  it('sniffs GVAS magic bytes accurately', () => {
    assert.equal(UnrealGvasSaveCodec.sniff(Buffer.from('GVAS\x03\x00\x00\x00')), true);
    assert.equal(UnrealGvasSaveCodec.sniff(Buffer.from('GVA')), false);
    assert.equal(UnrealGvasSaveCodec.sniff(Buffer.from('WOLF\x00\x00')), false);
  });

  it('decodes and round-trips empty 0-property UE5.4+ GVAS v3 save byte-for-byte', () => {
    const raw = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      fstr('None'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
    ]);

    const decoded = UnrealGvasSaveCodec.decode(raw);
    assert.deepEqual(Object.keys(decoded), []);
    const reencoded = UnrealGvasSaveCodec.encode(decoded);
    assert.equal(Buffer.compare(reencoded, raw), 0);
  });

  it('round-trips UE5.4+ GVAS v3 scalars, enums, UTF-16LE, containers, structs, and opaque blobs byte-for-byte and after mutation', () => {
    const innerStructBody = Buffer.concat([
      v3Tag('SubScore', typeNameNode('IntProperty'), i32(42)),
      v3Tag('SubFlag', typeNameNode('BoolProperty'), Buffer.alloc(0), 0x10),
      fstr('None'),
    ]);

    const raw = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('EndingCode', typeNameNode('IntProperty'), i32(7)),
      v3Tag('PlatformAssigned', typeNameNode('BoolProperty'), Buffer.alloc(0), 0x10),
      v3Tag('IsHardcore', typeNameNode('BoolProperty'), Buffer.alloc(0), 0x00),
      v3Tag('Preset', typeNameNode('ByteProperty', [typeNameNode('GlobalPreset')]), fstr('GlobalPreset::NewEnumerator7')),
      v3Tag('ByteNum', typeNameNode('ByteProperty'), u8(200)),
      v3Tag('PlayerName', typeNameNode('StrProperty'), fstr('ゆめ太郎', true)),
      v3Tag('Health', typeNameNode('FloatProperty'), f32(98.5)),
      v3Tag('PlayTime', typeNameNode('DoubleProperty'), f64(12345.625)),
      v3Tag('Scores', typeNameNode('ArrayProperty', [typeNameNode('IntProperty')]), Buffer.concat([i32(3), i32(10), i32(20), i32(30)])),
      v3Tag('Tags', typeNameNode('SetProperty', [typeNameNode('StrProperty')]), Buffer.concat([i32(0), i32(2), fstr('alpha'), fstr('beta')])),
      v3Tag(
        'Inventory',
        typeNameNode('MapProperty', [typeNameNode('StrProperty'), typeNameNode('IntProperty')]),
        Buffer.concat([i32(0), i32(2), fstr('potion'), i32(5), fstr('elixir'), i32(2)])
      ),
      v3Tag('Nested', typeNameNode('StructProperty', [typeNameNode('MySubStruct')]), innerStructBody),
      v3Tag('Position', typeNameNode('StructProperty', [typeNameNode('Vector')]), Buffer.concat([f64(1.5), f64(-2.25), f64(3.75)])),
      v3Tag('OpaqueCustom', typeNameNode('DelegateProperty'), Buffer.from([0xde, 0xad, 0xbe, 0xef])),
      fstr('None'),
    ]);

    const decoded = UnrealGvasSaveCodec.decode(raw);
    assert.equal(decoded.EndingCode, 7);
    assert.equal(decoded.PlatformAssigned, true);
    assert.equal(decoded.IsHardcore, false);
    assert.equal(decoded.Preset, 'GlobalPreset::NewEnumerator7');
    assert.equal(decoded.ByteNum, 200);
    assert.equal(decoded.PlayerName, 'ゆめ太郎');
    assert.deepEqual(decoded.Scores, [10, 20, 30]);
    assert.deepEqual(decoded.Tags, ['alpha', 'beta']);
    assert.deepEqual(decoded.Inventory, [
      { key: 'potion', value: 5 },
      { key: 'elixir', value: 2 },
    ]);
    assert.deepEqual(decoded.Nested, { SubScore: 42, SubFlag: true });
    assert.deepEqual(decoded.Position, { x: 1.5, y: -2.25, z: 3.75 });
    assert.deepEqual(decoded.OpaqueCustom, { __rawBase64: Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString('base64') });

    const reencoded = UnrealGvasSaveCodec.encode(decoded);
    assert.equal(Buffer.compare(reencoded, raw), 0);

    decoded.EndingCode = 99;
    decoded.PlatformAssigned = false;
    decoded.IsHardcore = true;
    decoded.Preset = 'GlobalPreset::NewEnumerator1';
    decoded.PlayerName = '夢花子';
    (decoded.Scores as number[]).push(40);
    (decoded.Tags as string[]).push('gamma');
    (decoded.Inventory as Array<{ key: string; value: number }>)[0].value = 99;
    (decoded.Nested as Record<string, unknown>).SubScore = 100;

    const mutatedBuf = UnrealGvasSaveCodec.encode(decoded);
    const redecoded = UnrealGvasSaveCodec.decode(mutatedBuf);
    assert.equal(redecoded.EndingCode, 99);
    assert.equal(redecoded.PlatformAssigned, false);
    assert.equal(redecoded.IsHardcore, true);
    assert.equal(redecoded.Preset, 'GlobalPreset::NewEnumerator1');
    assert.equal(redecoded.PlayerName, '夢花子');
    assert.deepEqual(redecoded.Scores, [10, 20, 30, 40]);
    assert.deepEqual(redecoded.Tags, ['alpha', 'beta', 'gamma']);
    assert.deepEqual(redecoded.Inventory, [
      { key: 'potion', value: 99 },
      { key: 'elixir', value: 2 },
    ]);
    assert.deepEqual(redecoded.Nested, { SubScore: 100, SubFlag: true });
  });

  it('round-trips legacy GVAS v2 (UE4) properties byte-for-byte and after mutation', () => {
    const structBody = Buffer.concat([
      v2Tag('Level', 'IntProperty', i32(12)),
      fstr('None'),
    ]);

    const raw = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 2, packageVersionUE4: 518 }),
      v2Tag('Gold', 'IntProperty', i32(500)),
      v2Tag('HasKey', 'BoolProperty', Buffer.alloc(0), { boolVal: true }),
      v2Tag('Difficulty', 'ByteProperty', fstr('EDifficulty::Hard'), { enumName: 'EDifficulty' }),
      v2Tag('Stats', 'StructProperty', structBody, { structName: 'FPlayerStats' }),
      v2Tag('Items', 'ArrayProperty', Buffer.concat([i32(2), fstr('Sword'), fstr('Shield')]), { innerType: 'StrProperty' }),
      fstr('None'),
    ]);

    const decoded = UnrealGvasSaveCodec.decode(raw);
    assert.equal(decoded.Gold, 500);
    assert.equal(decoded.HasKey, true);
    assert.equal(decoded.Difficulty, 'EDifficulty::Hard');
    assert.deepEqual(decoded.Stats, { Level: 12 });
    assert.deepEqual(decoded.Items, ['Sword', 'Shield']);

    assert.equal(Buffer.compare(UnrealGvasSaveCodec.encode(decoded), raw), 0);

    decoded.Gold = 9999;
    decoded.HasKey = false;
    (decoded.Stats as Record<string, unknown>).Level = 50;
    const redecoded = UnrealGvasSaveCodec.decode(UnrealGvasSaveCodec.encode(decoded));
    assert.equal(redecoded.Gold, 9999);
    assert.equal(redecoded.HasKey, false);
    assert.deepEqual(redecoded.Stats, { Level: 50 });
  });

  it('handles duplicate static-array property names (ArrayIndex = 0 and 1) without collision', () => {
    const raw = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('SlotValue', typeNameNode('IntProperty'), i32(100), 0x00),
      v3Tag('SlotValue', typeNameNode('IntProperty'), i32(200), 0x01, { arrayIndex: 1 }),
      fstr('None'),
    ]);

    const decoded = UnrealGvasSaveCodec.decode(raw);
    assert.equal(decoded.SlotValue, 100);
    assert.equal(decoded['SlotValue[1]'], 200);
    assert.equal(Buffer.compare(UnrealGvasSaveCodec.encode(decoded), raw), 0);

    decoded.SlotValue = 111;
    decoded['SlotValue[1]'] = 222;
    const redecoded = UnrealGvasSaveCodec.decode(UnrealGvasSaveCodec.encode(decoded));
    assert.equal(redecoded.SlotValue, 111);
    assert.equal(redecoded['SlotValue[1]'], 222);
  });

  it('decodes and validates >53-bit 64-bit integers (Int64Property, UInt64Property, DateTime) as exact decimal strings', () => {
    const steamId = 76561198012345678n;
    const ticks = 638400000000000000n;
    const negBig = -9007199254740995n;

    const raw = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('SteamId', typeNameNode('UInt64Property'), u64(steamId)),
      v3Tag('SignedBig', typeNameNode('Int64Property'), i64(negBig)),
      v3Tag('SavedAt', typeNameNode('StructProperty', [typeNameNode('DateTime')]), i64(ticks)),
      fstr('None'),
    ]);

    const decoded = UnrealGvasSaveCodec.decode(raw);
    assert.equal(decoded.SteamId, '76561198012345678');
    assert.equal(decoded.SignedBig, '-9007199254740995');
    assert.equal(decoded.SavedAt, '638400000000000000');

    const serialized = JSON.stringify(decoded);
    assert.ok(serialized.includes('76561198012345678'));

    assert.equal(Buffer.compare(UnrealGvasSaveCodec.encode(decoded), raw), 0);

    decoded.SteamId = '76561198012345679';
    const redecoded = UnrealGvasSaveCodec.decode(UnrealGvasSaveCodec.encode(decoded));
    assert.equal(redecoded.SteamId, '76561198012345679');

    for (const bad of ['-1', 'not-a-number', '', '   ', '0x10']) {
      decoded.SteamId = bad;
      assertParseFailed(() => UnrealGvasSaveCodec.encode(decoded), `UInt64Property(${JSON.stringify(bad)})`);
    }
    decoded.SteamId = '76561198012345679';

    for (const bad of ['9223372036854775808', '-9223372036854775809', 'not-a-number', '', '   ']) {
      decoded.SignedBig = bad;
      assertParseFailed(() => UnrealGvasSaveCodec.encode(decoded), `Int64Property(${JSON.stringify(bad)})`);
    }
  });

  it('enforces resolveMaxDecompressedBytes ceiling and respects allowLargeSaves', () => {
    const raw = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('Payload', typeNameNode('StrProperty'), fstr('A'.repeat(256))),
      fstr('None'),
    ]);

    assertParseFailed(
      () => UnrealGvasSaveCodec.decode(raw, { maxBufferSizeBytes: 64 }),
      'oversized buffer'
    );

    const decoded = UnrealGvasSaveCodec.decode(raw, {
      maxBufferSizeBytes: 64,
      allowLargeSaves: true,
    });
    assert.equal(decoded.Payload, 'A'.repeat(256));
  });

  it('rejects adversarial DoS, malformed, truncated, and prototype-pollution payloads with SaveCodecError(PARSE_FAILED)', () => {
    let deepType = typeNameNode('IntProperty');
    for (let i = 0; i < 135; i++) {
      deepType = typeNameNode('ArrayProperty', [deepType]);
    }
    const deepTypeBuf = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('Deep', deepType, i32(0)),
      fstr('None'),
    ]);
    assertParseFailed(() => UnrealGvasSaveCodec.decode(deepTypeBuf), 'deep FPropertyTypeName decode');

    const validSmall = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('Num', typeNameNode('IntProperty'), i32(1)),
      fstr('None'),
    ]);
    const validDecoded = UnrealGvasSaveCodec.decode(validSmall);
    let deepObj: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 135; i++) {
      deepObj = { child: deepObj };
    }
    validDecoded.Num = deepObj;
    assertParseFailed(() => UnrealGvasSaveCodec.encode(validDecoded), 'deep object encode');

    const hugeCustomVersions = Buffer.concat([
      Buffer.from('GVAS', 'ascii'),
      i32(3),
      i32(522),
      i32(1012),
      u16(5), u16(4), u16(0), u32(1), fstr('branch'),
      i32(3),
      i32(0x7fffffff),
    ]);
    assertParseFailed(() => UnrealGvasSaveCodec.decode(hugeCustomVersions), 'huge CustomVersions count');

    const hugeArrayBuf = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('HugeArr', typeNameNode('ArrayProperty', [typeNameNode('IntProperty')]), i32(0x7fffffff)),
      fstr('None'),
    ]);
    assertParseFailed(() => UnrealGvasSaveCodec.decode(hugeArrayBuf), 'huge ArrayProperty count');

    const chunkPayload = Buffer.concat([i32(25_000), Buffer.alloc(25_000)]);
    const manyNodesBuf = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('B1', typeNameNode('ArrayProperty', [typeNameNode('ByteProperty')]), chunkPayload),
      v3Tag('B2', typeNameNode('ArrayProperty', [typeNameNode('ByteProperty')]), chunkPayload),
      v3Tag('B3', typeNameNode('ArrayProperty', [typeNameNode('ByteProperty')]), chunkPayload),
      v3Tag('B4', typeNameNode('ArrayProperty', [typeNameNode('ByteProperty')]), chunkPayload),
      v3Tag('B5', typeNameNode('ArrayProperty', [typeNameNode('ByteProperty')]), chunkPayload),
      fstr('None'),
    ]);
    assertParseFailed(() => UnrealGvasSaveCodec.decode(manyNodesBuf), 'cumulative MAX_NODES');

    const int32MinStr = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('BadStr', typeNameNode('StrProperty'), i32(-2147483648)),
      fstr('None'),
    ]);
    assertParseFailed(() => UnrealGvasSaveCodec.decode(int32MinStr), 'INT32_MIN FString');

    const oversizedStr = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('BadStr2', typeNameNode('StrProperty'), i32(999999)),
      fstr('None'),
    ]);
    assertParseFailed(() => UnrealGvasSaveCodec.decode(oversizedStr), 'oversized FString');

    const missingNone = Buffer.concat([
      buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
      v3Tag('Score', typeNameNode('IntProperty'), i32(10)),
    ]);
    assertParseFailed(() => UnrealGvasSaveCodec.decode(missingNone), 'missing None terminator');

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = Buffer.concat([
        buildGvasHeader({ saveGameFileVersion: 3, packageVersionUE5: 1012, rootSerializationControl: 0 }),
        v3Tag(key, typeNameNode('IntProperty'), i32(1)),
        fstr('None'),
      ]);
      assertParseFailed(() => UnrealGvasSaveCodec.decode(polluted), `prototype pollution key ${key}`);
    }

    assertParseFailed(() => UnrealGvasSaveCodec.decode(Buffer.from('NOT_GVAS')), 'non-GVAS magic');
    assertParseFailed(() => UnrealGvasSaveCodec.encode({ foo: 1 }), 'encode without GVAS_WIRE_META');

    const ok = UnrealGvasSaveCodec.decode(validSmall);
    assert.ok((ok as Record<symbol, unknown>)[GVAS_WIRE_META] as GvasWireMeta);
    assert.equal(Object.keys(ok).includes(String(GVAS_WIRE_META)), false);
  });
});
