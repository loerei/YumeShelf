import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  RgssArchiveReader,
  RubyFloat,
  RubyHash,
  RubyInteger,
  RubyObject,
  SaveCodecError,
  YumeEngine,
  dumpAllRubyMarshal,
  dumpRubyMarshal,
  loadRpgMakerRgssMetadata,
  loadRpgMakerRgssMetadataWithSource,
  readArchiveEntry,
  readArchiveEntries,
} from '../dist/index.js';
import type { IFileHandle, IFileSystem } from '../dist/index.js';
import { MockFileSystemProvider } from './fixtures/mock-fs-provider.ts';

function advanceKey(key: number): number {
  return (Math.imul(key, 7) + 3) >>> 0;
}

interface SyntheticArchiveEntry {
  name: string | Uint8Array;
  data: Buffer;
}

function buildRgssV1Archive(entries: SyntheticArchiveEntry[]): Buffer {
  const chunks: Buffer[] = [Buffer.from([0x52, 0x47, 0x53, 0x53, 0x41, 0x44, 0x00, 0x01])];
  let key = 0xdeadcafe >>> 0;

  for (const entry of entries) {
    const nameBytes =
      typeof entry.name === 'string' ? Buffer.from(entry.name, 'utf8') : Buffer.from(entry.name);

    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE((nameBytes.length ^ key) >>> 0, 0);
    key = advanceKey(key);
    chunks.push(lenBuf);

    const encName = Buffer.alloc(nameBytes.length);
    for (let i = 0; i < nameBytes.length; i += 1) {
      encName[i] = nameBytes[i]! ^ (key & 0xff);
      key = advanceKey(key);
    }
    chunks.push(encName);

    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32LE((entry.data.length ^ key) >>> 0, 0);
    key = advanceKey(key);
    chunks.push(sizeBuf);

    const encData = Buffer.alloc(entry.data.length);
    let dataKey = key >>> 0;
    for (let i = 0; i < entry.data.length; i += 1) {
      const shift = (i & 3) * 8;
      encData[i] = entry.data[i]! ^ ((dataKey >>> shift) & 0xff);
      if ((i & 3) === 3) {
        dataKey = advanceKey(dataKey);
      }
    }
    chunks.push(encData);
  }

  return Buffer.concat(chunks);
}

function buildRgssV3Archive(
  entries: SyntheticArchiveEntry[],
  options?: { seed?: number; omitTerminator?: boolean; forceOffsetAt?: Record<number, number> }
): Buffer {
  const seed = (options?.seed ?? 0x12345678) >>> 0;
  const tableKey = (Math.imul(seed, 9) + 3) >>> 0;

  const header = Buffer.alloc(12);
  Buffer.from([0x52, 0x47, 0x53, 0x53, 0x41, 0x44, 0x00, 0x03]).copy(header, 0);
  header.writeUInt32LE(seed, 8);

  const encodedNames = entries.map((e) =>
    typeof e.name === 'string' ? Buffer.from(e.name, 'utf8') : Buffer.from(e.name)
  );

  let tableSize = 12;
  for (const nameBuf of encodedNames) {
    tableSize += 16 + nameBuf.length;
  }
  if (!options?.omitTerminator) {
    tableSize += 4;
  }

  let currentDataOffset = tableSize;
  const tableChunks: Buffer[] = [header];
  const dataChunks: Buffer[] = [];

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;
    const nameBuf = encodedNames[idx]!;
    const startKey = ((0x01020304 + idx * 0x1111) >>> 0);
    const offset = options?.forceOffsetAt?.[idx] ?? currentDataOffset;

    const meta = Buffer.alloc(16);
    meta.writeUInt32LE((offset ^ tableKey) >>> 0, 0);
    meta.writeUInt32LE((entry.data.length ^ tableKey) >>> 0, 4);
    meta.writeUInt32LE((startKey ^ tableKey) >>> 0, 8);
    meta.writeUInt32LE((nameBuf.length ^ tableKey) >>> 0, 12);
    tableChunks.push(meta);

    const encName = Buffer.alloc(nameBuf.length);
    for (let i = 0; i < nameBuf.length; i += 1) {
      encName[i] = nameBuf[i]! ^ ((tableKey >>> ((i % 4) * 8)) & 0xff);
    }
    tableChunks.push(encName);

    const encData = Buffer.alloc(entry.data.length);
    let dataKey = startKey >>> 0;
    for (let i = 0; i < entry.data.length; i += 1) {
      const shift = (i & 3) * 8;
      encData[i] = entry.data[i]! ^ ((dataKey >>> shift) & 0xff);
      if ((i & 3) === 3) {
        dataKey = advanceKey(dataKey);
      }
    }
    dataChunks.push(encData);
    currentDataOffset += entry.data.length;
  }

  if (!options?.omitTerminator) {
    const term = Buffer.alloc(4);
    term.writeUInt32LE((0 ^ tableKey) >>> 0, 0);
    tableChunks.push(term);
  }

  return Buffer.concat([...tableChunks, ...dataChunks]);
}

function createSpyFs(
  baseFs: MockFileSystemProvider,
  options?: { truncateReadsTo?: number }
): {
  fs: IFileSystem;
  openCount: () => number;
  closeCount: () => number;
  readFileCount: () => number;
  readCalls: Array<{ offset: number; length: number }>;
} {
  let opens = 0;
  let closes = 0;
  let readFiles = 0;
  const readCalls: Array<{ offset: number; length: number }> = [];

  const fs: IFileSystem = {
    async open(p: string): Promise<IFileHandle> {
      opens += 1;
      const inner = await baseFs.open(p);
      return {
        async read(offset: number, length: number): Promise<Buffer> {
          readCalls.push({ offset, length });
          const actualLen =
            options?.truncateReadsTo !== undefined ? Math.min(length, options.truncateReadsTo) : length;
          return inner.read(offset, actualLen);
        },
        async close(): Promise<void> {
          closes += 1;
          return inner.close();
        },
      };
    },
    async readFile(p: string, encoding?: BufferEncoding): Promise<string | Buffer> {
      readFiles += 1;
      return baseFs.readFile(p, encoding);
    },
    stat: (p: string) => baseFs.stat(p),
    readdir: (p: string) => baseFs.readdir(p),
    exists: (p: string) => baseFs.exists(p),
  };

  return {
    fs,
    openCount: () => opens,
    closeCount: () => closes,
    readFileCount: () => readFiles,
    readCalls,
  };
}

describe('RgssArchiveReader & RGSS Metadata Extractor (@yumeshelf/engine)', () => {
  describe('RgssArchiveReader (v1 RGSSAD/RGSS2A and v3 RGSS3A)', () => {
    it('reads v1 archive entries case-insensitively, tolerates Shift_JIS asset names, and handles 0-byte entries', async () => {
      const shiftJisName = Buffer.concat([
        Buffer.from('Graphics/Pictures/', 'ascii'),
        Buffer.from([0x82, 0xa0, 0x82, 0xa2]), // Shift_JIS あい
        Buffer.from('.png', 'ascii'),
      ]);
      const payload = Buffer.from('hello-rgssad-v1', 'utf8');
      const archiveBuf = buildRgssV1Archive([
        { name: shiftJisName, data: Buffer.from('img-bytes') },
        { name: 'Data\\Empty.rxdata', data: Buffer.alloc(0) },
        { name: './Data\\System.rxdata', data: payload },
      ]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/Game.rgssad', archiveBuf);
      const spy = createSpyFs(mockFs);
      const warnings: string[] = [];

      const res = await readArchiveEntries(
        '/game/Game.rgssad',
        [['data/system.rxdata'], ['Data/Empty.rxdata'], ['Data/Missing.rxdata']],
        spy.fs,
        {
          logger: {
            warn: (msg) => warnings.push(msg),
          },
        }
      );

      assert.equal(spy.readFileCount(), 0);
      assert.equal(spy.openCount(), 1);
      assert.equal(spy.closeCount(), 1);
      assert.equal(warnings.length, 1);
      assert.ok(res[0] && 'data' in res[0]);
      assert.deepEqual(res[0].data, payload);
      assert.ok(res[1] && 'data' in res[1]);
      assert.equal(res[1].data.length, 0);
      assert.equal(res[2], null);
      // Verify 0-byte entry did not call handle.read(offset, 0)
      assert.equal(
        spy.readCalls.some((c) => c.length === 0),
        false
      );
    });

    it('supports valid 4-byte-terminated empty 16-byte Game.rgss3a and small-payload v3 archives', async () => {
      const emptyV3 = buildRgssV3Archive([]);
      assert.equal(emptyV3.length, 16);

      const smallPayload = Buffer.from('tiny', 'utf8'); // 4 bytes < 12 bytes
      const smallV3 = buildRgssV3Archive([{ name: 'Data/System.rvdata2', data: smallPayload }]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/empty.rgss3a', emptyV3);
      mockFs.writeFile('/game/small.rgss3a', smallV3);

      const emptyRes = await readArchiveEntry('/game/empty.rgss3a', ['Data/System.rvdata2'], mockFs);
      assert.equal(emptyRes, null);

      const smallRes = await readArchiveEntry('/game/small.rgss3a', ['Data/System.rvdata2'], mockFs);
      assert.ok(smallRes);
      assert.deepEqual(smallRes.data, smallPayload);
    });

    it('scans 200+ entry v3 archive within <= ceil(tableBytes / 65536) + 2 reads and handles >64KiB table boundary straddling', async () => {
      const entries: SyntheticArchiveEntry[] = [];
      // Each entry has ~300-byte name + 16-byte header => 220 entries > 65_536 bytes
      for (let i = 0; i < 220; i += 1) {
        const pad = 'x'.repeat(280);
        entries.push({
          name: `Graphics/Char/${pad}_${String(i).padStart(4, '0')}.png`,
          data: Buffer.from(`asset-${i}`),
        });
      }
      const targetPayload = Buffer.from('post-boundary-system-payload', 'utf8');
      entries.push({ name: 'Data/System.rvdata2', data: targetPayload });

      const archiveBuf = buildRgssV3Archive(entries);
      // Compute approximate tableBytes (header 12 + entries*(16 + ~307) + 4)
      const tableBytes = entries.reduce((acc, e) => acc + 16 + String(e.name).length, 16);
      assert.ok(tableBytes > 65_536);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/Game.rgss3a', archiveBuf);
      const spy = createSpyFs(mockFs);

      const res = await readArchiveEntry('/game/Game.rgss3a', ['Data/System.rvdata2'], spy.fs);
      assert.ok(res);
      assert.deepEqual(res.data, targetPayload);
      assert.equal(spy.readFileCount(), 0);
      assert.equal(spy.openCount(), 1);
      assert.equal(spy.closeCount(), 1);
      assert.ok(
        spy.readCalls.length <= Math.ceil(tableBytes / 65_536) + 2,
        `Expected <= ${Math.ceil(tableBytes / 65_536) + 2} reads, got ${spy.readCalls.length}`
      );
    });

    it('handles v1 archive entries with nameLen > 504 followed by Data/System.rxdata', async () => {
      const longName = `Graphics/Battlers/${'a'.repeat(580)}.png`;
      assert.ok(longName.length > 504);
      const targetPayload = Buffer.from('after-long-name-v1', 'utf8');
      const archiveBuf = buildRgssV1Archive([
        { name: longName, data: Buffer.from('long-asset') },
        { name: 'Data/System.rxdata', data: targetPayload },
      ]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/Game.rgssad', archiveBuf);
      const res = await readArchiveEntry('/game/Game.rgssad', ['Data/System.rxdata'], mockFs);
      assert.ok(res);
      assert.deepEqual(res.data, targetPayload);
    });

    it('rejects v3 backward offset, missing zero terminator, traversal, bit-31 lengths, and short reads while closing handle', async () => {
      const mockFs = new MockFileSystemProvider();

      // 1. v3 offset < tableEndPos
      const badOffsetBuf = buildRgssV3Archive([{ name: 'Data/System.rvdata2', data: Buffer.from('abc') }], {
        forceOffsetAt: { 0: 12 },
      });
      mockFs.writeFile('/game/bad-offset.rgss3a', badOffsetBuf);
      const spy1 = createSpyFs(mockFs);
      await assert.rejects(
        () => readArchiveEntry('/game/bad-offset.rgss3a', ['Data/System.rvdata2'], spy1.fs),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      assert.equal(spy1.closeCount(), 1);

      // 2. v3 missing zero terminator at EOF
      const noTermBuf = buildRgssV3Archive([{ name: 'Data/System.rvdata2', data: Buffer.from('abc') }], {
        omitTerminator: true,
      });
      // Strip payload so EOF hits right on entry boundary
      const tableOnlyLen = 12 + 16 + 'Data/System.rvdata2'.length;
      mockFs.writeFile('/game/no-term.rgss3a', noTermBuf.subarray(0, tableOnlyLen));
      await assert.rejects(
        () => readArchiveEntry('/game/no-term.rgss3a', ['Data/System.rvdata2'], mockFs),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // 3. '..' traversal
      const traversalBuf = buildRgssV1Archive([{ name: '../evil.rxdata', data: Buffer.from('x') }]);
      mockFs.writeFile('/game/traversal.rgssad', traversalBuf);
      await assert.rejects(
        () => readArchiveEntry('/game/traversal.rgssad', ['../evil.rxdata'], mockFs),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // 4. Bit-31 set on v1 nameLen
      const bit31V1 = Buffer.alloc(16);
      Buffer.from([0x52, 0x47, 0x53, 0x53, 0x41, 0x44, 0x00, 0x01]).copy(bit31V1, 0);
      bit31V1.writeUInt32LE((0x80000010 ^ 0xdeadcafe) >>> 0, 8);
      mockFs.writeFile('/game/bit31-v1.rgssad', bit31V1);
      await assert.rejects(
        () => readArchiveEntry('/game/bit31-v1.rgssad', ['Data/System.rxdata'], mockFs),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // 5. Bit-31 set on v3 size
      const bit31V3 = Buffer.alloc(32);
      Buffer.from([0x52, 0x47, 0x53, 0x53, 0x41, 0x44, 0x00, 0x03]).copy(bit31V3, 0);
      const seed = 1;
      const tKey = (Math.imul(seed, 9) + 3) >>> 0;
      bit31V3.writeUInt32LE(seed, 8);
      bit31V3.writeUInt32LE((32 ^ tKey) >>> 0, 12); // offset
      bit31V3.writeUInt32LE((0x80000005 ^ tKey) >>> 0, 16); // size with bit 31
      bit31V3.writeUInt32LE((1 ^ tKey) >>> 0, 20); // startKey
      bit31V3.writeUInt32LE((4 ^ tKey) >>> 0, 24); // nameLen
      bit31V3.writeUInt32LE((0 ^ tKey) >>> 0, 28); // terminator
      mockFs.writeFile('/game/bit31-v3.rgss3a', bit31V3);
      await assert.rejects(
        () => readArchiveEntry('/game/bit31-v3.rgss3a', ['Data/System.rvdata2'], mockFs),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );

      // 6. Short read on payload
      const validV1 = buildRgssV1Archive([{ name: 'Data/System.rxdata', data: Buffer.from('0123456789abcdef') }]);
      mockFs.writeFile('/game/short.rgssad', validV1);
      const shortSpy = createSpyFs(mockFs, { truncateReadsTo: 5 });
      await assert.rejects(
        () => readArchiveEntry('/game/short.rgssad', ['Data/System.rxdata'], shortSpy.fs),
        (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
      );
      assert.equal(shortSpy.closeCount(), 1);
    });

    it('resolves candidate archives deterministically', async () => {
      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/zeta.rgssad', Buffer.alloc(0));
      mockFs.writeFile('/game/MyGame.rgss3a', Buffer.alloc(0));
      mockFs.writeFile('/game/Game.rgss2a', Buffer.alloc(0));
      mockFs.writeFile('/game/alpha.rgss3a', Buffer.alloc(0));
      mockFs.writeFile('/game/Game.rgss3a', Buffer.alloc(0));

      const ordered = await RgssArchiveReader.resolveCandidateArchives(
        '/game',
        mockFs,
        '/game/MyGame.exe'
      );
      assert.deepEqual(ordered, [
        '/game/Game.rgss3a',
        '/game/Game.rgss2a',
        '/game/MyGame.rgss3a',
        '/game/alpha.rgss3a',
        '/game/zeta.rgssad',
      ]);
    });
  });

  describe('loadRpgMakerRgssMetadata & loadRpgMakerRgssMetadataWithSource', () => {
    function makeRubySystem(
      variables: Array<string | Uint8Array | null>,
      switches: Array<string | Uint8Array | null>,
      gameTitle: string | Uint8Array
    ): Buffer {
      const sys = new RubyObject(Symbol.for('RPG::System'));
      sys['@variables'] = variables;
      sys['@switches'] = switches;
      sys['@game_title'] = gameTitle;
      return Buffer.from(dumpRubyMarshal(sys));
    }

    function makeRubyBaseItems(
      className: string,
      entries: Array<{ id: unknown; name: string | Uint8Array; description?: string | Uint8Array; iconIndex?: number }>
    ): Buffer {
      const arr: Array<RubyObject | null> = [null];
      for (const e of entries) {
        const obj = new RubyObject(Symbol.for(className));
        obj['@id'] = typeof e.id === 'number' ? new RubyInteger(e.id) : e.id;
        obj['@name'] = e.name;
        if (e.description !== undefined) {
          obj['@description'] = e.description;
        }
        if (e.iconIndex !== undefined) {
          obj['@icon_index'] = new RubyInteger(e.iconIndex);
        }
        arr.push(obj);
      }
      return Buffer.from(dumpRubyMarshal(arr));
    }

    it('loads System, Items, Weapons, Armors from Game.rgss3a in a single fs.open pass and plugs into extractSaveSchema', async () => {
      const systemBuf = makeRubySystem([null, 'Gold Earned', 'Boss Flag'], [null, 'Quest Started'], 'RGSS3 Test');
      const itemsBuf = makeRubyBaseItems('RPG::Item', [
        { id: 1, name: 'Elixir', description: 'Restores all HP', iconIndex: 64 },
      ]);
      const weaponsBuf = makeRubyBaseItems('RPG::Weapon', [
        { id: 2, name: 'Iron Sword', description: 'Basic blade', iconIndex: 112 },
      ]);
      const armorsBuf = makeRubyBaseItems('RPG::Armor', [
        { id: 3, name: 'Leather Shield', description: 'Light shield', iconIndex: 128 },
      ]);

      const archiveBuf = buildRgssV3Archive([
        { name: Buffer.concat([Buffer.from('Graphics/', 'ascii'), Buffer.from([0x82, 0xa0]), Buffer.from('.png', 'ascii')]), data: Buffer.from('img') },
        { name: 'Data/System.rvdata2', data: systemBuf },
        { name: 'Data/Items.rvdata2', data: itemsBuf },
        { name: 'Data/Weapons.rvdata2', data: weaponsBuf },
        { name: 'Data/Armors.rvdata2', data: armorsBuf },
        { name: 'Audio/BGM/Theme.ogg', data: Buffer.alloc(1024, 0xaa) },
      ]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/Game.rgss3a', archiveBuf);
      const spy = createSpyFs(mockFs);

      const withSource = await YumeEngine.loadRpgMakerRgssMetadataWithSource(
        { exeDir: '/game', saveFileName: 'Save01.rvdata2' },
        spy.fs
      );

      assert.equal(spy.openCount(), 1);
      assert.equal(spy.closeCount(), 1);
      assert.equal(withSource.sourcePath, '/game/Game.rgss3a');
      assert.equal(typeof withSource.mtimeMs, 'number');
      assert.equal(withSource.metadata.gameTitle, 'RGSS3 Test');
      assert.deepEqual(withSource.metadata.variables, ['', 'Gold Earned', 'Boss Flag']);
      assert.deepEqual(withSource.metadata.switches, ['', 'Quest Started']);
      assert.deepEqual(withSource.metadata.items?.[1], {
        name: 'Elixir',
        description: 'Restores all HP',
        iconIndex: 64,
      });
      assert.deepEqual(withSource.metadata.weapons?.[2], {
        name: 'Iron Sword',
        description: 'Basic blade',
        iconIndex: 112,
      });
      assert.deepEqual(withSource.metadata.armors?.[3], {
        name: 'Leather Shield',
        description: 'Light shield',
        iconIndex: 128,
      });

      // Plug into extractSaveSchema('rpg-maker-rgss', ...)
      const sysObj = new RubyObject(Symbol.for('Game_System'));
      const swObj = new RubyObject(Symbol.for('Game_Switches'));
      swObj['@data'] = [null, true];
      const varObj = new RubyObject(Symbol.for('Game_Variables'));
      varObj['@data'] = [null, new RubyInteger(42), new RubyInteger(1)];
      const partyObj = new RubyObject(Symbol.for('Game_Party'));
      const itemsHash = new RubyHash();
      itemsHash.set(new RubyInteger(1), new RubyInteger(5));
      const weaponsHash = new RubyHash();
      weaponsHash.set(new RubyInteger(2), new RubyInteger(1));
      const armorsHash = new RubyHash();
      armorsHash.set(new RubyInteger(3), new RubyInteger(2));
      partyObj['@items'] = itemsHash;
      partyObj['@weapons'] = weaponsHash;
      partyObj['@armors'] = armorsHash;

      const rawSave = Buffer.from(dumpAllRubyMarshal([{}, sysObj, swObj, varObj, partyObj]));
      const decoded = await YumeEngine.decodeSaveFile('rpg-maker-rgss', rawSave, { fileName: 'Save01.rvdata2' });
      const schema = YumeEngine.extractSaveSchema('rpg-maker-rgss', decoded, {
        metadata: withSource.metadata,
      });

      const fieldLabel = (id: string) => schema.fields.find((f) => f.id === id)?.label;
      assert.equal(fieldLabel('variables:1'), 'Gold Earned');
      assert.equal(fieldLabel('switches:1'), 'Quest Started');
      assert.equal(fieldLabel('items:1'), 'Elixir');
      assert.equal(fieldLabel('weapons:2'), 'Iron Sword');
      assert.equal(fieldLabel('armors:3'), 'Leather Shield');
    });

    it('decodes Ruby 1.8 raw Uint8Array Shift_JIS and UTF-8 strings from .rxdata/.rvdata fixtures', async () => {
      const sjisPotion = new Uint8Array([0x83, 0x7c, 0x81, 0x5b, 0x83, 0x56, 0x83, 0x87, 0x83, 0x93]); // ポーション
      const sjisA = new Uint8Array([0x82, 0xa0]); // あ
      const utf8Title = new TextEncoder().encode('夢の棚');

      const systemBuf = makeRubySystem([null, sjisA], [null, 'Switch1'], utf8Title);
      const itemsBuf = makeRubyBaseItems('RPG::Item', [{ id: 1, name: sjisPotion, iconIndex: 1 }]);
      const archiveBuf = buildRgssV1Archive([
        { name: 'Data/System.rxdata', data: systemBuf },
        { name: 'Data/Items.rxdata', data: itemsBuf },
      ]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/xp/Game.rgssad', archiveBuf);

      const meta = await loadRpgMakerRgssMetadata(
        { exeDir: '/xp', saveFileName: 'Save1.rxdata' },
        mockFs
      );

      assert.equal(meta.gameTitle, '夢の棚');
      assert.deepEqual(meta.variables, ['', 'あ']);
      assert.deepEqual(meta.switches, ['', 'Switch1']);
      assert.deepEqual(meta.items?.[1], { name: 'ポーション', iconIndex: 1 });
    });

    it('prioritizes loose Data/ and data/ directories over archive fallback on case-sensitive FS', async () => {
      const archiveSystem = makeRubySystem([null, 'FromArchive'], [], 'ArchiveTitle');
      const archiveBuf = buildRgssV3Archive([{ name: 'Data/System.rvdata2', data: archiveSystem }]);

      // (a) /game/Data/System.rvdata2 (no /game/data)
      const fsCapital = new MockFileSystemProvider({ caseSensitive: true });
      fsCapital.writeFile('/game/Game.rgss3a', archiveBuf);
      fsCapital.writeFile(
        '/game/Data/System.rvdata2',
        makeRubySystem([null, 'FromCapitalData'], [], 'CapitalTitle')
      );
      const resA = await loadRpgMakerRgssMetadataWithSource({ exeDir: '/game' }, fsCapital);
      assert.equal(resA.sourcePath, '/game/Data/System.rvdata2');
      assert.equal(resA.metadata.gameTitle, 'CapitalTitle');
      assert.deepEqual(resA.metadata.variables, ['', 'FromCapitalData']);

      // (b) /game/data/System.rvdata2 (no /game/Data)
      const fsLower = new MockFileSystemProvider({ caseSensitive: true });
      fsLower.writeFile('/game/Game.rgss3a', archiveBuf);
      fsLower.writeFile(
        '/game/data/System.rvdata2',
        makeRubySystem([null, 'FromLowerData'], [], 'LowerTitle')
      );
      const resB = await loadRpgMakerRgssMetadataWithSource({ exeDir: '/game' }, fsLower);
      assert.equal(resB.sourcePath, '/game/data/System.rvdata2');
      assert.equal(resB.metadata.gameTitle, 'LowerTitle');
      assert.deepEqual(resB.metadata.variables, ['', 'FromLowerData']);
    });

    it('skips adversarial __proto__ and constructor @id entries without polluting Object.prototype', async () => {
      const itemsBuf = makeRubyBaseItems('RPG::Item', [
        { id: '__proto__', name: 'PollutedProto' },
        { id: 'constructor', name: 'PollutedCtor' },
        { id: -5, name: 'NegativeId' },
        { id: new RubyFloat(1.5), name: 'FloatId' },
        { id: 1, name: 'Valid Herb', iconIndex: 32 },
      ]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/Data/Items.rvdata2', itemsBuf);

      const meta = await loadRpgMakerRgssMetadata({ exeDir: '/game' }, mockFs);
      assert.equal(({} as Record<string, unknown>).name, undefined);
      assert.equal(Object.hasOwn(meta.items ?? {}, '__proto__'), false);
      assert.equal(Object.hasOwn(meta.items ?? {}, 'constructor'), false);
      assert.deepEqual(meta.items?.[1], { name: 'Valid Herb', iconIndex: 32 });
      assert.equal(Object.keys(meta.items ?? {}).length, 1);
    });

    it('degrades gracefully on short-read/corrupt archive entries without throwing', async () => {
      const systemBuf = makeRubySystem([null, 'Var1'], [], 'SafeTitle');
      const archiveBuf = buildRgssV1Archive([{ name: 'Data/System.rxdata', data: systemBuf }]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/Game.rgssad', archiveBuf);
      const shortSpy = createSpyFs(mockFs, { truncateReadsTo: 10 });
      const warnings: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];

      const res = await YumeEngine.loadRpgMakerRgssMetadata(
        { exeDir: '/game', saveFileName: 'Save1.rxdata' },
        shortSpy.fs,
        {
          logger: {
            warn: (msg, ctx) => warnings.push({ msg, ctx }),
          },
        }
      );

      assert.deepEqual(res, {});
      assert.equal(shortSpy.closeCount(), 1);
      assert.ok(warnings.length >= 1);
    });

    it('falls back to secondary candidate archive when primary archive is corrupt or lacks Data/ entries', async () => {
      const validSys = makeRubySystem([null, 'SecondaryVar'], [], 'Secondary Title');
      const fallbackArchive = buildRgssV3Archive([{ name: 'Data/System.rvdata2', data: validSys }]);

      const mockFs = new MockFileSystemProvider();
      mockFs.writeFile('/game/Game.rgss3a', Buffer.from('CORRUPT'));
      mockFs.writeFile('/game/Game.rgss2a', buildRgssV1Archive([{ name: 'Graphics/Title.png', data: Buffer.from('img') }]));
      mockFs.writeFile('/game/Extra.rgss3a', fallbackArchive);
      const warnings: string[] = [];

      const res = await loadRpgMakerRgssMetadataWithSource(
        { exeDir: '/game', saveFileName: 'Save01.rvdata2' },
        mockFs,
        { logger: { warn: (msg) => warnings.push(msg) } }
      );

      assert.equal(res.sourcePath, '/game/Extra.rgss3a');
      assert.equal(res.metadata.gameTitle, 'Secondary Title');
      assert.deepEqual(res.metadata.variables, ['', 'SecondaryVar']);
      assert.ok(warnings.length >= 1);
    });
  });
});
