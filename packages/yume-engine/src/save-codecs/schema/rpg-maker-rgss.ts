import type { EngineLogger, SaveMetadataDto } from '../../types.js';
import { SaveCodecError } from '../errors.js';
import { RGSS_WIRE_META, type RpgMakerRgssWireMeta, unwrapRubyScalar } from '../rpg-maker-rgss.js';
import {
  RubyFloat,
  RubyHash,
  RubyInteger,
  RubyObject,
  RubyRegexp,
  RubyStruct,
  decodeRubyStringValue,
} from '../ruby-marshal.js';
import { safeLog } from '../safe-log.js';
import { inferScalarTargetType, isDangerousKey, isPlainObject, normalizeScalarValue } from '../sanitize.js';
import type { AddSaveFieldFn, SynthesizeMetadataCatalogFn } from './index.js';

const MAX_RGSS_SCHEMA_DEPTH = 64;
const MAX_RGSS_SCHEMA_VISITS = 50_000;
const MAX_SPARSE_ARRAY_INDEX = 1_000_000;
const RGSS_RESERVED_KEYS = new Set(['$type', '_userMappings']);

interface TraversalState {
  visits: number;
}

function unwrapForSchema(val: unknown): unknown {
  if (val instanceof RubyInteger || val instanceof RubyFloat || val instanceof Uint8Array) {
    return unwrapRubyScalar(val);
  }
  return val;
}

function defaultScalarForType(t: 'number' | 'string' | 'boolean'): number | string | boolean {
  if (t === 'boolean') return false;
  if (t === 'string') return '';
  return 0;
}

function escapePathSegment(seg: string): string {
  return seg.replace(/\\/g, '\\\\').replace(/\./g, '\\.');
}

function splitEscapedPath(key: string): string[] {
  const segments: string[] = [];
  let current = '';
  for (let i = 0; i < key.length; i += 1) {
    const ch = key[i]!;
    if (ch === '\\' && i + 1 < key.length) {
      current += key[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '.') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

function visitFallbackNode(
  node: object,
  keyPrefix: string,
  depth: number,
  state: TraversalState,
  activeStack: WeakSet<object>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  if (shouldCancel?.()) {
    throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
  }
  if (depth > MAX_RGSS_SCHEMA_DEPTH || activeStack.has(node)) {
    return;
  }
  if (node instanceof RubyRegexp || node instanceof RegExp || node instanceof Uint8Array) {
    return;
  }

  state.visits += 1;
  if (state.visits > MAX_RGSS_SCHEMA_VISITS) {
    throw new SaveCodecError('RGSS schema traversal exceeded maximum node visit limit', 'PARSE_FAILED');
  }

  activeStack.add(node);
  try {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const childKey = keyPrefix ? `${keyPrefix}.${i}` : String(i);
        const childVal = unwrapForSchema(node[i]);
        if (typeof childVal === 'number' || typeof childVal === 'string' || typeof childVal === 'boolean') {
          const t = inferScalarTargetType(childVal, 'number');
          addField('variables', childKey, childVal, defaultScalarForType(t), t, childKey);
        } else if (childVal && typeof childVal === 'object') {
          visitFallbackNode(childVal, childKey, depth + 1, state, activeStack, addField, shouldCancel);
        }
      }
      return;
    }

    if (node instanceof RubyHash || node instanceof Map) {
      for (const [rawK, rawV] of node.entries()) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const kScalar = unwrapRubyScalar(rawK);
        const keyStr =
          typeof rawK === 'symbol'
            ? Symbol.keyFor(rawK)
            : kScalar !== undefined && kScalar !== null
              ? String(kScalar)
              : undefined;
        if (!keyStr || isDangerousKey(keyStr) || RGSS_RESERVED_KEYS.has(keyStr)) continue;
        const escapedKey = escapePathSegment(keyStr);
        const childKey = keyPrefix ? `${keyPrefix}.${escapedKey}` : escapedKey;
        const childVal = unwrapForSchema(rawV);
        if (typeof childVal === 'number' || typeof childVal === 'string' || typeof childVal === 'boolean') {
          const t = inferScalarTargetType(childVal, 'number');
          addField('variables', childKey, childVal, defaultScalarForType(t), t, childKey);
        } else if (childVal && typeof childVal === 'object') {
          visitFallbackNode(childVal, childKey, depth + 1, state, activeStack, addField, shouldCancel);
        }
      }
      return;
    }

    if (node instanceof RubyObject || node instanceof RubyStruct) {
      for (const k of Object.keys(node)) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const propKey = k.replace(/^@/, '');
        if (!propKey || isDangerousKey(propKey) || RGSS_RESERVED_KEYS.has(propKey)) continue;
        const escapedProp = escapePathSegment(propKey);
        const childKey = keyPrefix ? `${keyPrefix}.${escapedProp}` : escapedProp;
        const childVal = unwrapForSchema(node[k]);
        if (typeof childVal === 'number' || typeof childVal === 'string' || typeof childVal === 'boolean') {
          const t = inferScalarTargetType(childVal, 'number');
          addField('variables', childKey, childVal, defaultScalarForType(t), t, childKey);
        } else if (childVal && typeof childVal === 'object') {
          visitFallbackNode(childVal, childKey, depth + 1, state, activeStack, addField, shouldCancel);
        }
      }
      for (const sym of Object.getOwnPropertySymbols(node)) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const rawName = Symbol.keyFor(sym);
        if (!rawName) continue;
        const propKey = rawName.replace(/^@/, '');
        if (!propKey || isDangerousKey(propKey) || RGSS_RESERVED_KEYS.has(propKey)) continue;
        const escapedSymProp = escapePathSegment(propKey);
        const childKey = keyPrefix ? `${keyPrefix}.${escapedSymProp}` : escapedSymProp;
        const childVal = unwrapForSchema(node[sym]);
        if (typeof childVal === 'number' || typeof childVal === 'string' || typeof childVal === 'boolean') {
          const t = inferScalarTargetType(childVal, 'number');
          addField('variables', childKey, childVal, defaultScalarForType(t), t, childKey);
        } else if (childVal && typeof childVal === 'object') {
          visitFallbackNode(childVal, childKey, depth + 1, state, activeStack, addField, shouldCancel);
        }
      }
      return;
    }

    if (isPlainObject(node)) {
      for (const k of Object.keys(node)) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        if (isDangerousKey(k) || RGSS_RESERVED_KEYS.has(k)) continue;
        const escapedPlainKey = escapePathSegment(k);
        const childKey = keyPrefix ? `${keyPrefix}.${escapedPlainKey}` : escapedPlainKey;
        const childVal = unwrapForSchema(node[k]);
        if (typeof childVal === 'number' || typeof childVal === 'string' || typeof childVal === 'boolean') {
          const t = inferScalarTargetType(childVal, 'number');
          addField('variables', childKey, childVal, defaultScalarForType(t), t, childKey);
        } else if (childVal && typeof childVal === 'object') {
          visitFallbackNode(childVal, childKey, depth + 1, state, activeStack, addField, shouldCancel);
        }
      }
    }
  } finally {
    activeStack.delete(node);
  }
}

export function extractRpgMakerRgssSchema(
  rawData: Record<string, unknown>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean,
  metadata?: SaveMetadataDto,
  synthesizeCatalog?: SynthesizeMetadataCatalogFn
): void {
  if (!rawData || typeof rawData !== 'object') {
    return;
  }

  const meta = (rawData as Record<symbol, unknown>)[RGSS_WIRE_META] as RpgMakerRgssWireMeta | undefined;
  const hasStandard =
    meta?.mode === 'generic'
      ? false
      : meta?.mode === 'standard'
        ? true
        : Array.isArray(rawData.variables) ||
          Array.isArray(rawData.switches) ||
          isPlainObject(rawData.party) ||
          isPlainObject(rawData.system);

  if (hasStandard) {
    if (Array.isArray(rawData.variables)) {
      for (let i = 1; i < rawData.variables.length; i += 1) {
        const val = unwrapForSchema(rawData.variables[i]);
        if (val === undefined) continue;
        addField('variables', String(i), val, 0, 'number');
      }
      synthesizeCatalog?.('variables', metadata?.variables, 0, 'number');
    }

    if (Array.isArray(rawData.switches)) {
      for (let i = 1; i < rawData.switches.length; i += 1) {
        const val = unwrapForSchema(rawData.switches[i]);
        addField('switches', String(i), Boolean(val), false, 'boolean');
      }
      synthesizeCatalog?.('switches', metadata?.switches, false, 'boolean');
    }

    if (isPlainObject(rawData.party)) {
      const party = rawData.party;
      if ('gold' in party) {
        addField('party', 'gold', unwrapForSchema(party.gold), 0, 'number', 'Gold');
      }
      if ('steps' in party) {
        addField('party', 'steps', unwrapForSchema(party.steps), 0, 'number', 'Steps');
      }
      for (const invTab of ['items', 'weapons', 'armors'] as const) {
        const container = party[invTab];
        if (container instanceof RubyHash || container instanceof Map) {
          for (const [rawK, rawV] of container.entries()) {
            const kScalar = unwrapRubyScalar(rawK);
            const keyStr =
              typeof rawK === 'symbol'
                ? Symbol.keyFor(rawK)
                : kScalar !== undefined && kScalar !== null
                  ? String(kScalar)
                  : undefined;
            if (!keyStr || isDangerousKey(keyStr)) continue;
            addField(invTab, keyStr, unwrapForSchema(rawV), 0, 'number');
          }
          synthesizeCatalog?.(invTab, metadata?.[invTab], 0, 'number');
        } else if (isPlainObject(container)) {
          for (const k of Object.keys(container)) {
            if (isDangerousKey(k)) continue;
            addField(invTab, k, unwrapForSchema(container[k]), 0, 'number');
          }
          synthesizeCatalog?.(invTab, metadata?.[invTab], 0, 'number');
        }
      }
    }

    if (isPlainObject(rawData.system)) {
      const sys = rawData.system;
      if ('saveCount' in sys) {
        addField('system', 'saveCount', unwrapForSchema(sys.saveCount), 0, 'number', 'Save Count');
      }
      if ('playtime' in sys) {
        addField('system', 'playtime', unwrapForSchema(sys.playtime), 0, 'number', 'Playtime');
      }
    }
    return;
  }

  const state: TraversalState = { visits: 0 };
  const activeStack = new WeakSet<object>();
  visitFallbackNode(rawData, '', 0, state, activeStack, addField, shouldCancel);
}

function resolveDottedPath(
  cursor: unknown,
  segments: string[],
  startIdx: number
): { target: Record<string, unknown>; key: string } | null {
  if (!cursor || typeof cursor !== 'object' || startIdx >= segments.length) {
    return null;
  }
  const rec = cursor as Record<string, unknown>;
  for (let end = segments.length; end > startIdx; end -= 1) {
    const candidate = segments.slice(startIdx, end).join('.');
    if (isDangerousKey(candidate)) continue;
    if (end === segments.length) {
      if (candidate in rec) {
        return { target: rec, key: candidate };
      }
      continue;
    }
    if (candidate in rec && rec[candidate] && typeof rec[candidate] === 'object') {
      const resolved = resolveDottedPath(rec[candidate], segments, end);
      if (resolved) return resolved;
    }
  }
  if (startIdx === segments.length - 1 && !isDangerousKey(segments[startIdx])) {
    return { target: rec, key: segments[startIdx] };
  }
  return null;
}

function resolveExactSegments(
  root: Record<string, unknown>,
  segments: string[]
): { target: Record<string, unknown>; key: string } | null {
  if (segments.length === 0) return null;
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    if (!cursor || typeof cursor !== 'object' || isDangerousKey(seg) || !(seg in cursor)) {
      return null;
    }
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  const leaf = segments[segments.length - 1]!;
  if (!cursor || typeof cursor !== 'object' || isDangerousKey(leaf)) {
    return null;
  }
  return { target: cursor as Record<string, unknown>, key: leaf };
}

export function applyRpgMakerRgssDelta(
  decoded: Record<string, unknown>,
  tabId: string,
  key: string,
  rawVal: unknown,
  logger?: EngineLogger
): void {
  const escapedSegments = splitEscapedPath(key);
  if (
    isDangerousKey(tabId) ||
    isDangerousKey(key) ||
    escapedSegments.some((seg) => isDangerousKey(seg)) ||
    key.split('.').some((seg) => isDangerousKey(seg))
  ) {
    safeLog(logger, 'warn', '[applyRpgMakerRgssDelta] Dangerous key rejected', { tabId, key });
    return;
  }

  const meta = (decoded as Record<symbol, unknown>)[RGSS_WIRE_META] as RpgMakerRgssWireMeta | undefined;

  if (tabId === 'variables') {
    if (meta?.mode !== 'generic' && Array.isArray(decoded.variables) && /^\d+$/.test(key)) {
      const idx = Number.parseInt(key, 10);
      if (idx < 0 || idx > MAX_SPARSE_ARRAY_INDEX) {
        safeLog(logger, 'warn', '[applyRpgMakerRgssDelta] Out-of-bounds variable index', { idx, max: MAX_SPARSE_ARRAY_INDEX });
        return;
      }
      const existing = decoded.variables[idx];
      decoded.variables[idx] = normalizeScalarValue(rawVal, inferScalarTargetType(existing, 'number'));
      return;
    }

    const exact = resolveExactSegments(decoded, escapedSegments);
    if (exact && exact.key in exact.target) {
      exact.target[exact.key] = normalizeScalarValue(
        rawVal,
        inferScalarTargetType(exact.target[exact.key], 'number')
      );
      return;
    }

    if (!key.includes('\\')) {
      if (key in decoded) {
        decoded[key] = normalizeScalarValue(rawVal, inferScalarTargetType(decoded[key], 'number'));
        return;
      }
      const resolved = resolveDottedPath(decoded, key.split('.'), 0);
      if (resolved) {
        resolved.target[resolved.key] = normalizeScalarValue(
          rawVal,
          inferScalarTargetType(resolved.target[resolved.key], 'number')
        );
        return;
      }
    }

    if (exact) {
      exact.target[exact.key] = normalizeScalarValue(
        rawVal,
        inferScalarTargetType(exact.target[exact.key], 'number')
      );
    }
    return;
  }

  if (tabId === 'switches') {
    if (Array.isArray(decoded.switches) && /^\d+$/.test(key)) {
      const idx = Number.parseInt(key, 10);
      if (idx < 0 || idx > MAX_SPARSE_ARRAY_INDEX) {
        safeLog(logger, 'warn', '[applyRpgMakerRgssDelta] Out-of-bounds switch index', { idx, max: MAX_SPARSE_ARRAY_INDEX });
        return;
      }
      decoded.switches[idx] = normalizeScalarValue(rawVal, 'boolean');
    }
    return;
  }

  if (tabId === 'party') {
    if (!isPlainObject(decoded.party)) {
      decoded.party = {};
    }
    const party = decoded.party as Record<string, unknown>;
    if (key === 'gold' || key === 'steps') {
      party[key] = normalizeScalarValue(rawVal, 'number');
    } else {
      party[key] = normalizeScalarValue(rawVal, inferScalarTargetType(party[key], 'number'));
    }
    return;
  }

  if (tabId === 'items' || tabId === 'weapons' || tabId === 'armors') {
    if (/^\d+$/.test(key)) {
      const idx = Number.parseInt(key, 10);
      if (idx < 0 || idx > MAX_SPARSE_ARRAY_INDEX) {
        safeLog(logger, 'warn', '[applyRpgMakerRgssDelta] Out-of-bounds inventory ID', { tabId, idx, max: MAX_SPARSE_ARRAY_INDEX });
        return;
      }
    }
    const rawNum = normalizeScalarValue(rawVal, 'number') as number;
    const qty = Number.isFinite(rawNum) ? Math.trunc(rawNum) : 0;

    if (qty <= 0) {
      if (isPlainObject(decoded.party)) {
        const party = decoded.party as Record<string, unknown>;
        if (isPlainObject(party[tabId])) {
          delete (party[tabId] as Record<string, unknown>)[key];
        }
      }
      const hash = meta?.partyTarget?.[`@${tabId}`];
      if (hash instanceof RubyHash && /^\d+$/.test(key)) {
        const idNum = Number.parseInt(key, 10);
        for (const k of hash.keys()) {
          if (unwrapRubyScalar(k) === idNum) {
            hash.delete(k);
            break;
          }
        }
      }
      return;
    }

    if (!isPlainObject(decoded.party)) {
      decoded.party = {};
    }
    const party = decoded.party as Record<string, unknown>;
    if (!isPlainObject(party[tabId])) {
      party[tabId] = {};
    }
    (party[tabId] as Record<string, unknown>)[key] = qty;

    const hash = meta?.partyTarget?.[`@${tabId}`];
    if (hash instanceof RubyHash && /^\d+$/.test(key)) {
      const idNum = Number.parseInt(key, 10);
      let matchedKey: unknown;
      for (const k of hash.keys()) {
        if (unwrapRubyScalar(k) === idNum) {
          matchedKey = k;
          break;
        }
      }
      if (matchedKey !== undefined) {
        hash.set(matchedKey, new RubyInteger(qty));
      } else {
        hash.set(new RubyInteger(idNum), new RubyInteger(qty));
      }
    }
    return;
  }

  if (tabId === 'system') {
    if (!isPlainObject(decoded.system)) {
      decoded.system = {};
    }
    const sys = decoded.system as Record<string, unknown>;
    sys[key] = normalizeScalarValue(rawVal, inferScalarTargetType(sys[key], 'number'));
  }
}

export { decodeRubyStringValue };
