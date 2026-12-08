import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  UnityUtageSaveCodec,
  UTAGE_WIRE_META,
  DEFAULT_UTAGE_CRYPT_KEY,
  compressUtageLzss,
  decompressUtageLzss,
  encryptUtageXor,
  decryptUtageXor,
  encodeUtageParamKey,
  decodeUtageParamKey,
  detectSaveStrategy,
  isCandidateSaveFile,
  decodeSaveFile,
  encodeSaveFile,
  extractSaveSchema,
  applySaveUpdates,
  SaveCodecError,
  type CanonicalSaveStrategy,
  type ShorthandSaveStrategy,
  type UtageWireMeta,
} from '../dist/index.js';

const require = createRequire(import.meta.url);

// Compile-time strategy type assertions
const _canonicalUtage = 'unity-utage' satisfies CanonicalSaveStrategy;
const _shorthandUtage = 'utage' satisfies ShorthandSaveStrategy;
void _canonicalUtage;
void _shorthandUtage;

function write7BitInt(v: number): Buffer {
  const bytes: number[] = [];
  let u = v >>> 0;
  while (u >= 0x80) {
    bytes.push((u & 0x7f) | 0x80);
    u >>>= 7;
  }
  bytes.push(u);
  return Buffer.from(bytes);
}

function dnString(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  return Buffer.concat([write7BitInt(body.length), body]);
}

function dnInt32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(v, 0);
  return b;
}

function dnInt64(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(v, 0);
  return b;
}

function dnBuffer(buf: Buffer): Buffer {
  return Buffer.concat([dnInt32(buf.length), buf]);
}

function buildParamManagerPayload(
  sheets: Array<{
    sheetName: string;
    structs: Array<{ structKey: string; params: Array<[string, string]> }>;
  }>
): Buffer {
  const parts: Buffer[] = [dnInt32(0), dnInt32(sheets.length)];
  for (const sheet of sheets) {
    parts.push(dnString(sheet.sheetName));
    const tblParts: Buffer[] = [dnInt32(0), dnInt32(sheet.structs.length)];
    for (const st of sheet.structs) {
      tblParts.push(dnString(st.structKey));
      const stParts: Buffer[] = [dnInt32(0), dnInt32(st.params.length)];
      for (const [k, v] of st.params) {
        stParts.push(dnString(k), dnString(v));
      }
      tblParts.push(dnBuffer(Buffer.concat(stParts)));
    }
    parts.push(dnBuffer(Buffer.concat(tblParts)));
  }
  return Buffer.concat(parts);
}

function buildSyntheticUtageSave(opts?: {
  magic?: 'Save' | 'Syst';
  version?: number;
  cryptKey?: string;
  title?: string;
  dateTicks?: bigint;
  pngBytes?: Buffer;
  extraSections?: Array<[string, Buffer]>;
  sheets?: Array<{
    sheetName: string;
    structs: Array<{ structKey: string; params: Array<[string, string]> }>;
  }>;
  omitParamManager?: boolean;
}): Buffer {
  const magic = opts?.magic ?? 'Save';
  const version = opts?.version ?? (magic === 'Save' ? 10 : 4);
  const cryptKey = opts?.cryptKey ?? DEFAULT_UTAGE_CRYPT_KEY;

  const chunks: Buffer[] = [Buffer.from(magic, 'ascii'), dnInt32(version)];
  if (magic === 'Save') {
    chunks.push(dnInt64(opts?.dateTicks ?? 639311605748453492n));
    chunks.push(dnBuffer(opts?.pngBytes ?? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])));
    chunks.push(dnString(opts?.title ?? 'Day 1 - Morning'));
  }

  const entries: Array<[string, Buffer]> = [];
  if (opts?.extraSections) {
    entries.push(...opts.extraSections);
  } else {
    entries.push(['ScenarioPlayer', Buffer.from([0x01, 0x02, 0x03, 0x04])]);
  }
  if (!opts?.omitParamManager) {
    const pm = buildParamManagerPayload(
      opts?.sheets ?? [
        {
          sheetName: 'Param',
          structs: [
            {
              structKey: '',
              params: [
                ['Money', '5000'],
                ['Cleared', 'False'],
                ['HeroName', 'Yume'],
                ['CodeId', '007'],
                ['Ratio', '1.5'],
              ],
            },
          ],
        },
        {
          sheetName: 'ParamTbl{}',
          structs: [],
        },
      ]
    );
    entries.push(['ParamManagerIoInerface', pm]);
  }

  chunks.push(dnInt32(entries.length));
  for (const [k, data] of entries) {
    chunks.push(dnString(k), dnBuffer(data));
  }

  const raw = Buffer.concat(chunks);
  const compressed = compressUtageLzss(raw);
  return encryptUtageXor(Buffer.from(cryptKey, 'utf8'), compressed);
}

describe('UnityUtageSaveCodec', () => {
  it('round-trips Utage zero-preserving XOR across 0x00 and byte===keyByte edge cases', () => {
    const key = Buffer.from(DEFAULT_UTAGE_CRYPT_KEY, 'utf8');
    const plain = Buffer.alloc(256);
    for (let i = 0; i < 256; i += 1) plain[i] = i;

    const encrypted = encryptUtageXor(key, plain);
    assert.equal(encrypted[0], 0);
    assert.equal(encrypted.equals(plain), false);

    const decrypted = decryptUtageXor(key, encrypted);
    assert.equal(decrypted.equals(plain), true);
  });

  it('round-trips Utage LZSS with overlapping backreferences and long literal runs (>128B)', () => {
    const repeated = Buffer.from('A'.repeat(300) + 'BCDEF'.repeat(40), 'utf8');
    const nonRepeating = Buffer.alloc(260);
    for (let i = 0; i < 260; i += 1) nonRepeating[i] = (i * 37 + 13) & 0xff;
    const input = Buffer.concat([nonRepeating, repeated, nonRepeating.subarray(0, 64)]);

    const compressed = compressUtageLzss(input);
    assert.ok(compressed.length < input.length);
    const decompressed = decompressUtageLzss(compressed);
    assert.equal(decompressed.equals(input), true);
  });

  it('sniffs Save v10 and Syst v4 on both full buffers and 4KB header slices across default, empty, and custom keys', () => {
    const saveDefault = buildSyntheticUtageSave({ magic: 'Save', version: 10 });
    const systDefault = buildSyntheticUtageSave({ magic: 'Syst', version: 4 });
    const saveUnencrypted = buildSyntheticUtageSave({ magic: 'Save', cryptKey: '' });
    const saveCustom = buildSyntheticUtageSave({ magic: 'Save', cryptKey: 'MySecretUtageKey' });

    assert.equal(UnityUtageSaveCodec.sniff(saveDefault), true);
    assert.equal(UnityUtageSaveCodec.sniff(saveDefault.subarray(0, 32)), true);
    assert.equal(UnityUtageSaveCodec.sniff(systDefault), true);
    assert.equal(UnityUtageSaveCodec.sniff(saveUnencrypted), true);
    assert.equal(UnityUtageSaveCodec.sniff(saveCustom), false);
    assert.equal(UnityUtageSaveCodec.sniff(saveCustom, { utageCryptKey: 'MySecretUtageKey' }), true);

    const saveOldVersion = buildSyntheticUtageSave({ magic: 'Save', version: 9 });
    const systOldVersion = buildSyntheticUtageSave({ magic: 'Syst', version: 3 });
    assert.equal(UnityUtageSaveCodec.sniff(saveOldVersion), false);
    assert.equal(UnityUtageSaveCodec.sniff(systOldVersion), false);
    assert.equal(UnityUtageSaveCodec.sniff(Buffer.alloc(64, 0xaa)), false);
    assert.equal(UnityUtageSaveCodec.sniff(Buffer.from('{"money":100}', 'utf8')), false);
  });

  it('recognizes extensionless Utage saves in isCandidateSaveFile and routes ahead of unity-es3 even when length is 16-byte aligned', () => {
    let alignedBuf: Buffer | null = null;
    for (let pad = 0; pad < 32; pad += 1) {
      const padBuf = Buffer.alloc(pad + 16);
      for (let i = 0; i < padBuf.length; i += 1) padBuf[i] = (i * 37 + 13) & 0xff;
      const candidate = buildSyntheticUtageSave({
        extraSections: [['Pad', padBuf]],
      });
      if (candidate.length >= 32 && (candidate.length - 16) % 16 === 0) {
        alignedBuf = candidate;
        break;
      }
    }
    assert.ok(alignedBuf !== null);
    assert.equal(
      isCandidateSaveFile('save3', alignedBuf.subarray(0, 64), {
        engine: 'unity',
        byteLength: alignedBuf.length,
      }),
      true
    );
    assert.equal(detectSaveStrategy('save3', alignedBuf, undefined, { engine: 'unity' }), 'unity-utage');
  });

  it('achieves byte-exact zero-edit round-trip on Save and Syst files', async () => {
    const saveBuf = buildSyntheticUtageSave({ magic: 'Save' });
    const decodedSave = await decodeSaveFile('unity-utage', saveBuf);
    const reencodedSave = await encodeSaveFile('unity-utage', decodedSave);
    assert.equal(reencodedSave.equals(saveBuf), true);

    const systBuf = buildSyntheticUtageSave({ magic: 'Syst' });
    const decodedSyst = await decodeSaveFile('unity-utage', systBuf);
    const reencodedSyst = await encodeSaveFile('unity-utage', decodedSyst);
    assert.equal(reencodedSyst.equals(systBuf), true);
  });

  it('extracts schema skipping empty sheets and applies surgical delta edits preserving PNG, dateTicks, C# boolean casing, and other sections', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04]);
    const scenarioBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x11, 0x22]);
    const dateTicks = 639311605748453492n;

    const saveBuf = buildSyntheticUtageSave({
      magic: 'Save',
      title: 'Chapter 1',
      dateTicks,
      pngBytes,
      extraSections: [['ScenarioPlayer', scenarioBytes]],
    });

    const decoded = await decodeSaveFile('unity-utage', saveBuf);
    const schema = extractSaveSchema('unity-utage', decoded, { gameKey: 'g1', fileName: 'save3' });

    assert.deepEqual(
      schema.tabs.map((t) => t.id),
      ['save-info', 'Param']
    );
    assert.equal(schema.tabs[0]?.label, 'Save Info');

    const moneyField = schema.fields.find((f) => f.label === 'Money');
    const clearedField = schema.fields.find((f) => f.label === 'Cleared');
    const codeIdField = schema.fields.find((f) => f.label === 'CodeId');
    assert.ok(moneyField && clearedField && codeIdField);
    assert.equal(moneyField.type, 'number');
    assert.equal(moneyField.value, 5000);
    assert.equal(clearedField.type, 'boolean');
    assert.equal(clearedField.value, false);
    assert.equal(codeIdField.type, 'string');
    assert.equal(codeIdField.value, '007');

    const updatedBuf = await applySaveUpdates('unity-utage', saveBuf, {
      'save-info:title': 'Chapter 2',
      [moneyField.id]: 999999,
      [clearedField.id]: true,
    });

    const reloaded = await decodeSaveFile('unity-utage', updatedBuf);
    const meta = (reloaded as Record<symbol, unknown>)[UTAGE_WIRE_META] as UtageWireMeta;

    assert.equal(meta.title, 'Chapter 2');
    assert.equal(meta.dateTicks, dateTicks);
    assert.equal(meta.pngBytes?.equals(pngBytes), true);
    assert.equal(
      meta.entries.find((e) => e.key === 'ScenarioPlayer')?.data.equals(scenarioBytes),
      true
    );
    assert.deepEqual(
      meta.paramManager?.sheets.map((s) => s.sheetName),
      ['Param', 'ParamTbl{}']
    );

    const paramList = meta.paramManager!.sheets[0]!.structs[0]!.params;
    assert.equal(paramList.find((p) => p.key === 'Money')?.value, '999999');
    assert.equal(paramList.find((p) => p.key === 'Cleared')?.value, 'True');
    assert.equal(paramList.find((p) => p.key === 'CodeId')?.value, '007');
  });

  it('handles delimiter-containing sheet/struct/param names and ignores prototype pollution keys safely', async () => {
    const encoded = encodeUtageParamKey('Sheet/A~1:X', 'Row/0~2', 'HP/Max~Ratio');
    assert.deepEqual(decodeUtageParamKey(encoded), {
      sheetName: 'Sheet/A~1:X',
      structKey: 'Row/0~2',
      paramKey: 'HP/Max~Ratio',
    });

    const saveBuf = buildSyntheticUtageSave({
      magic: 'Syst',
      sheets: [
        {
          sheetName: 'Sheet/A~1:X',
          structs: [
            {
              structKey: 'Row/0~2',
              params: [
                ['HP/Max~Ratio', '100'],
                ['__proto__', 'evil'],
                ['constructor', 'bad'],
              ],
            },
          ],
        },
      ],
    });

    const decoded = await decodeSaveFile('unity-utage', saveBuf);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    const schema = extractSaveSchema('unity-utage', decoded, { gameKey: 'g1', fileName: 'system' });
    const hpField = schema.fields.find((f) => f.label === '[Row/0~2] HP/Max~Ratio');
    assert.ok(hpField);

    const updatedBuf = await applySaveUpdates('unity-utage', saveBuf, {
      [hpField.id]: 250,
    });
    const reloaded = await decodeSaveFile('unity-utage', updatedBuf);
    const meta = (reloaded as Record<symbol, unknown>)[UTAGE_WIRE_META] as UtageWireMeta;
    assert.equal(meta.paramManager!.sheets[0]!.structs[0]!.params[0]!.value, '250');
  });

  it('tolerates saves missing ParamManagerIoInerface without crashing', async () => {
    const saveBuf = buildSyntheticUtageSave({ magic: 'Save', omitParamManager: true });
    const decoded = await decodeSaveFile('unity-utage', saveBuf);
    const schema = extractSaveSchema('unity-utage', decoded, { gameKey: 'g1', fileName: 'save0' });
    assert.deepEqual(
      schema.tabs.map((t) => t.id),
      ['save-info']
    );
    const reencoded = await encodeSaveFile('unity-utage', decoded);
    assert.equal(reencoded.equals(saveBuf), true);
  });

  it('enforces SAVE_TOO_LARGE before allocation and rejects malformed LZSS streams', () => {
    const saveBuf = buildSyntheticUtageSave({ magic: 'Save' });
    assert.throws(
      () => UnityUtageSaveCodec.decode(saveBuf, { options: { maxBufferSizeBytes: 16 } }),
      (err: unknown) =>
        err instanceof SaveCodecError &&
        err.code === 'DECOMPRESSION_FAILED' &&
        err.message.includes('SAVE_TOO_LARGE:')
    );

    assert.throws(
      () => decompressUtageLzss(Buffer.from([0x10, 0x00, 0x00, 0x00, 0x05, 0x41])),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
    );

    const badBackref = Buffer.from([0x04, 0x00, 0x00, 0x00, 0x80, 0x05]);
    assert.throws(
      () => decompressUtageLzss(badBackref),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
    );
  });

  it('shares UTAGE_WIRE_META symbol across ESM and CJS entrypoints', () => {
    const cjs = require('../dist/index.cjs');
    assert.equal(cjs.UTAGE_WIRE_META, UTAGE_WIRE_META);
  });
});
