import * as crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { SaveCodecOptions } from '../types.js';
import { safeLog } from './safe-log.js';
import type { UnityAesAlgorithm, UnityAesIvMode } from './unity-aes-json.js';
import { DEFAULT_MAX_LITERAL_BYTES } from './unity-string-extractor.js';

const DEFAULT_MAX_DISCOVERY_MS = 3_000;
const CANCEL_CHECK_INTERVAL = 256;
const IV_SCAN_YIELD_INTERVAL = 4_096;
const MAX_SINGLE_BLOCK_KEYS = 2_048;
const MAX_SINGLE_BLOCK_IVS = 2_048;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_KEY_RE = /^[0-9a-fA-F]+$/;
const ZERO_IV_16 = Buffer.alloc(16, 0);
const ZERO_IV_16_HEX = ZERO_IV_16.toString('hex');

interface DiscoveryBudgetState {
  timedOut: boolean;
}

interface IvCheckCounter {
  count: number;
}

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

function sanitizeUnityStringLiterals(raw: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const s = raw[i];
    if (
      typeof s !== 'string' ||
      s.length === 0 ||
      s.length > DEFAULT_MAX_LITERAL_BYTES ||
      Buffer.byteLength(s, 'utf8') > DEFAULT_MAX_LITERAL_BYTES
    ) {
      continue;
    }
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function hasNoIllegalControlBytes(buf: Buffer, end = buf.length): boolean {
  for (let i = 0; i < end; i += 1) {
    const b = buf[i];
    if (b === 0x7f) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return false;
  }
  return true;
}

function isPlausibleJsonPrefix(chunk: Buffer, isFinalBlock: boolean): boolean {
  if (chunk.length === 0) return false;
  let effectiveEnd = chunk.length;
  if (isFinalBlock) {
    const pad = chunk[chunk.length - 1];
    if (pad < 1 || pad > 16 || pad > chunk.length) {
      return false;
    }
    for (let p = chunk.length - pad; p < chunk.length; p += 1) {
      if (chunk[p] !== pad) {
        return false;
      }
    }
    effectiveEnd = chunk.length - pad;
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
  if (chunk[i] !== 0x7b) return false; // root must be JSON object '{'
  let k = i + 1;
  while (
    k < effectiveEnd &&
    (chunk[k] === 0x20 || chunk[k] === 0x09 || chunk[k] === 0x0a || chunk[k] === 0x0d)
  ) {
    k += 1;
  }
  if (k < effectiveEnd) {
    if (chunk[k] !== 0x22 && chunk[k] !== 0x7d) return false;
  } else if (isFinalBlock) {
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

function isPlausibleCbcTail(
  pTailBlock: Buffer,
  p1Scratch: Buffer,
  blockCount: number,
  ciphertext: Buffer,
  keyBuf: Buffer,
  cbcAlg: UnityAesAlgorithm
): boolean {
  const pad = pTailBlock[15];
  if (pad < 1 || pad > 16) return false;
  const effectiveEnd = 16 - pad;
  for (let p = effectiveEnd; p < 16; p += 1) {
    if (pTailBlock[p] !== pad) return false;
  }
  if (!hasNoIllegalControlBytes(pTailBlock, effectiveEnd)) return false;

  let lastNonWs = effectiveEnd - 1;
  while (
    lastNonWs >= 0 &&
    (pTailBlock[lastNonWs] === 0x20 ||
      pTailBlock[lastNonWs] === 0x09 ||
      pTailBlock[lastNonWs] === 0x0a ||
      pTailBlock[lastNonWs] === 0x0d)
  ) {
    lastNonWs -= 1;
  }

  if (lastNonWs >= 0) {
    const closer = pTailBlock[lastNonWs];
    if (closer !== 0x7d && closer !== 0x5d) return false;
    if (blockCount >= 3 && !hasNoIllegalControlBytes(p1Scratch)) return false;
    return true;
  }

  // Whitespace-only tail or full-block padding (pad === 16)
  if (blockCount === 2) {
    return true;
  }

  if (!hasNoIllegalControlBytes(p1Scratch)) return false;

  let prevBlock: Buffer;
  if (blockCount === 3) {
    prevBlock = p1Scratch;
  } else {
    const cPrev2 = ciphertext.subarray(ciphertext.length - 48, ciphertext.length - 32);
    const cPrev1 = ciphertext.subarray(ciphertext.length - 32, ciphertext.length - 16);
    const prevDec = crypto.createDecipheriv(cbcAlg, keyBuf, cPrev2);
    prevDec.setAutoPadding(false);
    prevBlock = prevDec.update(cPrev1);
    if (!hasNoIllegalControlBytes(prevBlock)) return false;
  }

  let prevLastNonWs = 15;
  while (
    prevLastNonWs >= 0 &&
    (prevBlock[prevLastNonWs] === 0x20 ||
      prevBlock[prevLastNonWs] === 0x09 ||
      prevBlock[prevLastNonWs] === 0x0a ||
      prevBlock[prevLastNonWs] === 0x0d)
  ) {
    prevLastNonWs -= 1;
  }
  if (prevLastNonWs >= 0) {
    const closer = prevBlock[prevLastNonWs];
    if (closer !== 0x7d && closer !== 0x5d) return false;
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

async function buildTierAIvs(
  literals: readonly string[],
  seenIvHex: Set<string>,
  startTime: number,
  maxDurationMs: number,
  state: DiscoveryBudgetState,
  options?: SaveCodecOptions
): Promise<Buffer[]> {
  const ivs: Buffer[] = [];
  const tryAddIv = (buf: Buffer): void => {
    if (buf.length !== 16) return;
    const hex = buf.toString('hex');
    if (seenIvHex.has(hex)) return;
    seenIvHex.add(hex);
    ivs.push(buf);
  };

  let processed = 0;
  for (const s of literals) {
    processed += 1;
    if ((processed & (CANCEL_CHECK_INTERVAL - 1)) === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      throwIfCancelled(options?.signal, options?.shouldCancel);
      if (performance.now() - startTime > maxDurationMs) {
        state.timedOut = true;
        return ivs;
      }
    }

    const u8 = Buffer.from(s, 'utf8');
    if (u8.length === 16) {
      tryAddIv(u8);
    } else if (u8.length >= 1 && u8.length < 16) {
      const pad16 = Buffer.alloc(16);
      u8.copy(pad16);
      tryAddIv(pad16);
    }
    if (s.length >= 16) {
      const sub16 = Buffer.from(s.slice(0, 16), 'utf8');
      if (sub16.length === 16) {
        tryAddIv(sub16);
      }
    }
    if (s.length === 24 && BASE64_BODY_RE.test(s)) {
      tryAddIv(Buffer.from(s, 'base64'));
    }
    if (s.length === 32 && HEX_KEY_RE.test(s)) {
      tryAddIv(Buffer.from(s, 'hex'));
    }
    if (s.length === 8) {
      tryAddIv(Buffer.from(s, 'utf16le'));
    }
  }

  return ivs;
}

async function buildTierBIvs(
  literals: readonly string[],
  seenIvHex: Set<string>,
  startTime: number,
  maxDurationMs: number,
  state: DiscoveryBudgetState,
  options?: SaveCodecOptions
): Promise<Buffer[]> {
  const ivs: Buffer[] = [];
  const tryAddIv = (buf: Buffer): void => {
    if (buf.length !== 16) return;
    const hex = buf.toString('hex');
    if (seenIvHex.has(hex)) return;
    seenIvHex.add(hex);
    ivs.push(buf);
  };

  let processed = 0;
  for (const s of literals) {
    processed += 1;
    if ((processed & (CANCEL_CHECK_INTERVAL - 1)) === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      throwIfCancelled(options?.signal, options?.shouldCancel);
      if (performance.now() - startTime > maxDurationMs) {
        state.timedOut = true;
        return ivs;
      }
    }

    const u8 = Buffer.from(s, 'utf8');
    tryAddIv(crypto.createHash('md5').update(u8).digest());
    tryAddIv(crypto.createHash('sha256').update(u8).digest().subarray(0, 16));
  }

  return ivs;
}

function buildSingleBlockTier1Candidates(literals: readonly string[]): {
  keys: Buffer[];
  ivs: Buffer[];
} {
  const keys: Buffer[] = [];
  const ivs: Buffer[] = [];
  const seenKeys = new Set<string>();
  const seenIvs = new Set<string>([ZERO_IV_16_HEX]);

  const tryAddKey = (buf: Buffer): void => {
    if (keys.length >= MAX_SINGLE_BLOCK_KEYS) return;
    if (buf.length !== 16 && buf.length !== 24 && buf.length !== 32) return;
    const hex = buf.toString('hex');
    if (seenKeys.has(hex)) return;
    seenKeys.add(hex);
    keys.push(buf);
  };

  const tryAddIv = (buf: Buffer): void => {
    if (ivs.length >= MAX_SINGLE_BLOCK_IVS) return;
    if (buf.length !== 16) return;
    const hex = buf.toString('hex');
    if (seenIvs.has(hex)) return;
    seenIvs.add(hex);
    ivs.push(buf);
  };

  for (const s of literals) {
    if (keys.length >= MAX_SINGLE_BLOCK_KEYS && ivs.length >= MAX_SINGLE_BLOCK_IVS) {
      break;
    }

    const u8 = Buffer.from(s, 'utf8');
    if (keys.length < MAX_SINGLE_BLOCK_KEYS) {
      if (u8.length === 16 || u8.length === 24 || u8.length === 32) {
        tryAddKey(u8);
      }
      if (s.length >= 16) {
        const sub16 = Buffer.from(s.slice(0, 16), 'utf8');
        if (sub16.length === 16) {
          tryAddKey(sub16);
        }
      }
      if (s.length >= 32) {
        const sub32 = Buffer.from(s.slice(0, 32), 'utf8');
        if (sub32.length === 32) {
          tryAddKey(sub32);
        }
      }
    }

    if (ivs.length < MAX_SINGLE_BLOCK_IVS) {
      if (u8.length === 16) {
        tryAddIv(u8);
      } else if (u8.length >= 1 && u8.length < 16) {
        const pad16 = Buffer.alloc(16);
        u8.copy(pad16);
        tryAddIv(pad16);
      }
      if (s.length >= 16) {
        const sub16 = Buffer.from(s.slice(0, 16), 'utf8');
        if (sub16.length === 16) {
          tryAddIv(sub16);
        }
      }
      if (s.length === 24 && BASE64_BODY_RE.test(s)) {
        tryAddIv(Buffer.from(s, 'base64'));
      }
      if (s.length === 32 && HEX_KEY_RE.test(s)) {
        tryAddIv(Buffer.from(s, 'hex'));
      }
      if (s.length === 8) {
        tryAddIv(Buffer.from(s, 'utf16le'));
      }
    }
  }

  return { keys, ivs };
}

async function scanFixedIvs(
  ciphertext: Buffer,
  keyBuf: Buffer,
  cbcAlg: UnityAesAlgorithm,
  d0: Buffer,
  ivs: readonly Buffer[],
  isFinalBlock: boolean,
  xorBlock: Buffer,
  tryDecrypt: UnityAesTryDecryptFn,
  ivCheckState: IvCheckCounter,
  startTime: number,
  maxDurationMs: number,
  state: DiscoveryBudgetState,
  options?: SaveCodecOptions
): Promise<UnityAesDiscoveryHit | null> {
  if (state.timedOut) return null;

  for (let i = 0; i < ivs.length; i += 1) {
    ivCheckState.count += 1;
    if ((ivCheckState.count & (IV_SCAN_YIELD_INTERVAL - 1)) === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      throwIfCancelled(options?.signal, options?.shouldCancel);
      if (performance.now() - startTime > maxDurationMs) {
        state.timedOut = true;
        return null;
      }
    }

    const ivBuf = ivs[i];
    for (let b = 0; b < 16; b += 1) {
      xorBlock[b] = d0[b] ^ ivBuf[b];
    }

    if (isPlausibleJsonPrefix(xorBlock, isFinalBlock)) {
      const hit = tryDecrypt(ciphertext, keyBuf, cbcAlg, 'fixed-iv', ivBuf);
      if (hit) {
        return {
          ...hit,
          keyHex: keyBuf.toString('hex'),
          algorithm: cbcAlg,
          ivMode: 'fixed-iv',
          ivHex: ivBuf.toString('hex'),
        };
      }
      throwIfCancelled(options?.signal, options?.shouldCancel);
      if (performance.now() - startTime > maxDurationMs) {
        state.timedOut = true;
        return null;
      }
    }
  }

  return null;
}

export async function discoverUnityAesPayload(
  ciphertext: Buffer,
  rawLiterals: readonly unknown[],
  tryDecrypt: UnityAesTryDecryptFn,
  options?: SaveCodecOptions
): Promise<UnityAesDiscoveryHit | null> {
  const literals = sanitizeUnityStringLiterals(rawLiterals);
  if (literals.length === 0) {
    return null;
  }

  const maxDurationMs =
    typeof options?.maxUnityAesDiscoveryMs === 'number' &&
    Number.isFinite(options.maxUnityAesDiscoveryMs) &&
    options.maxUnityAesDiscoveryMs > 0
      ? options.maxUnityAesDiscoveryMs
      : DEFAULT_MAX_DISCOVERY_MS;

  const startTime = performance.now();
  const state: DiscoveryBudgetState = { timedOut: false };
  const ivCheckState: IvCheckCounter = { count: 0 };
  const xorBlock = Buffer.allocUnsafe(16);
  let keysChecked = 0;

  if (ciphertext.length >= 32) {
    const blockCount = ciphertext.length / 16; // exact integer >= 2
    const c0 = ciphertext.subarray(0, 16);
    const c1 = ciphertext.subarray(16, 32);
    const cPrevTail = ciphertext.subarray(ciphertext.length - 32, ciphertext.length - 16);
    const cTail = ciphertext.subarray(ciphertext.length - 16);
    const probeBlocks =
      blockCount === 2 ? Buffer.concat([c0, c1]) : Buffer.concat([c0, c1, cTail]);
    const p1Scratch = Buffer.allocUnsafe(16);
    const pTailScratch = Buffer.allocUnsafe(16);

    let seenIvHex: Set<string> | null = null;
    let tierAIvs: Buffer[] | null = null;
    let tierBIvs: Buffer[] | null = null;

    for (const keyBuf of generateCandidateKeys(literals)) {
      keysChecked += 1;
      if ((keysChecked & (CANCEL_CHECK_INTERVAL - 1)) === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        throwIfCancelled(options?.signal, options?.shouldCancel);
        if (performance.now() - startTime > maxDurationMs) {
          state.timedOut = true;
          break;
        }
      }

      const bits = keyBuf.length * 8;
      const cbcAlg = `aes-${bits}-cbc` as UnityAesAlgorithm;
      const ecbAlg = `aes-${bits}-ecb` as UnityAesAlgorithm;

      const ecbProbe = crypto.createDecipheriv(ecbAlg, keyBuf, null);
      ecbProbe.setAutoPadding(false);
      const probed = ecbProbe.update(probeBlocks);
      const d0 = probed.subarray(0, 16);
      for (let b = 0; b < 16; b += 1) {
        p1Scratch[b] = probed[16 + b] ^ c0[b];
      }

      // Step 1a: prepended-iv CBC using p1Scratch
      if (isPlausibleJsonPrefix(p1Scratch, blockCount === 2)) {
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

      // Step 1b: ECB ('none') using d0
      if (isPlausibleJsonPrefix(d0, false)) {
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

      // Step 2: fixed-iv CBC tail check
      let pTailBlock: Buffer;
      if (blockCount === 2) {
        pTailBlock = p1Scratch;
      } else {
        for (let b = 0; b < 16; b += 1) {
          pTailScratch[b] = probed[32 + b] ^ cPrevTail[b];
        }
        pTailBlock = pTailScratch;
      }

      if (!isPlausibleCbcTail(pTailBlock, p1Scratch, blockCount, ciphertext, keyBuf, cbcAlg)) {
        continue;
      }

      // Step 3: fixed-iv XOR scan reusing d0 directly (zero extra decipher)
      // 3a. Direct O(1) keyBuf.subarray(0, 16)
      const keyIv = keyBuf.subarray(0, 16);
      for (let b = 0; b < 16; b += 1) {
        xorBlock[b] = d0[b] ^ keyIv[b];
      }
      if (isPlausibleJsonPrefix(xorBlock, false)) {
        const hit = tryDecrypt(ciphertext, keyBuf, cbcAlg, 'fixed-iv', keyIv);
        if (hit) {
          return {
            ...hit,
            keyHex: keyBuf.toString('hex'),
            algorithm: cbcAlg,
            ivMode: 'fixed-iv',
            ivHex: keyIv.toString('hex'),
          };
        }
        throwIfCancelled(options?.signal, options?.shouldCancel);
        if (performance.now() - startTime > maxDurationMs) {
          state.timedOut = true;
          break;
        }
      }

      // 3b. Direct O(1) ZERO_IV_16 (d0 ^ 0 === d0)
      if (isPlausibleJsonPrefix(d0, false)) {
        const hit = tryDecrypt(ciphertext, keyBuf, cbcAlg, 'fixed-iv', ZERO_IV_16);
        if (hit) {
          return {
            ...hit,
            keyHex: keyBuf.toString('hex'),
            algorithm: cbcAlg,
            ivMode: 'fixed-iv',
            ivHex: ZERO_IV_16_HEX,
          };
        }
        throwIfCancelled(options?.signal, options?.shouldCancel);
        if (performance.now() - startTime > maxDurationMs) {
          state.timedOut = true;
          break;
        }
      }

      // 3c. Lazy Tier-A IV table + cooperative scan
      if (tierAIvs === null) {
        if (seenIvHex === null) {
          seenIvHex = new Set<string>([ZERO_IV_16_HEX]);
        }
        const builtA = await buildTierAIvs(
          literals,
          seenIvHex,
          startTime,
          maxDurationMs,
          state,
          options
        );
        if (state.timedOut) break;
        tierAIvs = builtA;
      }

      const tierAHit = await scanFixedIvs(
        ciphertext,
        keyBuf,
        cbcAlg,
        d0,
        tierAIvs,
        false,
        xorBlock,
        tryDecrypt,
        ivCheckState,
        startTime,
        maxDurationMs,
        state,
        options
      );
      if (tierAHit) return tierAHit;
      if (state.timedOut) break;

      // 3d. Lazy Tier-B IV table (MD5 / SHA-256[0..16]) + cooperative scan
      if (tierBIvs === null) {
        if (seenIvHex === null) {
          seenIvHex = new Set<string>([ZERO_IV_16_HEX]);
        }
        const builtB = await buildTierBIvs(
          literals,
          seenIvHex,
          startTime,
          maxDurationMs,
          state,
          options
        );
        if (state.timedOut) break;
        tierBIvs = builtB;
        seenIvHex.clear();
        seenIvHex = null;
      }

      const tierBHit = await scanFixedIvs(
        ciphertext,
        keyBuf,
        cbcAlg,
        d0,
        tierBIvs,
        false,
        xorBlock,
        tryDecrypt,
        ivCheckState,
        startTime,
        maxDurationMs,
        state,
        options
      );
      if (tierBHit) return tierBHit;
      if (state.timedOut) break;
    }
  } else {
    // Single-block discovery (ciphertext.length === 16): two-pass structure
    // Pass 1: O(K) uncapped ECB + direct keyBuf.subarray(0, 16) fixed-IV
    for (const keyBuf of generateCandidateKeys(literals)) {
      keysChecked += 1;
      if ((keysChecked & (CANCEL_CHECK_INTERVAL - 1)) === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        throwIfCancelled(options?.signal, options?.shouldCancel);
        if (performance.now() - startTime > maxDurationMs) {
          state.timedOut = true;
          break;
        }
      }

      const bits = keyBuf.length * 8;
      const cbcAlg = `aes-${bits}-cbc` as UnityAesAlgorithm;
      const ecbAlg = `aes-${bits}-ecb` as UnityAesAlgorithm;

      const ecbProbe = crypto.createDecipheriv(ecbAlg, keyBuf, null);
      ecbProbe.setAutoPadding(false);
      const ecbChunk = ecbProbe.update(ciphertext);

      // 1. ECB ('none') — mathematically covers zero16 on a single 16B block
      if (isPlausibleJsonPrefix(ecbChunk, true)) {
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

      // 2. Direct O(1) keyBuf.subarray(0, 16) fixed-IV
      const keyIv = keyBuf.subarray(0, 16);
      for (let b = 0; b < 16; b += 1) {
        xorBlock[b] = ecbChunk[b] ^ keyIv[b];
      }
      if (isPlausibleJsonPrefix(xorBlock, true)) {
        const hit = tryDecrypt(ciphertext, keyBuf, cbcAlg, 'fixed-iv', keyIv);
        if (hit) {
          return {
            ...hit,
            keyHex: keyBuf.toString('hex'),
            algorithm: cbcAlg,
            ivMode: 'fixed-iv',
            ivHex: keyIv.toString('hex'),
          };
        }
      }
    }

    // Pass 2: bounded Tier-1 key/IV fallback ONLY when Pass 1 misses without timing out
    if (!state.timedOut) {
      throwIfCancelled(options?.signal, options?.shouldCancel);
      if (performance.now() - startTime > maxDurationMs) {
        state.timedOut = true;
      } else {
        const { keys: tier1Keys, ivs: tier1Ivs } = buildSingleBlockTier1Candidates(literals);
        if (tier1Ivs.length > 0) {
          for (const keyBuf of tier1Keys) {
            keysChecked += 1;
            const bits = keyBuf.length * 8;
            const cbcAlg = `aes-${bits}-cbc` as UnityAesAlgorithm;
            const ecbAlg = `aes-${bits}-ecb` as UnityAesAlgorithm;
            const ecbProbe = crypto.createDecipheriv(ecbAlg, keyBuf, null);
            ecbProbe.setAutoPadding(false);
            const d0 = ecbProbe.update(ciphertext);

            const hit = await scanFixedIvs(
              ciphertext,
              keyBuf,
              cbcAlg,
              d0,
              tier1Ivs,
              true,
              xorBlock,
              tryDecrypt,
              ivCheckState,
              startTime,
              maxDurationMs,
              state,
              options
            );
            if (hit) return hit;
            if (state.timedOut) break;
          }
        }
      }
    }
  }

  if (state.timedOut && options?.logger) {
    safeLog(
      options.logger,
      'warn',
      '[UnityAesJsonSaveCodec] AES key/IV discovery exceeded time budget',
      {
        elapsedMs: Math.round(performance.now() - startTime),
        maxDurationMs,
        keysChecked,
        ivsChecked: ivCheckState.count,
        ciphertextBytes: ciphertext.length,
      }
    );
  }

  return null;
}
