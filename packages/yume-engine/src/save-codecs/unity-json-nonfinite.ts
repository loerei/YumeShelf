import * as crypto from 'node:crypto';
import { SaveCodecError } from './errors.js';
import { safeJsonParse } from './sanitize.js';

export interface UnityNonFiniteJsonOptions {
  readonly generateNonce?: () => string;
}

const NONCE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CUSTOM_NONCE_ATTEMPTS = 16;
const MAX_NONCE_ATTEMPTS = 8;

function createNonceSupplier(customGenerator?: () => string): () => string | null {
  let customAttempts = 0;
  let csprngAttempts = 0;

  return () => {
    if (typeof customGenerator === 'function') {
      while (customAttempts < MAX_CUSTOM_NONCE_ATTEMPTS) {
        customAttempts += 1;
        const candidate = customGenerator();
        if (typeof candidate === 'string' && NONCE_PATTERN.test(candidate)) {
          return candidate;
        }
      }
    }

    if (csprngAttempts < MAX_NONCE_ATTEMPTS) {
      csprngAttempts += 1;
      return crypto.randomBytes(16).toString('hex');
    }

    return null;
  };
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isValueDelimiterOrEof(text: string, pos: number): boolean {
  let j = pos;
  while (j < text.length && isJsonWhitespace(text.charCodeAt(j))) {
    j += 1;
  }
  if (j >= text.length) {
    return true;
  }
  const nextCode = text.charCodeAt(j);
  // ',', '}', ']' — explicitly rejects ':' so object keys like { Infinity : 1 } are never rewritten
  return nextCode === 0x2c || nextCode === 0x7d || nextCode === 0x5d;
}

export function parseUnityJsonWithNonFinite(
  text: string,
  options?: UnityNonFiniteJsonOptions
): unknown {
  try {
    return safeJsonParse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    if (typeof text !== 'string' || (!text.includes('Infinity') && !text.includes('NaN'))) {
      throw err;
    }

    const nextNonce = createNonceSupplier(options?.generateNonce);
    let nonce: string;
    while (true) {
      const candidate = nextNonce();
      if (candidate === null) {
        throw new SaveCodecError(
          'Failed to allocate collision-free non-finite JSON sentinel',
          'PARSE_FAILED'
        );
      }
      if (!text.includes(`__YUME_NF_${candidate}_`)) {
        nonce = candidate;
        break;
      }
    }

    const infValue = `__YUME_NF_${nonce}_INF__`;
    const ninfValue = `__YUME_NF_${nonce}_NINF__`;
    const nanValue = `__YUME_NF_${nonce}_NAN__`;
    const infSentinel = `"${infValue}"`;
    const ninfSentinel = `"${ninfValue}"`;
    const nanSentinel = `"${nanValue}"`;

    const chunks: string[] = [];
    let lastCopy = 0;
    let replacedCount = 0;
    let inString = false;
    let prevToken = '';

    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (inString) {
        if (code === 0x5c) {
          // '\\' — skip escaped character
          i += 1;
        } else if (code === 0x22) {
          // '"'
          inString = false;
          prevToken = '"';
        }
        continue;
      }

      if (isJsonWhitespace(code)) {
        continue;
      }

      if (code === 0x22) {
        // '"'
        inString = true;
        continue;
      }

      if (prevToken === '' || prevToken === ':' || prevToken === '[' || prevToken === ',') {
        let matchedLen = 0;
        let sentinel = '';

        if (code === 0x49 && text.startsWith('Infinity', i)) {
          matchedLen = 8;
          sentinel = infSentinel;
        } else if (code === 0x2d && text.startsWith('-Infinity', i)) {
          matchedLen = 9;
          sentinel = ninfSentinel;
        } else if (code === 0x4e && text.startsWith('NaN', i)) {
          matchedLen = 3;
          sentinel = nanSentinel;
        }

        if (matchedLen > 0 && isValueDelimiterOrEof(text, i + matchedLen)) {
          chunks.push(text.slice(lastCopy, i), sentinel);
          lastCopy = i + matchedLen;
          replacedCount += 1;
          prevToken = '"';
          i += matchedLen - 1;
          continue;
        }
      }

      prevToken = text[i];
    }

    if (replacedCount === 0) {
      throw err;
    }

    if (lastCopy < text.length) {
      chunks.push(text.slice(lastCopy));
    }
    const rewritten = chunks.join('');
    const parsed: unknown = safeJsonParse(rewritten);

    const restoreScalar = (val: unknown): unknown => {
      if (val === infValue) return Number.POSITIVE_INFINITY;
      if (val === ninfValue) return Number.NEGATIVE_INFINITY;
      if (val === nanValue) return Number.NaN;
      return val;
    };

    if (parsed === null || typeof parsed !== 'object') {
      return restoreScalar(parsed);
    }

    const visited = new WeakSet<object>();
    const stack: object[] = [parsed];
    visited.add(parsed);

    while (stack.length > 0) {
      const current = stack.pop()!;
      if (Array.isArray(current)) {
        for (let i = 0; i < current.length; i += 1) {
          const elem = current[i];
          if (typeof elem === 'string') {
            const restored = restoreScalar(elem);
            if (restored !== elem) {
              current[i] = restored;
            }
          } else if (elem !== null && typeof elem === 'object' && !visited.has(elem)) {
            visited.add(elem);
            stack.push(elem);
          }
        }
      } else {
        const record = current as Record<string, unknown>;
        const keys = Object.keys(record);
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i];
          const val = record[key];
          if (typeof val === 'string') {
            const restored = restoreScalar(val);
            if (restored !== val) {
              record[key] = restored;
            }
          } else if (val !== null && typeof val === 'object' && !visited.has(val)) {
            visited.add(val);
            stack.push(val);
          }
        }
      }
    }

    return parsed;
  }
}

export function stringifyUnityJsonWithNonFinite(
  value: unknown,
  indent?: number | string | null,
  options?: UnityNonFiniteJsonOptions
): string {
  const nextNonce = createNonceSupplier(options?.generateNonce);
  const space = indent ?? undefined;

  while (true) {
    const nonce = nextNonce();
    if (nonce === null) {
      throw new SaveCodecError(
        'Failed to allocate collision-free non-finite JSON sentinel',
        'PARSE_FAILED'
      );
    }

    const sentinelPrefix = `__YUME_NF_${nonce}_`;
    const infSentinel = `${sentinelPrefix}INF__`;
    const ninfSentinel = `${sentinelPrefix}NINF__`;
    const nanSentinel = `${sentinelPrefix}NAN__`;

    let hasNonFinite = false;
    let hasInf = false;
    let hasNinf = false;
    let hasNan = false;
    let sawCollision = false;

    const replacer = (key: string, val: unknown): unknown => {
      if (key.includes(sentinelPrefix)) {
        sawCollision = true;
      }
      if (typeof val === 'number' && !Number.isFinite(val)) {
        hasNonFinite = true;
        if (Number.isNaN(val)) {
          hasNan = true;
          return nanSentinel;
        }
        if (val > 0) {
          hasInf = true;
          return infSentinel;
        }
        hasNinf = true;
        return ninfSentinel;
      }
      if (typeof val === 'string' && val.includes(sentinelPrefix)) {
        sawCollision = true;
      }
      return val;
    };

    const serialized = JSON.stringify(value, replacer, space);
    if (typeof serialized !== 'string') {
      throw new SaveCodecError('Save payload is not JSON-serializable', 'PARSE_FAILED');
    }

    if (hasNonFinite && sawCollision) {
      continue;
    }

    if (!hasNonFinite) {
      return serialized;
    }

    let output = serialized;
    if (hasInf) {
      output = output.replaceAll(`"${infSentinel}"`, 'Infinity');
    }
    if (hasNinf) {
      output = output.replaceAll(`"${ninfSentinel}"`, '-Infinity');
    }
    if (hasNan) {
      output = output.replaceAll(`"${nanSentinel}"`, 'NaN');
    }
    return output;
  }
}
