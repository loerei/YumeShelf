import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import {
  SaveCodecError,
  formatSaveTooLargeCodecMessage,
  isZlibBufferLimitError,
  resolveMaxDecompressedBytes,
} from './errors.js';
import { isPlainObject, safeJsonParse, sanitizeDeep } from './sanitize.js';
import { safeLog } from './safe-log.js';
import type { SaveCodecContext, SaveCodecOptions } from '../types.js';

export const ES3_WIRE_META = Symbol.for('yumeshelf.es3WireMeta');

export interface Es3WireMeta {
  encrypted: boolean;
  compressed: boolean;
  usedPassword?: string;
  toJSON: () => { encrypted: boolean; compressed: boolean; usedPassword?: string };
  [key: symbol]: () => { encrypted: boolean; compressed: boolean; usedPassword?: string };
}

const SNIFF_PREFIX_BYTES = 16_384;

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  const maxLookback = Math.min(3, buf.length);
  for (let back = 1; back <= maxLookback; back += 1) {
    const idx = buf.length - back;
    const b = buf[idx];
    // ASCII byte: previous sequence ended cleanly
    if (b < 0x80) {
      return buf;
    }
    // UTF-8 lead byte (>= 0xC0)
    if (b >= 0xc0) {
      let expectedLen = 0;
      if ((b & 0xe0) === 0xc0) expectedLen = 2;
      else if ((b & 0xf0) === 0xe0) expectedLen = 3;
      else if ((b & 0xf8) === 0xf0) expectedLen = 4;
      if (expectedLen > 0 && back < expectedLen) {
        return buf.subarray(0, idx);
      }
      return buf;
    }
  }
  return buf;
}

function decodeBoundedSniffPrefix(raw: Buffer): string | null {
  const sliced = raw.length > SNIFF_PREFIX_BYTES ? trimIncompleteUtf8Tail(raw.subarray(0, SNIFF_PREFIX_BYTES)) : raw;
  let text = sliced.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) {
      return null;
    }
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      return null;
    }
    if (code === 0x7f) {
      return null;
    }
  }
  return text;
}

function isPlainJsonPrefixText(text: string | null): text is string {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    return ch === '{' || ch === '[';
  }
  return false;
}

function isAsciiWhitespaceByte(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function isValidEs3HeaderBlock(block: Buffer): boolean {
  if (block.length < 2) return false;
  if (block[0] === 0x1f && block[1] === 0x8b) return true;
  if (block.length >= 3 && block[0] === 0xef && block[1] === 0xbb && block[2] === 0xbf) {
    return true;
  }
  for (let i = 0; i < block.length; i += 1) {
    const b = block[i];
    if (isAsciiWhitespaceByte(b)) continue;
    return b === 0x7b || b === 0x5b; // '{' or '['
  }
  return true; // All 16 bytes are ASCII whitespace
}

/**
 * Converts ES3 unquoted numeric dictionary keys (e.g. `{3200030:{...},-1:{...}}`)
 * into valid JSON string keys without altering string literals.
 * Returns `src` directly when zero unquoted numeric keys are found.
 */
export function normalizeEs3Json(src: string): string {
  const chunks: string[] = [];
  let lastIdx = 0;
  let i = 0;
  let expectKey = false;
  const len = src.length;

  while (i < len) {
    const ch = src[i];

    // Skip string literals verbatim
    if (ch === '"') {
      expectKey = false;
      i += 1;
      while (i < len) {
        const sc = src[i];
        if (sc === '\\') {
          i += 2;
          continue;
        }
        if (sc === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    if (ch === '{' || ch === ',') {
      expectKey = true;
      i += 1;
      continue;
    }

    if (expectKey && (ch === '-' || (ch >= '0' && ch <= '9'))) {
      const numStart = i;
      if (ch === '-') {
        i += 1;
      }
      const digitStart = i;
      while (i < len && src[i] >= '0' && src[i] <= '9') {
        i += 1;
      }
      if (i > digitStart) {
        const numEnd = i;
        let lookahead = i;
        while (
          lookahead < len &&
          (src[lookahead] === ' ' ||
            src[lookahead] === '\t' ||
            src[lookahead] === '\n' ||
            src[lookahead] === '\r')
        ) {
          lookahead += 1;
        }
        if (lookahead < len && src[lookahead] === ':') {
          chunks.push(src.slice(lastIdx, numStart));
          chunks.push(`"${src.slice(numStart, numEnd)}"`);
          lastIdx = numEnd;
          expectKey = false;
          i = lookahead + 1;
          continue;
        }
      }
      expectKey = false;
      continue;
    }

    expectKey = false;
    i += 1;
  }

  if (chunks.length === 0) {
    return src;
  }
  chunks.push(src.slice(lastIdx));
  return chunks.join('');
}

function hasEs3PlainJsonMarkers(prefixText: string): boolean {
  if (prefixText.includes('"__type"')) {
    return true;
  }
  return normalizeEs3Json(prefixText) !== prefixText;
}

function createEs3WireMeta(encrypted: boolean, compressed: boolean, usedPassword?: string): Es3WireMeta {
  const wireMeta: Es3WireMeta = {
    encrypted,
    compressed,
    toJSON() {
      return {
        encrypted: this.encrypted,
        compressed: this.compressed,
        ...(this.usedPassword !== undefined ? { usedPassword: '[REDACTED]' } : {}),
      };
    },
    [Symbol.for('nodejs.util.inspect.custom')]() {
      return this.toJSON();
    },
  };
  if (usedPassword !== undefined) {
    Object.defineProperty(wireMeta, 'usedPassword', {
      value: usedPassword,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return wireMeta;
}

function parseEs3PlainBytes(
  plainBytes: Buffer,
  encrypted: boolean,
  compressed: boolean,
  usedPassword: string | undefined,
  maxDecompressedBytes: number | undefined
): Record<string, unknown> {
  if (maxDecompressedBytes !== undefined && plainBytes.length > maxDecompressedBytes) {
    throw new SaveCodecError(
      formatSaveTooLargeCodecMessage(plainBytes.length, maxDecompressedBytes, 'ES3 save'),
      'DECOMPRESSION_FAILED'
    );
  }
  let text = plainBytes.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const normalized = normalizeEs3Json(text);
  const parsed = safeJsonParse(normalized);
  if (!isPlainObject(parsed)) {
    throw new SaveCodecError('Decoded ES3 save payload must be a JSON object', 'PARSE_FAILED');
  }
  (parsed as Record<symbol, unknown>)[ES3_WIRE_META] = createEs3WireMeta(
    encrypted,
    compressed,
    usedPassword
  );
  return parsed;
}

function isGzipMagic(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 0x08;
}

function isAesCbcBlockAligned(buf: Buffer): boolean {
  return buf.length >= 32 && (buf.length - 16) % 16 === 0;
}

export class UnityEs3SaveCodec {
  static sniff(rawBuffer: Buffer | undefined, options?: SaveCodecOptions): boolean {
    if (!rawBuffer || rawBuffer.length === 0) return false;

    const prefixText = decodeBoundedSniffPrefix(rawBuffer);
    if (isPlainJsonPrefixText(prefixText)) {
      return hasEs3PlainJsonMarkers(prefixText);
    }

    if (isGzipMagic(rawBuffer)) {
      return !options?.engine || options.engine === 'unity';
    }

    if (options?.engine === 'unity' && isAesCbcBlockAligned(rawBuffer)) {
      return true;
    }

    return false;
  }

  static decode(rawData: Buffer, context?: SaveCodecContext): Record<string, unknown> {
    if (!rawData || rawData.length === 0) {
      throw new SaveCodecError('ES3 save buffer is empty', 'PARSE_FAILED');
    }

    const maxDecompressedBytes = resolveMaxDecompressedBytes(context?.options);
    if (maxDecompressedBytes !== undefined && rawData.length > maxDecompressedBytes) {
      throw new SaveCodecError(
        formatSaveTooLargeCodecMessage(rawData.length, maxDecompressedBytes, 'ES3 save'),
        'DECOMPRESSION_FAILED'
      );
    }

    const gunzipOpts =
      maxDecompressedBytes !== undefined ? { maxOutputLength: maxDecompressedBytes } : undefined;
    const password =
      context?.options?.password !== undefined ? context.options.password : context?.password;

    // 1. GZip transport (Mode 2)
    if (isGzipMagic(rawData)) {
      try {
        const plainBytes = zlib.gunzipSync(rawData, gunzipOpts);
        const decoded = parseEs3PlainBytes(plainBytes, false, true, undefined, maxDecompressedBytes);
        if (context?.options?.logger) {
          safeLog(context.options.logger, 'debug', 'Decoded GZip ES3 save', {
            compressed: true,
            encrypted: false,
          });
        }
        return decoded;
      } catch (err: unknown) {
        if (maxDecompressedBytes !== undefined && isZlibBufferLimitError(err)) {
          throw new SaveCodecError(
            formatSaveTooLargeCodecMessage(null, maxDecompressedBytes, 'Decompressed ES3 save'),
            'DECOMPRESSION_FAILED',
            { cause: err }
          );
        }
        const zlibCode =
          err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
        const canFallThroughToAes =
          isAesCbcBlockAligned(rawData) &&
          (zlibCode === 'Z_DATA_ERROR' || zlibCode === 'Z_BUF_ERROR');
        if (!canFallThroughToAes) {
          if (err instanceof SaveCodecError) throw err;
          throw new SaveCodecError('Failed to decompress GZip ES3 save', 'DECOMPRESSION_FAILED', {
            cause: err,
          });
        }
      }
    }

    // 2. Plain JSON UTF-8 prefix (Mode 1) - checked before AES-128-CBC so 16-byte-aligned JSON isn't misclassified
    const prefixText = decodeBoundedSniffPrefix(rawData);
    if (isPlainJsonPrefixText(prefixText)) {
      try {
        const decoded = parseEs3PlainBytes(rawData, false, false, undefined, maxDecompressedBytes);
        if (context?.options?.logger) {
          safeLog(context.options.logger, 'debug', 'Decoded plain JSON ES3 save', {
            compressed: false,
            encrypted: false,
          });
        }
        return decoded;
      } catch (err: unknown) {
        if (err instanceof SaveCodecError) throw err;
        throw new SaveCodecError('Failed to parse plain ES3 JSON save', 'PARSE_FAILED', {
          cause: err,
        });
      }
    }

    // 3. AES-128-CBC transport (Modes 3 & 4)
    if (isAesCbcBlockAligned(rawData)) {
      if (password === undefined) {
        throw new SaveCodecError('ES3 save is encrypted and requires a password', 'ES3_KEY_REQUIRED');
      }

      try {
        const iv = rawData.subarray(0, 16);
        const ciphertext = rawData.subarray(16);
        const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), iv, 100, 16, 'sha1');

        if (ciphertext.length > 4096) {
          // O(1) Tail PKCS#7 padding pre-check (32 bytes)
          const penultBlock = rawData.subarray(rawData.length - 32, rawData.length - 16);
          const lastBlock = rawData.subarray(rawData.length - 16);
          const tailDecipher = crypto.createDecipheriv('aes-128-cbc', key, penultBlock);
          tailDecipher.update(lastBlock);
          tailDecipher.final();

          // O(1) Header magic pre-check (16 bytes)
          const headDecipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
          headDecipher.setAutoPadding(false);
          const headPlain = Buffer.concat([
            headDecipher.update(ciphertext.subarray(0, 16)),
            headDecipher.final(),
          ]);
          if (!isValidEs3HeaderBlock(headPlain)) {
            throw new SaveCodecError(
              'Invalid ES3 password or corrupted encrypted payload',
              'ES3_KEY_INVALID'
            );
          }
        }

        const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

        let compressed = false;
        let plainBytes = decrypted;
        if (isGzipMagic(decrypted)) {
          compressed = true;
          plainBytes = zlib.gunzipSync(decrypted, gunzipOpts);
        }

        const decoded = parseEs3PlainBytes(
          plainBytes,
          true,
          compressed,
          password,
          maxDecompressedBytes
        );
        if (context?.options?.logger) {
          safeLog(context.options.logger, 'debug', 'Decoded encrypted ES3 save', {
            compressed,
            encrypted: true,
          });
        }
        return decoded;
      } catch (err: unknown) {
        if (maxDecompressedBytes !== undefined && isZlibBufferLimitError(err)) {
          throw new SaveCodecError(
            formatSaveTooLargeCodecMessage(null, maxDecompressedBytes, 'Decompressed ES3 save'),
            'DECOMPRESSION_FAILED',
            { cause: err }
          );
        }
        if (err instanceof SaveCodecError && err.code === 'DECOMPRESSION_FAILED') {
          throw err;
        }
        throw new SaveCodecError(
          'Invalid ES3 password or corrupted encrypted payload',
          'ES3_KEY_INVALID',
          { cause: err }
        );
      }
    }

    // 4. Unrecognized format
    throw new SaveCodecError('Unrecognized or malformed ES3 save payload', 'PARSE_FAILED');
  }

  static encode(jsonData: any, context?: SaveCodecContext): Buffer {
    const meta = jsonData?.[ES3_WIRE_META] as Es3WireMeta | undefined;
    const encrypted = Boolean(meta?.encrypted);
    const compressed = Boolean(meta?.compressed);

    let password: string | undefined;
    if (encrypted) {
      password =
        context?.options?.password !== undefined
          ? context.options.password
          : context?.password !== undefined
            ? context.password
            : meta?.usedPassword;
      if (password === undefined) {
        throw new SaveCodecError('ES3 save is encrypted and requires a password', 'ES3_KEY_REQUIRED');
      }
    }

    const cleanData = sanitizeDeep(jsonData);
    if (cleanData && typeof cleanData === 'object') {
      delete cleanData._userMappings;
      delete cleanData.$type;
    }

    let payload: Buffer = Buffer.from(JSON.stringify(cleanData), 'utf8');
    if (compressed) {
      payload = zlib.gzipSync(payload);
    }

    if (encrypted) {
      const iv = crypto.randomBytes(16);
      const key = crypto.pbkdf2Sync(Buffer.from(password!, 'utf8'), iv, 100, 16, 'sha1');
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([iv, cipher.update(payload), cipher.final()]);
    }

    return payload;
  }
}
