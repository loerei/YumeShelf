import { isDangerousKey } from '../../sanitize.js';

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
