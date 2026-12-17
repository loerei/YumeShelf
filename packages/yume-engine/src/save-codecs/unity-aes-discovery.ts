import * as crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { SaveCodecOptions } from '../types.js';
import type { UnityAesAlgorithm, UnityAesIvMode } from './unity-aes-json.js';

const DEFAULT_MAX_DISCOVERY_MS = 3_000;
const CANCEL_CHECK_INTERVAL = 256;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_KEY_RE = /^[0-9a-fA-F]+$/;

export interface UnityAesDecryptedPayload {
  readonly parsed: Record<string, unknown>;
  readonly plainText: string;
  readonly hasInnerBom: boolean;
}

export type UnityAesTryDecryptFn = (
  ciphertext: Buffer,
  key: Buffer,
  algorithm: UnityAesAlgorithm,
  ivMode: UnityAesIvMode,
  fixedIv?: Buffer
) => UnityAesDecryptedPayload | null;

export type UnityAesDiscoveryHit =
  | (UnityAesDecryptedPayload & {
      readonly keyHex: string;
      readonly algorithm: UnityAesAlgorithm;
      readonly ivMode: 'fixed-iv';
      readonly ivHex: string;
    })
  | (UnityAesDecryptedPayload & {
      readonly keyHex: string;
      readonly algorithm: UnityAesAlgorithm;
      readonly ivMode: 'prepended-iv' | 'none';
      readonly ivHex?: undefined;
    });

export function createAbortError(message = 'Operation aborted', cause?: unknown): Error {
  const err = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  err.name = 'AbortError';
  return err;
}

export function throwIfCancelled(signal?: AbortSignal, shouldCancel?: () => boolean): void {
  if (signal?.aborted) {
    if (signal.reason instanceof Error && signal.reason.name === 'AbortError') {
      throw signal.reason;
    }
    throw createAbortError('Operation aborted', signal.reason);
  }
  if (shouldCancel?.()) {
    throw createAbortError();
  }
}

function isPlausibleJsonPrefix(chunk: Buffer, isFinalBlock: boolean): boolean {
  if (chunk.length === 0) return false;
  let effectiveEnd = chunk.length;
  if (isFinalBlock) {
    const pad = chunk[chunk.length - 1];
    if (pad >= 1 && pad <= 16 && pad <= chunk.length) {
      let validPad = true;
      for (let p = chunk.length - pad; p < chunk.length; p += 1) {
        if (chunk[p] !== pad) {
          validPad = false;
          break;
        }
      }
      if (validPad) {
        effectiveEnd = chunk.length - pad;
      }
    }
  }
  let i = 0;
  // Optional UTF-8 BOM
  if (effectiveEnd >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
    i = 3;
  }
  while (
    i < effectiveEnd &&
    (chunk[i] === 0x20 || chunk[i] === 0x09 || chunk[i] === 0x0a || chunk[i] === 0x0d)
  ) {
    i += 1;
  }
  if (i >= effectiveEnd) return false;
  const first = chunk[i];
  if (first !== 0x7b && first !== 0x5b) {
    return false;
  }

  // Reject ASCII control characters (except \t, \n, \r) while allowing multibyte UTF-8
  for (let j = i; j < effectiveEnd; j += 1) {
    const b = chunk[j];
    if (b === 0x7f) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return false;
  }
  return true;
}

function* generateCandidateKeys(literals: readonly string[]): Generator<Buffer> {
  const seen = new Set<string>();
  const tryEmit = (buf: Buffer): Buffer | null => {
    if (buf.length !== 16 && buf.length !== 24 && buf.length !== 32) return null;
    const hex = buf.toString('hex');
    if (seen.has(hex)) return null;
    seen.add(hex);
    return buf;
  };

  // Tier 1: Fast direct UTF-8 (exact 16/24/32B + prefix 16/32B, e.g. PASSWORD.Substring(0, 16))
  for (const s of literals) {
    const u8 = Buffer.from(s, 'utf8');
    if (u8.length === 16 || u8.length === 24 || u8.length === 32) {
      const out = tryEmit(u8);
      if (out) yield out;
    }
    if (s.length >= 16) {
      const sub16 = Buffer.from(s.slice(0, 16), 'utf8');
      if (sub16.length === 16) {
        const out = tryEmit(sub16);
        if (out) yield out;
      }
    }
    if (s.length >= 32) {
      const sub32 = Buffer.from(s.slice(0, 32), 'utf8');
      if (sub32.length === 32) {
        const out = tryEmit(sub32);
        if (out) yield out;
      }
    }
  }

  // Tier 2: Encoded & padded representations (Base64, Hex, zero-pad 16B, UTF-16LE)
  for (const s of literals) {
    if ((s.length === 24 || s.length === 32 || s.length === 44) && BASE64_BODY_RE.test(s)) {
      const b64 = Buffer.from(s, 'base64');
      const out = tryEmit(b64);
      if (out) yield out;
    }
    if ((s.length === 32 || s.length === 48 || s.length === 64) && HEX_KEY_RE.test(s)) {
      const out = tryEmit(Buffer.from(s, 'hex'));
      if (out) yield out;
    }
    const u8 = Buffer.from(s, 'utf8');
    if (u8.length >= 1 && u8.length < 16) {
      const pad16 = Buffer.alloc(16);
      u8.copy(pad16);
      const out = tryEmit(pad16);
      if (out) yield out;
    }
    if (s.length === 8 || s.length === 12 || s.length === 16) {
      const out = tryEmit(Buffer.from(s, 'utf16le'));
      if (out) yield out;
    }
  }

  // Tier 3: Hash derivations (MD5 16B, SHA-256 32B, SHA-256 first 16B)
  for (const s of literals) {
    const u8 = Buffer.from(s, 'utf8');
    const md5 = tryEmit(crypto.createHash('md5').update(u8).digest());
    if (md5) yield md5;
    const sha256 = crypto.createHash('sha256').update(u8).digest();
    const sha32 = tryEmit(sha256);
    if (sha32) yield sha32;
    const sha16 = tryEmit(sha256.subarray(0, 16));
    if (sha16) yield sha16;
  }
}

export async function discoverUnityAesPayload(
  ciphertext: Buffer,
  rawLiterals: readonly string[],
  tryDecrypt: UnityAesTryDecryptFn,
  options?: SaveCodecOptions
): Promise<UnityAesDiscoveryHit | null> {
  const maxDurationMs =
    typeof options?.maxUnityAesDiscoveryMs === 'number' &&
    Number.isFinite(options.maxUnityAesDiscoveryMs) &&
    options.maxUnityAesDiscoveryMs > 0
      ? options.maxUnityAesDiscoveryMs
      : DEFAULT_MAX_DISCOVERY_MS;

  const c0 = ciphertext.subarray(0, 16);
  const c1Block = ciphertext.subarray(16, 32);
  const c1IsFinal = ciphertext.length === 32;
  const ecbBlock = ciphertext.subarray(0, 16);
  const ecbIsFinal = ciphertext.length === 16;
  const startTime = performance.now();
  let checked = 0;

  for (const keyBuf of generateCandidateKeys(rawLiterals)) {
    checked += 1;
    if ((checked & (CANCEL_CHECK_INTERVAL - 1)) === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      throwIfCancelled(options?.signal, options?.shouldCancel);
      if (performance.now() - startTime > maxDurationMs) {
        break;
      }
    }

    const bits = keyBuf.length * 8;
    const cbcAlg = `aes-${bits}-cbc` as UnityAesAlgorithm;
    const ecbAlg = `aes-${bits}-ecb` as UnityAesAlgorithm;

    // 1. CBC with prepended 16B IV (probe block 0 only so PKCS7 padding on short payloads never trips filter)
    if (ciphertext.length >= 32) {
      const cbcProbe = crypto.createDecipheriv(cbcAlg, keyBuf, c0);
      cbcProbe.setAutoPadding(false);
      const cbcChunk = cbcProbe.update(c1Block);
      if (isPlausibleJsonPrefix(cbcChunk, c1IsFinal)) {
        const hit = tryDecrypt(ciphertext, keyBuf, cbcAlg, 'prepended-iv');
        if (hit) {
          return {
            ...hit,
            keyHex: keyBuf.toString('hex'),
            algorithm: cbcAlg,
            ivMode: 'prepended-iv',
          };
        }
      }
    }

    // 2. ECB (no IV)
    const ecbProbe = crypto.createDecipheriv(ecbAlg, keyBuf, null);
    ecbProbe.setAutoPadding(false);
    const ecbChunk = ecbProbe.update(ecbBlock);
    if (isPlausibleJsonPrefix(ecbChunk, ecbIsFinal)) {
      const hit = tryDecrypt(ciphertext, keyBuf, ecbAlg, 'none');
      if (hit) {
        return {
          ...hit,
          keyHex: keyBuf.toString('hex'),
          algorithm: ecbAlg,
          ivMode: 'none',
        };
      }
    }
  }

  return null;
}
