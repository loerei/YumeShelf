import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import {
  YumeEngine,
  UnityEs3SaveCodec,
  extractUnityEs3PasswordCandidates,
  MAX_ES3_CANDIDATES,
  MAX_ES3_CANDIDATE_BYTES,
  type EngineLogger,
  type IFileHandle,
  type IFileSystem,
} from '../dist/index.js';
import { MockFileSystemProvider } from './fixtures/mock-fs-provider.ts';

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
