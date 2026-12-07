import {
  inferScalarTargetType,
  isDangerousKey,
  isPlainObject,
  normalizeScalarValue,
} from '../sanitize.js';
import { SaveCodecError } from '../errors.js';
import { safeLog } from '../safe-log.js';
import { escapeGenericJsonSegment, parseGenericJsonPath } from './generic-json.js';
import type { EngineLogger } from '../../types.js';
import type { AddSaveFieldFn } from './index.js';

const UNREAL_GVAS_RESERVED_KEYS = new Set(['$type', '_userMappings']);
const MAX_GVAS_SCHEMA_DEPTH = 64;
const MAX_GVAS_SCHEMA_VISITS = 50_000;

interface TraversalState {
  visits: number;
}

function isOpaqueGvasBlob(val: unknown): boolean {
  return (
    isPlainObject(val) &&
    typeof val.__rawBase64 === 'string' &&
    Object.keys(val).length === 1
  );
}

function defaultScalarForType(t: 'number' | 'string' | 'boolean'): number | string | boolean {
  if (t === 'boolean') return false;
  if (t === 'string') return '';
  return 0;
}

function visitGvasNode(
  node: Record<string, unknown> | unknown[],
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
  if (depth > MAX_GVAS_SCHEMA_DEPTH) {
    return;
  }
  if (activeStack.has(node) || isOpaqueGvasBlob(node)) {
    return;
  }

  state.visits += 1;
  if (state.visits > MAX_GVAS_SCHEMA_VISITS) {
    throw new SaveCodecError(
      'Unreal GVAS schema traversal exceeded maximum node visit limit',
      'PARSE_FAILED'
    );
  }

  activeStack.add(node);
  try {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const childKey = `${keyPrefix}[${i}]`;
        const childVal = node[i];
        if (
          typeof childVal === 'number' ||
          typeof childVal === 'string' ||
          typeof childVal === 'boolean'
        ) {
          state.visits += 1;
          if (state.visits > MAX_GVAS_SCHEMA_VISITS) {
            throw new SaveCodecError(
              'Unreal GVAS schema traversal exceeded maximum node visit limit',
              'PARSE_FAILED'
            );
          }
          const t = inferScalarTargetType(childVal);
          addField('variables', childKey, childVal, defaultScalarForType(t), t, childKey);
        } else if (Array.isArray(childVal) || (isPlainObject(childVal) && !isOpaqueGvasBlob(childVal))) {
          visitGvasNode(childVal, childKey, depth + 1, state, activeStack, addField, shouldCancel);
        }
      }
      return;
    }

    for (const k of Object.keys(node)) {
      if (shouldCancel?.()) {
        throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
      }
      if (isDangerousKey(k)) continue;
      const escaped = escapeGenericJsonSegment(k);
      const childKey = keyPrefix ? `${keyPrefix}.${escaped}` : escaped;
      const childVal = node[k];

      if (
        typeof childVal === 'number' ||
        typeof childVal === 'string' ||
        typeof childVal === 'boolean'
      ) {
        state.visits += 1;
        if (state.visits > MAX_GVAS_SCHEMA_VISITS) {
          throw new SaveCodecError(
            'Unreal GVAS schema traversal exceeded maximum node visit limit',
            'PARSE_FAILED'
          );
        }
        const t = inferScalarTargetType(childVal);
        addField('variables', childKey, childVal, defaultScalarForType(t), t, childKey);
      } else if (Array.isArray(childVal) || (isPlainObject(childVal) && !isOpaqueGvasBlob(childVal))) {
        visitGvasNode(childVal, childKey, depth + 1, state, activeStack, addField, shouldCancel);
      }
    }
  } finally {
    activeStack.delete(node);
  }
}

export function extractUnrealGvasSchema(
  rawData: Record<string, unknown>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  const activeStack = new WeakSet<object>();
  activeStack.add(rawData);
  const state: TraversalState = { visits: 0 };

  for (const propKey of Object.keys(rawData)) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    if (UNREAL_GVAS_RESERVED_KEYS.has(propKey) || isDangerousKey(propKey)) {
      continue;
    }

    const val = rawData[propKey];
    const escapedKey = escapeGenericJsonSegment(propKey);

    if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
      state.visits += 1;
      if (state.visits > MAX_GVAS_SCHEMA_VISITS) {
        throw new SaveCodecError(
          'Unreal GVAS schema traversal exceeded maximum node visit limit',
          'PARSE_FAILED'
        );
      }
      const t = inferScalarTargetType(val);
      addField('variables', escapedKey, val, defaultScalarForType(t), t, propKey);
    } else if (Array.isArray(val) || (isPlainObject(val) && !isOpaqueGvasBlob(val))) {
      visitGvasNode(val, escapedKey, 1, state, activeStack, addField, shouldCancel);
    }
  }
}

export function applyUnrealGvasDelta(
  decoded: Record<string, unknown>,
  _tabId: string,
  key: string,
  rawVal: unknown,
  logger?: EngineLogger
): void {
  const segments = parseGenericJsonPath(key);
  if (!segments || segments.length === 0) {
    safeLog(logger, 'warn', '[applyUnrealGvasDelta] Invalid or dangerous path rejected', { key });
    return;
  }

  const first = segments[0];
  if (first.kind !== 'prop' || UNREAL_GVAS_RESERVED_KEYS.has(first.key) || isDangerousKey(first.key)) {
    safeLog(logger, 'warn', '[applyUnrealGvasDelta] Reserved or dangerous root key rejected', { key });
    return;
  }

  let current: unknown = decoded;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (isOpaqueGvasBlob(current)) {
      safeLog(logger, 'warn', '[applyUnrealGvasDelta] Mutation into opaque GVAS blob rejected', { key });
      return;
    }
    if (seg.kind === 'prop') {
      if (!isPlainObject(current) || isDangerousKey(seg.key) || !Object.hasOwn(current, seg.key)) {
        return;
      }
      current = current[seg.key];
    } else {
      if (!Array.isArray(current) || seg.index < 0 || seg.index >= current.length) {
        return;
      }
      current = current[seg.index];
    }
  }

  if (isOpaqueGvasBlob(current)) {
    safeLog(logger, 'warn', '[applyUnrealGvasDelta] Mutation into opaque GVAS blob rejected', { key });
    return;
  }

  const leaf = segments[segments.length - 1];
  if (leaf.kind === 'prop') {
    if (!isPlainObject(current) || isDangerousKey(leaf.key)) {
      return;
    }
    const existing = Object.hasOwn(current, leaf.key) ? current[leaf.key] : undefined;
    if (isOpaqueGvasBlob(existing)) {
      safeLog(logger, 'warn', '[applyUnrealGvasDelta] Overwriting opaque GVAS blob rejected', { key });
      return;
    }
    const targetType = inferScalarTargetType(existing, typeof rawVal === 'boolean' ? 'boolean' : typeof rawVal === 'string' ? 'string' : 'number');
    current[leaf.key] = normalizeScalarValue(rawVal, targetType);
  } else {
    if (!Array.isArray(current) || leaf.index < 0 || leaf.index >= current.length) {
      return;
    }
    const existing = current[leaf.index];
    if (isOpaqueGvasBlob(existing)) {
      safeLog(logger, 'warn', '[applyUnrealGvasDelta] Overwriting opaque GVAS blob rejected', { key });
      return;
    }
    const targetType = inferScalarTargetType(existing, typeof rawVal === 'boolean' ? 'boolean' : typeof rawVal === 'string' ? 'string' : 'number');
    current[leaf.index] = normalizeScalarValue(rawVal, targetType);
  }
}
