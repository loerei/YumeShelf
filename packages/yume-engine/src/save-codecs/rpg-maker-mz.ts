import * as zlib from 'node:zlib';
import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  isZlibBufferLimitError,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { safeJsonParse, sanitizeDeep } from './sanitize.js';
import type { SaveCodecContext } from '../types.js';
import { safeLog } from './schema/index.js';

export class RpgMakerMzSaveCodec {
  static sniff(rawData?: Buffer): boolean {
    if (!rawData || rawData.length < 2) {
      return false;
    }
    const isValidZlibHeader = (cmf: number, flg: number): boolean =>
      cmf === 0x78 && flg >= 0 && flg <= 0xff && (cmf * 256 + flg) % 31 === 0;

    // 1. Direct raw binary zlib header (or pako-string with ASCII FLG such as 0x78 0x01 / 0x78 0x5e)
    if (isValidZlibHeader(rawData[0], rawData[1])) {
      return true;
    }

    // 2. RPG Maker MZ pako-string UTF-8 header where FLG >= 0x80 (e.g. 0x9c -> c2 9c, 0xda -> c3 9a)
    if (rawData[0] === 0x78) {
      const head = rawData.subarray(0, Math.min(rawData.length, 4)).toString('utf8');
      if (head.length >= 2) {
        const flg = head.codePointAt(1);
        if (flg !== undefined && isValidZlibHeader(0x78, flg)) {
          return true;
        }
      }
    }

    return false;
  }

  static decode(rawData: Buffer, context?: SaveCodecContext): any {
    if (!rawData || rawData.length === 0) {
      throw new SaveCodecError('RPG Maker MZ save file is empty', 'PARSE_FAILED');
    }
    const maxDecompressedBytes = resolveMaxDecompressedBytes(context?.options);
    const inflateOpts =
      maxDecompressedBytes !== undefined ? { maxOutputLength: maxDecompressedBytes } : undefined;

    try {
      // 1. Try RPG Maker MZ standard UTF-8 string decoding
      const str = rawData.toString('utf8');
      const rawBytes = Buffer.alloc(str.length);
      for (let i = 0; i < str.length; i++) {
        rawBytes[i] = str.codePointAt(i) || 0;
      }
      const decompressedBuffer = zlib.inflateSync(rawBytes, inflateOpts);
      return safeJsonParse(decompressedBuffer.toString('utf8'));
    } catch (primaryErr: any) {
      if (maxDecompressedBytes !== undefined && isZlibBufferLimitError(primaryErr)) {
        throw new SaveCodecError(
          formatSaveTooLargeCodecMessage(null, maxDecompressedBytes, 'Decompressed RPG Maker MZ save'),
          'DECOMPRESSION_FAILED',
          { cause: primaryErr }
        );
      }
      // 2. Fallback to direct raw binary zlib inflate
      try {
        const decompressedBuffer = zlib.inflateSync(rawData, inflateOpts);
        return safeJsonParse(decompressedBuffer.toString('utf8'));
      } catch (err: any) {
        safeLog(context?.options?.logger, 'error', 'Failed to decompress RPG Maker MZ save', {
          error: err?.message ?? String(err),
        });
        if (err instanceof SaveCodecError) throw err;
        if (maxDecompressedBytes !== undefined && isZlibBufferLimitError(err)) {
          throw new SaveCodecError(
            formatSaveTooLargeCodecMessage(null, maxDecompressedBytes, 'Decompressed RPG Maker MZ save'),
            'DECOMPRESSION_FAILED',
            { cause: err }
          );
        }
        throw new SaveCodecError(
          `Failed to decompress RPG Maker MZ save: ${err.message}`,
          'DECOMPRESSION_FAILED',
          { cause: err }
        );
      }
    }
  }

  static encode(jsonData: any, context?: SaveCodecContext): Buffer {
    try {
      const cleanData = sanitizeDeep(jsonData);
      if (cleanData && typeof cleanData === 'object') {
        delete cleanData._userMappings;
      }

      const jsonStr = JSON.stringify(cleanData);
      const compressed = zlib.deflateSync(Buffer.from(jsonStr, 'utf8'), { level: 1 });

      let str = '';
      for (const byte of compressed) {
        str += String.fromCodePoint(byte);
      }
      return Buffer.from(str, 'utf8');
    } catch (err: any) {
      safeLog(context?.options?.logger, 'error', 'Failed to compress RPG Maker MZ save', {
        error: err?.message ?? String(err),
      });
      if (err instanceof SaveCodecError) throw err;
      throw new SaveCodecError(
        `Failed to compress RPG Maker MZ save: ${err.message}`,
        'PARSE_FAILED',
        { cause: err }
      );
    }
  }
}
