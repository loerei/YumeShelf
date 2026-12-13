import type { F95EngineTag, GameEngineProfile } from '../types.js';

export interface EngineCompatibilityRule {
  readonly tag: F95EngineTag;
  readonly variants?: readonly string[];
  readonly arch?: readonly Exclude<GameEngineProfile['arch'], 'unknown'>[];
}

export type EngineCompatibilityRules = '*' | readonly (F95EngineTag | EngineCompatibilityRule)[];
export type EngineCompatibilityResult = 'exact' | 'partial-unverified' | 'incompatible';
export type EngineCompatibilityProfile = Pick<GameEngineProfile, 'tag'> &
  Partial<Pick<GameEngineProfile, 'family' | 'variant' | 'arch'>>;
export type EngineCompatibilityInput =
  | EngineCompatibilityProfile
  | F95EngineTag
  | 'Unknown'
  | null
  | undefined;

function isUnidentifiedInput(
  profileOrTag: EngineCompatibilityInput
): profileOrTag is null | undefined | 'Unknown' {
  if (profileOrTag === null || profileOrTag === undefined || profileOrTag === 'Unknown') {
    return true;
  }
  if (typeof profileOrTag === 'object' && profileOrTag.tag === 'Others' && profileOrTag.family === 'unknown') {
    return true;
  }
  return false;
}

function evaluateSingleRule(
  profileOrTag: Exclude<EngineCompatibilityInput, null | undefined | 'Unknown'>,
  rule: F95EngineTag | EngineCompatibilityRule
): EngineCompatibilityResult {
  const tag = typeof profileOrTag === 'string' ? profileOrTag : profileOrTag.tag;
  const variant = typeof profileOrTag === 'string' ? undefined : profileOrTag.variant;
  const arch = typeof profileOrTag === 'string' ? undefined : profileOrTag.arch;

  if (typeof rule === 'string') {
    return tag === rule ? 'exact' : 'incompatible';
  }
  if (tag !== rule.tag) return 'incompatible';

  // 1. Fail-fast on any known constrained field mismatch
  if (rule.variants && variant !== undefined && !rule.variants.includes(variant)) {
    return 'incompatible';
  }
  if (rule.arch && arch !== undefined && arch !== 'unknown' && !rule.arch.includes(arch)) {
    return 'incompatible';
  }

  // 2. Missing/unknown metadata on a constrained field yields 'partial-unverified'
  const missingVariant = Boolean(rule.variants && variant === undefined);
  const missingArch = Boolean(rule.arch && (arch === undefined || arch === 'unknown'));
  if (missingVariant || missingArch) {
    return 'partial-unverified';
  }
  return 'exact';
}

export function evaluateEngineCompatibility(
  profileOrTag: EngineCompatibilityInput,
  rules: EngineCompatibilityRules
): EngineCompatibilityResult {
  if (rules === '*') {
    return 'exact';
  }
  if (isUnidentifiedInput(profileOrTag)) {
    return 'incompatible';
  }

  let best: EngineCompatibilityResult = 'incompatible';
  for (const rule of rules) {
    const result = evaluateSingleRule(profileOrTag, rule);
    if (result === 'exact') {
      return 'exact';
    }
    if (result === 'partial-unverified') {
      best = 'partial-unverified';
    }
  }
  return best;
}

export function matchesEngineCompatibility(
  profileOrTag: EngineCompatibilityInput,
  rules: EngineCompatibilityRules
): boolean {
  return evaluateEngineCompatibility(profileOrTag, rules) !== 'incompatible';
}
