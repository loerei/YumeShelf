import type {
  EngineCompatibilityRule,
  EngineCompatibilityRules,
  F95EngineTag,
} from '@yumeshelf/engine';
import { AddonError } from './errors.js';
import type {
  AddonCategory,
  AddonConfigField,
  AddonManifest,
  AddonManifestBase,
  AddonStrategy,
  AddonVariantAsset,
  CompanionVariantAsset,
  CompositeVariantAsset,
  ShimVariantAsset,
} from './types.js';

const ADDON_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SHA256_PATTERN = /^[a-fA-F0-9]{64}$/;
const SEMVER_MAX_LENGTH = 256;
const SEMVER_NUMERIC_ID = /^(?:0|[1-9][0-9]*)$/;
const SEMVER_PRERELEASE_ID = /^[0-9A-Za-z-]+$/;
const SEMVER_BUILD_ID = /^[0-9A-Za-z-]+$/;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_STRATEGIES = new Set<AddonStrategy>(['launch-args', 'shim', 'companion', 'composite']);
const VALID_CATEGORIES = new Set<AddonCategory>([
  'translation',
  'utility',
  'performance',
  'visual',
  'audio',
  'other',
]);
const VALID_OS = new Set<'win32' | 'linux' | 'darwin'>(['win32', 'linux', 'darwin']);
const VALID_ARCH = new Set<'x64' | 'arm64' | 'x86'>(['x64', 'arm64', 'x86']);
const VALID_ENGINE_TAGS = new Set<F95EngineTag>([
  'Unity',
  'RPGM',
  "Ren'Py",
  'Wolf RPG',
  'Unreal Engine',
  'Godot',
  'Flash',
  'HTML',
  'Java',
  'QSP',
  'RAGS',
  'ADRIFT',
  'Tads',
  'Others',
]);

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
  readonly build: readonly string[];
}

export function parseSemver(input: string): ParsedSemver | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > SEMVER_MAX_LENGTH) {
    return null;
  }

  let rest = input;
  let build: string[] = [];
  const plusIdx = rest.indexOf('+');
  if (plusIdx !== -1) {
    const buildStr = rest.slice(plusIdx + 1);
    rest = rest.slice(0, plusIdx);
    if (buildStr.length === 0) return null;
    build = buildStr.split('.');
    for (const part of build) {
      if (part.length === 0 || !SEMVER_BUILD_ID.test(part)) return null;
    }
  }

  let prerelease: (number | string)[] = [];
  const dashIdx = rest.indexOf('-');
  if (dashIdx !== -1) {
    const preStr = rest.slice(dashIdx + 1);
    rest = rest.slice(0, dashIdx);
    if (preStr.length === 0) return null;
    const preParts = preStr.split('.');
    for (const part of preParts) {
      if (part.length === 0 || !SEMVER_PRERELEASE_ID.test(part)) return null;
      if (/^[0-9]+$/.test(part)) {
        if (!SEMVER_NUMERIC_ID.test(part)) return null;
        const num = Number(part);
        if (!Number.isSafeInteger(num)) return null;
        prerelease.push(num);
      } else {
        prerelease.push(part);
      }
    }
  }

  const coreParts = rest.split('.');
  if (coreParts.length !== 3) return null;
  const nums: number[] = [];
  for (const part of coreParts) {
    if (!SEMVER_NUMERIC_ID.test(part)) return null;
    const num = Number(part);
    if (!Number.isSafeInteger(num)) return null;
    nums.push(num);
  }

  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease,
    build,
  };
}

export function isValidSemver(input: string): boolean {
  return parseSemver(input) !== null;
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new AddonError('MANIFEST_INVALID', `Invalid SemVer string in comparison: "${!pa ? a : b}"`);
  }

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (aHasPre && !bHasPre) return -1;
  if (!aHasPre && bHasPre) return 1;

  const len = Math.min(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i];
    const bi = pb.prerelease[i];
    if (ai === bi) continue;
    const aIsNum = typeof ai === 'number';
    const bIsNum = typeof bi === 'number';
    if (aIsNum && bIsNum) return ai < bi ? -1 : 1;
    if (aIsNum && !bIsNum) return -1;
    if (!aIsNum && bIsNum) return 1;
    return String(ai) < String(bi) ? -1 : 1;
  }

  if (pa.prerelease.length !== pb.prerelease.length) {
    return pa.prerelease.length < pb.prerelease.length ? -1 : 1;
  }
  return 0;
}

function assertNoPrototypePollution(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoPrototypePollution(item, seen);
    }
    return;
  }

  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new AddonError('MANIFEST_INVALID', `Forbidden prototype-pollution key "${key}" in manifest`);
    }
    assertNoPrototypePollution((value as Record<string, unknown>)[key], seen);
  }
}

function assertPlainObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" must be a non-empty string`);
  }
  return value;
}

function assertHttpsUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" must be a valid https URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" is not a valid URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new AddonError(
      'MANIFEST_INVALID',
      `Field "${field}" must use https: protocol (got ${parsed.protocol})`
    );
  }
  return value;
}

function assertSafeRelativePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" must be a non-empty relative path`);
  }
  if (value.includes('\0')) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" contains a null byte`);
  }
  if (value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" must be a relative path without drive or UNC prefix`);
  }
  const segments = value.split(/[\\/]/);
  for (const seg of segments) {
    if (seg === '..') {
      throw new AddonError('MANIFEST_INVALID', `Field "${field}" must not contain ".." traversal segments`);
    }
  }
  return value;
}

function parseStringArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" must be an array of strings`);
  }
  return value.map((item, idx) => {
    if (typeof item !== 'string') {
      throw new AddonError('MANIFEST_INVALID', `Field "${field}[${idx}]" must be a string`);
    }
    return item;
  });
}

function parseSafeRelativePathArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}" must be an array of relative paths`);
  }
  return value.map((item, idx) => assertSafeRelativePath(item, `${field}[${idx}]`));
}

function parseEngineCompatibility(value: unknown): EngineCompatibilityRules {
  if (value === '*') return '*';
  if (!Array.isArray(value) || value.length === 0) {
    throw new AddonError('MANIFEST_INVALID', 'Field "engineCompatibility" must be "*" or a non-empty array');
  }

  const rules: (F95EngineTag | EngineCompatibilityRule)[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item === 'string') {
      if (!VALID_ENGINE_TAGS.has(item as F95EngineTag)) {
        throw new AddonError('MANIFEST_INVALID', `Unknown engine tag "${item}" at engineCompatibility[${i}]`);
      }
      rules.push(item as F95EngineTag);
      continue;
    }
    const obj = assertPlainObject(item, `engineCompatibility[${i}]`);
    if (typeof obj.tag !== 'string' || !VALID_ENGINE_TAGS.has(obj.tag as F95EngineTag)) {
      throw new AddonError('MANIFEST_INVALID', `Invalid engine tag at engineCompatibility[${i}].tag`);
    }
    const rule: {
      tag: F95EngineTag;
      variants?: readonly string[];
      arch?: readonly ('x64' | 'arm64' | 'x86' | 'fat')[];
    } = { tag: obj.tag as F95EngineTag };

    if (obj.variants !== undefined) {
      const variants = parseStringArray(obj.variants, `engineCompatibility[${i}].variants`);
      if (variants.length === 0) {
        throw new AddonError('MANIFEST_INVALID', `engineCompatibility[${i}].variants must not be empty`);
      }
      rule.variants = variants;
    }
    if (obj.arch !== undefined) {
      const archArr = parseStringArray(obj.arch, `engineCompatibility[${i}].arch`);
      if (archArr.length === 0) {
        throw new AddonError('MANIFEST_INVALID', `engineCompatibility[${i}].arch must not be empty`);
      }
      for (const a of archArr) {
        if (a !== 'x64' && a !== 'arm64' && a !== 'x86' && a !== 'fat') {
          throw new AddonError('MANIFEST_INVALID', `Invalid arch "${a}" in engineCompatibility[${i}].arch`);
        }
      }
      rule.arch = archArr as readonly ('x64' | 'arm64' | 'x86' | 'fat')[];
    }
    rules.push(rule);
  }
  return rules;
}

function parseVariantAsset(raw: unknown, field: string): AddonVariantAsset {
  const obj = assertPlainObject(raw, field);
  const downloadUrl = assertHttpsUrl(obj.downloadUrl, `${field}.downloadUrl`);
  if (typeof obj.sha256 !== 'string' || !SHA256_PATTERN.test(obj.sha256)) {
    throw new AddonError('MANIFEST_INVALID', `Field "${field}.sha256" must be a 64-character hex SHA-256 digest`);
  }

  const asset: {
    id?: string;
    os?: readonly ('win32' | 'linux' | 'darwin')[];
    arch?: readonly ('x64' | 'arm64' | 'x86')[];
    engineVariant?: string;
    downloadUrl: string;
    sha256: string;
    shimFiles?: readonly string[];
    entryPoint?: string;
    companionArgs?: readonly string[];
  } = {
    downloadUrl,
    sha256: obj.sha256.toLowerCase(),
  };

  if (obj.id !== undefined) {
    asset.id = assertNonEmptyString(obj.id, `${field}.id`);
  }
  if (obj.os !== undefined) {
    const osList = parseStringArray(obj.os, `${field}.os`);
    for (const o of osList) {
      if (!VALID_OS.has(o as 'win32' | 'linux' | 'darwin')) {
        throw new AddonError('MANIFEST_INVALID', `Invalid os "${o}" in ${field}.os`);
      }
    }
    asset.os = osList as readonly ('win32' | 'linux' | 'darwin')[];
  }
  if (obj.arch !== undefined) {
    const archList = parseStringArray(obj.arch, `${field}.arch`);
    for (const a of archList) {
      if (!VALID_ARCH.has(a as 'x64' | 'arm64' | 'x86')) {
        throw new AddonError('MANIFEST_INVALID', `Invalid arch "${a}" in ${field}.arch`);
      }
    }
    asset.arch = archList as readonly ('x64' | 'arm64' | 'x86')[];
  }
  if (obj.engineVariant !== undefined) {
    asset.engineVariant = assertNonEmptyString(obj.engineVariant, `${field}.engineVariant`);
  }
  if (obj.shimFiles !== undefined) {
    asset.shimFiles = parseSafeRelativePathArray(obj.shimFiles, `${field}.shimFiles`);
  }
  if (obj.entryPoint !== undefined) {
    asset.entryPoint = assertSafeRelativePath(obj.entryPoint, `${field}.entryPoint`);
  }
  if (obj.companionArgs !== undefined) {
    asset.companionArgs = parseStringArray(obj.companionArgs, `${field}.companionArgs`);
  }

  return asset;
}

function parseLaunchEnv(value: unknown): Readonly<Record<string, string>> {
  const obj = assertPlainObject(value, 'launchEnv');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') {
      throw new AddonError('MANIFEST_INVALID', `Field "launchEnv.${k}" must be a string`);
    }
    out[k] = v;
  }
  return out;
}

function parseConfigSchema(value: unknown): readonly AddonConfigField[] {
  if (!Array.isArray(value)) {
    throw new AddonError('MANIFEST_INVALID', 'Field "configSchema" must be an array');
  }
  return value.map((item, idx) => {
    const obj = assertPlainObject(item, `configSchema[${idx}]`);
    const key = assertNonEmptyString(obj.key, `configSchema[${idx}].key`);
    const label = assertNonEmptyString(obj.label, `configSchema[${idx}].label`);
    if (
      obj.type !== 'string' &&
      obj.type !== 'number' &&
      obj.type !== 'boolean' &&
      obj.type !== 'select'
    ) {
      throw new AddonError('MANIFEST_INVALID', `Invalid type at configSchema[${idx}].type`);
    }
    return {
      key,
      type: obj.type,
      label,
      ...(obj.description !== undefined ? { description: assertNonEmptyString(obj.description, `configSchema[${idx}].description`) } : {}),
      ...(obj.default !== undefined ? { default: obj.default as string | number | boolean } : {}),
      ...(obj.required !== undefined ? { required: Boolean(obj.required) } : {}),
      ...(obj.options !== undefined ? { options: parseStringArray(obj.options, `configSchema[${idx}].options`) } : {}),
    };
  });
}

export function parseAddonManifest(raw: unknown): AddonManifest {
  const obj = assertPlainObject(raw, 'manifest');
  assertNoPrototypePollution(obj);

  if (obj.manifestVersion !== 1) {
    throw new AddonError(
      'MANIFEST_VERSION_UNSUPPORTED',
      `Unsupported manifestVersion: ${String(obj.manifestVersion)} (expected 1)`,
      { manifestVersion: obj.manifestVersion }
    );
  }

  const id = assertNonEmptyString(obj.id, 'id');
  if (!ADDON_ID_PATTERN.test(id)) {
    throw new AddonError('MANIFEST_INVALID', `Invalid add-on id "${id}" (must match /^[a-z0-9][a-z0-9-]{1,63}$/)`);
  }

  const name = assertNonEmptyString(obj.name, 'name');
  const author = assertNonEmptyString(obj.author, 'author');
  const description = assertNonEmptyString(obj.description, 'description');

  const version = assertNonEmptyString(obj.version, 'version');
  if (!isValidSemver(version)) {
    throw new AddonError('MANIFEST_INVALID', `Invalid SemVer version "${version}"`);
  }

  let minAppVersion: string | undefined;
  if (obj.minAppVersion !== undefined) {
    minAppVersion = assertNonEmptyString(obj.minAppVersion, 'minAppVersion');
    if (!isValidSemver(minAppVersion)) {
      throw new AddonError('MANIFEST_INVALID', `Invalid SemVer minAppVersion "${minAppVersion}"`);
    }
  }

  const readmeUrl = obj.readmeUrl !== undefined ? assertHttpsUrl(obj.readmeUrl, 'readmeUrl') : undefined;
  const changelogUrl = obj.changelogUrl !== undefined ? assertHttpsUrl(obj.changelogUrl, 'changelogUrl') : undefined;
  const engineCompatibility = parseEngineCompatibility(obj.engineCompatibility);

  if (typeof obj.category !== 'string' || !VALID_CATEGORIES.has(obj.category as AddonCategory)) {
    throw new AddonError('MANIFEST_INVALID', `Invalid category "${String(obj.category)}"`);
  }
  const category = obj.category as AddonCategory;

  if (typeof obj.strategy !== 'string' || !VALID_STRATEGIES.has(obj.strategy as AddonStrategy)) {
    throw new AddonError('MANIFEST_INVALID', `Invalid strategy "${String(obj.strategy)}"`);
  }
  const strategy = obj.strategy as AddonStrategy;

  const configSchema = obj.configSchema !== undefined ? parseConfigSchema(obj.configSchema) : undefined;

  const base: AddonManifestBase = {
    manifestVersion: 1,
    id,
    name,
    version,
    author,
    description,
    engineCompatibility,
    category,
    ...(minAppVersion !== undefined ? { minAppVersion } : {}),
    ...(readmeUrl !== undefined ? { readmeUrl } : {}),
    ...(changelogUrl !== undefined ? { changelogUrl } : {}),
    ...(configSchema !== undefined ? { configSchema } : {}),
  };

  const hasTopLevelAsset = obj.downloadUrl !== undefined || obj.sha256 !== undefined;
  const hasVariants = obj.variants !== undefined;

  if (hasTopLevelAsset && hasVariants) {
    throw new AddonError(
      'MANIFEST_INVALID',
      'Manifest cannot specify both top-level downloadUrl/sha256 and variants[] simultaneously'
    );
  }

  let normalizedVariants: AddonVariantAsset[] | undefined;
  if (hasTopLevelAsset) {
    normalizedVariants = [
      parseVariantAsset(
        {
          downloadUrl: obj.downloadUrl,
          sha256: obj.sha256,
          shimFiles: obj.shimFiles,
          entryPoint: obj.entryPoint,
          companionArgs: obj.companionArgs,
        },
        'manifest'
      ),
    ];
  } else if (hasVariants) {
    if (!Array.isArray(obj.variants) || obj.variants.length === 0) {
      throw new AddonError('MANIFEST_INVALID', 'Field "variants" must be a non-empty array');
    }
    normalizedVariants = obj.variants.map((v, i) => parseVariantAsset(v, `variants[${i}]`));
  }

  const launchArgs = obj.launchArgs !== undefined ? parseStringArray(obj.launchArgs, 'launchArgs') : undefined;
  const launchEnv = obj.launchEnv !== undefined ? parseLaunchEnv(obj.launchEnv) : undefined;

  if (strategy === 'launch-args') {
    return {
      ...base,
      strategy: 'launch-args',
      ...(launchArgs !== undefined ? { launchArgs } : {}),
      ...(launchEnv !== undefined ? { launchEnv } : {}),
      ...(normalizedVariants !== undefined ? { variants: normalizedVariants } : {}),
    };
  }

  if (strategy === 'shim') {
    if (!normalizedVariants || normalizedVariants.length === 0) {
      throw new AddonError('MANIFEST_INVALID', 'Strategy "shim" requires at least one variant asset');
    }
    for (let i = 0; i < normalizedVariants.length; i++) {
      const v = normalizedVariants[i];
      if (!v.shimFiles || v.shimFiles.length === 0) {
        throw new AddonError('MANIFEST_INVALID', `Strategy "shim" requires non-empty shimFiles on variants[${i}]`);
      }
    }
    return {
      ...base,
      strategy: 'shim',
      variants: normalizedVariants as readonly ShimVariantAsset[],
    };
  }

  if (strategy === 'companion') {
    if (!normalizedVariants || normalizedVariants.length === 0) {
      throw new AddonError('MANIFEST_INVALID', 'Strategy "companion" requires at least one variant asset');
    }
    for (let i = 0; i < normalizedVariants.length; i++) {
      const v = normalizedVariants[i];
      if (!v.entryPoint) {
        throw new AddonError('MANIFEST_INVALID', `Strategy "companion" requires non-empty entryPoint on variants[${i}]`);
      }
    }
    return {
      ...base,
      strategy: 'companion',
      variants: normalizedVariants as readonly CompanionVariantAsset[],
    };
  }

  // strategy === 'composite'
  if (!normalizedVariants || normalizedVariants.length === 0) {
    throw new AddonError('MANIFEST_INVALID', 'Strategy "composite" requires at least one variant asset');
  }
  const hasLaunchPayload =
    (launchArgs !== undefined && launchArgs.length > 0) ||
    (launchEnv !== undefined && Object.keys(launchEnv).length > 0);
  const hasVariantPayload = normalizedVariants.some(
    (v) => (v.shimFiles !== undefined && v.shimFiles.length > 0) || Boolean(v.entryPoint)
  );
  if (!hasLaunchPayload && !hasVariantPayload) {
    throw new AddonError(
      'MANIFEST_INVALID',
      'Strategy "composite" requires at least one strategy payload (launchArgs, launchEnv, shimFiles, or entryPoint)'
    );
  }

  return {
    ...base,
    strategy: 'composite',
    ...(launchArgs !== undefined ? { launchArgs } : {}),
    ...(launchEnv !== undefined ? { launchEnv } : {}),
    variants: normalizedVariants as readonly CompositeVariantAsset[],
  };
}
