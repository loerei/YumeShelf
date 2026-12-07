import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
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
  type IFileHandle,
  type IFileSystem,
  type UnityAesKeyDescriptor,
} from '../dist/index.js';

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
});
