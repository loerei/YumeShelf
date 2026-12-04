import type { SaveCodecContext } from '../types.js';
import { SaveCodecError } from './errors.js';
import {
  RubyFloat,
  RubyHash,
  RubyInteger,
  RubyObject,
  RubyRegexp,
  RubyStruct,
  decodeRubyStringValue,
  dumpAllRubyMarshal,
  loadAllRubyMarshal,
} from './ruby-marshal.js';
import { safeLog } from './safe-log.js';
import { isDangerousKey, isPlainObject } from './sanitize.js';

export const RGSS_WIRE_META: unique symbol = Symbol.for('yumeshelf.rpgMakerRgssWireMeta');

const MAX_FALLBACK_DEPTH = 64;
const MAX_FALLBACK_VISITS = 50_000;
const RGSS_DTO_RESERVED_KEYS = new Set(['$type', '_userMappings']);

export interface RpgMakerRgssWireMeta {
  mode: 'standard' | 'generic';
  streams: unknown[];
  systemTarget?: RubyObject;
  switchesTarget?: RubyObject;
  switchData?: unknown[];
  variablesTarget?: RubyObject;
  variableData?: unknown[];
  partyTarget?: RubyObject;
  genericObjectTarget?: RubyObject | RubyHash | RubyStruct;
  isGenericRoot?: boolean;
  playtimeKey?: '@playtime' | '@frame_count';
}

function getBasename(filePath?: string): string | undefined {
  if (!filePath || typeof filePath !== 'string') return undefined;
  const clean = filePath.trim().replace(/\\/g, '/');
  if (!clean) return undefined;
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function hasRgssExtension(fileName?: string): boolean {
  if (!fileName || typeof fileName !== 'string') return false;
  const lower = fileName.trim().toLowerCase();
  return lower.endsWith('.rxdata') || lower.endsWith('.rvdata') || lower.endsWith('.rvdata2');
}

export function unwrapRubyScalar(val: unknown): unknown {
  if (val instanceof RubyInteger) {
    if (typeof val.value === 'bigint') {
      return val.value >= BigInt(Number.MIN_SAFE_INTEGER) && val.value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(val.value)
        : val.value.toString();
    }
    return val.value;
  }
  if (val instanceof RubyFloat) {
    return val.value;
  }
  if (val instanceof Uint8Array) {
    return decodeRubyStringValue(val) ?? '';
  }
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
    return val;
  }
  return undefined;
}

function unwrapRubyHashToRecord(hash: unknown): Record<string, unknown> | undefined {
  if (!(hash instanceof RubyHash || hash instanceof Map)) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [rawKey, rawVal] of hash.entries()) {
    const keyScalar = unwrapRubyScalar(rawKey);
    const keyStr =
      typeof rawKey === 'symbol'
        ? Symbol.keyFor(rawKey)
        : keyScalar !== undefined && keyScalar !== null
          ? String(keyScalar)
          : undefined;
    if (!keyStr || isDangerousKey(keyStr)) {
      continue;
    }
    const valScalar = unwrapRubyScalar(rawVal);
    if (valScalar !== undefined) {
      out[keyStr] = valScalar;
    }
  }
  return out;
}

interface FallbackState {
  visits: number;
}

function projectFallbackValue(
  val: unknown,
  depth: number,
  state: FallbackState,
  activeStack: WeakSet<object>,
  shouldCancel?: () => boolean
): unknown {
  if (shouldCancel?.()) {
    throw new SaveCodecError('RGSS save projection cancelled', 'PARSE_FAILED');
  }
  const scalar = unwrapRubyScalar(val);
  if (scalar !== undefined) {
    return scalar;
  }
  if (val === undefined || typeof val !== 'object' || val === null) {
    return undefined;
  }
  if (val instanceof RubyRegexp || val instanceof RegExp) {
    return undefined;
  }
  if (depth > MAX_FALLBACK_DEPTH) {
    return undefined;
  }
  if (activeStack.has(val)) {
    return undefined;
  }
  state.visits += 1;
  if (state.visits > MAX_FALLBACK_VISITS) {
    throw new SaveCodecError('RGSS save projection exceeded maximum node visit limit', 'PARSE_FAILED');
  }

  activeStack.add(val);
  try {
    if (Array.isArray(val)) {
      return val.map((item) => projectFallbackValue(item, depth + 1, state, activeStack, shouldCancel));
    }
    if (val instanceof RubyHash || val instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of val.entries()) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('RGSS save projection cancelled', 'PARSE_FAILED');
        }
        const kScalar = unwrapRubyScalar(k);
        const keyStr =
          typeof k === 'symbol'
            ? Symbol.keyFor(k)
            : kScalar !== undefined && kScalar !== null
              ? String(kScalar)
              : undefined;
        if (!keyStr || isDangerousKey(keyStr)) continue;
        const projected = projectFallbackValue(v, depth + 1, state, activeStack, shouldCancel);
        if (projected !== undefined) {
          out[keyStr] = projected;
        }
      }
      return out;
    }
    if (val instanceof RubyObject || val instanceof RubyStruct) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(val)) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('RGSS save projection cancelled', 'PARSE_FAILED');
        }
        const propKey = k.replace(/^@/, '');
        if (!propKey || isDangerousKey(propKey)) continue;
        const projected = projectFallbackValue(val[k], depth + 1, state, activeStack, shouldCancel);
        if (projected !== undefined) {
          out[propKey] = projected;
        }
      }
      for (const sym of Object.getOwnPropertySymbols(val)) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('RGSS save projection cancelled', 'PARSE_FAILED');
        }
        const rawName = Symbol.keyFor(sym);
        if (!rawName) continue;
        const propKey = rawName.replace(/^@/, '');
        if (!propKey || isDangerousKey(propKey)) continue;
        const projected = projectFallbackValue(val[sym], depth + 1, state, activeStack, shouldCancel);
        if (projected !== undefined) {
          out[propKey] = projected;
        }
      }
      return out;
    }
    if (isPlainObject(val)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(val)) {
        if (isDangerousKey(k)) continue;
        const projected = projectFallbackValue(val[k], depth + 1, state, activeStack, shouldCancel);
        if (projected !== undefined) {
          out[k] = projected;
        }
      }
      return out;
    }
    return undefined;
  } finally {
    activeStack.delete(val);
  }
}

function updateScalarSlot(existing: unknown, nextVal: unknown): { changed: boolean; value: unknown } {
  if (existing instanceof Uint8Array) {
    if (typeof nextVal === 'string' && nextVal === decodeRubyStringValue(existing)) {
      return { changed: false, value: existing };
    }
    return { changed: true, value: nextVal };
  }
  if (existing instanceof RubyInteger) {
    if (typeof existing.value === 'bigint') {
      if (typeof nextVal === 'bigint') {
        return nextVal === existing.value
          ? { changed: false, value: existing }
          : { changed: true, value: new RubyInteger(nextVal) };
      }
      if (typeof nextVal === 'number' && Number.isSafeInteger(nextVal) && !Object.is(nextVal, -0)) {
        return BigInt(nextVal) === existing.value
          ? { changed: false, value: existing }
          : { changed: true, value: new RubyInteger(nextVal) };
      }
      if (typeof nextVal === 'string' && /^-?\d+$/.test(nextVal)) {
        const parsed = BigInt(nextVal);
        return parsed === existing.value
          ? { changed: false, value: existing }
          : { changed: true, value: new RubyInteger(parsed) };
      }
      return { changed: true, value: nextVal };
    }
    if (typeof nextVal === 'bigint') {
      return nextVal === BigInt(existing.value)
        ? { changed: false, value: existing }
        : { changed: true, value: new RubyInteger(nextVal) };
    }
    if (typeof nextVal === 'number' && Number.isInteger(nextVal)) {
      if (Object.is(existing.value, nextVal)) {
        return { changed: false, value: existing };
      }
      return { changed: true, value: new RubyInteger(nextVal) };
    }
    return { changed: true, value: nextVal };
  }
  if (existing instanceof RubyFloat) {
    if (typeof nextVal === 'number' && Object.is(existing.value, nextVal)) {
      return { changed: false, value: existing };
    }
    if (typeof nextVal === 'number') {
      return { changed: true, value: new RubyFloat(nextVal) };
    }
    return { changed: true, value: nextVal };
  }
  if (Object.is(existing, nextVal)) {
    return { changed: false, value: existing };
  }
  if (typeof nextVal === 'number' && Number.isInteger(nextVal) && !Object.is(nextVal, -0)) {
    return { changed: true, value: new RubyInteger(nextVal) };
  }
  if (typeof nextVal === 'number') {
    return { changed: true, value: new RubyFloat(nextVal) };
  }
  return { changed: true, value: nextVal };
}

function resolveRubyObjectSlotKey(obj: RubyObject | RubyStruct, k: string): string | symbol | undefined {
  const ivarKey = `@${k}`;
  if (ivarKey in obj) return ivarKey;
  if (k in obj) return k;
  const symIvar = Symbol.for(ivarKey);
  if (Object.prototype.hasOwnProperty.call(obj, symIvar)) return symIvar;
  const symPlain = Symbol.for(k);
  if (Object.prototype.hasOwnProperty.call(obj, symPlain)) return symPlain;
  return undefined;
}

function syncRubyObjectFromRecord(
  obj: RubyObject | RubyStruct,
  record: Record<string, unknown>,
  depth = 0,
  activeStack = new WeakSet<object>()
): void {
  if (depth > MAX_FALLBACK_DEPTH || activeStack.has(obj)) return;
  activeStack.add(obj);
  try {
    for (const [k, rawVal] of Object.entries(record)) {
      if (isDangerousKey(k) || (depth === 0 && RGSS_DTO_RESERVED_KEYS.has(k))) continue;
      const existingKey = resolveRubyObjectSlotKey(obj, k);
      if (existingKey !== undefined) {
        const existing = (obj as unknown as Record<string | symbol, unknown>)[existingKey];
        if (syncRubyContainer(existing, rawVal, depth + 1, activeStack)) {
          continue;
        }
        const { changed, value } = updateScalarSlot(existing, rawVal);
        if (changed) {
          (obj as unknown as Record<string | symbol, unknown>)[existingKey] = value;
        }
      } else {
        const defaultKey = obj instanceof RubyStruct ? k : `@${k}`;
        (obj as unknown as Record<string, unknown>)[defaultKey] =
          typeof rawVal === 'number' && Number.isInteger(rawVal) && !Object.is(rawVal, -0)
            ? new RubyInteger(rawVal)
            : rawVal;
      }
    }
  } finally {
    activeStack.delete(obj);
  }
}

function syncRubyContainer(
  target: unknown,
  nextVal: unknown,
  depth = 0,
  activeStack = new WeakSet<object>()
): boolean {
  if (depth > MAX_FALLBACK_DEPTH || !target || typeof target !== 'object') return false;
  if (target instanceof RubyHash && isPlainObject(nextVal)) {
    syncRubyHashFromRecord(target, nextVal, false, depth + 1, activeStack);
    return true;
  }
  if ((target instanceof RubyObject || target instanceof RubyStruct) && isPlainObject(nextVal)) {
    syncRubyObjectFromRecord(target, nextVal, depth + 1, activeStack);
    return true;
  }
  if (Array.isArray(target) && Array.isArray(nextVal)) {
    if (activeStack.has(target)) return true;
    activeStack.add(target);
    try {
      const len = Math.min(target.length, nextVal.length);
      for (let i = 0; i < len; i += 1) {
        if (nextVal[i] === undefined) {
          continue;
        }
        if (syncRubyContainer(target[i], nextVal[i], depth + 1, activeStack)) {
          continue;
        }
        const { changed, value } = updateScalarSlot(target[i], nextVal[i]);
        if (changed) {
          target[i] = value;
        }
      }
    } finally {
      activeStack.delete(target);
    }
    return true;
  }
  return false;
}

function syncRubyHashFromRecord(
  hash: RubyHash,
  record: Record<string, unknown>,
  integerKeys: boolean,
  depth = 0,
  activeStack = new WeakSet<object>()
): void {
  if (depth > MAX_FALLBACK_DEPTH || activeStack.has(hash)) return;
  activeStack.add(hash);
  try {
    const keyLookup = new Map<string, unknown>();
    for (const existingKey of hash.keys()) {
      const scalar = unwrapRubyScalar(existingKey);
      const keyStr =
        typeof existingKey === 'symbol'
          ? Symbol.keyFor(existingKey)
          : scalar !== undefined && scalar !== null
            ? String(scalar)
            : undefined;
      if (keyStr && !isDangerousKey(keyStr) && !keyLookup.has(keyStr)) {
        keyLookup.set(keyStr, existingKey);
      }
    }

    for (const [k, rawVal] of Object.entries(record)) {
      if (isDangerousKey(k) || (depth === 0 && RGSS_DTO_RESERVED_KEYS.has(k))) continue;
      const existingKey = keyLookup.get(k);
      if (existingKey !== undefined) {
        const existingVal = hash.get(existingKey);
        if (syncRubyContainer(existingVal, rawVal, depth + 1, activeStack)) {
          continue;
        }
        const { changed, value } = updateScalarSlot(existingVal, rawVal);
        if (changed) {
          hash.set(existingKey, value);
        }
      } else {
        const newKey =
          integerKeys && /^(0|[1-9]\d*)$/.test(k) ? new RubyInteger(Number.parseInt(k, 10)) : k;
        const newVal =
          typeof rawVal === 'number' && Number.isInteger(rawVal) && !Object.is(rawVal, -0)
            ? new RubyInteger(rawVal)
            : rawVal;
        hash.set(newKey, newVal);
      }
    }
  } finally {
    activeStack.delete(hash);
  }
}

export class RpgMakerRgssSaveCodec {
  static sniff(rawBuffer: Buffer, fileName?: string): boolean {
    if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 3) {
      return false;
    }
    if (rawBuffer[0] !== 0x04 || rawBuffer[1] !== 0x08) {
      return false;
    }
    return hasRgssExtension(fileName);
  }

  static async decode(rawData: Buffer, context?: SaveCodecContext): Promise<Record<string, unknown>> {
    if (!Buffer.isBuffer(rawData) || rawData.length < 3 || rawData[0] !== 0x04 || rawData[1] !== 0x08) {
      throw new SaveCodecError('Invalid RPG Maker RGSS Ruby Marshal header', 'PARSE_FAILED');
    }

    const opts = context?.options;
    if (opts?.logger) {
      safeLog(opts.logger, 'debug', '[RpgMakerRgssSaveCodec] Decoding RGSS save', {
        fileName: getBasename(context?.fileName),
        byteLength: rawData.length,
      });
    }

    let streams: unknown[];
    try {
      streams = loadAllRubyMarshal(rawData, {
        logger: opts?.logger,
        maxBufferSizeBytes: opts?.maxBufferSizeBytes,
        allowLargeSaves: opts?.allowLargeSaves,
        shouldCancel: opts?.shouldCancel,
        regexp: 'wrap',
        hash: 'wrap',
        numeric: 'wrap',
      });
    } catch (err) {
      if (err instanceof SaveCodecError) throw err;
      throw new SaveCodecError(
        err instanceof Error ? err.message : String(err),
        'PARSE_FAILED',
        { cause: err }
      );
    }

    let systemTarget: RubyObject | undefined;
    let switchesTarget: RubyObject | undefined;
    let variablesTarget: RubyObject | undefined;
    let partyTarget: RubyObject | undefined;

    for (const stream of streams) {
      if (!(stream instanceof RubyObject)) continue;
      const clsName = Symbol.keyFor(stream.className);
      if (clsName === 'Game_System' && !systemTarget) systemTarget = stream;
      else if (clsName === 'Game_Switches' && !switchesTarget) switchesTarget = stream;
      else if (clsName === 'Game_Variables' && !variablesTarget) variablesTarget = stream;
      else if (clsName === 'Game_Party' && !partyTarget) partyTarget = stream;
    }

    const dto: Record<string, unknown> = {};
    const hasStandardRgss = Boolean(systemTarget || switchesTarget || variablesTarget || partyTarget);
    const meta: RpgMakerRgssWireMeta = {
      mode: hasStandardRgss ? 'standard' : 'generic',
      streams,
    };

    if (hasStandardRgss) {
      if (systemTarget) {
        meta.systemTarget = systemTarget;
        const sysDto: Record<string, unknown> = {};
        if ('@save_count' in systemTarget) {
          sysDto.saveCount = unwrapRubyScalar(systemTarget['@save_count']);
        }
        if ('@playtime' in systemTarget) {
          meta.playtimeKey = '@playtime';
          sysDto.playtime = unwrapRubyScalar(systemTarget['@playtime']);
        } else if ('@frame_count' in systemTarget) {
          meta.playtimeKey = '@frame_count';
          sysDto.playtime = unwrapRubyScalar(systemTarget['@frame_count']);
        }
        dto.system = sysDto;
      }

      if (switchesTarget) {
        meta.switchesTarget = switchesTarget;
        const rawArr = switchesTarget['@data'];
        if (Array.isArray(rawArr)) {
          meta.switchData = rawArr;
          dto.switches = rawArr.map((v) => Boolean(unwrapRubyScalar(v)));
        }
      }

      if (variablesTarget) {
        meta.variablesTarget = variablesTarget;
        const rawArr = variablesTarget['@data'];
        if (Array.isArray(rawArr)) {
          meta.variableData = rawArr;
          dto.variables = rawArr.map((v) => unwrapRubyScalar(v));
        }
      }

      if (partyTarget) {
        meta.partyTarget = partyTarget;
        const partyDto: Record<string, unknown> = {};
        if ('@gold' in partyTarget) {
          partyDto.gold = unwrapRubyScalar(partyTarget['@gold']);
        }
        if ('@steps' in partyTarget) {
          partyDto.steps = unwrapRubyScalar(partyTarget['@steps']);
        }
        const items = unwrapRubyHashToRecord(partyTarget['@items']);
        if (items) partyDto.items = items;
        const weapons = unwrapRubyHashToRecord(partyTarget['@weapons']);
        if (weapons) partyDto.weapons = weapons;
        const armors = unwrapRubyHashToRecord(partyTarget['@armors']);
        if (armors) partyDto.armors = armors;
        dto.party = partyDto;
      }
    } else {
      const state: FallbackState = { visits: 0 };
      const activeStack = new WeakSet<object>();
      const first = streams[0];
      if (streams.length === 1 && (first instanceof RubyObject || first instanceof RubyHash || first instanceof RubyStruct)) {
        meta.genericObjectTarget = first;
        const projected = projectFallbackValue(first, 0, state, activeStack, opts?.shouldCancel);
        if (isPlainObject(projected)) {
          Object.assign(dto, projected);
        } else {
          meta.isGenericRoot = true;
          dto.value = projected ?? null;
        }
      } else {
        meta.isGenericRoot = true;
        const target = streams.length === 1 ? first : streams;
        const projected = projectFallbackValue(target, 0, state, activeStack, opts?.shouldCancel);
        dto.value = projected ?? null;
      }
    }

    (dto as Record<symbol, unknown>)[RGSS_WIRE_META] = meta;
    return dto;
  }

  static async encode(jsonData: Record<string, unknown>, context?: SaveCodecContext): Promise<Buffer> {
    if (!jsonData || typeof jsonData !== 'object' || !(RGSS_WIRE_META in jsonData)) {
      throw new SaveCodecError('Missing RGSS wire metadata for encoding', 'PARSE_FAILED');
    }

    const meta = (jsonData as Record<symbol, unknown>)[RGSS_WIRE_META] as RpgMakerRgssWireMeta | undefined;
    if (!meta || !Array.isArray(meta.streams)) {
      throw new SaveCodecError('Corrupt RGSS wire metadata for encoding', 'PARSE_FAILED');
    }

    const opts = context?.options;

    if (meta.switchData && Array.isArray(jsonData.switches)) {
      for (let i = 0; i < jsonData.switches.length; i += 1) {
        const nextVal = Boolean(jsonData.switches[i]);
        if (i < meta.switchData.length) {
          if (meta.switchData[i] === null && !nextVal) {
            continue;
          }
          if (meta.switchData[i] !== nextVal) {
            meta.switchData[i] = nextVal;
          }
        } else {
          meta.switchData[i] = nextVal;
        }
      }
    }

    if (meta.variableData && Array.isArray(jsonData.variables)) {
      for (let i = 0; i < jsonData.variables.length; i += 1) {
        const nextVal = jsonData.variables[i];
        if (i < meta.variableData.length) {
          if (i === 0 && meta.variableData[0] === null && (nextVal === 0 || nextVal === null || nextVal === undefined)) {
            continue;
          }
          if ((nextVal === undefined || nextVal === 0) && unwrapRubyScalar(meta.variableData[i]) === undefined) {
            continue;
          }
          const { changed, value } = updateScalarSlot(meta.variableData[i], nextVal);
          if (changed) {
            meta.variableData[i] = value;
          }
        } else {
          meta.variableData[i] =
            typeof nextVal === 'number' && Number.isInteger(nextVal) && !Object.is(nextVal, -0)
              ? new RubyInteger(nextVal)
              : nextVal;
        }
      }
    }

    if (meta.partyTarget && isPlainObject(jsonData.party)) {
      const party = jsonData.party;
      if ('gold' in party) {
        const { changed, value } = updateScalarSlot(meta.partyTarget['@gold'], party.gold);
        if (changed) meta.partyTarget['@gold'] = value;
      }
      if ('steps' in party) {
        const { changed, value } = updateScalarSlot(meta.partyTarget['@steps'], party.steps);
        if (changed) meta.partyTarget['@steps'] = value;
      }
      if (isPlainObject(party.items) && meta.partyTarget['@items'] instanceof RubyHash) {
        syncRubyHashFromRecord(meta.partyTarget['@items'], party.items, true);
      }
      if (isPlainObject(party.weapons) && meta.partyTarget['@weapons'] instanceof RubyHash) {
        syncRubyHashFromRecord(meta.partyTarget['@weapons'], party.weapons, true);
      }
      if (isPlainObject(party.armors) && meta.partyTarget['@armors'] instanceof RubyHash) {
        syncRubyHashFromRecord(meta.partyTarget['@armors'], party.armors, true);
      }
    }

    if (meta.systemTarget && isPlainObject(jsonData.system)) {
      const sys = jsonData.system;
      if ('saveCount' in sys) {
        const { changed, value } = updateScalarSlot(meta.systemTarget['@save_count'], sys.saveCount);
        if (changed) meta.systemTarget['@save_count'] = value;
      }
      if ('playtime' in sys && meta.playtimeKey) {
        const { changed, value } = updateScalarSlot(meta.systemTarget[meta.playtimeKey], sys.playtime);
        if (changed) meta.systemTarget[meta.playtimeKey] = value;
      }
    }

    if (meta.genericObjectTarget instanceof RubyHash) {
      syncRubyHashFromRecord(meta.genericObjectTarget, jsonData, false);
    } else if (meta.genericObjectTarget instanceof RubyObject || meta.genericObjectTarget instanceof RubyStruct) {
      syncRubyObjectFromRecord(meta.genericObjectTarget, jsonData);
    } else if (meta.isGenericRoot && 'value' in jsonData && jsonData.value !== undefined) {
      if (meta.streams.length === 1) {
        if (!syncRubyContainer(meta.streams[0], jsonData.value)) {
          if (!(jsonData.value === null && unwrapRubyScalar(meta.streams[0]) === undefined)) {
            const { changed, value } = updateScalarSlot(meta.streams[0], jsonData.value);
            if (changed && !Array.isArray(meta.streams[0])) {
              meta.streams[0] = value;
            }
          }
        }
      } else if (meta.streams.length > 1 && Array.isArray(jsonData.value)) {
        const count = Math.min(meta.streams.length, jsonData.value.length);
        for (let i = 0; i < count; i += 1) {
          if (jsonData.value[i] === undefined) {
            continue;
          }
          if (!syncRubyContainer(meta.streams[i], jsonData.value[i])) {
            if (!(jsonData.value[i] === null && unwrapRubyScalar(meta.streams[i]) === undefined)) {
              const { changed, value } = updateScalarSlot(meta.streams[i], jsonData.value[i]);
              if (changed && !Array.isArray(meta.streams[i])) {
                meta.streams[i] = value;
              }
            }
          }
        }
      }
    }

    if (opts?.logger) {
      safeLog(opts.logger, 'debug', '[RpgMakerRgssSaveCodec] Encoding RGSS save', {
        fileName: getBasename(context?.fileName),
        streamCount: meta.streams.length,
      });
    }

    try {
      return dumpAllRubyMarshal(meta.streams, {
        logger: opts?.logger,
        maxBufferSizeBytes: opts?.maxBufferSizeBytes,
        allowLargeSaves: opts?.allowLargeSaves,
        shouldCancel: opts?.shouldCancel,
      });
    } catch (err) {
      if (err instanceof SaveCodecError) throw err;
      throw new SaveCodecError(
        err instanceof Error ? err.message : String(err),
        'PARSE_FAILED',
        { cause: err }
      );
    }
  }
}
