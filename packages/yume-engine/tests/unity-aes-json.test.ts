import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { inspect } from 'node:util';
import * as zlib from 'node:zlib';
import * as esmEngine from '../dist/index.js';
import {
  DEFAULT_UTAGE_CRYPT_KEY,
  ES3_WIRE_META,
  SaveCodecError,
  TincDoubleAesJsonSaveCodec,
  UNITY_AES_JSON_WIRE_META,
  UnityAesJsonSaveCodec,
  UnityEs3SaveCodec,
  YumeEngine,
  applySaveUpdates,
  compressUtageLzss,
  decodeSaveFile,
  detectSaveStrategy,
  encodeSaveFile,
  encryptUtageXor,
  extractSaveSchema,
  extractUnityStringLiterals,
  isCandidateSaveFile,
  isSupportedSaveFile,
  normalizeSaveEngineFamily,
  type CanonicalSaveStrategy,
  type EngineLogger,
  type IFileHandle,
  type IFileSystem,
  type SaveEngineFamily,
  type UnityAesAlgorithm,
  type UnityAesIvMode,
  type UnityAesKeyDescriptor,
} from '../dist/index.js';
import type { SaveEngineFamily as SubpathSaveEngineFamily } from '../dist/types.js';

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

const _assertDispatchContracts = (
  mainFamily: SaveEngineFamily,
  subpathFamily: SubpathSaveEngineFamily
): void => {
  const _toSubpath: SubpathSaveEngineFamily = mainFamily;
  const _toMain: SaveEngineFamily = subpathFamily;
  void _toSubpath;
  void _toMain;

  const _validFamily = 'wolf-rpg' satisfies SaveEngineFamily;
  void _validFamily;

  // @ts-expect-error: invalid SaveEngineFamily must be rejected
  const _invalidFamily: SaveEngineFamily = 'not-a-family';
  void _invalidFamily;

  const _detected: CanonicalSaveStrategy | null = detectSaveStrategy('Save.sav');
  const _facadeDetected: CanonicalSaveStrategy | null = YumeEngine.detectSaveStrategy('Save.sav');
  void _detected;
  void _facadeDetected;

  // @ts-expect-error: arbitrary string must not be assignable to detectSaveStrategy return type
  const _badReturn: ReturnType<typeof detectSaveStrategy> = 'arbitrary-strategy';
  void _badReturn;
};
void _assertDispatchContracts;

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
  encoding: 'base64' | 'raw' = 'base64',
  ivOverride?: Buffer
): Buffer {
  const bits = key.length * 8;
  const iv = ivOverride ?? crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(`aes-${bits}-cbc`, key, iv);
  const ct = Buffer.concat([iv, cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()]);
  return encoding === 'base64' ? Buffer.from(ct.toString('base64'), 'utf8') : ct;
}

function encryptFixedIvCbc(
  plainText: string,
  key: Buffer,
  iv: Buffer,
  encoding: 'base64' | 'raw' = 'base64',
  options?: { outerBom?: boolean; innerBom?: boolean }
): Buffer {
  const bits = key.length * 8;
  const body = options?.innerBom ? `\uFEFF${plainText}` : plainText;
  const cipher = crypto.createCipheriv(`aes-${bits}-cbc`, key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(body, 'utf8')), cipher.final()]);
  if (encoding === 'raw') {
    return ct;
  }
  const b64 = Buffer.from(ct.toString('base64'), 'utf8');
  return options?.outerBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b64]) : b64;
}

function encryptEcb(
  plainText: string,
  key: Buffer,
  encoding: 'base64' | 'raw' = 'raw'
): Buffer {
  const bits = key.length * 8;
  const cipher = crypto.createCipheriv(`aes-${bits}-ecb`, key, null);
  const ct = Buffer.concat([cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()]);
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

  it('auto-discovers BOM + Base64 + AES-256-CBC fixed-IV from 8,000+ IL2CPP literals and preserves outer+inner BOM on round-trip', async () => {
    const keyStr = 'FungusSelectiveSaveKey202632Byte';
    const ivStr = 'FungusSaveIV_16B';
    const keyBuf = Buffer.from(keyStr, 'utf8');
    const ivBuf = Buffer.from(ivStr, 'utf8');
    const jsonPayload = '{"gold":500,"hp":120,"chapter":"Ch3"}';
    const wire = encryptFixedIvCbc(jsonPayload, keyBuf, ivBuf, 'base64', {
      outerBom: true,
      innerBom: true,
    });

    const noise = Array.from({ length: 8_000 }, (_, i) => `IL2CPP_LIT_${String(i).padStart(6, '0')}`);
    const metaBuf = buildSyntheticIl2CppMetadata([
      ...noise.slice(0, 4_000),
      keyStr,
      ...noise.slice(4_000),
      ivStr,
    ]);
    const exePath = '/games/FungusBomGame/Game.exe';
    const fs = createMockFs({
      '/games/FungusBomGame/Game_Data/il2cpp_data/Metadata/global-metadata.dat': metaBuf,
    });

    let matchedDescriptor: UnityAesKeyDescriptor | undefined;
    const t0 = performance.now();
    const decoded = (await decodeSaveFile('unity-aes-json', wire, {
      options: {
        engine: 'unity',
        exePath,
        fileSystem: fs,
        maxUnityAesDiscoveryMs: 3_000,
        onUnityAesKeyMatched: (d) => {
          matchedDescriptor = d;
        },
      },
    })) as Record<string, unknown>;
    const elapsed = performance.now() - t0;

    assert.ok(elapsed < 3_000, `Expected fast IL2CPP discovery, took ${elapsed.toFixed(1)}ms`);
    assert.equal(decoded.gold, 500);
    assert.equal(decoded.chapter, 'Ch3');
    assert.ok(matchedDescriptor);
    assert.equal(matchedDescriptor.ivMode, 'fixed-iv');
    assert.equal(matchedDescriptor.ivHex, ivBuf.toString('hex'));
    assert.equal(matchedDescriptor.hasOuterBom, true);
    assert.equal(matchedDescriptor.hasInnerBom, true);

    const updatedWire = await applySaveUpdates(
      'unity-aes-json',
      wire,
      { 'variables:gold': 999 },
      { engine: 'unity', unityAesKey: matchedDescriptor }
    );
    assert.ok(updatedWire.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));

    const b64Body = updatedWire.subarray(3).toString('utf8');
    const decipher = crypto.createDecipheriv('aes-256-cbc', keyBuf, ivBuf);
    const plainBuf = Buffer.concat([
      decipher.update(Buffer.from(b64Body, 'base64')),
      decipher.final(),
    ]);
    assert.ok(plainBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
    const reparsed = JSON.parse(plainBuf.subarray(3).toString('utf8')) as Record<string, unknown>;
    assert.equal(reparsed.gold, 999);
    assert.equal(reparsed.chapter, 'Ch3');

    const reEncoded = await encodeSaveFile('unity-aes-json', decoded);
    assert.ok(reEncoded.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  });

  it('auto-discovers multi-block zero16, key.subarray(0, 16), and MD5-derived IVs across Mono #US and IL2CPP metadata', async () => {
    const keyStr = 'MonoIl2CppKey_32Bytes_0123456789';
    const keyBuf = Buffer.from(keyStr, 'utf8');
    const md5Seed = 'MD5_IV_SEED_FOR_MONO_IL2CPP';
    const md5Iv = crypto.createHash('md5').update(md5Seed, 'utf8').digest();
    const payload = '{"gold":777,"hp":88,"name":"HeroSave"}';

    const monoDll = buildSyntheticMonoAssembly(['UnityEngine', keyStr, md5Seed]);
    const il2cppMeta = buildSyntheticIl2CppMetadata(['UnityEngine', keyStr, md5Seed]);
    const monoFs = createMockFs({
      '/games/MonoGame/Game_Data/Managed/Assembly-CSharp.dll': monoDll,
    });
    const il2cppFs = createMockFs({
      '/games/Il2CppGame/Game_Data/il2cpp_data/Metadata/global-metadata.dat': il2cppMeta,
    });

    const cases: ReadonlyArray<{
      label: string;
      iv: Buffer;
      exePath: string;
      fs: IFileSystem;
    }> = [
      {
        label: 'Mono zero16',
        iv: Buffer.alloc(16, 0),
        exePath: '/games/MonoGame/Game.exe',
        fs: monoFs,
      },
      {
        label: 'Mono key.subarray(0, 16)',
        iv: keyBuf.subarray(0, 16),
        exePath: '/games/MonoGame/Game.exe',
        fs: monoFs,
      },
      {
        label: 'Mono MD5 IV',
        iv: md5Iv,
        exePath: '/games/MonoGame/Game.exe',
        fs: monoFs,
      },
      {
        label: 'IL2CPP zero16',
        iv: Buffer.alloc(16, 0),
        exePath: '/games/Il2CppGame/Game.exe',
        fs: il2cppFs,
      },
      {
        label: 'IL2CPP key.subarray(0, 16)',
        iv: keyBuf.subarray(0, 16),
        exePath: '/games/Il2CppGame/Game.exe',
        fs: il2cppFs,
      },
      {
        label: 'IL2CPP MD5 IV',
        iv: md5Iv,
        exePath: '/games/Il2CppGame/Game.exe',
        fs: il2cppFs,
      },
    ];

    for (const c of cases) {
      const ct = encryptFixedIvCbc(payload, keyBuf, c.iv, 'raw');
      let matched: UnityAesKeyDescriptor | undefined;
      const decoded = (await decodeSaveFile('unity-aes-json', ct, {
        options: {
          engine: 'unity',
          exePath: c.exePath,
          fileSystem: c.fs,
          onUnityAesKeyMatched: (d) => {
            matched = d;
          },
        },
      })) as Record<string, unknown>;
      assert.equal(decoded.gold, 777, c.label);
      assert.equal(matched?.ivMode, 'fixed-iv', c.label);
      assert.equal(matched?.ivHex, c.iv.toString('hex'), c.label);
    }
  });

  it('covers parameterized Tier-A and Tier-B IV derivations and enforces tryAddIv 16-byte length guard', async () => {
    const derivKey = 'K_DERIV_KEY_32_BYTES_01234567890';
    const derivKeyBuf = Buffer.from(derivKey, 'utf8');
    const derivJson = '{"gold":1234567890,"hp":1234567}';
    const ivDerivationCases: ReadonlyArray<{ label: string; literal: string; iv: Buffer }> = [
      {
        label: '16B UTF-8 prefix of >=16-char literal',
        literal: 'PREFIX_IV_16BYTE_EXTRA_SUFFIX',
        iv: Buffer.from('PREFIX_IV_16BYTE', 'utf8'),
      },
      {
        label: '24-char Base64 -> 16B',
        literal: Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex').toString('base64'),
        iv: Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex'),
      },
      {
        label: '32-char Hex -> 16B',
        literal: '101112131415161718191a1b1c1d1e1f',
        iv: Buffer.from('101112131415161718191a1b1c1d1e1f', 'hex'),
      },
      {
        label: 'zero-padded <16B UTF-8 literal',
        literal: 'ShortIv',
        iv: Buffer.concat([Buffer.from('ShortIv', 'utf8'), Buffer.alloc(9, 0)]),
      },
      {
        label: '8-char UTF-16LE -> 16B',
        literal: 'Utf16Iv!',
        iv: Buffer.from('Utf16Iv!', 'utf16le'),
      },
      {
        label: 'Tier-B SHA-256 first-16B digest',
        literal: 'SHA256_IV_SEED_VALUE_LONG',
        iv: crypto
          .createHash('sha256')
          .update('SHA256_IV_SEED_VALUE_LONG', 'utf8')
          .digest()
          .subarray(0, 16),
      },
    ];

    for (const { label, literal, iv } of ivDerivationCases) {
      const ct = encryptFixedIvCbc(derivJson, derivKeyBuf, iv, 'raw');
      let matched: UnityAesKeyDescriptor | undefined;
      const decoded = (await decodeSaveFile('unity-aes-json', ct, {
        options: {
          engine: 'unity',
          unityStringLiterals: [derivKey, literal],
          onUnityAesKeyMatched: (d) => {
            matched = d;
          },
        },
      })) as Record<string, unknown>;
      assert.equal(decoded.gold, 1234567890, label);
      assert.equal(matched?.ivMode, 'fixed-iv', label);
      assert.equal(matched?.ivHex, iv.toString('hex'), label);
    }

    // 24-char Base64 strings decoding to 17B (single '=') or 18B (unpadded) must never enter tierAIvs
    const b64LenKey = 'K_B64_LEN_KEY_32_BYTES_012345678';
    const b64LenKeyBuf = Buffer.from(b64LenKey, 'utf8');
    const b64LenTrueIv = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
    const b64Len17Literal = Buffer.concat([b64LenTrueIv, Buffer.from([0xaa])]).toString('base64');
    const b64Len18Literal = Buffer.concat([b64LenTrueIv, Buffer.from([0xaa, 0xbb])]).toString(
      'base64'
    );
    assert.equal(b64Len17Literal.length, 24);
    assert.equal(Buffer.from(b64Len17Literal, 'base64').length, 17);
    assert.equal(b64Len18Literal.length, 24);
    assert.equal(Buffer.from(b64Len18Literal, 'base64').length, 18);
    const b64LenCt = encryptFixedIvCbc(
      '{"gold":1234567890,"hp":1234567}',
      b64LenKeyBuf,
      b64LenTrueIv,
      'raw'
    );
    let b64LenChecks = 0;
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', b64LenCt, {
          options: {
            engine: 'unity',
            unityStringLiterals: [b64LenKey, b64Len17Literal, b64Len18Literal],
            shouldCancel: () => ++b64LenChecks >= 2,
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    assert.equal(b64LenChecks, 1);
  });

  it('handles n=2/3/4 full-block pad=16, whitespace-only tail fallbacks, and P1 multibyte UTF-8 boundary straddling', async () => {
    const keyStr = 'TAIL_TEST_KEY_32_BYTES_012345678';
    const ivStr = 'TAIL_TEST_IV_16B';
    const keyBuf = Buffer.from(keyStr, 'utf8');
    const ivBuf = Buffer.from(ivStr, 'utf8');

    const tailFixtures: ReadonlyArray<{
      label: string;
      json: string;
      expectedBytes: number;
      expectedKey: string;
      expectedVal: number;
    }> = [
      {
        label: 'n === 2, pad === 16',
        json: '{"a":1234567890}',
        expectedBytes: 32,
        expectedKey: 'a',
        expectedVal: 1234567890,
      },
      {
        label: 'n === 3, pad === 16',
        json: '{"gold":1234567890,"hp":1234567}',
        expectedBytes: 48,
        expectedKey: 'gold',
        expectedVal: 1234567890,
      },
      {
        label: 'n === 3, whitespace-only tail',
        json: '{"gold":1234567890,"hp":1234567}   \r\n',
        expectedBytes: 48,
        expectedKey: 'gold',
        expectedVal: 1234567890,
      },
      {
        label: 'n === 4, pad === 16',
        json: '{"gold":1234567890,"hp":1234567,"mp":1234567890}',
        expectedBytes: 64,
        expectedKey: 'mp',
        expectedVal: 1234567890,
      },
      {
        label: 'n === 4, whitespace-only tail',
        json: '{"gold":1234567890,"hp":1234567,"mp":1234567890}   \r\n',
        expectedBytes: 64,
        expectedKey: 'mp',
        expectedVal: 1234567890,
      },
    ];

    for (const fx of tailFixtures) {
      const ct = encryptFixedIvCbc(fx.json, keyBuf, ivBuf, 'raw');
      assert.equal(ct.length, fx.expectedBytes, fx.label);
      const decoded = (await decodeSaveFile('unity-aes-json', ct, {
        options: { engine: 'unity', unityStringLiterals: [keyStr, ivStr] },
      })) as Record<string, unknown>;
      assert.equal(decoded[fx.expectedKey], fx.expectedVal, fx.label);
      const reEncoded = await encodeSaveFile('unity-aes-json', decoded);
      const reparsed = (await decodeSaveFile('unity-aes-json', reEncoded, {
        options: { engine: 'unity', unityStringLiterals: [keyStr, ivStr] },
      })) as Record<string, unknown>;
      assert.equal(reparsed[fx.expectedKey], fx.expectedVal, `${fx.label} round-trip`);
    }

    // n >= 3 interior block P_1 multibyte UTF-8 straddling ('あ' splits across P_0[15] and P_1[0..1])
    const multibyteJson = '{"note":"aaaaaaあいうえお","gold":1234567890}';
    assert.equal(Buffer.byteLength(multibyteJson, 'utf8'), 50);
    const ctMulti = encryptFixedIvCbc(multibyteJson, keyBuf, ivBuf, 'raw');
    assert.equal(ctMulti.length, 64);

    let matchedMulti: UnityAesKeyDescriptor | undefined;
    const decodedMulti = (await decodeSaveFile('unity-aes-json', ctMulti, {
      options: {
        engine: 'unity',
        unityStringLiterals: [keyStr, ivStr],
        onUnityAesKeyMatched: (d) => {
          matchedMulti = d;
        },
      },
    })) as Record<string, unknown>;
    assert.equal(decodedMulti.note, 'aaaaaaあいうえお');
    assert.equal(decodedMulti.gold, 1234567890);

    const updatedMulti = await applySaveUpdates(
      'unity-aes-json',
      ctMulti,
      { 'variables:gold': 42 },
      { engine: 'unity', unityAesKey: matchedMulti }
    );
    const reparsedMulti = (await decodeSaveFile('unity-aes-json', updatedMulti, {
      options: { engine: 'unity', unityAesKey: matchedMulti },
    })) as Record<string, unknown>;
    assert.equal(reparsedMulti.note, 'aaaaaaあいうえお');
    assert.equal(reparsedMulti.gold, 42);
  });

  it('discovers Tier-3 MD5/SHA-256 keys across 20,000+ deterministic noise literals within 3,000 ms for all three modes', async () => {
    const noise20k = Array.from(
      { length: 20_000 },
      (_, i) => `L_${String(i).padStart(7, '0')}_NOISE`
    );
    const keySeed = 'TIER3_SCALE_KEY_SEED_01';
    const ivSeed = 'TIER3_SCALE_IV_SEED_01';
    const sha32Key = crypto.createHash('sha256').update(keySeed, 'utf8').digest();
    const fixedIv = crypto.createHash('md5').update(ivSeed, 'utf8').digest();
    const detPrependedIv = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const json = '{"gold":1234567890,"hp":1234567,"mp":1234567890}';
    const literals = [...noise20k, keySeed, ivSeed];

    const modeCases: ReadonlyArray<{ mode: UnityAesIvMode; ct: Buffer }> = [
      { mode: 'prepended-iv', ct: encryptPrependedIvCbc(json, sha32Key, 'raw', detPrependedIv) },
      { mode: 'none', ct: encryptEcb(json, sha32Key, 'raw') },
      { mode: 'fixed-iv', ct: encryptFixedIvCbc(json, sha32Key, fixedIv, 'raw') },
    ];

    for (const { mode, ct } of modeCases) {
      let matched: UnityAesKeyDescriptor | undefined;
      const t0 = performance.now();
      const decoded = (await decodeSaveFile('unity-aes-json', ct, {
        options: {
          engine: 'unity',
          unityStringLiterals: literals,
          maxUnityAesDiscoveryMs: 3_000,
          onUnityAesKeyMatched: (d) => {
            matched = d;
          },
        },
      })) as Record<string, unknown>;
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 3_000, `20k scale (${mode}) took ${elapsed.toFixed(1)}ms >= 3000ms`);
      assert.equal(decoded.gold, 1234567890, mode);
      assert.equal(matched?.ivMode, mode, mode);
    }
  });

  const singleBlockDeterministicCt = Buffer.from('4660d9211fcbd059d00668c3d9937443', 'hex');
  const noise50 = Array.from(
    { length: 50 },
    (_, i) => `K${String(i).padStart(15, '0')}_TAIL_0000000001`
  );

  it('yields and aborts cooperatively inside scanFixedIvs at the 4_096-check boundary', async () => {
    const controller = new AbortController();
    let yielded = false;
    setImmediate(() => {
      yielded = true;
      controller.abort();
    });
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', singleBlockDeterministicCt, {
          options: {
            engine: 'unity',
            unityStringLiterals: noise50,
            signal: controller.signal,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(yielded, true);
  });

  it('aborts Pass 2 immediately at scanFixedIvs 4_096-check deadline boundary without exhausting remaining Pass-2 keys', async (t) => {
    let nowCalls = 0;
    t.mock.method(performance, 'now', () => (++nowCalls <= 2 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', singleBlockDeterministicCt, {
          options: {
            engine: 'unity',
            unityStringLiterals: noise50,
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );

    assert.equal(warnCalls.length, 1);
    const keysChecked = Number(warnCalls[0].context?.keysChecked);
    const ivsChecked = Number(warnCalls[0].context?.ivsChecked);
    assert.ok(
      keysChecked >= 325 && keysChecked <= 340,
      `Expected Pass-2 early break around key #77-#84 (326..334), got keysChecked=${keysChecked}`
    );
    assert.ok(
      ivsChecked >= 4_095 && ivsChecked < 4_500,
      `Expected stop at scanFixedIvs 4_096-check boundary (4_095..4_346), got ivsChecked=${ivsChecked}`
    );
    assert.equal(warnCalls[0].context?.ciphertextBytes, singleBlockDeterministicCt.length);
    const serialized = JSON.stringify(warnCalls[0]);
    assert.ok(!serialized.includes(noise50[0]));
  });

  it('yields and aborts cooperatively inside buildTierAIvs at the 256-literal boundary', async () => {
    const key = Buffer.from('A'.repeat(32), 'utf8');
    const iv = Buffer.from('Z'.repeat(16), 'utf8');
    const ct = encryptFixedIvCbc('{"gold":100,"hp":50,"name":"TierAYield"}', key, iv, 'raw');
    const noise300 = Array.from({ length: 300 }, (_, i) => `IV_${String(i).padStart(13, '0')}`);

    const controller = new AbortController();
    let yielded = false;
    setImmediate(() => {
      yielded = true;
      controller.abort();
    });

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ct, {
          options: {
            engine: 'unity',
            unityStringLiterals: ['A'.repeat(32), ...noise300, 'Z'.repeat(16)],
            signal: controller.signal,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(yielded, true);
  });

  it('yields and aborts cooperatively inside Pass-1 outer loop at the 256-key boundary', async () => {
    const ctEcbSingle = Buffer.from('476020a53e80b43681510cc2f3d5ce6a', 'hex');
    const noise300Keys = Array.from(
      { length: 300 },
      (_, i) => `K${String(i).padStart(15, '0')}_TAIL_0000000001`
    );

    const controller = new AbortController();
    let yielded = false;
    setImmediate(() => {
      yielded = true;
      controller.abort();
    });

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctEcbSingle, {
          options: {
            engine: 'unity',
            unityStringLiterals: [...noise300Keys, 'M'.repeat(32)],
            signal: controller.signal,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(yielded, true);
  });

  const tierATimeoutKey = 'A'.repeat(32);
  const multiBlockTierACt = encryptFixedIvCbc(
    '{"gold":100,"hp":50,"name":"TierATimeout"}',
    Buffer.from(tierATimeoutKey, 'utf8'),
    Buffer.alloc(16, 0x55),
    'raw'
  );
  const tierATimeoutLiterals = [
    tierATimeoutKey,
    ...Array.from({ length: 4_000 }, (_, i) => `NOISE_IV_${String(i).padStart(7, '0')}`),
  ];

  it('logs a single secret-free warning on clock-mocked Tier-A discovery timeout', async (t) => {
    let nowCalls = 0;
    t.mock.method(performance, 'now', () => (++nowCalls <= 1 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', multiBlockTierACt, {
          options: {
            engine: 'unity',
            unityStringLiterals: tierATimeoutLiterals,
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );

    assert.equal(warnCalls.length, 1);
    assert.equal(warnCalls[0].context?.keysChecked, 1);
    assert.ok(Number(warnCalls[0].context?.ivsChecked) <= 2);
    const serialized = JSON.stringify(warnCalls[0]);
    assert.ok(!serialized.includes(Buffer.from(tierATimeoutKey, 'utf8').toString('hex')));
    assert.ok(!serialized.includes(Buffer.alloc(16, 0x55).toString('hex')));
    assert.ok(!serialized.includes(tierATimeoutLiterals[1]));
  });

  it('completes silently with zero console output when Tier-A discovery times out without options.logger', async (t) => {
    let nowCalls = 0;
    t.mock.method(performance, 'now', () => (++nowCalls <= 1 ? 0 : 5_000));
    const warnSpy = t.mock.method(console, 'warn', () => {});
    const errorSpy = t.mock.method(console, 'error', () => {});
    const logSpy = t.mock.method(console, 'log', () => {});

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', multiBlockTierACt, {
          options: {
            engine: 'unity',
            unityStringLiterals: tierATimeoutLiterals,
            maxUnityAesDiscoveryMs: 3_000,
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );

    assert.ok(nowCalls >= 2 && nowCalls <= 3, `Expected early timeout exit, got ${nowCalls} clock reads`);
    assert.equal(warnSpy.mock.callCount(), 0);
    assert.equal(errorSpy.mock.callCount(), 0);
    assert.equal(logSpy.mock.callCount(), 0);
  });

  const tierBKey = 'A'.repeat(32);
  const tierBSeed = 'TIER_B_IV_SEED_TARGET';
  const tierBIv = crypto.createHash('md5').update(tierBSeed, 'utf8').digest();
  const tierBCt = encryptFixedIvCbc(
    '{"hp":100,"mp":50,"name":"TierBTestPayload"}',
    Buffer.from(tierBKey, 'utf8'),
    tierBIv,
    'raw'
  );
  const noise300Short = Array.from({ length: 300 }, (_, i) => `S${String(i).padStart(4, '0')}`);
  const tierBLiterals = [tierBKey, ...noise300Short, tierBSeed];

  it('yields and aborts cooperatively inside buildTierBIvs at the 256-literal boundary', async () => {
    const controller = new AbortController();
    let yieldedInTierB = false;
    setImmediate(() => {
      setImmediate(() => {
        yieldedInTierB = true;
        controller.abort();
      });
    });

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', tierBCt, {
          options: {
            engine: 'unity',
            unityStringLiterals: tierBLiterals,
            signal: controller.signal,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(yieldedInTierB, true);
  });

  it('enforces clock-mocked timeout inside buildTierBIvs after completing Tier-A scan', async (t) => {
    let nowCalls = 0;
    t.mock.method(performance, 'now', () => (++nowCalls <= 2 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', tierBCt, {
          options: {
            engine: 'unity',
            unityStringLiterals: tierBLiterals,
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );

    assert.equal(warnCalls.length, 1);
    assert.equal(warnCalls[0].context?.keysChecked, 1);
    assert.ok(Number(warnCalls[0].context?.ivsChecked) >= 302);
  });

  const fpKey = 'K_TARGET_KEY_32_BYTES_0123456789';
  const fpTierAIv = 'V_TARGET_IV_16BY';
  const fpKeyHex = '4b'.repeat(32);
  const malformedJson = '{"a":INVALID_JSON_BODY_THAT_FAILS_PARSE}';

  it('rechecks deadline and shouldCancel after direct O(1) keyBuf.subarray(0, 16) tryDecrypt miss', async (t) => {
    const hexKeyBuf = Buffer.from(fpKeyHex, 'hex');
    const ctDirectKeyFp = encryptFixedIvCbc(
      malformedJson,
      hexKeyBuf,
      hexKeyBuf.subarray(0, 16),
      'raw'
    );

    let nowCalls = 0;
    const mockNow = t.mock.method(performance, 'now', () => (++nowCalls <= 1 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctDirectKeyFp, {
          options: {
            engine: 'unity',
            unityStringLiterals: [fpKeyHex],
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    assert.equal(warnCalls.length, 1);
    assert.equal(warnCalls[0].context?.keysChecked, 3);
    assert.ok(Number(warnCalls[0].context?.ivsChecked) <= 1);
    mockNow.mock.restore();

    let checks = 0;
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctDirectKeyFp, {
          options: {
            engine: 'unity',
            unityStringLiterals: [fpKeyHex],
            shouldCancel: () => ++checks >= 2,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(checks, 2);
  });

  it('rechecks deadline and shouldCancel after direct O(1) ZERO_IV_16 tryDecrypt miss', async (t) => {
    const ctDirectZeroFp = encryptFixedIvCbc(
      malformedJson,
      Buffer.from(fpKey, 'utf8'),
      Buffer.alloc(16, 0),
      'raw'
    );

    let nowCalls = 0;
    const mockNow = t.mock.method(performance, 'now', () => (++nowCalls <= 1 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctDirectZeroFp, {
          options: {
            engine: 'unity',
            unityStringLiterals: [fpKey],
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    assert.equal(warnCalls.length, 1);
    assert.equal(warnCalls[0].context?.keysChecked, 1);
    assert.ok(Number(warnCalls[0].context?.ivsChecked) <= 2);
    mockNow.mock.restore();

    let checks = 0;
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctDirectZeroFp, {
          options: {
            engine: 'unity',
            unityStringLiterals: [fpKey],
            shouldCancel: () => ++checks >= 2,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(checks, 2);
  });

  it('rechecks deadline and shouldCancel after scanFixedIvs tryDecrypt miss and verifies zero pre-loop shouldCancel control', async (t) => {
    const ctTierAFp = encryptFixedIvCbc(
      malformedJson,
      Buffer.from(fpKey, 'utf8'),
      Buffer.from(fpTierAIv, 'utf8'),
      'raw'
    );

    let nowCalls = 0;
    const mockNow = t.mock.method(performance, 'now', () => (++nowCalls <= 1 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctTierAFp, {
          options: {
            engine: 'unity',
            unityStringLiterals: [fpKey, fpTierAIv],
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    assert.equal(warnCalls.length, 1);
    assert.equal(warnCalls[0].context?.keysChecked, 1);
    mockNow.mock.restore();

    let fpChecks = 0;
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctTierAFp, {
          options: {
            engine: 'unity',
            unityStringLiterals: [fpKey, fpTierAIv],
            shouldCancel: () => ++fpChecks >= 2,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    // Negative control: non-matching ciphertext with identical shouldCancel checks === 1
    const ctNonMatching = encryptFixedIvCbc(
      malformedJson,
      Buffer.alloc(32, 0x99),
      Buffer.alloc(16, 0x88),
      'raw'
    );
    for (const lits of [[fpKeyHex], [fpKey, fpTierAIv]]) {
      let ctrlChecks = 0;
      await assert.rejects(
        () =>
          decodeSaveFile('unity-aes-json', ctNonMatching, {
            options: {
              engine: 'unity',
              unityStringLiterals: lits,
              shouldCancel: () => ++ctrlChecks >= 2,
            },
          }),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
      );
      assert.equal(ctrlChecks, 1);
    }
  });

  it('enforces clock-mocked timeout in outer generateCandidateKeys loop at checked=256', async (t) => {
    const noise300Keys = Array.from(
      { length: 300 },
      (_, i) => `K${String(i).padStart(15, '0')}_TAIL_0000000001`
    );
    const ctOuterTimeout = encryptFixedIvCbc(
      '{"gold":1234567890,"hp":1234567,"mp":1234567890}',
      Buffer.alloc(32, 0x33),
      Buffer.alloc(16, 0x44),
      'raw'
    );

    let nowCalls = 0;
    t.mock.method(performance, 'now', () => (++nowCalls <= 1 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];

    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctOuterTimeout, {
          options: {
            engine: 'unity',
            unityStringLiterals: noise300Keys,
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );

    assert.equal(warnCalls.length, 1);
    const keysChecked = Number(warnCalls[0].context?.keysChecked);
    assert.ok(keysChecked === 255 || keysChecked === 256, `Expected 255 or 256, got ${keysChecked}`);
    assert.equal(warnCalls[0].context?.ivsChecked, 0);
    assert.equal(warnCalls[0].context?.ciphertextBytes, ctOuterTimeout.length);
    const serialized = JSON.stringify(warnCalls[0]);
    assert.ok(!serialized.includes(noise300Keys[0]));
  });

  it('discovers single-block uncapped Pass-1 ECB and key.subarray(0, 16) saves across 8,000+ noise literals', async () => {
    const noise8k = Array.from({ length: 8_000 }, (_, i) => `SB_NOISE_${String(i).padStart(7, '0')}`);
    const keyEcbStr = 'SINGLE_BLOCK_ECB_KEY_32_BYTES_01';
    const keySelfIvStr = 'SINGLE_BLOCK_SELFIV_KEY_32_BYTES';

    const ctEcb = encryptEcb('{"a":1}', Buffer.from(keyEcbStr, 'utf8'), 'raw');
    assert.equal(ctEcb.length, 16);
    const decodedEcb = (await decodeSaveFile('unity-aes-json', ctEcb, {
      options: { engine: 'unity', unityStringLiterals: [...noise8k, keyEcbStr] },
    })) as Record<string, unknown>;
    assert.equal(decodedEcb.a, 1);
    const reEncodedEcb = await encodeSaveFile('unity-aes-json', decodedEcb);
    assert.equal(reEncodedEcb.length, 16);

    const selfIvKeyBuf = Buffer.from(keySelfIvStr, 'utf8');
    const ctSelfIv = encryptFixedIvCbc('{"b":2}', selfIvKeyBuf, selfIvKeyBuf.subarray(0, 16), 'raw');
    assert.equal(ctSelfIv.length, 16);
    let matchedSelf: UnityAesKeyDescriptor | undefined;
    const decodedSelf = (await decodeSaveFile('unity-aes-json', ctSelfIv, {
      options: {
        engine: 'unity',
        unityStringLiterals: [...noise8k, keySelfIvStr],
        onUnityAesKeyMatched: (d) => {
          matchedSelf = d;
        },
      },
    })) as Record<string, unknown>;
    assert.equal(decodedSelf.b, 2);
    assert.equal(matchedSelf?.ivMode, 'fixed-iv');
    assert.equal(matchedSelf?.ivHex, selfIvKeyBuf.subarray(0, 16).toString('hex'));
  });

  it('discovers single-block Pass-2 distinct Tier-1 IV (including compact {}) and enforces both Pass-2 caps', async () => {
    const trueIv = 'IV_TARGET_16BYTE';
    const trueKey = 'KEY_TARGET_16BYT';
    const ctPass2 = encryptFixedIvCbc(
      '{"a":1}',
      Buffer.from(trueKey, 'utf8'),
      Buffer.from(trueIv, 'utf8'),
      'raw'
    );
    assert.equal(ctPass2.length, 16);

    const noise100 = Array.from({ length: 100 }, (_, i) => `P2_NOISE_${String(i).padStart(7, '0')}`);
    let matchedPass2: UnityAesKeyDescriptor | undefined;
    const decodedPass2 = (await decodeSaveFile('unity-aes-json', ctPass2, {
      options: {
        engine: 'unity',
        unityStringLiterals: [...noise100, trueKey, trueIv],
        onUnityAesKeyMatched: (d) => {
          matchedPass2 = d;
        },
      },
    })) as Record<string, unknown>;
    assert.equal(decodedPass2.a, 1);
    assert.equal(matchedPass2?.ivMode, 'fixed-iv');
    assert.equal(matchedPass2?.ivHex, Buffer.from(trueIv, 'utf8').toString('hex'));

    const updatedPass2 = await applySaveUpdates(
      'unity-aes-json',
      ctPass2,
      { 'variables:a': 9 },
      { engine: 'unity', unityAesKey: matchedPass2 }
    );
    const reparsedPass2 = (await decodeSaveFile('unity-aes-json', updatedPass2, {
      options: { engine: 'unity', unityAesKey: matchedPass2 },
    })) as Record<string, unknown>;
    assert.equal(reparsedPass2.a, 9);

    // Compact empty JSON object '{}' covering chunk[k] === 0x7d branch of isPlausibleJsonPrefix
    const ctEmptyObj = encryptFixedIvCbc(
      '{}',
      Buffer.from(trueKey, 'utf8'),
      Buffer.from(trueIv, 'utf8'),
      'raw'
    );
    assert.deepEqual(
      await decodeSaveFile('unity-aes-json', ctEmptyObj, {
        options: { engine: 'unity', unityStringLiterals: [trueKey, trueIv] },
      }),
      {}
    );

    // > MAX_SINGLE_BLOCK_KEYS (2_048) cap boundary (timeout-disambiguated)
    const keyCapNoise = Array.from(
      { length: 2_100 },
      (_, i) => `KEYCAP_PREFIX_16${String(i).padStart(16, '0')}`
    );
    const keyCapWarns: Array<{ message: string; context?: Record<string, unknown> }> = [];
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctPass2, {
          options: {
            engine: 'unity',
            unityStringLiterals: [trueIv, ...keyCapNoise, trueKey],
            maxUnityAesDiscoveryMs: 30_000,
            logger: { warn: (message, context) => keyCapWarns.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    assert.equal(keyCapWarns.length, 0);

    // > MAX_SINGLE_BLOCK_IVS (2_048) cap boundary (timeout-disambiguated)
    const ivCapNoise = Array.from(
      { length: 2_100 },
      (_, i) => `IVCAP_${String(i).padStart(10, '0')}`
    );
    const ivCapWarns: Array<{ message: string; context?: Record<string, unknown> }> = [];
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctPass2, {
          options: {
            engine: 'unity',
            unityStringLiterals: [trueKey, ...ivCapNoise, trueIv],
            maxUnityAesDiscoveryMs: 30_000,
            logger: { warn: (message, context) => ivCapWarns.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    assert.equal(ivCapWarns.length, 0);
  });

  it('aborts Pass 2 entry at the Pass 1 -> Pass 2 deadline boundary with secret-free warning and zero Pass-2 IV scans', async (t) => {
    const noise10 = noise50.slice(0, 10);
    let nowCalls = 0;
    t.mock.method(performance, 'now', () => (++nowCalls <= 1 ? 0 : 5_000));
    const warnCalls: Array<{ message: string; context?: Record<string, unknown> }> = [];
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', singleBlockDeterministicCt, {
          options: {
            engine: 'unity',
            unityStringLiterals: noise10,
            maxUnityAesDiscoveryMs: 3_000,
            logger: { warn: (message, context) => warnCalls.push({ message, context }) },
          },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    assert.equal(warnCalls.length, 1);
    assert.equal(warnCalls[0].context?.keysChecked, 50);
    assert.ok(Number(warnCalls[0].context?.ivsChecked) <= 50);
    const serialized = JSON.stringify(warnCalls[0]);
    assert.ok(!serialized.includes(noise10[0]));
  });

  it('honors shouldCancel at the Pass 1 -> Pass 2 single-block boundary before entering Pass 2', async () => {
    const noise10 = noise50.slice(0, 10);
    let checks = 0;
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', singleBlockDeterministicCt, {
          options: {
            engine: 'unity',
            unityStringLiterals: noise10,
            shouldCancel: () => ++checks >= 2,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(checks, 2);
  });

  it('normalizes post-await shouldCancel and custom-reason AbortSignal around extractUnityStringLiterals', async () => {
    const ct = encryptFixedIvCbc(
      '{"gold":100,"hp":50}',
      Buffer.alloc(32, 0x11),
      Buffer.alloc(16, 0x22),
      'raw'
    );
    const metaBuf = buildSyntheticIl2CppMetadata(['LiteralA', 'LiteralB']);
    const metaPath = '/games/AbortGame/Game_Data/il2cpp_data/Metadata/global-metadata.dat';
    const exePath = '/games/AbortGame/Game.exe';

    // 1. Post-await shouldCancel flipped during stat/open returning empty/missing metadata
    let cancelled = false;
    const cancelFs: IFileSystem = {
      ...createMockFs({}),
      async stat(filePath: string) {
        cancelled = true;
        throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      },
    };
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ct, {
          options: {
            engine: 'unity',
            exePath,
            fileSystem: cancelFs,
            shouldCancel: () => cancelled,
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    // 2. Custom-reason controller.abort('user-cancelled') inside open() with handleClosed === true
    const controller = new AbortController();
    let handleClosed = false;
    const customReasonFs: IFileSystem = {
      ...createMockFs({ [metaPath]: metaBuf }),
      async open(filePath: string): Promise<IFileHandle> {
        const baseHandle = await createMockFs({ [metaPath]: metaBuf }).open(filePath);
        controller.abort('user-cancelled');
        return {
          read: (offset: number, length: number) => baseHandle.read(offset, length),
          async close() {
            handleClosed = true;
            await baseHandle.close();
          },
        };
      },
    };
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ct, {
          options: {
            engine: 'unity',
            exePath,
            fileSystem: customReasonFs,
            signal: controller.signal,
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'AbortError' &&
        (err as Error & { cause?: unknown }).cause === 'user-cancelled'
    );
    assert.equal(handleClosed, true);

    // 3. Existing AbortError instance preserves strict identity
    const controller2 = new AbortController();
    const customAbort = Object.assign(new Error('custom-abort'), { name: 'AbortError' });
    const existingAbortFs: IFileSystem = {
      ...createMockFs({ [metaPath]: metaBuf }),
      async open(filePath: string): Promise<IFileHandle> {
        const baseHandle = await createMockFs({ [metaPath]: metaBuf }).open(filePath);
        controller2.abort(customAbort);
        return baseHandle;
      },
    };
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ct, {
          options: {
            engine: 'unity',
            exePath,
            fileSystem: existingAbortFs,
            signal: controller2.signal,
          },
        }),
      (err: unknown) => err === customAbort
    );
  });

  it('sanitizes malformed/oversized literals and snapshots callerLiterals against mid-flight mutation', async () => {
    // 1. Non-string & empty entries with MD5-derived IV (traverses sanitize, generateCandidateKeys, Tier-A, Tier-B)
    const validKey = 'SANITIZE_KEY_32_BYTES_0123456789';
    const ivSeed = 'SANITIZE_MD5_IV_SEED';
    const md5Iv = crypto.createHash('md5').update(ivSeed, 'utf8').digest();
    const ctMd5 = encryptFixedIvCbc(
      '{"gold":555,"name":"Sanitized"}',
      Buffer.from(validKey, 'utf8'),
      md5Iv,
      'raw'
    );
    const decodedSan = (await decodeSaveFile('unity-aes-json', ctMd5, {
      options: {
        engine: 'unity',
        unityStringLiterals: [
          null as unknown as string,
          123 as unknown as string,
          '',
          validKey,
          ivSeed,
        ],
      },
    })) as Record<string, unknown>;
    assert.equal(decodedSan.gold, 555);

    // 2. Oversized ASCII literal (> 256 bytes) is skipped, never truncated
    const ctOverAscii = encryptFixedIvCbc(
      '{"gold":10,"hp":20}',
      Buffer.from('K'.repeat(32), 'utf8'),
      Buffer.alloc(16, 0),
      'raw'
    );
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctOverAscii, {
          options: { engine: 'unity', unityStringLiterals: ['K'.repeat(300)] },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );

    // 3. Multibyte UTF-8 > 256 bytes while UTF-16 s.length <= 256 ('あ'.repeat(100): 300B vs 'あ'.repeat(85): 255B)
    const multibyteOver = 'あ'.repeat(100);
    const multibyteUnder = 'あ'.repeat(85);
    const md5OverKey = crypto.createHash('md5').update(multibyteOver, 'utf8').digest();
    const md5UnderKey = crypto.createHash('md5').update(multibyteUnder, 'utf8').digest();
    const ctOver = encryptPrependedIvCbc('{"gold":10}', md5OverKey, 'raw');
    const ctUnder = encryptPrependedIvCbc('{"gold":20}', md5UnderKey, 'raw');
    await assert.rejects(
      () =>
        decodeSaveFile('unity-aes-json', ctOver, {
          options: { engine: 'unity', unityStringLiterals: [multibyteOver] },
        }),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'UNITY_AES_KEY_NOT_FOUND'
    );
    const decodedUnder = (await decodeSaveFile('unity-aes-json', ctUnder, {
      options: { engine: 'unity', unityStringLiterals: [multibyteUnder] },
    })) as Record<string, unknown>;
    assert.equal(decodedUnder.gold, 20);

    // 4. Mid-flight caller array mutation across Pass-1's 256-key setImmediate yield
    const snapKey = 'M'.repeat(32);
    const ctSnap = Buffer.from('476020a53e80b43681510cc2f3d5ce6a', 'hex');
    const noise300 = Array.from(
      { length: 300 },
      (_, i) => `K${String(i).padStart(15, '0')}_TAIL_0000000001`
    );
    const callerLiterals = [...noise300, snapKey];
    const snapPromise = decodeSaveFile('unity-aes-json', ctSnap, {
      options: { engine: 'unity', unityStringLiterals: callerLiterals },
    });
    callerLiterals.length = 0;
    const decodedSnap = (await snapPromise) as Record<string, unknown>;
    assert.equal(decodedSnap.a, 1);
  });

  it('normalizes all 8 SaveEngineFamily values, sentinels, and non-strings across ESM/CJS and YumeEngine facade', () => {
    const cases: ReadonlyArray<[unknown, SaveEngineFamily | null]> = [
      ['  Unity  ', 'unity'],
      ['Unreal Engine', 'unreal'],
      ['unreal-sav', 'unreal'],
      ['Wolf RPG', 'wolf-rpg'],
      ['wolf-sav', 'wolf-rpg'],
      ["Ren'Py", 'renpy'],
      ['renpy-pickle', 'renpy'],
      ['RPG Maker MZ', 'rpg-maker'],
      ['rpg-maker-mv-mz', 'rpg-maker'],
      ['rpg-maker-rgss', 'rpg-maker'],
      ['bakin-sgs', 'bakin'],
      ['Adobe Flash', 'flash'],
      ['flash-sol', 'flash'],
      ['user-override', null],
      ['unknown', null],
      ['   ', null],
      ['', null],
      [null, null],
      [undefined, null],
      [123, null],
      ['CustomEngine', 'other'],
    ];

    for (const [input, expected] of cases) {
      const arg = input as string | null | undefined;
      assert.equal(normalizeSaveEngineFamily(arg), expected, `ESM(${String(input)})`);
      assert.equal(cjsEngine.normalizeSaveEngineFamily(arg), expected, `CJS(${String(input)})`);
      assert.equal(YumeEngine.normalizeSaveEngineFamily(arg), expected, `Facade(${String(input)})`);
      assert.equal(
        cjsEngine.YumeEngine.normalizeSaveEngineFamily(arg),
        expected,
        `CJS Facade(${String(input)})`
      );
    }
  });

  it('routes shared extensions via 4-tier engine-aware detectSaveStrategy and resists $type spoofing', () => {
    const keyBuf = Buffer.from('DispatchKey32Bytes01234567890123', 'utf8');
    const ivBuf = Buffer.from('DispatchIv16Byte', 'utf8');
    const unityAesKey: UnityAesKeyDescriptor = {
      keyHex: keyBuf.toString('hex'),
      algorithm: 'aes-256-cbc',
      ivMode: 'fixed-iv',
      ivHex: ivBuf.toString('hex'),
      encoding: 'base64',
    };

    // Unity BOM + Base64 + fixed-IV .sav
    const bomFixedSav = encryptFixedIvCbc('{"gold":100}', keyBuf, ivBuf, 'base64', { outerBom: true });
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', bomFixedSav, undefined, { engine: 'unity' }), 'unity-aes-json');
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', bomFixedSav, undefined, { engine: 'Unity' }), 'unity-aes-json');
    assert.equal(cjsEngine.detectSaveStrategy('Save_Slot_1.sav', bomFixedSav, undefined, { engine: 'unity' }), 'unity-aes-json');

    // Unity GZip & plain ES3 .sav
    const es3Plain = Buffer.from('{"hp":{"__type":"int","value":100}}', 'utf8');
    const es3Gzip = zlib.gzipSync(es3Plain);
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', es3Gzip, undefined, { engine: 'unity' }), 'unity-es3');
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', es3Plain, undefined, { engine: 'unity' }), 'unity-es3');

    // Unity plain JSON .sav, .dat, and savedata*.json
    const plainJson = Buffer.from('{"a":1}', 'utf8');
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', plainJson, undefined, { engine: 'unity' }), 'pure-json');
    assert.equal(detectSaveStrategy('Save_Slot_1.dat', plainJson, undefined, { engine: 'unity' }), 'pure-json');
    assert.equal(detectSaveStrategy('savedata0.json', plainJson, undefined, { engine: 'unity' }), 'keyed-json');

    // .NET BinaryFormatter .sav and .bin
    const binaryFormatterBuf = Buffer.concat([
      Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff]),
      Buffer.alloc(23, 0x00),
    ]);
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', binaryFormatterBuf, undefined, { engine: 'unity' }), 'unity-binary-formatter');
    assert.equal(detectSaveStrategy('Save_Slot_1.bin', binaryFormatterBuf, undefined, { engine: 'unity' }), 'unity-binary-formatter');

    // Unreal GVAS .sav
    const gvasBuf = Buffer.concat([Buffer.from('GVAS', 'ascii'), Buffer.alloc(28, 0x00)]);
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', gvasBuf, undefined, { engine: 'unity' }), 'unreal-gvas');
    assert.equal(detectSaveStrategy('slot.sgs', gvasBuf), 'unreal-gvas');

    // Wolf RPG .sav (explicit engine + un-scoped + extension-only)
    const nonAesGarbage = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]);
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', nonAesGarbage, undefined, { engine: 'wolf-rpg' }), 'wolf-sav');
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', nonAesGarbage, undefined, { engine: 'Wolf RPG' }), 'wolf-sav');
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', nonAesGarbage), 'wolf-sav');
    assert.equal(detectSaveStrategy('Save_Slot_1.sav'), 'wolf-sav');
    assert.equal(isSupportedSaveFile('Save_Slot_1.sav'), true);

    // Undecodable non-AES garbage .sav / .save under Unity returns null
    assert.equal(detectSaveStrategy('Save_Slot_1.sav', nonAesGarbage, undefined, { engine: 'unity' }), null);
    assert.equal(detectSaveStrategy('Save_Slot_1.save', nonAesGarbage, undefined, { engine: 'unity' }), null);

    // Tier 1 unforgeable symbols beat adversarial $type spoofing
    const spoofedAes = { $type: 'PureJsonSave', [UNITY_AES_JSON_WIRE_META]: { ivMode: 'fixed-iv' } };
    const spoofedEs3 = { $type: 'PureJsonSave', [ES3_WIRE_META]: { encrypted: false, compressed: false } };
    assert.equal(detectSaveStrategy('Save.sav', undefined, spoofedAes, { engine: 'unity' }), 'unity-aes-json');
    assert.equal(detectSaveStrategy('Save.sav', undefined, spoofedEs3, { engine: 'unity' }), 'unity-es3');

    // Tier 2 dedicated extensions & positive binary magic beat forgeable $type and cached unityAesKey
    assert.equal(
      detectSaveStrategy('SaveFile.es3', undefined, { hp: 100 }, { engine: 'unity', unityAesKey }),
      'unity-es3'
    );
    const rawMvBuf = Buffer.from('N4IgZg9gJgniBcoDOB7ArgJwMYgDQgFcA7AYwHsAnASxAF8g', 'utf8');
    assert.equal(detectSaveStrategy('file1.rpgsave', rawMvBuf, { $type: 'PureJsonSave' }), 'rpg-maker-mv');
    assert.equal(
      detectSaveStrategy('slot.sav', binaryFormatterBuf, { $type: 'PureJsonSave' }),
      'unity-binary-formatter'
    );

    // Tier 3a rejects inherited prototype $type via Object.hasOwn
    assert.equal(
      detectSaveStrategy('Config.sav', undefined, Object.create({ $type: 'PureJsonSave' }), {
        engine: 'unity',
        unityAesKey,
      }),
      'unity-aes-json'
    );
    assert.equal(
      detectSaveStrategy('Config.sav', undefined, { $type: 'PureJsonSave', volume: 1 }, {
        engine: 'unity',
        unityAesKey,
      }),
      'pure-json'
    );
    assert.equal(
      detectSaveStrategy('Config.sav', undefined, { $type: 'PureJsonSave', volume: 1 }, { engine: 'unity' }),
      'pure-json'
    );
    assert.equal(
      detectSaveStrategy('Nekomimi_Data.json', undefined, { gold: 999 }, { engine: 'unity', unityAesKey }),
      'unity-aes-json'
    );

    // Cached unityAesKey must NOT hijack Tinc, 16B-aligned Utage, 16B-aligned GZip ES3, plain ES3, or plain JSON
    const tincBuf = TincDoubleAesJsonSaveCodec.encode({ data_gold: 100 });
    assert.equal(detectSaveStrategy('Save01.dat', tincBuf, undefined, { engine: 'unity', unityAesKey }), 'tinc-double-aes-json');

    let utageAligned: Buffer = Buffer.alloc(0);
    for (let padLen = 8; padLen < 128; padLen += 1) {
      const rawUtage = Buffer.alloc(8 + padLen, 0x00);
      Buffer.from('Save', 'ascii').copy(rawUtage, 0);
      rawUtage.writeInt32LE(10, 4);
      for (let i = 0; i < padLen; i += 1) {
        rawUtage[8 + i] = (i * 37 + 13) & 0xff;
      }
      const candidate = encryptUtageXor(
        Buffer.from(DEFAULT_UTAGE_CRYPT_KEY, 'utf8'),
        compressUtageLzss(rawUtage)
      );
      if (candidate.length >= 32 && candidate.length % 16 === 0) {
        utageAligned = candidate;
        break;
      }
    }
    assert.ok(utageAligned.length >= 32 && utageAligned.length % 16 === 0);
    assert.equal(detectSaveStrategy('Save01.dat', utageAligned, undefined, { engine: 'unity', unityAesKey }), 'unity-utage');

    const gzipAligned =
      es3Gzip.length % 16 === 0
        ? es3Gzip
        : Buffer.concat([es3Gzip, Buffer.alloc(16 - (es3Gzip.length % 16), 0x00)]);
    assert.equal(gzipAligned.length % 16, 0);
    assert.equal(detectSaveStrategy('Save01.dat', gzipAligned, undefined, { engine: 'unity', unityAesKey }), 'unity-es3');
    assert.equal(detectSaveStrategy('Save01.sav', es3Plain, undefined, { engine: 'unity', unityAesKey }), 'unity-es3');
    assert.equal(detectSaveStrategy('Save01.sav', plainJson, undefined, { engine: 'unity', unityAesKey }), 'pure-json');

    // Cached unityAesKey DOES short-circuit ahead of UnityEs3SaveCodec.sniff on raw >=32B 16B-aligned AES-CBC ciphertext
    const raw32AesBuf = encryptFixedIvCbc('{"gold":1234567890,"hp":100}', keyBuf, ivBuf, 'raw');
    assert.ok(raw32AesBuf.length >= 32 && raw32AesBuf.length % 16 === 0);
    assert.equal(detectSaveStrategy('Save01.dat', raw32AesBuf, undefined, { engine: 'unity' }), 'unity-es3');
    assert.equal(detectSaveStrategy('Save01.sav', raw32AesBuf, undefined, { engine: 'unity' }), 'unity-es3');
    assert.equal(detectSaveStrategy('Save01.dat', raw32AesBuf, undefined, { engine: 'unity', unityAesKey }), 'unity-aes-json');
    assert.equal(detectSaveStrategy('Save01.sav', raw32AesBuf, undefined, { engine: 'unity', unityAesKey }), 'unity-aes-json');
  });

  it('enforces isCandidateSaveFile symmetry across 16B single-block, truncated BOM+Base64, and non-Buffer ingress', () => {
    const keyBuf = Buffer.from('CandKey32Bytes012345678901234567', 'utf8');
    const ivBuf = Buffer.from('CandIv16Bytes012', 'utf8');
    const unityAesKey: UnityAesKeyDescriptor = {
      keyHex: keyBuf.toString('hex'),
      algorithm: 'aes-256-cbc',
      ivMode: 'fixed-iv',
      ivHex: ivBuf.toString('hex'),
      encoding: 'base64',
    };

    // 16B single-block raw binary parity + 15B/17B rejections
    const raw16Block = Buffer.alloc(16, 0xff);
    assert.equal(isCandidateSaveFile('Save01.dat', raw16Block, { engine: 'unity', byteLength: 16 }), true);
    assert.equal(isCandidateSaveFile('Save01', raw16Block, { engine: 'unity', byteLength: 16 }), true);
    assert.equal(detectSaveStrategy('Save01.dat', raw16Block, undefined, { engine: 'unity' }), 'unity-aes-json');
    assert.equal(isCandidateSaveFile('Save01.dat', Buffer.alloc(15, 0xff), { engine: 'unity', byteLength: 15 }), false);
    assert.equal(isCandidateSaveFile('Save01.dat', Buffer.alloc(17, 0xff), { engine: 'unity', byteLength: 17 }), false);

    // Non-truncated 24-char & 27-byte BOM single-block Base64 parity
    const singleBlockB64 = encryptFixedIvCbc('{"a":1}', keyBuf, ivBuf, 'base64');
    const singleBlockBomB64 = encryptFixedIvCbc('{"a":1}', keyBuf, ivBuf, 'base64', { outerBom: true });
    assert.equal(singleBlockB64.length, 24);
    assert.equal(singleBlockBomB64.length, 27);
    assert.equal(isCandidateSaveFile('Save01.dat', singleBlockB64, { engine: 'unity' }), true);
    assert.equal(isCandidateSaveFile('Save01.dat', singleBlockBomB64, { engine: 'unity' }), true);
    assert.equal(detectSaveStrategy('Save01.dat', singleBlockBomB64, undefined, { engine: 'unity' }), 'unity-aes-json');

    // Empty trimmed UTF-8 lead-byte fallthrough
    assert.equal(isCandidateSaveFile('Save01.dat', Buffer.from([0xe3]), { engine: 'unity', byteLength: 32 }), true);
    assert.equal(isCandidateSaveFile('Save01.dat', Buffer.from([0xe3]), { engine: 'unity', byteLength: 100 }), false);

    // Disambiguated truncated BOM+Base64 (sniff === false, isCandidateSaveFile === true)
    const bomBase64Header4096 = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('A'.repeat(4093), 'ascii'),
    ]);
    assert.equal(bomBase64Header4096.length, 4096);
    assert.equal(UnityAesJsonSaveCodec.sniff(bomBase64Header4096, { engine: 'unity' }), false);
    assert.equal(
      isCandidateSaveFile('Save01.dat', bomBase64Header4096, { engine: 'unity', byteLength: 16384 }),
      true
    );

    // Negative controls on truncated text, multibyte UTF-8 aliasing, split 4096-byte BOM+multibyte, and non-16B-aligned ASCII
    const bomNonBase64 = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('Not base64 text! '.repeat(300), 'utf8'),
    ]).subarray(0, 4096);
    assert.equal(isCandidateSaveFile('Save01.dat', bomNonBase64, { engine: 'unity', byteLength: 16384 }), false);
    assert.equal(
      isCandidateSaveFile('Save01.dat', Buffer.from('ñ'.repeat(24), 'utf8'), { engine: 'unity', byteLength: 48 }),
      false
    );
    const bomSplitMultibyte4096 = Buffer.from('\uFEFF' + 'а'.repeat(2047), 'utf8').subarray(0, 4096);
    assert.equal(bomSplitMultibyte4096.length, 4096);
    assert.equal(bomSplitMultibyte4096[4095], 0xd0);
    assert.equal(
      isCandidateSaveFile('Save01.dat', bomSplitMultibyte4096, { engine: 'unity', byteLength: 16384 }),
      false
    );
    assert.equal(
      isCandidateSaveFile('Save01.dat', Buffer.from('A'.repeat(48), 'utf8'), { engine: 'unity', byteLength: 48 }),
      false
    );

    // Adversarial runtime non-Buffer ingress
    const nonBuf = 'not-a-buffer' as unknown as Buffer;
    assert.equal(isCandidateSaveFile('Save01.dat', nonBuf, { engine: 'unity' }), false);
    assert.equal(isCandidateSaveFile('Save01.dat', { length: 16 } as unknown as Buffer, { engine: 'unity' }), false);
    assert.equal(
      isCandidateSaveFile('Save01.dat', new Uint8Array(16).fill(0xff) as unknown as Buffer, { engine: 'unity' }),
      false
    );
    assert.equal(detectSaveStrategy('Save01.dat', nonBuf, undefined, { engine: 'unity' }), null);
    assert.equal(detectSaveStrategy('Save01.sav', nonBuf, undefined, { engine: 'unity' }), 'wolf-sav');
    assert.equal(
      detectSaveStrategy('Save01.sav', nonBuf, undefined, { engine: 'unity', unityAesKey }),
      'unity-aes-json'
    );
  });

  it('handles UTF-8 byte-4096 straddling, clean boundaries, pre-truncated slices, 0x80 fills, and literal U+FFFD', () => {
    // (a) 2-, 3-, and 4-byte UTF-8 sequences straddling byte 4096
    const straddleChars: ReadonlyArray<{ label: string; ch: string; prefixLen: number }> = [
      { label: '2-byte straddle', ch: 'é', prefixLen: 4095 },
      { label: '3-byte straddle', ch: 'あ', prefixLen: 4095 },
      { label: '4-byte straddle', ch: '😀', prefixLen: 4094 },
    ];
    for (const { label, ch, prefixLen } of straddleChars) {
      const open = '{"k":"';
      const pad = 'a'.repeat(prefixLen - open.length);
      const buf = Buffer.from(`${open}${pad}${ch}tail"}`, 'utf8');
      assert.equal(detectSaveStrategy('Save.sav', buf, undefined, { engine: 'unity' }), 'pure-json', label);
      assert.equal(isCandidateSaveFile('Save.dat', buf, { engine: 'unity' }), true, label);
    }

    // (b) 2-, 3-, and 4-byte UTF-8 sequences ending cleanly at byte 4096 (16B-aligned)
    const cleanChars: ReadonlyArray<{ label: string; ch: string; byteLen: number }> = [
      { label: '2-byte clean', ch: 'é', byteLen: 2 },
      { label: '3-byte clean', ch: 'あ', byteLen: 3 },
      { label: '4-byte clean', ch: '😀', byteLen: 4 },
    ];
    for (const { label, ch, byteLen } of cleanChars) {
      const open = '{"k":"';
      const pad = 'a'.repeat(4096 - open.length - byteLen);
      const suffix = 'b'.repeat(14) + '"}';
      const buf = Buffer.from(`${open}${pad}${ch}${suffix}`, 'utf8');
      assert.equal(buf.length % 16, 0, label);
      assert.equal(detectSaveStrategy('Save.sav', buf, undefined, { engine: 'unity' }), 'pure-json', label);
      assert.equal(UnityAesJsonSaveCodec.sniff(buf, { engine: 'unity' }), false, label);
    }

    // (c) Pre-truncated 4096-byte headerSlice with byteLength > 4096
    const fullUtf8Json = Buffer.from(`{"k":"${'a'.repeat(4089)}あtail"}`, 'utf8');
    const headerSlice = fullUtf8Json.subarray(0, 4096);
    assert.equal(
      isCandidateSaveFile('Save.dat', headerSlice, { engine: 'unity', byteLength: fullUtf8Json.length }),
      true
    );

    // (d) Binary 0x80 fills do NOT route to 'pure-json', and 4112-byte 0x80 fill sniffs as raw AES
    const binaryBraceFill = Buffer.concat([Buffer.from('{'), Buffer.alloc(4999, 0x80)]);
    const binary4112 = Buffer.alloc(4112, 0x80);
    assert.notEqual(detectSaveStrategy('Save.sav', binaryBraceFill, undefined, { engine: 'unity' }), 'pure-json');
    assert.notEqual(detectSaveStrategy('Save.sav', binary4112, undefined, { engine: 'unity' }), 'pure-json');
    assert.equal(UnityAesJsonSaveCodec.sniff(binary4112, { engine: 'unity' }), true);

    // (e) Valid UTF-8 plain JSON containing literal \uFFFD routes to 'pure-json'
    const literalReplacementCharJson = Buffer.from('{"text":"broken \uFFFD glyph"}', 'utf8');
    assert.equal(
      detectSaveStrategy('Save.sav', literalReplacementCharJson, undefined, { engine: 'unity' }),
      'pure-json'
    );
  });
});
