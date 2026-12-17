import * as crypto from 'node:crypto';
import { SaveCodecError } from './errors.js';
import { isNonEs3BinaryMagic } from './binary-magic.js';
import { safeLog } from './safe-log.js';
import { sanitizeDeep } from './sanitize.js';
import { discoverUnityAesPayload, throwIfCancelled } from './unity-aes-discovery.js';
import {
  parseUnityJsonWithNonFinite,
  stringifyUnityJsonWithNonFinite,
} from './unity-json-nonfinite.js';
import { extractUnityStringLiterals } from './unity-string-extractor.js';
import type { IFileSystem, SaveCodecContext, SaveCodecOptions } from '../types.js';

export const UNITY_AES_JSON_WIRE_META = Symbol.for('yumeshelf.unityAesJson.wireMeta');

export type UnityAesAlgorithm =
  | 'aes-128-cbc'
  | 'aes-192-cbc'
  | 'aes-256-cbc'
  | 'aes-128-ecb'
  | 'aes-192-ecb'
  | 'aes-256-ecb';

export type UnityAesIvMode = 'prepended-iv' | 'fixed-iv' | 'none';
export type UnityAesWireEncoding = 'base64' | 'raw';

export interface UnityAesKeyDescriptor {
  keyHex: string;
  algorithm: UnityAesAlgorithm;
  ivMode: UnityAesIvMode;
  ivHex?: string;
  encoding: UnityAesWireEncoding;
  hasOuterBom?: boolean;
  hasInnerBom?: boolean;
}

export interface UnityAesJsonWireMeta extends UnityAesKeyDescriptor {
  lineEnding: '\r\n' | '\n';
  indent: number | string | null;
  trailingNewline: boolean;
  hasInnerBom: boolean;
}

const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_KEY_RE = /^[0-9a-fA-F]+$/;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const ALLOWED_UNITY_AES_ALGORITHMS = new Set<string>([
  'aes-128-cbc',
  'aes-192-cbc',
  'aes-256-cbc',
  'aes-128-ecb',
  'aes-192-ecb',
  'aes-256-ecb',
]);

type ValidatedUnityAesDescriptor =
  | {
      readonly ok: true;
      readonly keyBuf: Buffer;
      readonly ivBuf: Buffer | null;
      readonly descriptor: UnityAesKeyDescriptor;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function validateUnityAesDescriptor(
  desc: unknown,
  opts?: { requireEncoding?: boolean }
): ValidatedUnityAesDescriptor {
  if (desc === null || typeof desc !== 'object') {
    return { ok: false, reason: 'Descriptor must be a non-null object' };
  }

  const candidate = desc as Record<string, unknown>;
  if (
    typeof candidate.algorithm !== 'string' ||
    !ALLOWED_UNITY_AES_ALGORITHMS.has(candidate.algorithm)
  ) {
    return { ok: false, reason: 'Unsupported or invalid AES algorithm' };
  }

  const algorithm = candidate.algorithm as UnityAesAlgorithm;
  const expectedHexLen = algorithm.startsWith('aes-128-')
    ? 32
    : algorithm.startsWith('aes-192-')
      ? 48
      : 64;
  if (
    typeof candidate.keyHex !== 'string' ||
    candidate.keyHex.length !== expectedHexLen ||
    !HEX_KEY_RE.test(candidate.keyHex)
  ) {
    return {
      ok: false,
      reason: `Invalid AES keyHex: expected ${expectedHexLen} hexadecimal characters for ${algorithm}`,
    };
  }

  const ivMode = candidate.ivMode;
  if (ivMode !== 'prepended-iv' && ivMode !== 'fixed-iv' && ivMode !== 'none') {
    return { ok: false, reason: 'Invalid AES ivMode' };
  }

  const isEcb = algorithm.endsWith('-ecb');
  if (ivMode === 'none' && !isEcb) {
    return { ok: false, reason: 'ivMode "none" requires an ECB algorithm' };
  }
  if ((ivMode === 'prepended-iv' || ivMode === 'fixed-iv') && isEcb) {
    return { ok: false, reason: `ivMode "${ivMode}" requires a CBC algorithm` };
  }

  let ivBuf: Buffer | null = null;
  if (ivMode === 'fixed-iv') {
    if (
      typeof candidate.ivHex !== 'string' ||
      candidate.ivHex.length !== 32 ||
      !HEX_KEY_RE.test(candidate.ivHex)
    ) {
      return {
        ok: false,
        reason: 'Invalid AES ivHex: expected 32 hexadecimal characters for fixed-iv mode',
      };
    }
    ivBuf = Buffer.from(candidate.ivHex, 'hex');
  }

  if (opts?.requireEncoding === true) {
    if (candidate.encoding !== 'base64' && candidate.encoding !== 'raw') {
      return { ok: false, reason: 'Invalid AES wire encoding: expected "base64" or "raw"' };
    }
  }

  return {
    ok: true,
    keyBuf: Buffer.from(candidate.keyHex, 'hex'),
    ivBuf,
    descriptor: candidate as unknown as UnityAesKeyDescriptor,
  };
}

function sliceUtf8Safe(buf: Buffer, maxLen: number): Buffer {
  if (buf.length <= maxLen) return buf;
  let end = maxLen;
  // Walk back past any trailing UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    const lead = buf[end - 1];
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end - 1 + seqLen > maxLen) {
      end -= 1;
    }
  }
  return buf.subarray(0, end);
}

function isPlainTextBuffer(buf: Buffer): boolean {
  const sample = sliceUtf8Safe(buf, 4096);
  let text: string;
  try {
    text = FATAL_UTF8_DECODER.decode(sample);
  } catch {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x7f) return false;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
  }
  return true;
}

function tryDecodeBase64Ciphertext(
  rawBuffer: Buffer
): { ciphertext: Buffer; hasOuterBom: boolean } | null {
  let b64Buf = rawBuffer;
  let hasOuterBom = false;
  if (
    rawBuffer.length >= 3 &&
    rawBuffer[0] === 0xef &&
    rawBuffer[1] === 0xbb &&
    rawBuffer[2] === 0xbf
  ) {
    hasOuterBom = true;
    b64Buf = rawBuffer.subarray(3);
  }
  if (b64Buf.length < 24) return null;

  // Reject quickly if any non-ASCII or illegal character is present in the first 256 bytes
  const probeLen = Math.min(b64Buf.length, 256);
  let firstNonWs = -1;
  for (let i = 0; i < probeLen; i += 1) {
    const b = b64Buf[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (firstNonWs === -1) firstNonWs = b;
    const isB64 =
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2b ||
      b === 0x2f ||
      b === 0x3d;
    if (!isB64) return null;
  }
  if (firstNonWs === -1 || firstNonWs === 0x7b || firstNonWs === 0x5b) {
    return null;
  }

  // Decode losslessly via latin1 so bytes >= 0x80 past offset 256 never mask into Base64
  const trimmed = b64Buf.toString('latin1').replace(/[\r\n\t ]+/g, '');
  if (trimmed.length < 24 || trimmed.length % 4 !== 0 || !BASE64_BODY_RE.test(trimmed)) {
    return null;
  }

  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length < 16 || decoded.length % 16 !== 0) {
    return null;
  }
  return { ciphertext: decoded, hasOuterBom };
}

function unwrapWirePayload(
  rawBuffer: Buffer,
  options?: SaveCodecOptions
): { encoding: UnityAesWireEncoding; ciphertext: Buffer; hasOuterBom: boolean } | null {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 16) {
    return null;
  }

  const engine = typeof options?.engine === 'string' ? options.engine.trim().toLowerCase() : '';
  const hasExplicitUnityScope = engine === 'unity' || Boolean(options?.unityAesKey);
  if (!hasExplicitUnityScope) {
    return null;
  }

  if (isNonEs3BinaryMagic(rawBuffer)) {
    return null;
  }

  const b64Decoded = tryDecodeBase64Ciphertext(rawBuffer);
  if (b64Decoded) {
    return {
      encoding: 'base64',
      ciphertext: b64Decoded.ciphertext,
      hasOuterBom: b64Decoded.hasOuterBom,
    };
  }

  if (rawBuffer.length % 16 === 0 && !isPlainTextBuffer(rawBuffer)) {
    return { encoding: 'raw', ciphertext: rawBuffer, hasOuterBom: false };
  }

  return null;
}

function detectJsonFormatting(text: string): {
  lineEnding: '\r\n' | '\n';
  indent: number | string | null;
  trailingNewline: boolean;
} {
  const lineEnding: '\r\n' | '\n' = text.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = text.endsWith('\n');
  let indent: number | string | null = null;

  const firstNewline = text.indexOf('\n');
  if (firstNewline !== -1 && firstNewline + 1 < text.length) {
    const rest = text.slice(firstNewline + 1);
    const tabMatch = /^(\t+)/.exec(rest);
    if (tabMatch) {
      indent = '\t';
    } else {
      const spaceMatch = /^( +)/.exec(rest);
      if (spaceMatch) {
        indent = Math.min(spaceMatch[1].length, 8);
      }
    }
  }

  return { lineEnding, indent, trailingNewline };
}

function tryFullDecryptAndParse(
  ciphertext: Buffer,
  key: Buffer,
  algorithm: UnityAesAlgorithm,
  ivMode: UnityAesIvMode,
  fixedIv?: Buffer
): { parsed: Record<string, unknown>; plainText: string; hasInnerBom: boolean } | null {
  try {
    let iv: Buffer | null = null;
    let payload: Buffer = ciphertext;
    if (ivMode === 'prepended-iv') {
      if (ciphertext.length < 32) return null;
      iv = ciphertext.subarray(0, 16);
      payload = ciphertext.subarray(16);
    } else if (ivMode === 'fixed-iv') {
      if (!fixedIv || fixedIv.length !== 16) return null;
      iv = fixedIv;
    }
    const decipher = crypto.createDecipheriv(algorithm, key, iv);
    const plainBuf = Buffer.concat([decipher.update(payload), decipher.final()]);
    const hasInnerBom =
      plainBuf.length >= 3 &&
      plainBuf[0] === 0xef &&
      plainBuf[1] === 0xbb &&
      plainBuf[2] === 0xbf;
    let plainText = FATAL_UTF8_DECODER.decode(plainBuf);
    if (plainText.charCodeAt(0) === 0xfeff) {
      plainText = plainText.slice(1);
    }
    const parsed = parseUnityJsonWithNonFinite(plainText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return { parsed: parsed as Record<string, unknown>, plainText, hasInnerBom };
  } catch {
    return null;
  }
}

function attachWireMeta<T extends object>(target: T, wireMeta: UnityAesJsonWireMeta): T {
  Object.defineProperty(target, UNITY_AES_JSON_WIRE_META, {
    value: wireMeta,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return target;
}

function createUnityAesWireMeta(
  descriptor: UnityAesKeyDescriptor,
  fmt: { lineEnding: '\r\n' | '\n'; indent: number | string | null; trailingNewline: boolean }
): UnityAesJsonWireMeta {
  const hasInnerBom = Boolean(descriptor.hasInnerBom);
  const hasOuterBom = Boolean(descriptor.hasOuterBom);
  const wireMeta = {
    algorithm: descriptor.algorithm,
    ivMode: descriptor.ivMode,
    encoding: descriptor.encoding,
    hasOuterBom,
    hasInnerBom,
    lineEnding: fmt.lineEnding,
    indent: fmt.indent,
    trailingNewline: fmt.trailingNewline,
  } as unknown as UnityAesJsonWireMeta;

  Object.defineProperty(wireMeta, 'keyHex', {
    value: descriptor.keyHex,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  if (descriptor.ivMode === 'fixed-iv' && typeof descriptor.ivHex === 'string') {
    Object.defineProperty(wireMeta, 'ivHex', {
      value: descriptor.ivHex,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }

  const toJSON = function (this: UnityAesJsonWireMeta) {
    return {
      keyHex: '[REDACTED]',
      algorithm: this.algorithm,
      ivMode: this.ivMode,
      ...(this.ivMode === 'fixed-iv' && this.ivHex !== undefined
        ? { ivHex: '[REDACTED]' }
        : {}),
      encoding: this.encoding,
      hasOuterBom: this.hasOuterBom,
      hasInnerBom: this.hasInnerBom,
      lineEnding: this.lineEnding,
      indent: this.indent,
      trailingNewline: this.trailingNewline,
    };
  };

  Object.defineProperty(wireMeta, 'toJSON', {
    value: toJSON,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  Object.defineProperty(wireMeta, Symbol.for('nodejs.util.inspect.custom'), {
    value: toJSON,
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return wireMeta;
}

function finalizeDecoded(
  parsed: Record<string, unknown>,
  plainText: string,
  descriptor: UnityAesKeyDescriptor,
  options?: SaveCodecOptions
): Record<string, unknown> {
  const sanitized = sanitizeDeep(parsed) as Record<string, unknown>;
  const fmt = detectJsonFormatting(plainText);
  const wireMeta = createUnityAesWireMeta(descriptor, fmt);
  attachWireMeta(sanitized, wireMeta);
  options?.onUnityAesKeyMatched?.(descriptor);
  return sanitized;
}

export class UnityAesJsonSaveCodec {
  static sniff(rawBuffer: Buffer, options?: SaveCodecOptions): boolean {
    return unwrapWirePayload(rawBuffer, options) !== null;
  }

  static async decode(
    rawBuffer: Buffer,
    context?: SaveCodecContext
  ): Promise<Record<string, unknown>> {
    const options = context?.options;
    throwIfCancelled(options?.signal, options?.shouldCancel);
    const wire = unwrapWirePayload(rawBuffer, options);
    if (!wire) {
      throw new SaveCodecError(
        'Buffer does not match Unity AES-JSON ciphertext structure',
        'PARSE_FAILED'
      );
    }

    const { ciphertext, encoding, hasOuterBom } = wire;

    // Fast path: cached or explicitly provided key descriptor
    const cached = options?.unityAesKey;
    if (cached !== undefined) {
      const validated = validateUnityAesDescriptor(cached, { requireEncoding: false });
      if (!validated.ok) {
        if (options?.logger) {
          safeLog(
            options.logger,
            'warn',
            '[UnityAesJsonSaveCodec] Ignoring invalid cached unityAesKey descriptor; falling back to key discovery',
            { reason: validated.reason }
          );
        }
      } else {
        const { keyBuf, ivBuf, descriptor: validDesc } = validated;
        const hit = tryFullDecryptAndParse(
          ciphertext,
          keyBuf,
          validDesc.algorithm,
          validDesc.ivMode,
          ivBuf ?? undefined
        );
        if (hit) {
          const descriptor: UnityAesKeyDescriptor = {
            keyHex: validDesc.keyHex,
            algorithm: validDesc.algorithm,
            ivMode: validDesc.ivMode,
            ...(validDesc.ivMode === 'fixed-iv' && validDesc.ivHex
              ? { ivHex: validDesc.ivHex }
              : {}),
            encoding,
            hasOuterBom,
            hasInnerBom: hit.hasInnerBom,
          };
          return finalizeDecoded(hit.parsed, hit.plainText, descriptor, options);
        }
      }
    }

    // Gather string literals from pre-supplied list or Unity binary/metadata
    let rawLiterals: readonly unknown[] = [];
    if (Array.isArray(options?.unityStringLiterals) && options.unityStringLiterals.length > 0) {
      rawLiterals = options.unityStringLiterals;
    } else if (typeof options?.exePath === 'string' && options.exePath.trim()) {
      try {
        rawLiterals = await extractUnityStringLiterals(
          options.exePath,
          options.fileSystem as IFileSystem | undefined,
          {
            signal: options.signal,
            logger: options.logger,
          }
        );
      } catch (extractErr: unknown) {
        if (extractErr instanceof Error && extractErr.name === 'AbortError') {
          throw extractErr;
        }
        throwIfCancelled(options?.signal, options?.shouldCancel);
        throw extractErr;
      }
      throwIfCancelled(options?.signal, options?.shouldCancel);
    }

    if (rawLiterals.length === 0) {
      throw new SaveCodecError(
        'No Unity string literals available to discover AES save key',
        'UNITY_AES_KEY_NOT_FOUND'
      );
    }

    const hit = await discoverUnityAesPayload(
      ciphertext,
      rawLiterals,
      tryFullDecryptAndParse,
      options
    );
    if (!hit) {
      throw new SaveCodecError(
        'Unable to discover AES key for Unity encrypted JSON save file',
        'UNITY_AES_KEY_NOT_FOUND'
      );
    }

    const descriptor: UnityAesKeyDescriptor = {
      keyHex: hit.keyHex,
      algorithm: hit.algorithm,
      ivMode: hit.ivMode,
      ...(hit.ivMode === 'fixed-iv' ? { ivHex: hit.ivHex } : {}),
      encoding: wire.encoding,
      hasOuterBom: wire.hasOuterBom,
      hasInnerBom: hit.hasInnerBom,
    };
    return finalizeDecoded(hit.parsed, hit.plainText, descriptor, options);
  }

  static encode(jsonData: any, context?: SaveCodecContext): Buffer {
    const attached =
      jsonData && typeof jsonData === 'object'
        ? ((jsonData as Record<symbol, unknown>)[UNITY_AES_JSON_WIRE_META] as
            | UnityAesJsonWireMeta
            | undefined)
        : undefined;
    const fallback = context?.options?.unityAesKey;
    const meta: UnityAesJsonWireMeta | undefined =
      attached ??
      (fallback !== undefined
        ? ({
            ...(fallback && typeof fallback === 'object' ? fallback : {}),
            hasOuterBom: Boolean(fallback?.hasOuterBom),
            hasInnerBom: Boolean(fallback?.hasInnerBom),
            lineEnding: '\n',
            indent: 2,
            trailingNewline: false,
          } as UnityAesJsonWireMeta)
        : undefined);

    if (!meta) {
      throw new SaveCodecError(
        'Missing Unity AES key metadata required to re-encode save file',
        'UNITY_AES_KEY_NOT_FOUND'
      );
    }

    const validated = validateUnityAesDescriptor(meta, { requireEncoding: true });
    if (!validated.ok) {
      throw new SaveCodecError(
        `Invalid Unity AES key metadata: ${validated.reason}`,
        'UNITY_AES_KEY_NOT_FOUND'
      );
    }
    const { keyBuf, ivBuf } = validated;

    let payloadToSerialize: unknown = jsonData;
    if (jsonData && typeof jsonData === 'object' && !Array.isArray(jsonData) && '_userMappings' in jsonData) {
      const { _userMappings: _ignored, ...rest } = jsonData as Record<string, unknown>;
      payloadToSerialize = rest;
    }

    let jsonText = stringifyUnityJsonWithNonFinite(payloadToSerialize, meta.indent);
    if (meta.lineEnding === '\r\n') {
      jsonText = jsonText.replace(/\r?\n/g, '\r\n');
    }
    if (meta.trailingNewline) {
      jsonText += meta.lineEnding;
    }
    if (meta.hasInnerBom === true) {
      jsonText = `\uFEFF${jsonText}`;
    }

    const plainBuf = Buffer.from(jsonText, 'utf8');
    let rawCiphertext: Buffer;
    if (meta.ivMode === 'prepended-iv') {
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv(meta.algorithm, keyBuf, iv);
      rawCiphertext = Buffer.concat([iv, cipher.update(plainBuf), cipher.final()]);
    } else if (meta.ivMode === 'fixed-iv') {
      const cipher = crypto.createCipheriv(meta.algorithm, keyBuf, ivBuf);
      rawCiphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    } else {
      const cipher = crypto.createCipheriv(meta.algorithm, keyBuf, null);
      rawCiphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    }

    if (meta.encoding === 'base64') {
      const b64Buf = Buffer.from(rawCiphertext.toString('base64'), 'utf8');
      if (meta.hasOuterBom === true) {
        return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b64Buf]);
      }
      return b64Buf;
    }
    return rawCiphertext;
  }
}
