import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import * as esmEngine from '../dist/index.js';
import {
  SaveCodecError,
  UNITY_AES_JSON_WIRE_META,
  UnityAesJsonSaveCodec,
  UnityEs3SaveCodec,
  applySaveUpdates,
  decodeSaveFile,
  detectSaveStrategy,
  encodeSaveFile,
  extractSaveSchema,
  extractUnityStringLiterals,
  type EngineLogger,
  type IFileHandle,
  type IFileSystem,
  type UnityAesAlgorithm,
  type UnityAesIvMode,
  type UnityAesKeyDescriptor,
} from '../dist/index.js';

const require = createRequire(import.meta.url);
const cjsEngine = require('../dist/index.cjs') as typeof esmEngine;

// Non-executed compile-time contract checks enforced by `tsc --noEmit -p tsconfig.test.json`
const _assertUnityAesContracts = (): void => {
  const _validFixed = {
    keyHex: 'a'.repeat(64),
    algorithm: 'aes-256-cbc',
    ivMode: 'fixed-iv',
    ivHex: 'b'.repeat(32),
    encoding: 'base64',
    hasOuterBom: true,
    hasInnerBom: true,
  } satisfies UnityAesKeyDescriptor;
  void _validFixed;

  const _validIvMode: UnityAesIvMode = 'fixed-iv';
  void _validIvMode;

  // @ts-expect-error: disallowed ivMode must be rejected
  const _invalidIvMode: UnityAesIvMode = 'ctr';
  void _invalidIvMode;

  const _invalidAlg: UnityAesKeyDescriptor = {
    keyHex: 'a'.repeat(64),
    // @ts-expect-error: disallowed algorithm must be rejected
    algorithm: 'aes-256-gcm',
    ivMode: 'fixed-iv',
    ivHex: 'b'.repeat(32),
    encoding: 'base64',
  };
  void _invalidAlg;

  const _excessProp: UnityAesKeyDescriptor = {
    keyHex: 'a'.repeat(64),
    algorithm: 'aes-256-cbc',
    ivMode: 'prepended-iv',
    encoding: 'base64',
    // @ts-expect-error: excess property must be rejected (no loose index signature)
    unexpectedField: true,
  };
  void _excessProp;
};
void _assertUnityAesContracts;

function createMockFs(files: Record<string, Buffer>): IFileSystem {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/');
  const map = new Map<string, Buffer>();
  for (const [k, v] of Object.entries(files)) {
    map.set(norm(k), v);
  }
  return {
    async open(filePath: string): Promise<IFileHandle> {
      const buf = map.get(norm(filePath));
      if (!buf) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return {
        async read(offset: number, length: number) {
          return buf.subarray(offset, offset + length);
        },
        async close() {},
      };
    },
    async readFile(filePath: string, encoding?: BufferEncoding) {
      const buf = map.get(norm(filePath));
      if (!buf) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return encoding ? buf.toString(encoding) : buf;
    },
    async stat(filePath: string) {
      const buf = map.get(norm(filePath));
      if (!buf) throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      return { size: buf.length, isDirectory: () => false, isFile: () => true };
    },
    async readdir() {
      return [];
    },
    async exists(filePath: string) {
      return map.has(norm(filePath));
    },
  };
}

function buildSyntheticIl2CppMetadata(literals: string[], version = 31): Buffer {
  const dataChunks = literals.map((s) => Buffer.from(s, 'utf8'));
  const headerSize = 0x20;
  const tableOffset = headerSize;
  const tableSize = literals.length * 8;
  const dataOffset = tableOffset + tableSize;
  const dataBuf = Buffer.concat(dataChunks);
  const out = Buffer.alloc(dataOffset + dataBuf.length);

  out.writeUInt32LE(0xfab11baf, 0x00);
  out.writeUInt32LE(version, 0x04);
  out.writeUInt32LE(tableOffset, 0x08);
  out.writeUInt32LE(tableSize, 0x0c);
  out.writeUInt32LE(dataOffset, 0x10);
  out.writeUInt32LE(dataBuf.length, 0x14);

  let cursor = 0;
  for (let i = 0; i < literals.length; i += 1) {
    const len = dataChunks[i].length;
    out.writeUInt32LE(len, tableOffset + i * 8);
    out.writeUInt32LE(cursor, tableOffset + i * 8 + 4);
    dataChunks[i].copy(out, dataOffset + cursor);
    cursor += len;
  }
  return out;
}

function buildSyntheticMonoAssembly(literals: string[]): Buffer {
  // Minimal PE32 + CLR header + #US stream
  const usChunks: Buffer[] = [Buffer.from([0x00])];
  for (const lit of literals) {
    const utf16 = Buffer.from(lit, 'utf16le');
    const rawLen = utf16.length + 1;
    assert.ok(rawLen < 128);
    usChunks.push(Buffer.from([rawLen]), utf16, Buffer.from([0x00]));
  }
  const usStream = Buffer.concat(usChunks);

  const peOff = 0x80;
  const optOff = peOff + 24;
  const optSize = 224;
  const secOff = optOff + optSize;
  const rawOff = 0x400;
  const rvaBase = 0x2000;

  const clrRel = 0;
  const metaRel = 0x40;
  const versionStr = Buffer.from('v4.0.30319\0\0', 'ascii'); // 12 bytes
  const streamHeader = Buffer.alloc(12);
  const usRelFromMeta = 16 + versionStr.length + 4 + 12;
  streamHeader.writeUInt32LE(usRelFromMeta, 0);
  streamHeader.writeUInt32LE(usStream.length, 4);
  Buffer.from('#US\0', 'ascii').copy(streamHeader, 8);

  const metaBuf = Buffer.concat([
    Buffer.alloc(16),
    versionStr,
    Buffer.from([0, 0, 1, 0]), // flags=0, streamCount=1
    streamHeader,
    usStream,
  ]);
  metaBuf.writeUInt32LE(0x424a5342, 0); // BSJB
  metaBuf.writeUInt32LE(versionStr.length, 12);

  const totalSize = rawOff + metaRel + metaBuf.length + 64;
  const dll = Buffer.alloc(totalSize);
  dll.writeUInt16LE(0x5a4d, 0); // MZ
  dll.writeUInt32LE(peOff, 0x3c);
  dll.writeUInt32LE(0x00004550, peOff); // PE\0\0
  dll.writeUInt16LE(1, peOff + 6); // 1 section
  dll.writeUInt16LE(optSize, peOff + 20);
  dll.writeUInt16LE(0x010b, optOff); // PE32

  // CLR DataDirectory (#14) at optOff + 96 + 14*8
  dll.writeUInt32LE(rvaBase + clrRel, optOff + 96 + 14 * 8);
  dll.writeUInt32LE(72, optOff + 96 + 14 * 8 + 4);

  // Section header
  Buffer.from('.text\0\0\0', 'ascii').copy(dll, secOff);
  dll.writeUInt32LE(metaRel + metaBuf.length, secOff + 8);
  dll.writeUInt32LE(rvaBase, secOff + 12);
  dll.writeUInt32LE(metaRel + metaBuf.length, secOff + 16);
  dll.writeUInt32LE(rawOff, secOff + 20);

  // CLR header at rawOff + clrRel -> metadataRva at +8
  dll.writeUInt32LE(rvaBase + metaRel, rawOff + clrRel + 8);
  metaBuf.copy(dll, rawOff + metaRel);
  return dll;
}

function encryptPrependedIvCbc(
  plainText: string,
  key: Buffer,
  encoding: 'base64' | 'raw' = 'base64'
): Buffer {
  const bits = key.length * 8;
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(`aes-${bits}-cbc`, key, iv);
  const ct = Buffer.concat([iv, cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()]);
  return encoding === 'base64' ? Buffer.from(ct.toString('base64'), 'utf8') : ct;
}

describe('UnityAesJsonSaveCodec (@yumeshelf/engine)', () => {
  it('sniffs Base64 and Unity-scoped raw AES payloads while rejecting plain JSON, ES3, and non-Unity', () => {
    const key = Buffer.from('0123456789abcdef', 'utf8');
    const b64 = encryptPrependedIvCbc('{"gold":100,"name":"hero"}', key, 'base64');
    const raw = encryptPrependedIvCbc('{"gold":100,"name":"hero"}', key, 'raw');

    assert.equal(UnityEs3SaveCodec.sniff(b64, { engine: 'unity' }), false);
    assert.equal(UnityAesJsonSaveCodec.sniff(b64, { engine: 'unity' }), true);
    assert.equal(detectSaveStrategy('Nekomimi_Data.json', b64, undefined, { engine: 'unity' }), 'unity-aes-json');

    assert.equal(UnityAesJsonSaveCodec.sniff(raw, { engine: 'unity' }), true);
    assert.equal(UnityAesJsonSaveCodec.sniff(raw, { engine: 'rpg-maker' }), false);
    assert.equal(UnityAesJsonSaveCodec.sniff(b64, { engine: 'rpg-maker' }), false);
    assert.equal(UnityAesJsonSaveCodec.sniff(b64), false);

    // Full-data replacement write (no rawBuffer, no wireMeta symbol, only cached unityAesKey)
    assert.equal(
      detectSaveStrategy('Nekomimi_Data.json', undefined, { gold: 999 }, {
        engine: 'unity',
        unityAesKey: {
          keyHex: key.toString('hex'),
          algorithm: 'aes-128-cbc',
          ivMode: 'prepended-iv',
          encoding: 'base64',
        },
      }),
      'unity-aes-json'
    );

    // 16-byte-aligned plain text with multibyte UTF-8 split across byte 4096 must not sniff as ciphertext
    const prefixAscii = 'a'.repeat(4095);
    const splitUtf8 = Buffer.from(`${prefixAscii}あ${'b'.repeat(14)}`, 'utf8');
    assert.equal(splitUtf8.length % 16, 0);
    assert.equal(UnityAesJsonSaveCodec.sniff(splitUtf8, { engine: 'unity' }), false);

    const plainJson = Buffer.from('{\r\n  "SaveDataVersion": 3\r\n}', 'utf8');
    assert.equal(UnityAesJsonSaveCodec.sniff(plainJson, { engine: 'unity' }), false);
    assert.equal(detectSaveStrategy('save.json', plainJson, undefined, { engine: 'unity' }), 'pure-json');

    const sqliteHeader = Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.alloc(48, 1)]);
    assert.equal(UnityAesJsonSaveCodec.sniff(sqliteHeader, { engine: 'unity' }), false);
  });

  it('auto-discovers Substring(0, 16) key from IL2CPP global-metadata.dat and round-trips CRLF JSON', async () => {
    const fullPassword = 'c7c4yz4554e732983h1q2w3e4r3ds1s334e4dc';
    const key16 = Buffer.from(fullPassword.slice(0, 16), 'utf8');
    const originalJson =
      '{\r\n  "SaveDataVersion": 3,\r\n  "IsSavedInTrial": false,\r\n  "AccountData": {\r\n    "NowMoney": 500,\r\n    "Note": "テスト"\r\n  },\r\n  "SkillTreeData": {\r\n    "SkillTreeList": [\r\n      100\r\n    ]\r\n  }\r\n}';
    const encrypted = encryptPrependedIvCbc(originalJson, key16, 'base64');

    const metaBuf = buildSyntheticIl2CppMetadata([
      'UnityEngine.CoreModule',
      'SomeNoiseString1234567890',
      fullPassword,
      'Nekomimi_Data.json',
    ]);
    const mockFs = createMockFs({
      '/games/Nekomimi/Nekomimi.exe': Buffer.from('MZ'),
      '/games/Nekomimi/Nekomimi_Data/il2cpp_data/Metadata/global-metadata.dat': metaBuf,
    });

    const literals = await extractUnityStringLiterals('/games/Nekomimi/Nekomimi.exe', mockFs);
    assert.ok(literals.includes(fullPassword));

    let matchedDescriptor: UnityAesKeyDescriptor | undefined;
    const decoded = (await decodeSaveFile('unity-aes-json', encrypted, {
      fileName: 'Nekomimi_Data.json',
      options: {
        engine: 'unity',
        exePath: '/games/Nekomimi/Nekomimi.exe',
        fileSystem: mockFs,
        onUnityAesKeyMatched: (d) => {
          matchedDescriptor = d;
        },
      },
    })) as Record<string, unknown>;

    assert.equal(decoded.SaveDataVersion, 3);
    assert.equal((decoded.AccountData as Record<string, unknown>).NowMoney, 500);
    assert.equal((decoded.AccountData as Record<string, unknown>).Note, 'テスト');
    assert.ok(matchedDescriptor);
    assert.equal(matchedDescriptor.keyHex, key16.toString('hex'));
    assert.equal(matchedDescriptor.algorithm, 'aes-128-cbc');
    assert.equal(matchedDescriptor.ivMode, 'prepended-iv');
    assert.equal(matchedDescriptor.encoding, 'base64');

    const schema = extractSaveSchema('unity-aes-json', decoded, {
      gameKey: 'neko',
      fileName: 'Nekomimi_Data.json',
    });
    const fieldIds = schema.fields.map((f) => f.id);
    assert.ok(fieldIds.includes('variables:SaveDataVersion'));
    assert.ok(fieldIds.includes('variables:IsSavedInTrial'));
    assert.ok(fieldIds.includes('AccountData:NowMoney'));
    assert.ok(fieldIds.includes('AccountData:Note'));
    assert.ok(fieldIds.includes('SkillTreeData:SkillTreeList[0]'));

    const wireMeta = (decoded as Record<symbol, any>)[UNITY_AES_JSON_WIRE_META];
    assert.equal(wireMeta.lineEnding, '\r\n');
    assert.equal(wireMeta.indent, 2);
    assert.equal(wireMeta.trailingNewline, false);

    // Round-trip nested edit via applySaveUpdates (takes rawBuffer) and decode with cached descriptor
    const reEncoded = await applySaveUpdates(
      'unity-aes-json',
      encrypted,
      {
        'variables:IsSavedInTrial': true,
        'AccountData:NowMoney': 9999,
        'SkillTreeData:SkillTreeList[0]': 200,
      },
      { fileName: 'Nekomimi_Data.json', engine: 'unity', unityAesKey: matchedDescriptor }
    );
    const reDecoded = (await decodeSaveFile('unity-aes-json', reEncoded, {
      fileName: 'Nekomimi_Data.json',
      options: {
        engine: 'unity',
        unityAesKey: matchedDescriptor,
      },
    })) as Record<string, unknown>;

    assert.equal(reDecoded.IsSavedInTrial, true);
    assert.equal((reDecoded.AccountData as Record<string, unknown>).NowMoney, 9999);
    assert.equal((reDecoded.AccountData as Record<string, unknown>).Note, 'テスト');
    assert.deepEqual((reDecoded.SkillTreeData as Record<string, unknown>).SkillTreeList, [200]);
  });

  it('auto-discovers MD5/SHA256/Hex/Base64 keys from Mono Assembly-CSharp.dll #US heap', async () => {
    const secret = 'mono-secret-seed';
    const md5Key = crypto.createHash('md5').update(secret, 'utf8').digest();
    const encrypted = encryptPrependedIvCbc('{"level":12,"hp":250}', md5Key, 'raw');

    const dllBuf = buildSyntheticMonoAssembly(['HelloWorld', secret, 'AnotherLiteral']);
    const mockFs = createMockFs({
      '/games/MonoGame/MonoGame.exe': Buffer.from('MZ'),
      '/games/MonoGame/MonoGame_Data/Managed/Assembly-CSharp.dll': dllBuf,
    });

    const decoded = (await decodeSaveFile('unity-aes-json', encrypted, {
      fileName: 'Save01.dat',
      options: {
        engine: 'unity',
        exePath: '/games/MonoGame/MonoGame.exe',
        fileSystem: mockFs,
      },
    })) as Record<string, unknown>;

    assert.equal(decoded.level, 12);
    assert.equal(decoded.hp, 250);

    const reEncoded = await encodeSaveFile('unity-aes-json', decoded);
    assert.equal(reEncoded.length % 16, 0);
  });

  it('throws UNITY_AES_KEY_NOT_FOUND when no key matches and honors AbortSignal', async () => {
    const unknownKey = crypto.randomBytes(16);
    const encrypted = encryptPrependedIvCbc('{"x":1}', unknownKey, 'base64');

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', encrypted, {
          options: {
            engine: 'unity',
            unityStringLiterals: ['wrong-key-one', 'wrong-key-two'],
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', encrypted, {
          options: {
            engine: 'unity',
            exePath: '/games/Aborted/Game.exe',
            signal: controller.signal,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
  });

  it('rejects high-bit UTF-8 bytes past offset 256 via lossless latin1 Base64 decoding', async () => {
    const nonAsciiPast256 = Buffer.concat([
      Buffer.from('A'.repeat(256), 'utf8'),
      Buffer.from('\u0430'.repeat(32), 'utf8'),
    ]);
    const bomNonAsciiPast256 = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('A'.repeat(256), 'utf8'),
      Buffer.from('\u0430'.repeat(32), 'utf8'),
    ]);

    for (const buf of [nonAsciiPast256, bomNonAsciiPast256]) {
      assert.equal(UnityAesJsonSaveCodec.sniff(buf, { engine: 'unity' }), false);
      await assert.rejects(
        () => decodeSaveFile('unity-aes-json', buf, { options: { engine: 'unity' } }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
    }
  });

  it('handles 16-byte single-block Base64 (24-char & 27-byte BOM), boundary rejections, compact round-trip, and non-Buffer ingress guards', async () => {
    // 16-byte single-block Base64 (24 chars) and outer-BOM Base64 (27 bytes): both < legacy 44-byte guard
    const singleBlockRaw = Buffer.from('476020a53e80b43681510cc2f3d5ce6a', 'hex'); // ECB('{"a":1}', 'M'.repeat(32))
    const singleBlockB64 = Buffer.from(singleBlockRaw.toString('base64'), 'utf8'); // length === 24
    const singleBlockBomB64 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), singleBlockB64]); // length === 27
    assert.equal(singleBlockB64.length, 24);
    assert.equal(singleBlockBomB64.length, 27);
    assert.equal(UnityAesJsonSaveCodec.sniff(singleBlockB64, { engine: 'unity' }), true);
    assert.equal(UnityAesJsonSaveCodec.sniff(singleBlockBomB64, { engine: 'unity' }), true);

    // Boundary rejections (< 24 Base64 chars after optional BOM strip)
    assert.equal(
      UnityAesJsonSaveCodec.sniff(Buffer.from('A'.repeat(20), 'utf8'), { engine: 'unity' }),
      false
    );
    assert.equal(
      UnityAesJsonSaveCodec.sniff(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('A'.repeat(20), 'utf8')]),
        { engine: 'unity' }
      ),
      false
    );

    // Decode + mutate + re-encode round-trip preserving hasOuterBom and compact 27-byte single-block wire length
    const updatedSingleB64 = await applySaveUpdates(
      'unity-aes-json',
      singleBlockBomB64,
      { 'variables:a': 2 },
      { engine: 'unity', unityStringLiterals: ['M'.repeat(32)] }
    );
    assert.equal(updatedSingleB64.length, 27);
    assert.ok(updatedSingleB64.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
    assert.equal(
      (
        await decodeSaveFile('unity-aes-json', updatedSingleB64, {
          options: { engine: 'unity', unityStringLiterals: ['M'.repeat(32)] },
        })
      ).a,
      2
    );

    // Non-Buffer ingress guard in unwrapWirePayload (!Buffer.isBuffer(rawBuffer))
    assert.equal(
      UnityAesJsonSaveCodec.sniff('A'.repeat(32) as unknown as Buffer, { engine: 'unity' }),
      false
    );
    assert.equal(
      UnityAesJsonSaveCodec.sniff(undefined as unknown as Buffer, { engine: 'unity' }),
      false
    );
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', 'A'.repeat(32) as unknown as Buffer, {
          options: { engine: 'unity', unityStringLiterals: ['M'.repeat(32)] },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
    );
  });

  it('preserves outer/inner UTF-8 BOMs per slot without cross-slot carryover and redacts non-enumerable wireMeta secrets', async () => {
    const keyBuf = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
    const ivBuf = Buffer.from('fedcba9876543210', 'utf8');
    const keyHex = keyBuf.toString('hex');
    const ivHex = ivBuf.toString('hex');

    const encryptFixed = (
      jsonText: string,
      opts: { outerBom: boolean; innerBom: boolean }
    ): Buffer => {
      const plainBuf = Buffer.from(opts.innerBom ? `\uFEFF${jsonText}` : jsonText, 'utf8');
      const cipher = crypto.createCipheriv('aes-256-cbc', keyBuf, ivBuf);
      const rawCt = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
      const b64 = Buffer.from(rawCt.toString('base64'), 'utf8');
      return opts.outerBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b64]) : b64;
    };

    const decryptRawPlainBytes = (wireBuf: Buffer): { hasOuterBom: boolean; plainBuf: Buffer } => {
      const hasOuterBom =
        wireBuf.length >= 3 &&
        wireBuf[0] === 0xef &&
        wireBuf[1] === 0xbb &&
        wireBuf[2] === 0xbf;
      const b64Str = (hasOuterBom ? wireBuf.subarray(3) : wireBuf).toString('utf8');
      const ct = Buffer.from(b64Str, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-cbc', keyBuf, ivBuf);
      const plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
      return { hasOuterBom, plainBuf };
    };

    const baseDescriptor: UnityAesKeyDescriptor = {
      keyHex,
      algorithm: 'aes-256-cbc',
      ivMode: 'fixed-iv',
      ivHex,
      encoding: 'base64',
    };

    // Slot 1: outer BOM + inner BOM
    const slot1Raw = encryptFixed('{"slot":1,"gold":100}', { outerBom: true, innerBom: true });
    let cachedFromSlot1: UnityAesKeyDescriptor | undefined;
    const decodedFixed = (await decodeSaveFile('unity-aes-json', slot1Raw, {
      options: {
        engine: 'unity',
        unityAesKey: baseDescriptor,
        onUnityAesKeyMatched: (d) => {
          cachedFromSlot1 = d;
        },
      },
    })) as Record<string, unknown>;
    assert.equal(decodedFixed.slot, 1);
    assert.equal(cachedFromSlot1?.hasOuterBom, true);
    assert.equal(cachedFromSlot1?.hasInnerBom, true);

    // Re-encode Slot 1 via encodeSaveFile WITHOUT wireMeta (using cached descriptor)
    const reEncodedSlot1Fallback = await encodeSaveFile(
      'unity-aes-json',
      { slot: 1, gold: 250 },
      { options: { unityAesKey: cachedFromSlot1 } }
    );
    const slot1FallbackDec = decryptRawPlainBytes(reEncodedSlot1Fallback);
    assert.equal(slot1FallbackDec.hasOuterBom, true);
    assert.ok(slot1FallbackDec.plainBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));

    // Re-encode Slot 1 via applySaveUpdates
    const updatedSlot1 = await applySaveUpdates(
      'unity-aes-json',
      slot1Raw,
      { 'variables:gold': 500 },
      { engine: 'unity', unityAesKey: baseDescriptor }
    );
    const slot1UpdatedDec = decryptRawPlainBytes(updatedSlot1);
    assert.equal(slot1UpdatedDec.hasOuterBom, true);
    assert.ok(slot1UpdatedDec.plainBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));

    // Slot 2: NO outer BOM, NO inner BOM — decoded using Slot 1's cached descriptor (which has BOM flags = true)
    const slot2Raw = encryptFixed('{"slot":2,"gold":200}', { outerBom: false, innerBom: false });
    let cachedFromSlot2: UnityAesKeyDescriptor | undefined;
    const decodedSlot2 = (await decodeSaveFile('unity-aes-json', slot2Raw, {
      options: {
        engine: 'unity',
        unityAesKey: cachedFromSlot1,
        onUnityAesKeyMatched: (d) => {
          cachedFromSlot2 = d;
        },
      },
    })) as Record<string, unknown>;
    assert.equal(decodedSlot2.slot, 2);
    assert.equal(cachedFromSlot2?.hasOuterBom, false);
    assert.equal(cachedFromSlot2?.hasInnerBom, false);

    // Re-encode Slot 2 via encodeSaveFile (with wireMeta) and verify NO spurious BOMs
    const reEncodedSlot2 = await encodeSaveFile('unity-aes-json', decodedSlot2);
    const slot2Dec = decryptRawPlainBytes(reEncodedSlot2);
    assert.equal(slot2Dec.hasOuterBom, false);
    assert.equal(slot2Dec.plainBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false);

    // Re-decode Slot 2 to confirm round-trip fidelity
    const reDecodedSlot2 = (await decodeSaveFile('unity-aes-json', reEncodedSlot2, {
      options: { engine: 'unity', unityAesKey: baseDescriptor },
    })) as Record<string, unknown>;
    assert.equal(reDecodedSlot2.slot, 2);
    assert.equal(reDecodedSlot2.gold, 200);

    // wireMeta non-enumerability and secret-absence redaction on fixed-IV
    const meta = (decodedFixed as Record<symbol, unknown>)[UNITY_AES_JSON_WIRE_META] as Record<
      string,
      unknown
    >;
    assert.equal(Object.keys(meta).includes('keyHex'), false);
    assert.equal(Object.keys(meta).includes('ivHex'), false);
    assert.equal(Object.keys(meta).includes('toJSON'), false);
    assert.equal('keyHex' in { ...meta }, false);
    assert.equal('ivHex' in { ...meta }, false);
    const jsonStr = JSON.stringify(meta);
    const inspectedMeta = inspect(meta);
    const inspectedDecoded = inspect(decodedFixed, { showHidden: true });
    assert.equal(jsonStr.includes(keyHex), false);
    assert.equal(jsonStr.includes(ivHex), false);
    assert.equal(inspectedMeta.includes(keyHex), false);
    assert.equal(inspectedMeta.includes(ivHex), false);
    assert.equal(inspectedDecoded.includes(keyHex), false);
    assert.equal(inspectedDecoded.includes(ivHex), false);
    const parsedJson = JSON.parse(jsonStr) as Record<string, unknown>;
    assert.equal(parsedJson.keyHex, '[REDACTED]');
    assert.equal(parsedJson.ivHex, '[REDACTED]');
    assert.equal(inspectedMeta.includes('[REDACTED]'), true);

    // Non-fixed-IV decoded payload (prepended-iv): ivHex omitted, keyHex non-enumerable & redacted
    const prependedRaw = encryptPrependedIvCbc('{"gold":77}', keyBuf, 'base64');
    const decodedPrepended = (await decodeSaveFile('unity-aes-json', prependedRaw, {
      options: {
        engine: 'unity',
        unityAesKey: {
          keyHex,
          algorithm: 'aes-256-cbc',
          ivMode: 'prepended-iv',
          encoding: 'base64',
        },
      },
    })) as Record<string, unknown>;
    const prependedMeta = (decodedPrepended as Record<symbol, unknown>)[
      UNITY_AES_JSON_WIRE_META
    ] as Record<string, unknown>;
    assert.equal(Object.keys(prependedMeta).includes('keyHex'), false);
    assert.equal('keyHex' in { ...prependedMeta }, false);
    const parsedPrepended = JSON.parse(JSON.stringify(prependedMeta)) as Record<string, unknown>;
    assert.equal(parsedPrepended.keyHex, '[REDACTED]');
    assert.equal('ivHex' in parsedPrepended, false);
  });

  it('validates UnityAesKeyDescriptor strictly in encode (secret-free) and warns+falls through on malformed cached descriptors in decode', async () => {
    const secretKey65 = 'a'.repeat(65);
    const secretIv33 = 'b'.repeat(33);
    const secretKey32 = 'c'.repeat(32);
    const secretKey64 = 'd'.repeat(64);

    const invalidDescriptors: Array<Record<string, unknown>> = [
      { keyHex: '', algorithm: 'aes-256-cbc', ivMode: 'prepended-iv', encoding: 'base64' },
      { keyHex: 12345, algorithm: 'aes-256-cbc', ivMode: 'prepended-iv', encoding: 'base64' },
      { keyHex: secretKey32, algorithm: 'aes-256-cbc', ivMode: 'prepended-iv', encoding: 'base64' },
      { keyHex: secretKey65, algorithm: 'aes-256-cbc', ivMode: 'prepended-iv', encoding: 'base64' },
      { keyHex: secretKey64, algorithm: 'aes-256-cbc', ivMode: 'fixed-iv', encoding: 'base64' },
      {
        keyHex: secretKey64,
        algorithm: 'aes-256-cbc',
        ivMode: 'fixed-iv',
        ivHex: 999,
        encoding: 'base64',
      },
      {
        keyHex: secretKey64,
        algorithm: 'aes-256-cbc',
        ivMode: 'fixed-iv',
        ivHex: secretIv33,
        encoding: 'base64',
      },
      {
        keyHex: secretKey64,
        algorithm: 'aes-256-gcm' as unknown as UnityAesAlgorithm,
        ivMode: 'prepended-iv',
        encoding: 'base64',
      },
      {
        keyHex: secretKey64,
        algorithm: 'aes-256-cbc',
        ivMode: 'ctr' as unknown as UnityAesIvMode,
        encoding: 'base64',
      },
      {
        keyHex: secretKey64,
        algorithm: 'aes-256-cbc',
        ivMode: 'prepended-iv',
        encoding: 'hex-invalid',
      },
      { keyHex: secretKey64, algorithm: 'aes-256-cbc', ivMode: 'none', encoding: 'base64' },
      {
        keyHex: secretKey64,
        algorithm: 'aes-256-ecb',
        ivMode: 'prepended-iv',
        encoding: 'base64',
      },
    ];

    for (const badDesc of invalidDescriptors) {
      await assert.rejects(
        () =>
          encodeSaveFile(
            'unity-aes-json',
            { hp: 10 },
            { options: { unityAesKey: badDesc as unknown as UnityAesKeyDescriptor } }
          ),
        (err: unknown) => {
          assert.ok(err instanceof SaveCodecError);
          assert.equal(err.code, 'UNITY_AES_KEY_NOT_FOUND');
          assert.equal(err.message.includes(secretKey65), false);
          assert.equal(err.message.includes(secretIv33), false);
          assert.equal(err.message.includes(secretKey32), false);
          assert.equal(err.message.includes(secretKey64), false);
          return true;
        }
      );
    }

    // Malformed cached unityAesKey in decode() emits secret-free warn and falls through cleanly to discovery
    const realKeyStr = 'FallthroughTestKey12345678901234';
    const realKeyBuf = Buffer.from(realKeyStr, 'utf8');
    const prependedWire = encryptPrependedIvCbc('{"gold":4321}', realKeyBuf, 'base64');

    const badCachedCases: Array<Record<string, unknown>> = [
      { keyHex: '', algorithm: 'aes-256-cbc', ivMode: 'prepended-iv', encoding: 'base64' },
      { keyHex: 123, algorithm: 'aes-256-cbc', ivMode: 'prepended-iv', encoding: 'base64' },
      {
        keyHex: secretKey64,
        algorithm: 'aes-256-cbc',
        ivMode: 'fixed-iv',
        ivHex: secretIv33,
        encoding: 'base64',
      },
    ];

    for (const badCached of badCachedCases) {
      const warnCalls: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const logger: EngineLogger = {
        warn: (msg, meta) => warnCalls.push({ msg, meta }),
      };

      const decoded = (await decodeSaveFile('unity-aes-json', prependedWire, {
        options: {
          engine: 'unity',
          unityAesKey: badCached as unknown as UnityAesKeyDescriptor,
          unityStringLiterals: [realKeyStr],
          logger,
        },
      })) as Record<string, unknown>;

      assert.equal(decoded.gold, 4321);
      assert.equal(warnCalls.length, 1);
      assert.equal(typeof warnCalls[0].meta?.reason, 'string');
      const serializedLog = JSON.stringify(warnCalls[0]);
      assert.equal(serializedLog.includes(secretKey64), false);
      assert.equal(serializedLog.includes(secretIv33), false);
    }
  });

  it('round-trips Epic 25 Fungus non-finite Unity JSON saves through extractSaveSchema and applySaveUpdates', async () => {
    const keyBuf = Buffer.from('FungusNonFiniteKey12345678901234', 'utf8');
    const ivBuf = Buffer.from('FungusFixedIv123', 'utf8');
    const desc: UnityAesKeyDescriptor = {
      keyHex: keyBuf.toString('hex'),
      algorithm: 'aes-256-cbc',
      ivMode: 'fixed-iv',
      ivHex: ivBuf.toString('hex'),
      encoding: 'base64',
    };

    const rawJson =
      '{"saveDate":"2026-01-01","savedVariables":[{"flowchartName":"Main","key":"gold","variableType":"Integer","intValue":500},{"flowchartName":"Main","key":"posInf","variableType":"Float","floatValue":Infinity},{"flowchartName":"Main","key":"negInf","variableType":"Float","floatValue":-Infinity},{"flowchartName":"Main","key":"nanVal","variableType":"Float","floatValue":NaN},{"flowchartName":"Main","key":"note","variableType":"String","stringValue":"Infinity and NaN"}]}';
    const cipher = crypto.createCipheriv('aes-256-cbc', keyBuf, ivBuf);
    const wire = Buffer.from(
      Buffer.concat([cipher.update(Buffer.from(rawJson, 'utf8')), cipher.final()]).toString(
        'base64'
      ),
      'utf8'
    );

    const decoded = await decodeSaveFile('unity-aes-json', wire, {
      options: { engine: 'unity', unityAesKey: desc },
    });
    const schema = extractSaveSchema('unity-aes-json', decoded);
    const allFields = schema.fields;

    const posInfField = allFields.find((f) => f.label === 'posInf' || f.key.includes('posInf'));
    const negInfField = allFields.find((f) => f.label === 'negInf' || f.key.includes('negInf'));
    const nanField = allFields.find((f) => f.label === 'nanVal' || f.key.includes('nanVal'));
    const goldField = allFields.find((f) => f.label === 'gold' || f.key.includes('gold'));

    assert.ok(posInfField, 'posInf field must be extracted');
    assert.ok(negInfField, 'negInf field must be extracted');
    assert.ok(nanField, 'nanVal field must be extracted');
    assert.ok(goldField, 'gold field must be extracted');

    assert.equal(posInfField.type, 'string');
    assert.equal(posInfField.value, 'Infinity');
    assert.equal(posInfField.readOnly, true);

    assert.equal(negInfField.type, 'string');
    assert.equal(negInfField.value, '-Infinity');
    assert.equal(negInfField.readOnly, true);

    assert.equal(nanField.type, 'string');
    assert.equal(nanField.value, 'NaN');
    assert.equal(nanField.readOnly, true);

    const updatedWire = await applySaveUpdates(
      'unity-aes-json',
      wire,
      { [goldField.id]: 9999 },
      { engine: 'unity', unityAesKey: desc }
    );

    // Decrypt raw updated wire to confirm bare Infinity/-Infinity/NaN and quoted string literal preserved
    const decipher = crypto.createDecipheriv('aes-256-cbc', keyBuf, ivBuf);
    const updatedPlain = Buffer.concat([
      decipher.update(Buffer.from(updatedWire.toString('utf8'), 'base64')),
      decipher.final(),
    ]).toString('utf8');

    assert.ok(updatedPlain.includes('9999'));
    assert.ok(updatedPlain.includes(': Infinity') || updatedPlain.includes(':Infinity'));
    assert.ok(updatedPlain.includes(': -Infinity') || updatedPlain.includes(':-Infinity'));
    assert.ok(updatedPlain.includes(': NaN') || updatedPlain.includes(':NaN'));
    assert.ok(updatedPlain.includes('"Infinity and NaN"'));
  });

  it('maintains dual-format CJS/ESM parity for UNITY_AES_JSON_WIRE_META, fixed-IV BOM round-trip, and SaveCodecError', async () => {
    assert.equal(cjsEngine.UNITY_AES_JSON_WIRE_META, UNITY_AES_JSON_WIRE_META);

    const keyBuf = Buffer.from('CjsParityKey12345678901234567890', 'utf8');
    const ivBuf = Buffer.from('CjsParityIv12345', 'utf8');
    const desc: UnityAesKeyDescriptor = {
      keyHex: keyBuf.toString('hex'),
      algorithm: 'aes-256-cbc',
      ivMode: 'fixed-iv',
      ivHex: ivBuf.toString('hex'),
      encoding: 'base64',
    };

    const cipher = crypto.createCipheriv('aes-256-cbc', keyBuf, ivBuf);
    const ct = Buffer.concat([
      cipher.update(Buffer.from('\uFEFF{"hp":333,"inf":Infinity}', 'utf8')),
      cipher.final(),
    ]);
    const bomWire = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(ct.toString('base64'), 'utf8'),
    ]);

    const decodedCjs = (await cjsEngine.decodeSaveFile('unity-aes-json', bomWire, {
      options: { engine: 'unity', unityAesKey: desc },
    })) as Record<string, unknown>;
    assert.equal(decodedCjs.hp, 333);
    assert.equal(decodedCjs.inf, Number.POSITIVE_INFINITY);

    const encodedCjs = await cjsEngine.encodeSaveFile('unity-aes-json', decodedCjs);
    assert.ok(encodedCjs.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));

    await assert.rejects(
      () =>
        cjsEngine.encodeSaveFile(
          'unity-aes-json',
          { hp: 1 },
          {
            options: {
              unityAesKey: {
                keyHex: 'bad',
                algorithm: 'aes-256-cbc',
                ivMode: 'fixed-iv',
                encoding: 'base64',
              },
            },
          }
        ),
      (err: unknown) =>
        err instanceof cjsEngine.SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
  });
});
