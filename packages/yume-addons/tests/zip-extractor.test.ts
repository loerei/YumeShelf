import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import * as zlib from 'node:zlib';
import {
  DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_ENTRY_BUFFER_BYTES,
  InMemoryAddonFileSystem,
  InstalledAddonStore,
  LocalArchiveImporter,
  ZipExtractor,
  isAddonError,
  parseAddonManifest,
} from '../dist/index.js';

interface Zip64SpecEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  useZip64Extra?: boolean;
  declaredUncompressedSize?: bigint;
  declaredCompressedSize?: bigint;
  declaredLocalHeaderOffset?: bigint;
  externalAttrs?: number;
  omitLfhZip64Extra?: boolean;
}

interface BuildZip64Options {
  useZip64Eocd?: boolean;
  eocdComment?: Buffer;
  zip64EntryCountOverride?: bigint;
  zip64CdSizeOverride?: bigint;
  zip64CdOffsetOverride?: bigint;
  zip64LocatorOffsetOverride?: bigint;
  corruptLocatorSignature?: boolean;
}

function buildZip64Extra(fields: readonly bigint[]): Buffer {
  const buf = Buffer.alloc(4 + fields.length * 8);
  buf.writeUInt16LE(0x0001, 0);
  buf.writeUInt16LE(fields.length * 8, 2);
  let pos = 4;
  for (const val of fields) {
    buf.writeBigUInt64LE(val, pos);
    pos += 8;
  }
  return buf;
}

function buildZip64Buffer(
  entries: readonly Zip64SpecEntry[],
  options: BuildZip64Options = {}
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 0;
    const payload = method === 8 ? zlib.deflateRawSync(entry.data) : entry.data;
    const uncompressedBig = entry.declaredUncompressedSize ?? BigInt(entry.data.length);
    const compressedBig = entry.declaredCompressedSize ?? BigInt(payload.length);
    const localOffsetBig = entry.declaredLocalHeaderOffset ?? BigInt(offset);
    const useZip64 =
      entry.useZip64Extra === true ||
      uncompressedBig >= 0xffffffffn ||
      compressedBig >= 0xffffffffn ||
      localOffsetBig >= 0xffffffffn;

    const lfhExtra =
      useZip64 && !entry.omitLfhZip64Extra
        ? buildZip64Extra([uncompressedBig, compressedBig])
        : Buffer.alloc(0);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(useZip64 ? 45 : 20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(useZip64 ? 0xffffffff : Number(compressedBig), 18);
    lfh.writeUInt32LE(useZip64 ? 0xffffffff : Number(uncompressedBig), 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);

    localParts.push(lfh, nameBuf, lfhExtra, payload);

    const cdExtra = useZip64
      ? buildZip64Extra([uncompressedBig, compressedBig, localOffsetBig])
      : Buffer.alloc(0);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(useZip64 ? 0x032d : 0x031e, 4);
    cd.writeUInt16LE(useZip64 ? 45 : 20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(useZip64 ? 0xffffffff : Number(compressedBig), 20);
    cd.writeUInt32LE(useZip64 ? 0xffffffff : Number(uncompressedBig), 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(cdExtra.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(entry.externalAttrs ?? 0, 38);
    cd.writeUInt32LE(useZip64 ? 0xffffffff : Number(localOffsetBig), 42);

    cdParts.push(cd, nameBuf, cdExtra);
    offset += 30 + nameBuf.length + lfhExtra.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const cdOffset = offset;
  const cdSize = cdBuf.length;
  const useZip64Eocd = options.useZip64Eocd ?? true;
  const comment = options.eocdComment ?? Buffer.alloc(0);

  const tailParts: Buffer[] = [];
  if (useZip64Eocd) {
    const zip64EocdOffset = BigInt(cdOffset + cdSize);
    const zip64Eocd = Buffer.alloc(56);
    zip64Eocd.writeUInt32LE(0x06064b50, 0);
    zip64Eocd.writeBigUInt64LE(44n, 4);
    zip64Eocd.writeUInt16LE(45, 12);
    zip64Eocd.writeUInt16LE(45, 14);
    zip64Eocd.writeUInt32LE(0, 16);
    zip64Eocd.writeUInt32LE(0, 20);
    zip64Eocd.writeBigUInt64LE(options.zip64EntryCountOverride ?? BigInt(entries.length), 24);
    zip64Eocd.writeBigUInt64LE(options.zip64EntryCountOverride ?? BigInt(entries.length), 32);
    zip64Eocd.writeBigUInt64LE(options.zip64CdSizeOverride ?? BigInt(cdSize), 40);
    zip64Eocd.writeBigUInt64LE(options.zip64CdOffsetOverride ?? BigInt(cdOffset), 48);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(options.corruptLocatorSignature ? 0xdeadbeef : 0x07064b50, 0);
    locator.writeUInt32LE(0, 4);
    locator.writeBigUInt64LE(options.zip64LocatorOffsetOverride ?? zip64EocdOffset, 8);
    locator.writeUInt32LE(1, 16);

    tailParts.push(zip64Eocd, locator);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(useZip64Eocd ? 0xffff : entries.length, 8);
  eocd.writeUInt16LE(useZip64Eocd ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(useZip64Eocd ? 0xffffffff : cdSize, 12);
  eocd.writeUInt32LE(useZip64Eocd ? 0xffffffff : cdOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);

  tailParts.push(eocd, comment);
  return Buffer.concat([...localParts, cdBuf, ...tailParts]);
}

describe('ZipExtractor ZIP64, Disk-Space Guards, and readEntryBuffer', () => {
  it('extracts valid ZIP64 archives (ZIP64 EOCD Locator, ZIP64 EOCD, and 0x0001 extra fields) without full-file readFile', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/in', { recursive: true });
    const zip64Buf = buildZip64Buffer(
      [
        { name: 'dir/', data: Buffer.alloc(0), useZip64Extra: true },
        { name: 'dir/hello.txt', data: Buffer.from('hello-zip64-store'), method: 0, useZip64Extra: true },
        { name: 'dir/compressed.txt', data: Buffer.from('hello-zip64-deflate-'.repeat(20)), method: 8, useZip64Extra: true },
      ],
      { useZip64Eocd: true, eocdComment: Buffer.from('zip64-comment') }
    );
    await fs.writeFile('/in/archive.zip', zip64Buf);

    const origReadFile = fs.readFile.bind(fs);
    fs.readFile = async (p, enc) => {
      if (p.endsWith('.zip')) {
        throw new Error('ZipExtractor must not call fs.readFile on .zip');
      }
      return origReadFile(p, enc);
    };

    const extractor = new ZipExtractor(fs);
    const extracted = await extractor.extract('/in/archive.zip', '/out');
    assert.deepEqual(extracted, ['dir/hello.txt', 'dir/compressed.txt']);
    assert.equal(await origReadFile('/out/dir/hello.txt', 'utf8'), 'hello-zip64-store');
    assert.equal(
      await origReadFile('/out/dir/compressed.txt', 'utf8'),
      'hello-zip64-deflate-'.repeat(20)
    );
  });

  it('rejects BigInt > MAX_SAFE_INTEGER, malformed ZIP64 locator/offset, and truncated ZIP64 sentinels with ARCHIVE_SECURITY_VIOLATION', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/in', { recursive: true });
    const extractor = new ZipExtractor(fs);

    // 1. Truncated ZIP64 sentinel (archiveSize = 22 < 42, eocdPos = 0 < 20) -> must not throw RangeError
    const truncatedEocd = Buffer.alloc(22);
    truncatedEocd.writeUInt32LE(0x06054b50, 0);
    truncatedEocd.writeUInt16LE(0xffff, 10);
    truncatedEocd.writeUInt32LE(0xffffffff, 12);
    truncatedEocd.writeUInt32LE(0xffffffff, 16);
    await fs.writeFile('/in/truncated.zip', truncatedEocd);
    await assert.rejects(
      () => extractor.extract('/in/truncated.zip', '/out-truncated'),
      (err: unknown) =>
        isAddonError(err) &&
        err.code === 'ARCHIVE_SECURITY_VIOLATION' &&
        err.details?.operation === 'zip.readZip64Locator'
    );

    // 2. Corrupt ZIP64 EOCD Locator signature
    const badLocator = buildZip64Buffer(
      [{ name: 'a.txt', data: Buffer.from('a') }],
      { useZip64Eocd: true, corruptLocatorSignature: true }
    );
    await fs.writeFile('/in/bad-locator.zip', badLocator);
    await assert.rejects(
      () => extractor.extract('/in/bad-locator.zip', '/out-bad-locator'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_SECURITY_VIOLATION'
    );

    // 3. Out-of-bounds ZIP64 EOCD offset
    const badOffset = buildZip64Buffer(
      [{ name: 'a.txt', data: Buffer.from('a') }],
      { useZip64Eocd: true, zip64LocatorOffsetOverride: 999_999n }
    );
    await fs.writeFile('/in/bad-offset.zip', badOffset);
    await assert.rejects(
      () => extractor.extract('/in/bad-offset.zip', '/out-bad-offset'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_SECURITY_VIOLATION'
    );

    // 4. BigInt > Number.MAX_SAFE_INTEGER in ZIP64 EOCD
    const overflowEocd = buildZip64Buffer(
      [{ name: 'a.txt', data: Buffer.from('a') }],
      { useZip64Eocd: true, zip64EntryCountOverride: BigInt(Number.MAX_SAFE_INTEGER) + 1n }
    );
    await fs.writeFile('/in/overflow-eocd.zip', overflowEocd);
    await assert.rejects(
      () => extractor.extract('/in/overflow-eocd.zip', '/out-overflow-eocd'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_SECURITY_VIOLATION'
    );

    // 5. BigInt > Number.MAX_SAFE_INTEGER in 0x0001 extra field
    const overflowExtra = buildZip64Buffer([
      {
        name: 'huge.bin',
        data: Buffer.from('x'),
        useZip64Extra: true,
        declaredUncompressedSize: BigInt(Number.MAX_SAFE_INTEGER) + 42n,
      },
    ]);
    await fs.writeFile('/in/overflow-extra.zip', overflowExtra);
    await assert.rejects(
      () => extractor.extract('/in/overflow-extra.zip', '/out-overflow-extra'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_SECURITY_VIOLATION'
    );
  });

  it('fails fast with ARCHIVE_LIMIT_EXCEEDED when ZIP64 declared uncompressed size exceeds maxUncompressedBytes', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/in', { recursive: true });
    const fiveGiB = 5n * 1024n * 1024n * 1024n;
    const hugeDeclaredZip = buildZip64Buffer([
      {
        name: 'model.bin',
        data: Buffer.from('tiny-payload'),
        useZip64Extra: true,
        declaredUncompressedSize: fiveGiB,
      },
    ]);
    await fs.writeFile('/in/huge.zip', hugeDeclaredZip);

    // Default 2 GiB cap rejects 5 GiB declared size fail-fast without creating destDir
    const defaultExtractor = new ZipExtractor(fs);
    await assert.rejects(
      () => defaultExtractor.extract('/in/huge.zip', '/out-huge'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    assert.equal(await fs.exists('/out-huge'), false);
  });

  it('aborts upfront with DISK_SPACE_INSUFFICIENT when availableBytes < declared + headroom, and maps mid-extraction ENOSPC to DISK_SPACE_INSUFFICIENT', async () => {
    assert.throws(
      () => new ZipExtractor(new InMemoryAddonFileSystem(), { diskSpaceHeadroomBytes: -1 }),
      RangeError
    );
    assert.doesNotThrow(
      () => new ZipExtractor(new InMemoryAddonFileSystem(), { diskSpaceHeadroomBytes: 0 })
    );

    const fs = new InMemoryAddonFileSystem({ availableBytes: 500 });
    await fs.mkdir('/in', { recursive: true });
    const zipBuf = buildZip64Buffer([{ name: 'data.bin', data: Buffer.alloc(400, 0x42) }]);
    await fs.writeFile('/in/space.zip', zipBuf);

    // 400 + 200 headroom = 600 > 500 available
    const extractor = new ZipExtractor(fs, { diskSpaceHeadroomBytes: 200 });
    await assert.rejects(
      () => extractor.extract('/in/space.zip', '/out-space'),
      (err: unknown) =>
        isAddonError(err) &&
        err.code === 'DISK_SPACE_INSUFFICIENT' &&
        err.details?.operation === 'zip.extract' &&
        err.details?.requiredBytes === 600 &&
        err.details?.availableBytes === 500
    );
    assert.equal(await fs.exists('/out-space'), false);

    // Exact fit with headroom 0 succeeds
    const zeroHeadroomExtractor = new ZipExtractor(fs, { diskSpaceHeadroomBytes: 0 });
    const extracted = await zeroHeadroomExtractor.extract('/in/space.zip', '/out-ok');
    assert.deepEqual(extracted, ['data.bin']);

    // Mid-extraction ENOSPC emitted by destStream maps to DISK_SPACE_INSUFFICIENT with cause
    const enospcFs = new InMemoryAddonFileSystem({ availableBytes: null });
    await enospcFs.mkdir('/in', { recursive: true });
    await enospcFs.writeFile('/in/enospc.zip', zipBuf);
    const enospcErr = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    enospcFs.createWriteStream = () =>
      new Writable({
        write(_chunk, _enc, cb) {
          cb(enospcErr);
        },
      });

    const enospcExtractor = new ZipExtractor(enospcFs);
    await assert.rejects(
      () => enospcExtractor.extract('/in/enospc.zip', '/out-enospc'),
      (err: unknown) =>
        isAddonError(err) &&
        err.code === 'DISK_SPACE_INSUFFICIENT' &&
        err.details?.operation === 'zip.extractEntry' &&
        err.cause === enospcErr
    );
  });

  it('readEntryBuffer reads a single entry with zero disk writes and enforces bounds, directory, and duplicate guards', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/in', { recursive: true });

    let writeStreamCalls = 0;
    let mkdirCalls = 0;
    const origCreateWriteStream = fs.createWriteStream.bind(fs);
    const origMkdir = fs.mkdir.bind(fs);
    fs.createWriteStream = (p) => {
      writeStreamCalls++;
      return origCreateWriteStream(p);
    };
    fs.mkdir = async (p, opts) => {
      mkdirCalls++;
      return origMkdir(p, opts);
    };

    const manifestPayload = Buffer.from(JSON.stringify({ id: 'sample', version: '1.0.0' }), 'utf8');
    const zipBuf = buildZip64Buffer(
      [
        { name: 'manifest.json', data: manifestPayload, method: 8, useZip64Extra: true },
        { name: 'other.bin', data: Buffer.alloc(1024, 0x55), method: 0 },
      ],
      { useZip64Eocd: true }
    );
    await fs.writeFile('/in/valid.zip', zipBuf);

    const extractor = new ZipExtractor(fs, { maxUncompressedBytes: DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES });
    const buf = await extractor.readEntryBuffer('/in/valid.zip', 'manifest.json');
    assert.ok(buf !== null);
    assert.equal(buf.toString('utf8'), manifestPayload.toString('utf8'));
    assert.equal(writeStreamCalls, 0);
    assert.equal(mkdirCalls, 0);

    // Missing entry returns null
    const missing = await extractor.readEntryBuffer('/in/valid.zip', 'does-not-exist.json');
    assert.equal(missing, null);

    // maxBytes violation
    await assert.rejects(
      () => extractor.readEntryBuffer('/in/valid.zip', 'manifest.json', { maxBytes: 8 }),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    // maxUncompressedBytes violation
    const smallCapExtractor = new ZipExtractor(fs, { maxUncompressedBytes: 100 });
    await assert.rejects(
      () => smallCapExtractor.readEntryBuffer('/in/valid.zip', 'manifest.json'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    // maxCompressionRatio violation
    const bombBuf = buildZip64Buffer([
      { name: 'manifest.json', data: Buffer.alloc(4096, 0x41), method: 8 },
    ]);
    await fs.writeFile('/in/bomb.zip', bombBuf);
    const ratioExtractor = new ZipExtractor(fs, { maxCompressionRatio: 10 });
    await assert.rejects(
      () => ratioExtractor.readEntryBuffer('/in/bomb.zip', 'manifest.json', { maxBytes: 10_000 }),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    // Directory entry violation (manifest.json/)
    const dirZip = buildZip64Buffer([
      { name: 'manifest.json/', data: Buffer.alloc(0) },
      { name: 'manifest.json/nested.txt', data: Buffer.from('hi') },
    ]);
    await fs.writeFile('/in/dir-manifest.zip', dirZip);
    await assert.rejects(
      () => extractor.readEntryBuffer('/in/dir-manifest.zip', 'manifest.json'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    // Duplicate Central Directory entries sharing entryName -> ARCHIVE_SECURITY_VIOLATION
    const dupZip = buildZip64Buffer([
      { name: 'manifest.json', data: Buffer.from('{"a":1}') },
      { name: 'manifest.json', data: Buffer.from('{"a":2}') },
    ]);
    await fs.writeFile('/in/dup-manifest.zip', dupZip);
    await assert.rejects(
      () => extractor.readEntryBuffer('/in/dup-manifest.zip', 'manifest.json'),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_SECURITY_VIOLATION'
    );

    assert.equal(DEFAULT_MAX_ENTRY_BUFFER_BYTES, 16 * 1024 * 1024);
  });

  it('LocalArchiveImporter accepts ZIP64 archives with DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES and cleans up staging on failure', async () => {
    const fs = new InMemoryAddonFileSystem({ availableBytes: null });
    await fs.mkdir('/in', { recursive: true });
    const store = new InstalledAddonStore('/addons/installed.json', fs);

    const manifest = parseAddonManifest(
      {
        manifestVersion: 1,
        id: 'heavy-tool',
        name: 'Heavy Tool',
        version: '1.0.0',
        author: 'YumeShelf',
        description: 'ZIP64 heavy tool',
        category: 'translation',
        engineCompatibility: '*',
        strategy: 'launch-args',
        launchArgs: ['--test'],
      },
      { source: 'local' }
    );

    // Declared size of 3 GiB exceeds default 2 GiB cap, accepted with DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES (16 GiB)
    const threeGiB = 3n * 1024n * 1024n * 1024n;
    const zip64Archive = buildZip64Buffer(
      [
        {
          name: 'manifest.json',
          data: Buffer.from(JSON.stringify(manifest)),
          method: 8,
          useZip64Extra: true,
        },
        {
          name: 'payload.bin',
          data: Buffer.from('sparse-zip64-payload'),
          method: 0,
          useZip64Extra: true,
          declaredUncompressedSize: threeGiB,
        },
      ],
      { useZip64Eocd: true }
    );
    await fs.writeFile('/in/heavy.zip', zip64Archive);

    // Default 2 GiB extractor rejects 3 GiB archive fail-fast
    const defaultImporter = new LocalArchiveImporter('/addons', fs, new ZipExtractor(fs), store, {
      nowFn: () => 4000,
    });
    await assert.rejects(
      () => defaultImporter.importArchive('/in/heavy.zip', manifest),
      (err: unknown) => isAddonError(err) && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );

    const localExtractor = new ZipExtractor(fs, {
      maxUncompressedBytes: DEFAULT_LOCAL_MAX_UNCOMPRESSED_BYTES,
    });
    const importer = new LocalArchiveImporter('/addons', fs, localExtractor, store, {
      nowFn: () => 5000,
    });

    const record = await importer.importArchive('/in/heavy.zip', manifest);
    assert.equal(record.id, 'heavy-tool');
    assert.equal(await fs.exists('/addons/heavy-tool/manifest.json'), true);

    // Failure due to DISK_SPACE_INSUFFICIENT leaves zero .staging_* directories
    fs.availableBytes = 10;
    await assert.rejects(
      () => importer.importArchive('/in/heavy.zip', manifest),
      (err: unknown) => isAddonError(err) && err.code === 'DISK_SPACE_INSUFFICIENT'
    );
    const addonsEntries = await fs.readdir('/addons');
    assert.equal(
      addonsEntries.some((name) => name.startsWith('.staging_') || name.startsWith('.backup_')),
      false
    );
  });
});
