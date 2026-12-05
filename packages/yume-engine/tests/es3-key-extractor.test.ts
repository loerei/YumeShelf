import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  YumeEngine,
  UnityEs3SaveCodec,
  extractUnityEs3PasswordCandidates,
  DEFAULT_MAX_METADATA_BYTES,
  MAX_ES3_CANDIDATES,
  MAX_ES3_CANDIDATE_BYTES,
  type EngineLogger,
  type ExtractEs3PasswordOptions,
  type IFileHandle,
  type IFileSystem,
} from '../dist/index.js';
import { MockFileSystemProvider } from './fixtures/mock-fs-provider.ts';

const require = createRequire(import.meta.url);

// Compile-time type contract assertions for ExtractEs3PasswordOptions
const _validMetadataOpt: ExtractEs3PasswordOptions = { maxMetadataBytes: 1024 };
// @ts-expect-error maxMetadataBytes must be a number
const _invalidMetadataOpt: ExtractEs3PasswordOptions = { maxMetadataBytes: '32mb' };
void _validMetadataOpt;
void _invalidMetadataOpt;

function encodeUnityString(str: string): Buffer {
  const strBuf = Buffer.from(str, 'utf8');
  const padLen = (4 - (strBuf.length % 4)) % 4;
  const out = Buffer.alloc(4 + strBuf.length + padLen);
  out.writeUInt32LE(strBuf.length, 0);
  strBuf.copy(out, 4);
  return out;
}

function buildSyntheticEs3Assets(strings: string[], prefixPaddingBytes = 32): Buffer {
  const header = Buffer.alloc(20);
  header.writeUInt32BE(64, 0); // metadataSize
  header.writeUInt32BE(256, 4); // fileSize
  header.writeUInt32BE(21, 8); // version
  header.writeUInt32BE(20 + prefixPaddingBytes, 12); // dataOffset
  const pad = Buffer.alloc(prefixPaddingBytes);
  const parts: Buffer[] = [header, pad, encodeUnityString('ES3Defaults')];
  for (const s of strings) {
    parts.push(encodeUnityString(s));
  }
  return Buffer.concat(parts);
}

function encodeCompressedUint(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) return Buffer.from([0x80 | (n >> 8), n & 0xff]);
  return Buffer.from([
    0xc0 | (n >> 24),
    (n >> 16) & 0xff,
    (n >> 8) & 0xff,
    n & 0xff,
  ]);
}

function buildSyntheticDotNetDll(userStrings: string[]): Buffer {
  // Build #US heap
  const usChunks: Buffer[] = [Buffer.from([0x00])];
  for (const s of userStrings) {
    const utf16 = Buffer.from(s, 'utf16le');
    const entryLen = utf16.length + 1;
    usChunks.push(encodeCompressedUint(entryLen), utf16, Buffer.from([0x00]));
  }
  const usHeap = Buffer.concat(usChunks);

  // Build CLI Metadata header at file offset 0x200 (RVA 0x2000)
  const metaOffset = 0x200;
  const metaRva = 0x2000;
  const clrOffset = 0x180;
  const clrRva = 0x1800;

  const versionStr = Buffer.from('v4.0.30319\0\0', 'ascii'); // 12 bytes (4-byte aligned)
  const streamName = Buffer.from('#US\0', 'ascii'); // 4 bytes
  const streamHeaderSize = 8 + streamName.length;
  const usRelativeOffset = 16 + versionStr.length + 4 + streamHeaderSize;

  const totalSize = metaOffset + usRelativeOffset + usHeap.length;
  const buf = Buffer.alloc(totalSize);

  // DOS header
  buf.writeUInt16LE(0x5a4d, 0); // 'MZ'
  const peOffset = 0x40;
  buf.writeUInt32LE(peOffset, 0x3c);

  // PE signature + COFF header (24 bytes)
  buf.writeUInt32LE(0x00004550, peOffset); // 'PE\0\0'
  buf.writeUInt16LE(1, peOffset + 6); // NumberOfSections = 1
  const optHeaderSize = 224;
  buf.writeUInt16LE(optHeaderSize, peOffset + 20);

  // Optional Header (PE32)
  const optOffset = peOffset + 24;
  buf.writeUInt16LE(0x010b, optOffset);
  // CLR Runtime Header DataDirectory[14] at optOffset + 96 + 14*8 = optOffset + 208
  buf.writeUInt32LE(clrRva, optOffset + 208);
  buf.writeUInt32LE(72, optOffset + 212);

  // Single Section Header covering RVA 0x1000..0x10000 -> raw offset 0x100
  const secOffset = optOffset + optHeaderSize;
  buf.write('.text\0\0\0', secOffset, 'ascii');
  buf.writeUInt32LE(0x10000, secOffset + 8); // VirtualSize
  buf.writeUInt32LE(0x1000, secOffset + 12); // VirtualAddress
  buf.writeUInt32LE(totalSize - 0x100, secOffset + 16); // SizeOfRawData
  buf.writeUInt32LE(0x100, secOffset + 20); // PointerToRawData

  // CLR Header at file offset 0x180 (RVA 0x1080) -> patch CLR RVA to 0x1080
  buf.writeUInt32LE(0x1080, optOffset + 208);
  buf.writeUInt32LE(72, clrOffset); // cb
  // Metadata RVA (file offset 0x200 => RVA 0x1100)
  buf.writeUInt32LE(0x1100, clrOffset + 8);
  buf.writeUInt32LE(usRelativeOffset + usHeap.length, clrOffset + 12);
  void metaRva;
  void clrRva;

  // Metadata root at metaOffset (0x200)
  buf.writeUInt32LE(0x424a5342, metaOffset); // 'BSJB'
  buf.writeUInt32LE(versionStr.length, metaOffset + 12);
  versionStr.copy(buf, metaOffset + 16);
  const flagsOffset = metaOffset + 16 + versionStr.length;
  buf.writeUInt16LE(1, flagsOffset + 2); // Streams = 1

  const shOffset = flagsOffset + 4;
  buf.writeUInt32LE(usRelativeOffset, shOffset);
  buf.writeUInt32LE(usHeap.length, shOffset + 4);
  streamName.copy(buf, shOffset + 8);

  usHeap.copy(buf, metaOffset + usRelativeOffset);
  return buf;
}

function buildEncryptedEs3(plainBytes: Buffer, password: string, iv: Buffer): Buffer {
  const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(plainBytes), cipher.final()]);
}

type Il2CppPairLayout = 'length-first' | 'index-first';

function buildSyntheticIl2CppMetadata(
  entries: Array<string | Buffer>,
  options: {
    magic?: number;
    version?: number;
    layout?: Il2CppPairLayout;
    headerPaddingBytes?: number;
  } = {}
): Buffer {
  const magic = options.magic ?? 0xfab11baf;
  const version = options.version ?? 29;
  const layout = options.layout ?? 'length-first';
  const headerSize = 24 + (options.headerPaddingBytes ?? 0);

  const dataChunks: Buffer[] = [];
  const tableBuf = Buffer.alloc(entries.length * 8);
  let cursor = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const raw =
      typeof entries[i] === 'string'
        ? Buffer.from(entries[i] as string, 'utf8')
        : (entries[i] as Buffer);
    if (layout === 'length-first') {
      tableBuf.writeUInt32LE(raw.length, i * 8);
      tableBuf.writeUInt32LE(cursor, i * 8 + 4);
    } else {
      tableBuf.writeUInt32LE(cursor, i * 8);
      tableBuf.writeUInt32LE(raw.length, i * 8 + 4);
    }
    dataChunks.push(raw);
    cursor += raw.length;
  }

  const dataBuf = Buffer.concat(dataChunks);
  const stringLiteralOffset = headerSize;
  const stringLiteralSize = tableBuf.length;
  const stringLiteralDataOffset = headerSize + stringLiteralSize;
  const stringLiteralDataSize = dataBuf.length;

  const header = Buffer.alloc(headerSize);
  header.writeUInt32LE(magic >>> 0, 0x00);
  header.writeUInt32LE(version >>> 0, 0x04);
  header.writeUInt32LE(stringLiteralOffset, 0x08);
  header.writeUInt32LE(stringLiteralSize, 0x0c);
  header.writeUInt32LE(stringLiteralDataOffset, 0x10);
  header.writeUInt32LE(stringLiteralDataSize, 0x14);

  return Buffer.concat([header, tableBuf, dataBuf]);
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

describe('extractUnityEs3PasswordCandidates (Stage 1-3)', () => {
  it('extracts ASCII and multi-byte Hangul passwords from ES3Defaults across Windows, Linux, and macOS .app layouts and decrypts ES3 saves', async () => {
    // 1. Windows with versioned exe stem (preserves v1.2)
    const winFs = new MockFileSystemProvider();
    winFs.writeFile(
      'C:/Games/MyGame v1.2/MyGame v1.2_Data/resources.assets',
      buildSyntheticEs3Assets(['SaveFile.es3', '도로도로롱'])
    );
    const winCandidates = await YumeEngine.extractEs3PasswordCandidates(
      'C:\\Games\\MyGame v1.2\\MyGame v1.2.exe',
      winFs
    );
    assert.equal(winCandidates[0], 'SaveFile.es3');
    assert.equal(winCandidates[1], '도로도로롱');
    assert.ok(winCandidates.includes('password'));
    assert.ok(winCandidates.includes(''));
    assert.ok(winCandidates.includes('123456'));

    // Verify extracted Hangul key decrypts a matching UnityEs3SaveCodec payload
    const iv = Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex');
    const enc = buildEncryptedEs3(Buffer.from('{"gold":{"__type":"int","value":55}}'), '도로도로롱', iv);
    const decoded = UnityEs3SaveCodec.decode(enc, { options: { password: winCandidates[1] } });
    assert.equal((decoded.gold as { value: number }).value, 55);

    // 2. Linux fallback to globalgamemanagers.assets when resources.assets is absent
    const linuxFs = new MockFileSystemProvider();
    linuxFs.writeFile(
      '/opt/games/HeroQuest/HeroQuest_Data/globalgamemanagers.assets',
      buildSyntheticEs3Assets(['LinuxSecretKey'])
    );
    const linuxCandidates = await extractUnityEs3PasswordCandidates(
      '/opt/games/HeroQuest/HeroQuest.x86_64',
      linuxFs
    );
    assert.equal(linuxCandidates[0], 'LinuxSecretKey');

    // 3. macOS .app bundle (both outer .app and inner Contents/MacOS/<Name>)
    const macFs = new MockFileSystemProvider();
    macFs.writeFile(
      '/Games/MacGame.app/Contents/Resources/Data/resources.assets',
      buildSyntheticEs3Assets(['MacAppSecret'])
    );
    const macOuter = await YumeEngine.extractEs3PasswordCandidates('/Games/MacGame.app', macFs);
    const macInner = await YumeEngine.extractEs3PasswordCandidates(
      '/Games/MacGame.app/Contents/MacOS/MacGame',
      macFs
    );
    assert.equal(macOuter[0], 'MacAppSecret');
    assert.equal(macInner[0], 'MacAppSecret');
  });

  it('falls back to Managed/Assembly-CSharp.dll and Assembly-CSharp-firstpass.dll #US heap scanning', async () => {
    const fs1 = new MockFileSystemProvider();
    fs1.writeFile(
      '/games/MonoGame/MonoGame_Data/Managed/Assembly-CSharp.dll',
      buildSyntheticDotNetDll(['MonoSecretAlpha', 'SaveSlot0'])
    );
    const c1 = await YumeEngine.extractEs3PasswordCandidates('/games/MonoGame/MonoGame.exe', fs1);
    assert.equal(c1[0], 'MonoSecretAlpha');
    assert.equal(c1[1], 'SaveSlot0');

    const fs2 = new MockFileSystemProvider();
    fs2.writeFile(
      '/games/FirstpassGame/FirstpassGame_Data/Managed/Assembly-CSharp-firstpass.dll',
      buildSyntheticDotNetDll(['FirstpassKey99'])
    );
    const c2 = await YumeEngine.extractEs3PasswordCandidates(
      '/games/FirstpassGame/FirstpassGame.exe',
      fs2
    );
    assert.equal(c2[0], 'FirstpassKey99');
  });

  it('enforces bounded reads, handle.close(), candidate caps, oversized/control-byte filtering, and Stage 3 defaults', async () => {
    const baseFs = new MockFileSystemProvider();
    // Put ES3Defaults beyond maxAssetBytes=128
    baseFs.writeFile(
      '/games/Bounded/Bounded_Data/resources.assets',
      buildSyntheticEs3Assets(['TooFarAwayKey'], 512)
    );

    // #US heap with >10 candidates, oversized (>256 bytes), and NUL/control-byte strings
    const manyStrings: string[] = [
      'x'.repeat(MAX_ES3_CANDIDATE_BYTES + 10),
      'bad\x00nul',
      'bad\x07bell',
    ];
    for (let i = 0; i < 20; i += 1) {
      manyStrings.push(`ValidCand_${i}`);
    }
    baseFs.writeFile(
      '/games/Bounded/Bounded_Data/Managed/Assembly-CSharp.dll',
      buildSyntheticDotNetDll(manyStrings)
    );

    let openCount = 0;
    let closeCount = 0;
    const spyFs: IFileSystem = {
      stat: (p) => baseFs.stat(p),
      readdir: (p) => baseFs.readdir(p),
      exists: (p) => baseFs.exists(p),
      readFile: (p, enc) => baseFs.readFile(p, enc),
      async open(p): Promise<IFileHandle> {
        openCount += 1;
        const inner = await baseFs.open(p);
        return {
          read: (off, len) => inner.read(off, len),
          close: async () => {
            closeCount += 1;
            return inner.close();
          },
        };
      },
    };

    const result = await YumeEngine.extractEs3PasswordCandidates('/games/Bounded/Bounded.exe', spyFs, {
      maxAssetBytes: 128,
      maxCandidates: 5,
    });

    assert.equal(openCount, closeCount);
    assert.ok(openCount >= 2);
    assert.equal(result.includes('TooFarAwayKey'), false);
    assert.equal(result.some((c) => c.length > MAX_ES3_CANDIDATE_BYTES), false);
    assert.equal(result.some((c) => /[\x00-\x1f]/.test(c)), false);
    // 5 Stage-2 candidates + 3 Stage-3 defaults
    assert.equal(result.length, 8);
    assert.deepEqual(result.slice(0, 5), [
      'ValidCand_0',
      'ValidCand_1',
      'ValidCand_2',
      'ValidCand_3',
      'ValidCand_4',
    ]);
    assert.deepEqual(result.slice(5), ['password', '', '123456']);
    assert.ok(MAX_ES3_CANDIDATES === 512);
  });

  it('supports deterministic AbortController cancellation (pre-aborted and mid-read) and closes handles', async () => {
    const baseFs = new MockFileSystemProvider();
    baseFs.writeFile(
      '/games/AbortTest/AbortTest_Data/resources.assets',
      buildSyntheticEs3Assets(['Key1'])
    );

    // (a) Pre-aborted signal throws before opening files
    let openedPre = false;
    const preFs: IFileSystem = {
      ...baseFs,
      stat: (p) => baseFs.stat(p),
      readdir: (p) => baseFs.readdir(p),
      exists: (p) => baseFs.exists(p),
      readFile: (p, enc) => baseFs.readFile(p, enc),
      async open(p) {
        openedPre = true;
        return baseFs.open(p);
      },
    };
    const preController = new AbortController();
    preController.abort();
    await assert.rejects(
      () =>
        YumeEngine.extractEs3PasswordCandidates('/games/AbortTest/AbortTest.exe', preFs, {
          signal: preController.signal,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(openedPre, false);

    // (b) Mid-read abort closes opened handle deterministically
    const midController = new AbortController();
    let midClosed = false;
    const midFs: IFileSystem = {
      stat: (p) => baseFs.stat(p),
      readdir: (p) => baseFs.readdir(p),
      exists: (p) => baseFs.exists(p),
      readFile: (p, enc) => baseFs.readFile(p, enc),
      async open(p): Promise<IFileHandle> {
        const inner = await baseFs.open(p);
        return {
          read: async (off, len) => {
            midController.abort();
            return inner.read(off, len);
          },
          close: async () => {
            midClosed = true;
            return inner.close();
          },
        };
      },
    };

    await assert.rejects(
      () =>
        YumeEngine.extractEs3PasswordCandidates('/games/AbortTest/AbortTest.exe', midFs, {
          signal: midController.signal,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(midClosed, true);
  });

  it('handles corrupt/malformed assets, empty exePath, missing files, and EPERM warnings safely without leaking paths/secrets', async () => {
    const fs = new MockFileSystemProvider();
    fs.writeFile('/games/Broken/Broken_Data/resources.assets', Buffer.alloc(0));
    fs.writeFile('/games/Broken/Broken_Data/globalgamemanagers.assets', Buffer.from([0x01, 0x02, 0x03]));
    fs.writeFile('/games/Broken/Broken_Data/Managed/Assembly-CSharp.dll', Buffer.from('NOT_A_PE_FILE'));

    const { logger, logs } = createLoggerSpy();
    const brokenRes = await YumeEngine.extractEs3PasswordCandidates(
      '/games/Broken/Broken.exe',
      fs,
      { logger }
    );
    assert.deepEqual(brokenRes, ['password', '', '123456']);
    assert.equal(logs.filter((l) => l.level === 'warn').length, 0);

    // Empty exePath returns defaults immediately
    const emptyRes = await YumeEngine.extractEs3PasswordCandidates('', fs);
    assert.deepEqual(emptyRes, ['password', '', '123456']);

    // EPERM error on resources.assets logs { stage, fileName, code: 'EPERM' } without raw exePath or secrets
    const epermFs: IFileSystem = {
      stat: async (p) => {
        if (p === '/secret/dir/SecretGame_Data/resources.assets') {
          return { size: 128, isDirectory: () => false, isFile: () => true };
        }
        return fs.stat(p);
      },
      readdir: (p) => fs.readdir(p),
      exists: (p) => fs.exists(p),
      readFile: (p, enc) => fs.readFile(p, enc),
      open: async (p) => {
        if (p === '/secret/dir/SecretGame_Data/resources.assets') {
          throw Object.assign(new Error('EPERM: operation not permitted, open /secret/dir/SecretGame_Data/resources.assets'), {
            code: 'EPERM',
          });
        }
        return fs.open(p);
      },
    };

    const epermRes = await YumeEngine.extractEs3PasswordCandidates(
      '/secret/dir/SecretGame.exe',
      epermFs,
      { logger }
    );
    assert.deepEqual(epermRes, ['password', '', '123456']);
    const warnLogs = logs.filter((l) => l.level === 'warn');
    assert.equal(warnLogs.length, 1);
    assert.deepEqual(warnLogs[0].context, {
      stage: 'es3-defaults',
      fileName: 'resources.assets',
      code: 'EPERM',
    });
    assert.equal(JSON.stringify(warnLogs[0]).includes('/secret/dir'), false);
  });
});

describe('extractUnityEs3PasswordCandidates (Stage 2b IL2CPP global-metadata.dat)', () => {
  it('extracts and ranks mixed-character password literals among >1,000 noise/framework literals across both pair layouts and decrypts ES3 saves', async () => {
    const noisePool: string[] = [];
    for (let i = 0; i < 1200; i += 1) {
      switch (i % 12) {
        case 0:
          noisePool.push(`https://example.com/api/v1/item_${i}`);
          break;
        case 1:
          noisePool.push(`Assets/Prefabs/Characters/Hero_${i}.prefab`);
          break;
        case 2:
          noisePool.push(`Value {0:N2} of item_${i}`);
          break;
        case 3:
          noisePool.push(`<color=#ffffff>Label_${i}</color>`);
          break;
        case 4:
          noisePool.push(`UnityEngine.UI.Element_${i}`);
          break;
        case 5:
          noisePool.push(`System.Collections.Generic.List_${i}`);
          break;
        case 6:
          noisePool.push(`Microsoft.Win32.SafeHandle_${i}`);
          break;
        case 7:
          noisePool.push(`Mono.Security.Protocol_${i}`);
          break;
        case 8:
          noisePool.push(`Sirenix.OdinInspector.Attr_${i}`);
          break;
        case 9:
          noisePool.push(`TMPro.TextMeshProUGUI_${i}`);
          break;
        case 10:
          noisePool.push(`ES3Internal.ES3Reader_${i}`);
          break;
        default:
          noisePool.push(`playerStatValue${i}`);
          break;
      }
    }
    // Insert real mixed-character password past position 900 (well beyond MAX_ES3_CANDIDATES=512)
    noisePool.splice(950, 0, '12@3hga%^59');

    for (const layout of ['length-first', 'index-first'] as const) {
      const fs = new MockFileSystemProvider();
      fs.writeFile(
        `C:/Games/Il2Cpp_${layout}/Il2Cpp_${layout}_Data/il2cpp_data/Metadata/global-metadata.dat`,
        buildSyntheticIl2CppMetadata(noisePool, { layout, version: 29 })
      );

      const candidates = await YumeEngine.extractEs3PasswordCandidates(
        `C:\\Games\\Il2Cpp_${layout}\\Il2Cpp_${layout}.exe`,
        fs
      );

      assert.ok(candidates.length <= MAX_ES3_CANDIDATES + 3);
      assert.equal(candidates[0], '12@3hga%^59');
      assert.equal(candidates.some((c) => c.startsWith('https://')), false);
      assert.equal(candidates.some((c) => c.startsWith('UnityEngine.')), false);
      assert.equal(candidates.some((c) => c.startsWith('System.')), false);
      assert.equal(candidates.some((c) => c.startsWith('Microsoft.')), false);
      assert.equal(candidates.some((c) => c.startsWith('Mono.')), false);
      assert.equal(candidates.some((c) => c.startsWith('Sirenix.')), false);
      assert.equal(candidates.some((c) => c.startsWith('TMPro.')), false);
      assert.equal(candidates.some((c) => c.startsWith('ES3Internal.')), false);
      assert.equal(candidates.some((c) => c.includes('<color=')), false);
      assert.equal(candidates.some((c) => c.includes('{0:N2}')), false);
      assert.equal(candidates.some((c) => c.endsWith('.prefab')), false);

      const iv = Buffer.from('100f0e0d0c0b0a090807060504030201', 'hex');
      const enc = buildEncryptedEs3(Buffer.from('{"hp":{"__type":"int","value":777}}'), '12@3hga%^59', iv);
      const decoded = UnityEs3SaveCodec.decode(enc, { options: { password: candidates[0] } });
      assert.equal((decoded.hp as { value: number }).value, 777);
    }
  });

  it('enforces IL2CPP header version boundaries (accepts 24 and 35, skips 23 and 36)', async () => {
    for (const [version, expected] of [
      [23, false],
      [24, true],
      [35, true],
      [36, false],
    ] as const) {
      const fs = new MockFileSystemProvider();
      fs.writeFile(
        '/games/VerTest/VerTest_Data/il2cpp_data/Metadata/global-metadata.dat',
        buildSyntheticIl2CppMetadata(['VersionBoundaryKey!9'], { version })
      );
      const { logger, logs } = createLoggerSpy();
      const candidates = await YumeEngine.extractEs3PasswordCandidates(
        '/games/VerTest/VerTest.exe',
        fs,
        { logger }
      );
      assert.equal(candidates.includes('VersionBoundaryKey!9'), expected, `version=${version}`);
      const skipLogs = logs.filter(
        (l) =>
          l.level === 'debug' &&
          l.context?.stage === 'il2cpp-metadata' &&
          l.context?.reason === 'unsupported-version'
      );
      assert.equal(skipLogs.length, expected ? 0 : 1);
      if (!expected) {
        assert.deepEqual(skipLogs[0].context, {
          stage: 'il2cpp-metadata',
          fileName: 'global-metadata.dat',
          reason: 'unsupported-version',
          version,
        });
      }
    }
  });

  it('handles Managed/Metadata fallback, corrupt-stub fallback, path priority, Stage 1/2/2b/3 dedup, and macOS .app parity', async () => {
    // (a) Managed/Metadata fallback when il2cpp_data is absent
    const managedOnlyFs = new MockFileSystemProvider();
    managedOnlyFs.writeFile(
      '/games/ManagedOnly/ManagedOnly_Data/Managed/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['ManagedOnlyKey!2'])
    );
    const managedRes = await YumeEngine.extractEs3PasswordCandidates(
      '/games/ManagedOnly/ManagedOnly.exe',
      managedOnlyFs
    );
    assert.equal(managedRes[0], 'ManagedOnlyKey!2');

    // (b) Corrupt stub at il2cpp_data falls back to Managed/Metadata with debug log
    for (const stub of [
      Buffer.from([0x01, 0x02, 0x03]), // < 24-byte truncated header
      buildSyntheticIl2CppMetadata(['IgnoredKey'], { magic: 0x12345678 }), // invalid magic
    ]) {
      const stubFs = new MockFileSystemProvider();
      stubFs.writeFile(
        '/games/StubFallback/StubFallback_Data/il2cpp_data/Metadata/global-metadata.dat',
        stub
      );
      stubFs.writeFile(
        '/games/StubFallback/StubFallback_Data/Managed/Metadata/global-metadata.dat',
        buildSyntheticIl2CppMetadata(['FallbackIl2CppKey!'])
      );
      const { logger, logs } = createLoggerSpy();
      const res = await YumeEngine.extractEs3PasswordCandidates(
        '/games/StubFallback/StubFallback.exe',
        stubFs,
        { logger }
      );
      assert.ok(res.includes('FallbackIl2CppKey!'));
      const debugSkip = logs.find(
        (l) => l.level === 'debug' && l.context?.stage === 'il2cpp-metadata'
      );
      assert.ok(debugSkip);
      assert.equal(debugSkip.context?.fileName, 'global-metadata.dat');
      assert.ok(typeof debugSkip.context?.reason === 'string');
      assert.ok('version' in (debugSkip.context ?? {}));
      assert.equal(JSON.stringify(debugSkip).includes('/games/StubFallback'), false);
      assert.equal(JSON.stringify(debugSkip).includes('FallbackIl2CppKey!'), false);
    }

    // (c) Priority order when both il2cpp_data and Managed/Metadata exist
    const bothFs = new MockFileSystemProvider();
    bothFs.writeFile(
      '/games/Both/Both_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['PrimaryIl2CppKey!1'])
    );
    bothFs.writeFile(
      '/games/Both/Both_Data/Managed/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['SecondaryManagedKey!2'])
    );
    const bothRes = await YumeEngine.extractEs3PasswordCandidates('/games/Both/Both.exe', bothFs);
    assert.ok(bothRes.includes('PrimaryIl2CppKey!1'));
    assert.equal(bothRes.includes('SecondaryManagedKey!2'), false);

    // (d) Stage 1/2/2b/3 deduplication and priority order
    const dedupFs = new MockFileSystemProvider();
    dedupFs.writeFile(
      '/games/Dedup/Dedup_Data/resources.assets',
      buildSyntheticEs3Assets(['Stage1Key!', 'SharedKey!'])
    );
    dedupFs.writeFile(
      '/games/Dedup/Dedup_Data/Managed/Assembly-CSharp.dll',
      buildSyntheticDotNetDll(['Stage2Key!', 'SharedKey!'])
    );
    dedupFs.writeFile(
      '/games/Dedup/Dedup_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['SharedKey!', 'Stage2Key!', 'Il2CppUnique!9', 'password', '123456'])
    );
    const dedupRes = await YumeEngine.extractEs3PasswordCandidates('/games/Dedup/Dedup.exe', dedupFs);
    assert.equal(new Set(dedupRes).size, dedupRes.length);
    const idxS1 = dedupRes.indexOf('Stage1Key!');
    const idxShared = dedupRes.indexOf('SharedKey!');
    const idxS2 = dedupRes.indexOf('Stage2Key!');
    const idx2b = dedupRes.indexOf('Il2CppUnique!9');
    const idxEmptyDefault = dedupRes.indexOf('');
    assert.ok(idxS1 >= 0 && idxShared > idxS1);
    assert.ok(idxS2 > idxShared);
    assert.ok(idx2b > idxS2);
    assert.ok(idxEmptyDefault > idx2b);

    // (e) macOS .app bundle Stage 2b parity
    const macFs = new MockFileSystemProvider();
    macFs.writeFile(
      '/Games/MacGame.app/Contents/Resources/Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['MacIl2CppSecret!8'])
    );
    const macOuter = await YumeEngine.extractEs3PasswordCandidates('/Games/MacGame.app', macFs);
    const macInner = await YumeEngine.extractEs3PasswordCandidates(
      '/Games/MacGame.app/Contents/MacOS/MacGame',
      macFs
    );
    assert.equal(macOuter[0], 'MacIl2CppSecret!8');
    assert.equal(macInner[0], 'MacIl2CppSecret!8');
  });

  it('enforces maxMetadataBytes bounds, non-positive fallback, EPERM warn logs, and debug telemetry without path/secret leaks', async () => {
    const baseFs = new MockFileSystemProvider();
    const metaBuf = buildSyntheticIl2CppMetadata(['BoundedMetaKey!1'], {
      headerPaddingBytes: 256,
    });
    baseFs.writeFile(
      '/secret/dir/MetaBounds/MetaBounds_Data/il2cpp_data/Metadata/global-metadata.dat',
      metaBuf
    );

    // Tight maxMetadataBytes truncates table below dataOffset -> skipped safely as out-of-bounds
    const { logger: tightLogger, logs: tightLogs } = createLoggerSpy();
    const tightRes = await YumeEngine.extractEs3PasswordCandidates(
      '/secret/dir/MetaBounds/MetaBounds.exe',
      baseFs,
      { maxMetadataBytes: 64, logger: tightLogger }
    );
    assert.equal(tightRes.includes('BoundedMetaKey!1'), false);
    const oobLog = tightLogs.find(
      (l) => l.level === 'debug' && l.context?.reason === 'out-of-bounds'
    );
    assert.ok(oobLog);
    assert.deepEqual(oobLog.context, {
      stage: 'il2cpp-metadata',
      fileName: 'global-metadata.dat',
      reason: 'out-of-bounds',
      version: 29,
    });
    assert.equal(JSON.stringify(oobLog).includes('/secret/dir'), false);

    // Non-positive maxMetadataBytes (0 / -1) falls back to DEFAULT_MAX_METADATA_BYTES
    for (const badLimit of [0, -1]) {
      const okRes = await YumeEngine.extractEs3PasswordCandidates(
        '/secret/dir/MetaBounds/MetaBounds.exe',
        baseFs,
        { maxMetadataBytes: badLimit }
      );
      assert.equal(okRes[0], 'BoundedMetaKey!1');
    }

    // EPERM error logs { stage: 'il2cpp-metadata', fileName: 'global-metadata.dat', code: 'EPERM' }
    const epermTarget = '/secret/dir/MetaBounds/MetaBounds_Data/il2cpp_data/Metadata/global-metadata.dat';
    const { logger: epermLogger, logs: epermLogs } = createLoggerSpy();
    const epermFs: IFileSystem = {
      stat: async (p) => {
        if (p === epermTarget) {
          return { size: 128, isDirectory: () => false, isFile: () => true };
        }
        return baseFs.stat(p);
      },
      readdir: (p) => baseFs.readdir(p),
      exists: (p) => baseFs.exists(p),
      readFile: (p, enc) => baseFs.readFile(p, enc),
      open: async (p) => {
        if (p === epermTarget) {
          throw Object.assign(
            new Error(`EPERM: operation not permitted, open '${p}' (secret=HiddenPass!)`),
            { code: 'EPERM' }
          );
        }
        return baseFs.open(p);
      },
    };
    const epermRes = await YumeEngine.extractEs3PasswordCandidates(
      '/secret/dir/MetaBounds/MetaBounds.exe',
      epermFs,
      { logger: epermLogger }
    );
    assert.deepEqual(epermRes, ['password', '', '123456']);
    const warnLogs = epermLogs.filter((l) => l.level === 'warn');
    assert.equal(warnLogs.length, 1);
    assert.deepEqual(warnLogs[0].context, {
      stage: 'il2cpp-metadata',
      fileName: 'global-metadata.dat',
      code: 'EPERM',
    });
    assert.equal(JSON.stringify(warnLogs).includes('/secret/dir'), false);
    assert.equal(JSON.stringify(warnLogs).includes('HiddenPass!'), false);
  });

  it('continues to Managed/Metadata/global-metadata.dat when il2cpp_data/Metadata/global-metadata.dat yields zero candidates', async () => {
    const fsFallback = new MockFileSystemProvider();
    fsFallback.writeFile(
      '/games/EmptyPrimary/EmptyPrimary_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['a', 'http://localhost', 'UnityEngine.Object', 'Assets/Prefabs/Hero.prefab'])
    );
    fsFallback.writeFile(
      '/games/EmptyPrimary/EmptyPrimary_Data/Managed/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['FallbackSecret!9'])
    );

    const res = await YumeEngine.extractEs3PasswordCandidates(
      '/games/EmptyPrimary/EmptyPrimary.exe',
      fsFallback
    );
    assert.equal(res[0], 'FallbackSecret!9');
  });

  it('guards truncated/corrupt/oversized IL2CPP tables, 1-entry auto-detection, and pre/mid-scan/mid-read AbortSignal cancellation', async () => {
    // (a) Minimal 1-entry synthetic global-metadata.dat for both layouts
    for (const layout of ['length-first', 'index-first'] as const) {
      const oneFs = new MockFileSystemProvider();
      oneFs.writeFile(
        '/games/OneEntry/OneEntry_Data/il2cpp_data/Metadata/global-metadata.dat',
        buildSyntheticIl2CppMetadata(['SoloIl2Cpp!7'], { layout })
      );
      const oneRes = await YumeEngine.extractEs3PasswordCandidates('/games/OneEntry/OneEntry.exe', oneFs);
      assert.equal(oneRes[0], 'SoloIl2Cpp!7');
    }

    // (b) Truncated (<24B), wrong magic, oversized offsets, 257-byte entry, invalid UTF-8 / control bytes
    const corruptFs = new MockFileSystemProvider();
    corruptFs.writeFile(
      '/games/Trunc/Trunc_Data/il2cpp_data/Metadata/global-metadata.dat',
      Buffer.alloc(12, 0xaa)
    );
    const truncRes = await YumeEngine.extractEs3PasswordCandidates('/games/Trunc/Trunc.exe', corruptFs);
    assert.deepEqual(truncRes, ['password', '', '123456']);

    const oversizedBuf = Buffer.alloc(64);
    oversizedBuf.writeUInt32LE(0xfab11baf, 0);
    oversizedBuf.writeUInt32LE(29, 4);
    oversizedBuf.writeUInt32LE(24, 8);
    oversizedBuf.writeUInt32LE(8, 12);
    oversizedBuf.writeUInt32LE(32, 16);
    oversizedBuf.writeUInt32LE(99999, 20);
    corruptFs.writeFile(
      '/games/OversizeOff/OversizeOff_Data/il2cpp_data/Metadata/global-metadata.dat',
      oversizedBuf
    );
    const oversizeRes = await YumeEngine.extractEs3PasswordCandidates(
      '/games/OversizeOff/OversizeOff.exe',
      corruptFs
    );
    assert.deepEqual(oversizeRes, ['password', '', '123456']);

    const edgeFs = new MockFileSystemProvider();
    edgeFs.writeFile(
      '/games/Edge/Edge_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata([
        'A'.repeat(MAX_ES3_CANDIDATE_BYTES + 1), // 257 bytes -> skipped O(1)
        Buffer.from([0xff, 0xfe, 0x41, 0x42]), // invalid UTF-8 -> \uFFFD -> filtered
        'bad\x00nul', // control byte -> filtered
        'ValidAfterEdge!5',
      ])
    );
    const edgeRes = await YumeEngine.extractEs3PasswordCandidates('/games/Edge/Edge.exe', edgeFs);
    assert.equal(edgeRes[0], 'ValidAfterEdge!5');
    assert.equal(edgeRes.some((c) => c.length > MAX_ES3_CANDIDATE_BYTES), false);
    assert.equal(edgeRes.some((c) => c.includes('\uFFFD') || /[\x00-\x1f\x7f]/.test(c)), false);

    // (c) Dedicated mid-read abort on a small (<1,024-entry) global-metadata.dat fixture
    const abortFs = new MockFileSystemProvider();
    abortFs.writeFile(
      '/games/AbortMeta/AbortMeta_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['SmallMetaKey!1'])
    );
    const midReadController = new AbortController();
    let midReadClosed = false;
    const spyAbortFs: IFileSystem = {
      stat: (p) => abortFs.stat(p),
      readdir: (p) => abortFs.readdir(p),
      exists: (p) => abortFs.exists(p),
      readFile: (p, enc) => abortFs.readFile(p, enc),
      async open(p): Promise<IFileHandle> {
        const inner = await abortFs.open(p);
        return {
          read: async (off, len) => {
            midReadController.abort();
            return inner.read(off, len);
          },
          close: async () => {
            midReadClosed = true;
            return inner.close();
          },
        };
      },
    };
    await assert.rejects(
      () =>
        extractUnityEs3PasswordCandidates('/games/AbortMeta/AbortMeta.exe', spyAbortFs, {
          signal: midReadController.signal,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(midReadClosed, true);

    // (d) Mid-scan abort inside scanIl2CppMetadataBuffer (>1,024 entries periodic check)
    const manyEntries = Array.from({ length: 1500 }, (_, i) => `ScanKey_${i}!`);
    abortFs.writeFile(
      '/games/AbortScan/AbortScan_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(manyEntries)
    );
    const midScanController = new AbortController();
    let readResolved = false;
    let postReadCheckCount = 0;
    const scanSignal = new Proxy(midScanController.signal, {
      get(target, prop) {
        if (prop === 'throwIfAborted') {
          return () => {
            if (readResolved) {
              postReadCheckCount += 1;
              // Call 1 = readBoundedFile post-read, Call 2 = scanIl2CppMetadataBuffer entry, Call 3 = loop iteration 1024
              if (postReadCheckCount >= 3) {
                midScanController.abort();
              }
            }
            AbortSignal.prototype.throwIfAborted.call(target);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const scanAbortFs: IFileSystem = {
      stat: (p) => abortFs.stat(p),
      readdir: (p) => abortFs.readdir(p),
      exists: (p) => abortFs.exists(p),
      readFile: (p, enc) => abortFs.readFile(p, enc),
      async open(p): Promise<IFileHandle> {
        const inner = await abortFs.open(p);
        return {
          read: async (off, len) => {
            const data = await inner.read(off, len);
            readResolved = true;
            return data;
          },
          close: () => inner.close(),
        };
      },
    };
    await assert.rejects(
      () =>
        extractUnityEs3PasswordCandidates('/games/AbortScan/AbortScan.exe', scanAbortFs, {
          signal: scanSignal,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(postReadCheckCount, 3);
  });

  it('short-circuits Stage 2b without opening global-metadata.dat when Stage 1 or Stage 2 saturates maxCandidates', async () => {
    const baseFs = new MockFileSystemProvider();
    baseFs.writeFile(
      '/games/Sat1/Sat1_Data/resources.assets',
      buildSyntheticEs3Assets(['S1_A', 'S1_B', 'S1_C'])
    );
    baseFs.writeFile(
      '/games/Sat1/Sat1_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['ShouldNotRead1'])
    );

    baseFs.writeFile(
      '/games/Sat2/Sat2_Data/Managed/Assembly-CSharp.dll',
      buildSyntheticDotNetDll(['S2_A', 'S2_B'])
    );
    baseFs.writeFile(
      '/games/Sat2/Sat2_Data/il2cpp_data/Metadata/global-metadata.dat',
      buildSyntheticIl2CppMetadata(['ShouldNotRead2'])
    );

    const openedPaths: string[] = [];
    const spyFs: IFileSystem = {
      stat: (p) => baseFs.stat(p),
      readdir: (p) => baseFs.readdir(p),
      exists: (p) => baseFs.exists(p),
      readFile: (p, enc) => baseFs.readFile(p, enc),
      async open(p) {
        openedPaths.push(p);
        return baseFs.open(p);
      },
    };

    const res1 = await YumeEngine.extractEs3PasswordCandidates('/games/Sat1/Sat1.exe', spyFs, {
      maxCandidates: 2,
    });
    assert.deepEqual(res1.slice(0, 2), ['S1_A', 'S1_B']);
    assert.equal(openedPaths.some((p) => p.includes('global-metadata.dat')), false);

    openedPaths.length = 0;
    const res2 = await YumeEngine.extractEs3PasswordCandidates('/games/Sat2/Sat2.exe', spyFs, {
      maxCandidates: 2,
    });
    assert.deepEqual(res2.slice(0, 2), ['S2_A', 'S2_B']);
    assert.equal(openedPaths.some((p) => p.includes('global-metadata.dat')), false);
  });

  it('exports DEFAULT_MAX_METADATA_BYTES identically across ESM and CJS entrypoints', () => {
    const cjs = require('../dist/index.cjs');
    assert.equal(DEFAULT_MAX_METADATA_BYTES, 32 * 1024 * 1024);
    assert.equal(cjs.DEFAULT_MAX_METADATA_BYTES, DEFAULT_MAX_METADATA_BYTES);
    assert.equal('scoreIl2CppPasswordLiteral' in cjs, false);
  });
});
