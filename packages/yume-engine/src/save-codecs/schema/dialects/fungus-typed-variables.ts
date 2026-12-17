import { SaveCodecError } from '../../errors.js';
import { safeLog } from '../../safe-log.js';
import { inferScalarTargetType, isDangerousKey, isPlainObject } from '../../sanitize.js';
import {
  applyGenericJsonDelta,
  extractGenericJsonSchema,
  MAX_GENERIC_JSON_VISITS,
} from '../generic-json.js';
import type {
  EngineLogger,
  JsonDialectExtractContext,
  JsonSchemaDeltaEntry,
  JsonSchemaDialect,
} from '../../../types.js';

export type FungusVariableSlot =
  | 'boolValue'
  | 'intValue'
  | 'floatValue'
  | 'stringValue'
  | 'vector2Value~x'
  | 'vector2Value~y'
  | 'vector3Value~x'
  | 'vector3Value~y'
  | 'vector3Value~z'
  | 'colorValue~r'
  | 'colorValue~g'
  | 'colorValue~b'
  | 'colorValue~a';

export interface FungusDecodedVariableKey {
  readonly containerProp: string;
  readonly flowchart: string;
  readonly varKey: string;
  readonly occurrence: number;
  readonly slot: FungusVariableSlot;
}

const FUNGUS_VARIABLE_SLOTS: ReadonlySet<string> = new Set<FungusVariableSlot>([
  'boolValue',
  'intValue',
  'floatValue',
  'stringValue',
  'vector2Value~x',
  'vector2Value~y',
  'vector3Value~x',
  'vector3Value~y',
  'vector3Value~z',
  'colorValue~r',
  'colorValue~g',
  'colorValue~b',
  'colorValue~a',
]);

const CANONICAL_OCCURRENCE_REGEX = /^(0|[1-9]\d*)$/;

function isExcludedFungusRootKey(propKey: string): boolean {
  return (
    propKey === '' ||
    propKey === '$type' ||
    propKey === '_userMappings' ||
    isDangerousKey(propKey)
  );
}

function encodeFungusSegment(value: string): string {
  if (/^[A-Za-z0-9_!'()*-]+$/.test(value)) {
    return value;
  }
  const loneSurrogateRe =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = loneSurrogateRe.exec(value)) !== null) {
    if (match.index > lastIndex) {
      out += encodeURIComponent(value.slice(lastIndex, match.index));
    }
    out += `%u${match[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    lastIndex = match.index + 1;
  }
  if (lastIndex < value.length) {
    out += encodeURIComponent(value.slice(lastIndex));
  }
  return out.replace(/[~.]/g, (ch) => (ch === '~' ? '%7E' : '%2E'));
}

function decodeFungusSegment(encoded: string): string | null {
  const parts = encoded.split(/(%u[dD][89a-fA-F][0-9a-fA-F]{2})/g);
  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      out += String.fromCharCode(Number.parseInt(part.slice(2), 16));
    } else {
      try {
        out += decodeURIComponent(part);
      } catch {
        return null;
      }
    }
  }
  return out;
}

function normalizeFungusFlowchartName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Variables';
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim().normalize('NFC');
  return cleaned || 'Variables';
}

function encodeFungusTabToken(value: string): string {
  return encodeFungusSegment(value)
    .replace(
      /[_!*'()-]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
    )
    .replace(/%/g, '_');
}

export function toFungusFlowchartTabId(
  rawFlowchartName: unknown,
  tablePrefix?: string
): { tabId: string; label: string } {
  const normalizedFlowchart = normalizeFungusFlowchartName(rawFlowchartName);
  if (tablePrefix === undefined || typeof tablePrefix !== 'string' || tablePrefix.length === 0) {
    return {
      tabId: `flow_${encodeFungusTabToken(normalizedFlowchart)}`,
      label: normalizedFlowchart,
    };
  }
  const normalizedPrefix = tablePrefix.replace(/[\r\n]+/g, ' ').trim().normalize('NFC');
  const prefixToken = normalizedPrefix || tablePrefix;
  return {
    tabId: `flow_${encodeFungusTabToken(prefixToken)}-${encodeFungusTabToken(normalizedFlowchart)}`,
    label: `${prefixToken} / ${normalizedFlowchart}`,
  };
}

export function encodeFungusVariableKey(parts: FungusDecodedVariableKey): string {
  return (
    `fv~${encodeFungusSegment(parts.containerProp)}` +
    `~${encodeFungusSegment(parts.flowchart)}` +
    `~${encodeFungusSegment(parts.varKey)}` +
    `~${String(parts.occurrence)}` +
    `~${parts.slot}`
  );
}

export function decodeFungusVariableKey(encoded: string): FungusDecodedVariableKey | null {
  if (typeof encoded !== 'string') {
    return null;
  }
  const parts = encoded.split('~', 8);
  if (parts[0] !== 'fv' || (parts.length !== 6 && parts.length !== 7)) {
    return null;
  }
  const slotCandidate = parts.slice(5).join('~');
  if (!FUNGUS_VARIABLE_SLOTS.has(slotCandidate)) {
    return null;
  }
  const containerProp = decodeFungusSegment(parts[1]);
  const flowchart = decodeFungusSegment(parts[2]);
  const varKey = decodeFungusSegment(parts[3]);
  if (
    containerProp === null ||
    flowchart === null ||
    varKey === null ||
    containerProp.length === 0 ||
    flowchart.length === 0 ||
    varKey.length === 0
  ) {
    return null;
  }
  if (isExcludedFungusRootKey(containerProp)) {
    return null;
  }
  const rawOccurrence = parts[4];
  if (!CANONICAL_OCCURRENCE_REGEX.test(rawOccurrence)) {
    return null;
  }
  const occurrence = Number.parseInt(rawOccurrence, 10);
  if (!Number.isSafeInteger(occurrence)) {
    return null;
  }
  return {
    containerProp,
    flowchart,
    varKey,
    occurrence,
    slot: slotCandidate as FungusVariableSlot,
  };
}

type FungusNormalizedVarType =
  | 'boolean'
  | 'integer'
  | 'float'
  | 'string'
  | 'vector2'
  | 'vector3'
  | 'color';

type FungusCoercionKind = 'boolean' | 'integer' | 'float' | 'string';

interface FungusRootPartition {
  readonly matchedTableKeys: Set<string>;
  readonly rootScalarKeys: string[];
  readonly ownedRootKeys: Set<string>;
}

const FUNGUS_VALUE_SLOT_KEYS = [
  'boolValue',
  'intValue',
  'floatValue',
  'stringValue',
  'vector2Value',
  'vector3Value',
  'colorValue',
] as const;

const BASE_RESERVED_TABS: ReadonlySet<string> = new Set(['save-info']);

function normalizeFungusVarKey(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').trim().normalize('NFC');
}

function classifyFungusVariableType(rawType: unknown): FungusNormalizedVarType | null {
  if (typeof rawType !== 'string') return null;
  switch (rawType.trim().toLowerCase()) {
    case 'boolean':
    case 'bool':
      return 'boolean';
    case 'integer':
    case 'int':
      return 'integer';
    case 'float':
    case 'double':
    case 'number':
      return 'float';
    case 'string':
      return 'string';
    case 'vector2':
      return 'vector2';
    case 'vector3':
      return 'vector3';
    case 'color':
      return 'color';
    default:
      return null;
  }
}

function getActiveFungusVarType(record: Record<string, unknown>): FungusNormalizedVarType | null {
  const kind = classifyFungusVariableType(record.variableType);
  if (kind === null) return null;
  if (kind === 'vector2') return isPlainObject(record.vector2Value) ? 'vector2' : null;
  if (kind === 'vector3') return isPlainObject(record.vector3Value) ? 'vector3' : null;
  if (kind === 'color') return isPlainObject(record.colorValue) ? 'color' : null;
  return kind;
}

function isActiveFungusRecord(record: Record<string, unknown>): boolean {
  return getActiveFungusVarType(record) !== null;
}

function hasRecognizedFungusValueSlot(item: Record<string, unknown>): boolean {
  for (let i = 0; i < FUNGUS_VALUE_SLOT_KEYS.length; i += 1) {
    if (Object.hasOwn(item, FUNGUS_VALUE_SLOT_KEYS[i])) {
      return true;
    }
  }
  return false;
}

function isFungusVariableArray(
  value: unknown[],
  visitState: { visits: number },
  shouldCancel?: () => boolean
): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    visitState.visits += 1;
    if (visitState.visits > MAX_GENERIC_JSON_VISITS) {
      throw new SaveCodecError(
        'Fungus schema validation exceeded maximum node visit limit',
        'PARSE_FAILED'
      );
    }
    if (!Object.hasOwn(value, i)) {
      return false;
    }
    const item = value[i];
    if (!isPlainObject(item)) {
      return false;
    }
    if (typeof item.key !== 'string' || item.key.trim().length === 0) {
      return false;
    }
    if (typeof item.variableType !== 'string') {
      return false;
    }
    if (!hasRecognizedFungusValueSlot(item)) {
      return false;
    }
  }
  return true;
}

function partitionFungusRoot(
  root: Record<string, unknown>,
  shouldCancel?: () => boolean
): FungusRootPartition {
  const matchedTableKeys = new Set<string>();
  const rootScalarKeys: string[] = [];
  const ownedRootKeys = new Set<string>();
  const visitState = { visits: 0 };

  for (const propKey of Object.keys(root)) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    if (propKey === '') {
      ownedRootKeys.add(propKey);
      continue;
    }
    if (isExcludedFungusRootKey(propKey)) {
      continue;
    }
    const val = root[propKey];
    if (Array.isArray(val)) {
      if (isFungusVariableArray(val, visitState, shouldCancel)) {
        matchedTableKeys.add(propKey);
        ownedRootKeys.add(propKey);
      }
      continue;
    }
    if (isPlainObject(val)) {
      continue;
    }
    ownedRootKeys.add(propKey);
    if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
      rootScalarKeys.push(propKey);
    }
  }

  return { matchedTableKeys, rootScalarKeys, ownedRootKeys };
}

function extractFungusTypedVariables(
  root: Record<string, unknown>,
  ctx: JsonDialectExtractContext
): void {
  if (!isPlainObject(root)) {
    return;
  }

  const { matchedTableKeys, rootScalarKeys, ownedRootKeys } = partitionFungusRoot(
    root,
    ctx.shouldCancel
  );

  let visits = 0;
  const bumpVisits = (): void => {
    visits += 1;
    if (visits > MAX_GENERIC_JSON_VISITS) {
      throw new SaveCodecError(
        'Fungus schema extraction exceeded maximum node visit limit',
        'PARSE_FAILED'
      );
    }
  };

  let saveInfoRegistered = false;
  for (let i = 0; i < rootScalarKeys.length; i += 1) {
    if (ctx.shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    const propKey = rootScalarKeys[i];
    if (isExcludedFungusRootKey(propKey)) {
      continue;
    }
    bumpVisits();
    if (!saveInfoRegistered) {
      saveInfoRegistered = true;
      ctx.setTabLabel('save-info', 'Save Info');
    }
    const val = root[propKey];
    const defaultType = inferScalarTargetType(val);
    const defaultScalar = defaultType === 'boolean' ? false : defaultType === 'string' ? '' : 0;
    ctx.addField(
      'save-info',
      `meta~${encodeFungusSegment(propKey)}`,
      val,
      defaultScalar,
      defaultType,
      propKey
    );
  }

  const hasMultipleTables = matchedTableKeys.size > 1;
  const emittedFlowTabIds = new Set<string>();

  for (const containerProp of matchedTableKeys) {
    const records = root[containerProp] as Record<string, unknown>[];
    const tablePrefix =
      hasMultipleTables && containerProp !== 'savedVariables' ? containerProp : undefined;
    const encodedContainer = encodeFungusSegment(containerProp);
    const occurrenceCounts = new Map<string, number>();
    const flowTabCache = new Map<
      string,
      { tabId: string; label: string; encodedFlowchart: string }
    >();

    for (let i = 0; i < records.length; i += 1) {
      if (ctx.shouldCancel?.()) {
        throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
      }
      const record = records[i];
      const activeType = getActiveFungusVarType(record);
      if (activeType === null) {
        continue;
      }

      const rawFlowKey = typeof record.flowchartName === 'string' ? record.flowchartName : '';
      let tabInfo = flowTabCache.get(rawFlowKey);
      if (!tabInfo) {
        const { tabId, label } = toFungusFlowchartTabId(rawFlowKey, tablePrefix);
        const normalizedFlowchart = normalizeFungusFlowchartName(rawFlowKey);
        tabInfo = {
          tabId,
          label,
          encodedFlowchart: encodeFungusSegment(normalizedFlowchart),
        };
        flowTabCache.set(rawFlowKey, tabInfo);
      }

      if (!emittedFlowTabIds.has(tabInfo.tabId)) {
        emittedFlowTabIds.add(tabInfo.tabId);
        ctx.setTabLabel(tabInfo.tabId, tabInfo.label);
      }

      const baseVarName = normalizeFungusVarKey(record.key as string);
      const encodedVarKey = encodeFungusSegment(baseVarName);
      const occKey = `${tabInfo.encodedFlowchart}~${encodedVarKey}`;
      const occurrence = occurrenceCounts.get(occKey) ?? 0;
      occurrenceCounts.set(occKey, occurrence + 1);

      const varLabel = occurrence === 0 ? baseVarName : `${baseVarName} (#${occurrence + 1})`;
      const keyPrefix = `fv~${encodedContainer}~${tabInfo.encodedFlowchart}~${encodedVarKey}~${String(occurrence)}~`;

      switch (activeType) {
        case 'boolean': {
          bumpVisits();
          const val = Object.hasOwn(record, 'boolValue') ? record.boolValue : undefined;
          ctx.addField(tabInfo.tabId, `${keyPrefix}boolValue`, val, false, 'boolean', varLabel);
          break;
        }
        case 'integer': {
          bumpVisits();
          const val = Object.hasOwn(record, 'intValue') ? record.intValue : undefined;
          ctx.addField(tabInfo.tabId, `${keyPrefix}intValue`, val, 0, 'number', varLabel);
          break;
        }
        case 'float': {
          bumpVisits();
          const val = Object.hasOwn(record, 'floatValue') ? record.floatValue : undefined;
          ctx.addField(tabInfo.tabId, `${keyPrefix}floatValue`, val, 0, 'number', varLabel);
          break;
        }
        case 'string': {
          bumpVisits();
          const val = Object.hasOwn(record, 'stringValue') ? record.stringValue : undefined;
          ctx.addField(tabInfo.tabId, `${keyPrefix}stringValue`, val, '', 'string', varLabel);
          break;
        }
        case 'vector2': {
          const container = record.vector2Value as Record<string, unknown>;
          for (const comp of ['x', 'y'] as const) {
            bumpVisits();
            const val = Object.hasOwn(container, comp) ? container[comp] : undefined;
            ctx.addField(
              tabInfo.tabId,
              `${keyPrefix}vector2Value~${comp}`,
              val,
              0,
              'number',
              `${varLabel}.${comp}`
            );
          }
          break;
        }
        case 'vector3': {
          const container = record.vector3Value as Record<string, unknown>;
          for (const comp of ['x', 'y', 'z'] as const) {
            bumpVisits();
            const val = Object.hasOwn(container, comp) ? container[comp] : undefined;
            ctx.addField(
              tabInfo.tabId,
              `${keyPrefix}vector3Value~${comp}`,
              val,
              0,
              'number',
              `${varLabel}.${comp}`
            );
          }
          break;
        }
        case 'color': {
          const container = record.colorValue as Record<string, unknown>;
          for (const comp of ['r', 'g', 'b', 'a'] as const) {
            bumpVisits();
            const val = Object.hasOwn(container, comp) ? container[comp] : undefined;
            ctx.addField(
              tabInfo.tabId,
              `${keyPrefix}colorValue~${comp}`,
              val,
              0,
              'number',
              `${varLabel}.${comp}`
            );
          }
          break;
        }
      }
    }
  }

  if (ctx.shouldCancel?.()) {
    throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
  }

  const reservedTabIds = new Set<string>(['save-info', ...emittedFlowTabIds]);
  extractGenericJsonSchema(root, ctx.addField, ctx.shouldCancel, {
    excludedRootKeys: ownedRootKeys,
    reservedTabIds,
    initialVisits: visits,
  });
}

function coerceFungusSlotValue(
  kind: FungusCoercionKind,
  rawVal: unknown
): { ok: true; value: boolean | number | string } | { ok: false } {
  switch (kind) {
    case 'boolean': {
      if (typeof rawVal === 'boolean') {
        return { ok: true, value: rawVal };
      }
      if (rawVal === 0) {
        return { ok: true, value: false };
      }
      if (rawVal === 1) {
        return { ok: true, value: true };
      }
      if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim().toLowerCase();
        if (trimmed === 'true') return { ok: true, value: true };
        if (trimmed === 'false') return { ok: true, value: false };
      }
      return { ok: false };
    }
    case 'integer': {
      if (typeof rawVal !== 'number' && (typeof rawVal !== 'string' || rawVal.trim() === '')) {
        return { ok: false };
      }
      const n = typeof rawVal === 'number' ? rawVal : Number(rawVal);
      if (!Number.isFinite(n)) {
        return { ok: false };
      }
      const t = Math.trunc(n);
      return { ok: true, value: Object.is(t, -0) ? 0 : t };
    }
    case 'float': {
      if (typeof rawVal !== 'number' && (typeof rawVal !== 'string' || rawVal.trim() === '')) {
        return { ok: false };
      }
      const n = typeof rawVal === 'number' ? rawVal : Number(rawVal);
      if (!Number.isFinite(n)) {
        return { ok: false };
      }
      return { ok: true, value: Object.is(n, -0) ? 0 : n };
    }
    case 'string': {
      if (rawVal === null || rawVal === undefined) {
        return { ok: true, value: '' };
      }
      if (typeof rawVal === 'string') {
        return { ok: true, value: rawVal };
      }
      if (typeof rawVal === 'boolean') {
        return { ok: true, value: String(rawVal) };
      }
      if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
        return { ok: true, value: String(Object.is(rawVal, -0) ? 0 : rawVal) };
      }
      return { ok: false };
    }
  }
}

function isMutableFungusMetaValue(existing: unknown): boolean {
  return (
    (typeof existing === 'number' && Number.isFinite(existing)) ||
    typeof existing === 'string' ||
    typeof existing === 'boolean'
  );
}

function isMutableFungusLeafValue(existing: unknown): boolean {
  return (
    existing === undefined ||
    existing === null ||
    typeof existing === 'string' ||
    typeof existing === 'boolean' ||
    (typeof existing === 'number' && Number.isFinite(existing))
  );
}

function resolveActiveSlotTarget(
  record: Record<string, unknown>,
  activeType: FungusNormalizedVarType,
  slot: FungusVariableSlot
): { container: Record<string, unknown>; prop: string; coercionKind: FungusCoercionKind } | null {
  switch (activeType) {
    case 'boolean':
      return slot === 'boolValue'
        ? { container: record, prop: 'boolValue', coercionKind: 'boolean' }
        : null;
    case 'integer':
      return slot === 'intValue'
        ? { container: record, prop: 'intValue', coercionKind: 'integer' }
        : null;
    case 'float':
      return slot === 'floatValue'
        ? { container: record, prop: 'floatValue', coercionKind: 'float' }
        : null;
    case 'string':
      return slot === 'stringValue'
        ? { container: record, prop: 'stringValue', coercionKind: 'string' }
        : null;
    case 'vector2':
      if (slot === 'vector2Value~x' || slot === 'vector2Value~y') {
        return {
          container: record.vector2Value as Record<string, unknown>,
          prop: slot.slice('vector2Value~'.length),
          coercionKind: 'float',
        };
      }
      return null;
    case 'vector3':
      if (slot === 'vector3Value~x' || slot === 'vector3Value~y' || slot === 'vector3Value~z') {
        return {
          container: record.vector3Value as Record<string, unknown>,
          prop: slot.slice('vector3Value~'.length),
          coercionKind: 'float',
        };
      }
      return null;
    case 'color':
      if (
        slot === 'colorValue~r' ||
        slot === 'colorValue~g' ||
        slot === 'colorValue~b' ||
        slot === 'colorValue~a'
      ) {
        return {
          container: record.colorValue as Record<string, unknown>,
          prop: slot.slice('colorValue~'.length),
          coercionKind: 'float',
        };
      }
      return null;
  }
}

function applyFungusRecordMutation(
  record: Record<string, unknown>,
  decoded: FungusDecodedVariableKey,
  tabId: string,
  key: string,
  rawVal: unknown,
  logger?: EngineLogger
): void {
  const activeType = getActiveFungusVarType(record);
  if (activeType === null) {
    if (logger) {
      safeLog(
        logger,
        'warn',
        '[FungusTypedVariablesDialect] Refusing write to inactive Fungus record',
        { tabId, key, slot: decoded.slot }
      );
    }
    return;
  }

  const target = resolveActiveSlotTarget(record, activeType, decoded.slot);
  if (target === null) {
    if (logger) {
      safeLog(
        logger,
        'warn',
        '[FungusTypedVariablesDialect] Refusing write to inactive or mismatched variable slot',
        { tabId, key, slot: decoded.slot, variableType: activeType }
      );
    }
    return;
  }

  const existing = Object.hasOwn(target.container, target.prop)
    ? target.container[target.prop]
    : undefined;
  if (!isMutableFungusLeafValue(existing)) {
    if (logger) {
      safeLog(
        logger,
        'warn',
        '[FungusTypedVariablesDialect] Refusing to overwrite non-finite or non-scalar slot value',
        {
          tabId,
          key,
          slot: decoded.slot,
          existingType: existing === null ? 'null' : Array.isArray(existing) ? 'array' : typeof existing,
        }
      );
    }
    return;
  }

  const coerced = coerceFungusSlotValue(target.coercionKind, rawVal);
  if (!coerced.ok) {
    if (logger) {
      safeLog(
        logger,
        'warn',
        '[FungusTypedVariablesDialect] Rejected invalid value for Fungus variable slot',
        {
          tabId,
          key,
          slot: decoded.slot,
          expectedType: target.coercionKind,
          rawValType: rawVal === null ? 'null' : Array.isArray(rawVal) ? 'array' : typeof rawVal,
        }
      );
    }
    return;
  }

  target.container[target.prop] = coerced.value;
}

function applyFungusTypedVariableDeltas(
  root: Record<string, unknown>,
  entries: readonly JsonSchemaDeltaEntry[],
  logger?: EngineLogger
): void {
  if (!isPlainObject(root)) {
    if (logger) {
      safeLog(
        logger,
        'warn',
        '[FungusTypedVariablesDialect] Non-plain-object root payload passed to applyDeltas',
        {
          rawType: root === null ? 'null' : Array.isArray(root) ? 'array' : typeof root,
        }
      );
    }
    return;
  }
  if (!Array.isArray(entries)) {
    if (logger) {
      safeLog(
        logger,
        'warn',
        '[FungusTypedVariablesDialect] Ignoring non-array entries passed to applyDeltas',
        {
          rawType: entries === null ? 'null' : typeof entries,
        }
      );
    }
    return;
  }

  const rawEntries: readonly unknown[] = entries;
  const validEntries: JsonSchemaDeltaEntry[] = [];
  let fvCount = 0;
  for (let i = 0; i < rawEntries.length; i += 1) {
    if (!Object.hasOwn(rawEntries, i)) {
      continue;
    }
    const entry = rawEntries[i];
    const isObj = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
    const rawTabId = isObj ? (entry as { tabId?: unknown }).tabId : undefined;
    const rawKey = isObj ? (entry as { key?: unknown }).key : undefined;
    if (
      !isObj ||
      typeof rawTabId !== 'string' ||
      typeof rawKey !== 'string' ||
      !rawTabId ||
      !rawKey
    ) {
      if (logger) {
        safeLog(logger, 'warn', '[FungusTypedVariablesDialect] Skipping malformed delta entry', {
          entryIndex: i,
          entryType: entry === null ? 'null' : Array.isArray(entry) ? 'array' : typeof entry,
          tabIdType: rawTabId === null ? 'null' : typeof rawTabId,
          keyType: rawKey === null ? 'null' : typeof rawKey,
          ...(typeof rawTabId === 'string' && !rawTabId ? { emptyTabId: true } : {}),
          ...(typeof rawKey === 'string' && !rawKey ? { emptyKey: true } : {}),
        });
      }
      continue;
    }
    const rawVal = (entry as { rawVal?: unknown }).rawVal;
    validEntries.push({ tabId: rawTabId, key: rawKey, rawVal });
    if (rawTabId.startsWith('flow_') && rawKey.startsWith('fv~')) {
      fvCount += 1;
    }
  }
  if (validEntries.length === 0) {
    return;
  }

  let rootPartition: FungusRootPartition | null = null;
  const getRootPartition = (): FungusRootPartition => {
    if (!rootPartition) {
      rootPartition = partitionFungusRoot(root);
    }
    return rootPartition;
  };

  let reservedTabIds: Set<string> | null = null;
  let recordIndex: Map<string, Map<string, Map<string, Record<string, unknown>[]>>> | null = null;

  const buildFusedIndexAndReservedTabs = (): {
    reserved: Set<string>;
    index: Map<string, Map<string, Map<string, Record<string, unknown>[]>>>;
  } => {
    if (reservedTabIds && recordIndex) {
      return { reserved: reservedTabIds, index: recordIndex };
    }
    const { matchedTableKeys } = getRootPartition();
    const hasMultipleTables = matchedTableKeys.size > 1;
    const nextReserved = new Set<string>(['save-info']);
    const nextIndex = new Map<string, Map<string, Map<string, Record<string, unknown>[]>>>();
    let scanVisits = 0;

    for (const containerProp of matchedTableKeys) {
      const records = root[containerProp] as Record<string, unknown>[];
      const tablePrefix =
        hasMultipleTables && containerProp !== 'savedVariables' ? containerProp : undefined;
      const flowTabCache = new Map<string, { tabId: string; normalizedFlowchart: string }>();
      const byFlow = new Map<string, Map<string, Record<string, unknown>[]>>();
      nextIndex.set(containerProp, byFlow);

      for (let i = 0; i < records.length; i += 1) {
        scanVisits += 1;
        if (scanVisits > MAX_GENERIC_JSON_VISITS) {
          throw new SaveCodecError(
            'Fungus delta indexing exceeded maximum node visit limit',
            'PARSE_FAILED'
          );
        }
        const record = records[i];
        if (!isActiveFungusRecord(record)) {
          continue;
        }
        const rawFlowKey = typeof record.flowchartName === 'string' ? record.flowchartName : '';
        let tabInfo = flowTabCache.get(rawFlowKey);
        if (!tabInfo) {
          const { tabId } = toFungusFlowchartTabId(rawFlowKey, tablePrefix);
          tabInfo = {
            tabId,
            normalizedFlowchart: normalizeFungusFlowchartName(rawFlowKey),
          };
          flowTabCache.set(rawFlowKey, tabInfo);
        }
        nextReserved.add(tabInfo.tabId);

        let byVar = byFlow.get(tabInfo.normalizedFlowchart);
        if (!byVar) {
          byVar = new Map<string, Record<string, unknown>[]>();
          byFlow.set(tabInfo.normalizedFlowchart, byVar);
        }
        const normalizedVarKey = normalizeFungusVarKey(record.key as string);
        let bucket = byVar.get(normalizedVarKey);
        if (!bucket) {
          bucket = [];
          byVar.set(normalizedVarKey, bucket);
        }
        bucket.push(record);
      }
    }

    reservedTabIds = nextReserved;
    recordIndex = nextIndex;
    return { reserved: nextReserved, index: nextIndex };
  };

  const ensureReservedTabIds = (): Set<string> => {
    if (reservedTabIds) {
      return reservedTabIds;
    }
    if (fvCount >= 2) {
      return buildFusedIndexAndReservedTabs().reserved;
    }
    const { matchedTableKeys } = getRootPartition();
    const hasMultipleTables = matchedTableKeys.size > 1;
    const nextReserved = new Set<string>(['save-info']);
    let scanVisits = 0;

    for (const containerProp of matchedTableKeys) {
      const records = root[containerProp] as Record<string, unknown>[];
      const tablePrefix =
        hasMultipleTables && containerProp !== 'savedVariables' ? containerProp : undefined;
      const flowTabCache = new Map<string, string>();

      for (let i = 0; i < records.length; i += 1) {
        scanVisits += 1;
        if (scanVisits > MAX_GENERIC_JSON_VISITS) {
          throw new SaveCodecError(
            'Fungus delta tab resolution exceeded maximum node visit limit',
            'PARSE_FAILED'
          );
        }
        const record = records[i];
        if (!isActiveFungusRecord(record)) {
          continue;
        }
        const rawFlowKey = typeof record.flowchartName === 'string' ? record.flowchartName : '';
        let tabId = flowTabCache.get(rawFlowKey);
        if (tabId === undefined) {
          tabId = toFungusFlowchartTabId(rawFlowKey, tablePrefix).tabId;
          flowTabCache.set(rawFlowKey, tabId);
        }
        nextReserved.add(tabId);
      }
    }

    reservedTabIds = nextReserved;
    return nextReserved;
  };

  for (let entryIdx = 0; entryIdx < validEntries.length; entryIdx += 1) {
    const { tabId, key, rawVal } = validEntries[entryIdx];

    // Step 1: O(1) root scalar metadata updates via save-info:meta~<encoded>
    if (tabId === 'save-info' && key.startsWith('meta~')) {
      const propKey = decodeFungusSegment(key.slice(5));
      if (!propKey || isExcludedFungusRootKey(propKey)) {
        if (logger) {
          safeLog(
            logger,
            'warn',
            '[FungusTypedVariablesDialect] Rejected invalid or excluded root metadata key',
            { tabId, key }
          );
        }
        continue;
      }
      if (!Object.hasOwn(root, propKey)) {
        if (logger) {
          safeLog(
            logger,
            'warn',
            '[FungusTypedVariablesDialect] Missing root metadata property',
            { tabId, key }
          );
        }
        continue;
      }
      const existing = root[propKey];
      if (!isMutableFungusMetaValue(existing)) {
        if (logger) {
          safeLog(
            logger,
            'warn',
            '[FungusTypedVariablesDialect] Refusing to overwrite non-scalar or non-finite root metadata property',
            {
              tabId,
              key,
              existingType:
                existing === null ? 'null' : Array.isArray(existing) ? 'array' : typeof existing,
            }
          );
        }
        continue;
      }
      const targetType = inferScalarTargetType(existing);
      const coercionKind: FungusCoercionKind =
        targetType === 'boolean' ? 'boolean' : targetType === 'string' ? 'string' : 'float';
      const coerced = coerceFungusSlotValue(coercionKind, rawVal);
      if (!coerced.ok) {
        if (logger) {
          safeLog(
            logger,
            'warn',
            '[FungusTypedVariablesDialect] Rejected invalid value for root metadata property',
            {
              tabId,
              key,
              expectedType: coercionKind,
              rawValType:
                rawVal === null ? 'null' : Array.isArray(rawVal) ? 'array' : typeof rawVal,
            }
          );
        }
        continue;
      }
      root[propKey] = coerced.value;
      continue;
    }

    // Step 2: Lazily partition root once per batch
    const { matchedTableKeys, ownedRootKeys } = getRootPartition();
    const hasMultipleTables = matchedTableKeys.size > 1;

    // Step 3: Fungus variable slot candidates
    if (tabId.startsWith('flow_') && key.startsWith('fv~')) {
      const decoded = decodeFungusVariableKey(key);
      if (decoded !== null && matchedTableKeys.has(decoded.containerProp)) {
        const tablePrefix =
          hasMultipleTables && decoded.containerProp !== 'savedVariables'
            ? decoded.containerProp
            : undefined;
        const expectedTabId = toFungusFlowchartTabId(decoded.flowchart, tablePrefix).tabId;

        if (tabId === expectedTabId) {
          if (fvCount >= 2) {
            const { reserved, index } = buildFusedIndexAndReservedTabs();
            if (reserved.has(tabId)) {
              const targetRecord = index
                .get(decoded.containerProp)
                ?.get(decoded.flowchart)
                ?.get(decoded.varKey)?.[decoded.occurrence];
              if (targetRecord) {
                applyFungusRecordMutation(targetRecord, decoded, tabId, key, rawVal, logger);
              } else if (logger) {
                safeLog(
                  logger,
                  'warn',
                  '[FungusTypedVariablesDialect] Unmatched Fungus variable key',
                  { tabId, key, slot: decoded.slot }
                );
              }
              continue;
            }
          } else {
            const records = root[decoded.containerProp] as Record<string, unknown>[];
            let scanVisits = 0;
            let seenOccurrence = 0;
            let matchedRecord: Record<string, unknown> | null = null;

            for (let i = 0; i < records.length; i += 1) {
              scanVisits += 1;
              if (scanVisits > MAX_GENERIC_JSON_VISITS) {
                throw new SaveCodecError(
                  'Fungus delta scan exceeded maximum node visit limit',
                  'PARSE_FAILED'
                );
              }
              const record = records[i];
              if (!isActiveFungusRecord(record)) {
                continue;
              }
              if (
                normalizeFungusFlowchartName(record.flowchartName) === decoded.flowchart &&
                normalizeFungusVarKey(record.key as string) === decoded.varKey
              ) {
                if (seenOccurrence === decoded.occurrence) {
                  matchedRecord = record;
                  break;
                }
                seenOccurrence += 1;
              }
            }

            if (matchedRecord !== null) {
              applyFungusRecordMutation(matchedRecord, decoded, tabId, key, rawVal, logger);
              continue;
            }
            if (ensureReservedTabIds().has(tabId)) {
              if (logger) {
                safeLog(
                  logger,
                  'warn',
                  '[FungusTypedVariablesDialect] Unmatched Fungus variable key',
                  { tabId, key, slot: decoded.slot }
                );
              }
              continue;
            }
          }
        }
      }
    }

    // Step 4: Scoped sibling delegation
    applyGenericJsonDelta(root, tabId, key, rawVal, logger, {
      excludedRootKeys: ownedRootKeys,
      reservedTabIds: tabId.startsWith('flow_') ? ensureReservedTabIds() : BASE_RESERVED_TABS,
    });
  }
}

export const FungusTypedVariablesDialect: JsonSchemaDialect = Object.freeze({
  id: 'fungus-typed-variables',
  match(root: Record<string, unknown>): boolean {
    if (!isPlainObject(root)) {
      return false;
    }
    return partitionFungusRoot(root).matchedTableKeys.size > 0;
  },
  extract(root: Record<string, unknown>, ctx: JsonDialectExtractContext): void {
    extractFungusTypedVariables(root, ctx);
  },
  applyDelta(
    root: Record<string, unknown>,
    tabId: string,
    key: string,
    rawVal: unknown,
    logger?: EngineLogger
  ): void {
    applyFungusTypedVariableDeltas(root, [{ tabId, key, rawVal }], logger);
  },
  applyDeltas(
    root: Record<string, unknown>,
    entries: readonly JsonSchemaDeltaEntry[],
    logger?: EngineLogger
  ): void {
    applyFungusTypedVariableDeltas(root, entries, logger);
  },
});
