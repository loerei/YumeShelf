import { SaveCodecError } from '../errors.js';
import { isDangerousKey, isPlainObject } from '../sanitize.js';
import { safeLog } from '../safe-log.js';
import {
  UTAGE_WIRE_META,
  inferUtageParamScalar,
  type UtageWireMeta,
} from '../unity-utage.js';
import type { EngineLogger } from '../../types.js';
import type { AddSaveFieldFn } from './index.js';

export function escapeUtageSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function unescapeUtageSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function encodeUtageParamKey(sheetName: string, structKey: string, paramKey: string): string {
  return `${escapeUtageSegment(sheetName)}/${escapeUtageSegment(structKey)}/${escapeUtageSegment(paramKey)}`;
}

export function decodeUtageParamKey(
  encoded: string
): { sheetName: string; structKey: string; paramKey: string } | null {
  const parts = encoded.split('/');
  if (parts.length !== 3) return null;
  return {
    sheetName: unescapeUtageSegment(parts[0]!),
    structKey: unescapeUtageSegment(parts[1]!),
    paramKey: unescapeUtageSegment(parts[2]!),
  };
}

function toSafeTabId(sheetName: string): string {
  const trimmed = sheetName.trim();
  if (!trimmed || trimmed === 'save-info') return `sheet_${encodeURIComponent(sheetName)}`;
  return trimmed.includes(':') ? trimmed.replace(/:/g, '%3A') : trimmed;
}

function defaultScalarForType(t: 'number' | 'string' | 'boolean'): number | string | boolean {
  if (t === 'boolean') return false;
  if (t === 'string') return '';
  return 0;
}

function formatUtageParamValue(rawVal: unknown, previousWireValue: string): string {
  if (typeof rawVal === 'boolean') {
    return rawVal ? 'True' : 'False';
  }
  if (typeof rawVal === 'number') {
    if (!Number.isFinite(rawVal)) {
      throw new SaveCodecError(`Non-finite numeric value for Utage parameter: ${rawVal}`, 'PARSE_FAILED');
    }
    const normalized = Object.is(rawVal, -0) ? 0 : rawVal;
    return String(normalized);
  }
  if (typeof rawVal === 'string') {
    if (previousWireValue === 'True' || previousWireValue === 'False') {
      const lower = rawVal.trim().toLowerCase();
      if (lower === 'true') return 'True';
      if (lower === 'false') return 'False';
    }
    return rawVal;
  }
  if (rawVal === null || rawVal === undefined) {
    return '';
  }
  return String(rawVal);
}

export function extractUnityUtageSchema(
  rawData: Record<string, unknown>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  const meta = (rawData as Record<symbol, unknown>)[UTAGE_WIRE_META] as UtageWireMeta | undefined;
  if (!meta) return;

  if (meta.magic === 'Save') {
    addField('save-info', 'title', meta.title ?? '', '', 'string', 'Title');
  }

  if (!meta.paramManager) return;

  for (const sheet of meta.paramManager.sheets) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    const tabId = toSafeTabId(sheet.sheetName);
    for (const st of sheet.structs) {
      if (shouldCancel?.()) {
        throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
      }
      for (const param of st.params) {
        const key = encodeUtageParamKey(sheet.sheetName, st.structKey, param.key);
        const inferred = inferUtageParamScalar(param.value);
        const label = st.structKey ? `[${st.structKey}] ${param.key}` : param.key;
        addField(
          tabId,
          key,
          inferred.value,
          defaultScalarForType(inferred.type),
          inferred.type,
          label
        );
      }
    }
  }
}

export function applyUnityUtageDelta(
  decoded: Record<string, unknown>,
  tabId: string,
  key: string,
  rawVal: unknown,
  logger?: EngineLogger
): void {
  const meta = (decoded as Record<symbol, unknown>)[UTAGE_WIRE_META] as UtageWireMeta | undefined;
  if (!meta) {
    safeLog(logger, 'warn', 'Skipped Utage delta update because UTAGE_WIRE_META is missing', {
      tabId,
      key,
    });
    return;
  }

  if (tabId === 'save-info' && key === 'title' && meta.magic === 'Save') {
    const nextTitle = rawVal === null || rawVal === undefined ? '' : String(rawVal);
    meta.title = nextTitle;
    decoded.title = nextTitle;
    return;
  }

  if (!meta.paramManager) return;

  const target = decodeUtageParamKey(key);
  if (!target) {
    safeLog(logger, 'warn', 'Skipped malformed Utage parameter key', { tabId, key });
    return;
  }

  const sheet = meta.paramManager.sheets.find((s) => s.sheetName === target.sheetName);
  const st = sheet?.structs.find((s) => s.structKey === target.structKey);
  const param = st?.params.find((p) => p.key === target.paramKey);
  if (!param) {
    safeLog(logger, 'warn', 'Skipped unknown Utage parameter path', {
      tabId,
      sheetName: target.sheetName,
      structKey: target.structKey,
      paramKey: target.paramKey,
    });
    return;
  }

  const nextWireValue = formatUtageParamValue(rawVal, param.value);
  param.value = nextWireValue;

  // Keep plain DTO projection synchronized
  const paramsDto = decoded.params;
  if (
    isPlainObject(paramsDto) &&
    !isDangerousKey(target.sheetName) &&
    !isDangerousKey(target.paramKey)
  ) {
    const sheetDto = paramsDto[target.sheetName];
    if (isPlainObject(sheetDto)) {
      if (sheet!.structs.length === 1 && target.structKey === '') {
        sheetDto[target.paramKey] = inferUtageParamScalar(nextWireValue).value;
      } else if (!isDangerousKey(target.structKey)) {
        const rowDto = sheetDto[target.structKey];
        if (isPlainObject(rowDto)) {
          rowDto[target.paramKey] = inferUtageParamScalar(nextWireValue).value;
        }
      }
    }
  }
}
