import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateEngineCompatibility,
  matchesEngineCompatibility,
  type EngineCompatibilityRule,
  type GameEngineProfile,
} from '../dist/index.js';

function makeProfile(overrides: Partial<GameEngineProfile>): GameEngineProfile {
  return {
    tag: 'Unity',
    family: 'unity',
    variant: 'mono',
    arch: 'x64',
    runtime: 'mono',
    saveStrategy: 'custom',
    detectedBy: 'test',
    ...overrides,
  };
}

describe('evaluateEngineCompatibility', () => {
  it('returns exact for wildcard "*" on any input including unidentified values', () => {
    assert.equal(evaluateEngineCompatibility(null, '*'), 'exact');
    assert.equal(evaluateEngineCompatibility(undefined, '*'), 'exact');
    assert.equal(evaluateEngineCompatibility('Unknown', '*'), 'exact');
    assert.equal(
      evaluateEngineCompatibility(makeProfile({ tag: 'Others', family: 'unknown' }), '*'),
      'exact'
    );
    assert.equal(evaluateEngineCompatibility('Unity', '*'), 'exact');
    assert.equal(evaluateEngineCompatibility(makeProfile({ tag: 'RPGM', family: 'rpg-maker' }), '*'), 'exact');
  });

  it('strictly excludes unmatched engines and unidentified inputs when rules are specific', () => {
    assert.equal(evaluateEngineCompatibility('Godot', ['Unity', 'RPGM']), 'incompatible');
    assert.equal(evaluateEngineCompatibility(null, ['Unity', 'Others']), 'incompatible');
    assert.equal(evaluateEngineCompatibility(undefined, ['Unity', 'Others']), 'incompatible');
    assert.equal(evaluateEngineCompatibility('Unknown', ['Unity', 'Others']), 'incompatible');
    assert.equal(
      evaluateEngineCompatibility(makeProfile({ tag: 'Others', family: 'unknown' }), ['Others']),
      'incompatible'
    );
    // Identified 'Others' (e.g. family !== 'unknown') still matches 'Others'
    assert.equal(
      evaluateEngineCompatibility(makeProfile({ tag: 'Others', family: 'gamemaker' }), ['Others']),
      'exact'
    );
  });

  it('returns partial-unverified when arch is unknown or bare tag lacks constrained metadata', () => {
    const unityUnknownArch = makeProfile({ tag: 'Unity', variant: 'mono', arch: 'unknown' });
    assert.equal(
      evaluateEngineCompatibility(unityUnknownArch, [{ tag: 'Unity', variants: ['mono'], arch: ['x64'] }]),
      'partial-unverified'
    );
    assert.equal(
      evaluateEngineCompatibility('Unity', [{ tag: 'Unity', variants: ['mono'] }]),
      'partial-unverified'
    );
    assert.equal(
      evaluateEngineCompatibility('Unity', [{ tag: 'Unity', arch: ['x64'] }]),
      'partial-unverified'
    );
    assert.equal(
      evaluateEngineCompatibility('Unity', ['Unity']),
      'exact'
    );
  });

  it('enforces symmetric known-mismatch precedence over unknown metadata', () => {
    const rule: readonly EngineCompatibilityRule[] = [{ tag: 'Unity', variants: ['mono'], arch: ['x64'] }];

    // Known variant mismatch + unknown arch -> incompatible (not partial-unverified)
    const variantMismatchUnknownArch = makeProfile({ tag: 'Unity', variant: 'il2cpp', arch: 'unknown' });
    assert.equal(evaluateEngineCompatibility(variantMismatchUnknownArch, rule), 'incompatible');

    // Known arch mismatch + missing variant -> incompatible (not partial-unverified)
    const archMismatchNoVariant = makeProfile({ tag: 'Unity', variant: undefined, arch: 'x86' });
    assert.equal(evaluateEngineCompatibility(archMismatchNoVariant, rule), 'incompatible');
  });

  it('resolves multi-rule precedence (exact > partial-unverified > incompatible) without premature short-circuit', () => {
    const unityX64 = makeProfile({ tag: 'Unity', variant: 'mono', arch: 'x64' });
    assert.equal(
      evaluateEngineCompatibility(unityX64, [
        { tag: 'Unity', arch: ['x86'] },
        { tag: 'Unity', arch: ['x64'] },
      ]),
      'exact'
    );

    const unityUnknownArch = makeProfile({ tag: 'Unity', variant: 'mono', arch: 'unknown' });
    assert.equal(
      evaluateEngineCompatibility(unityUnknownArch, [
        { tag: 'Unity', variants: ['il2cpp'], arch: ['x64'] },
        { tag: 'Unity', variants: ['mono'], arch: ['x64'] },
      ]),
      'partial-unverified'
    );

    assert.equal(
      evaluateEngineCompatibility(unityUnknownArch, [
        { tag: 'Unity', variants: ['mono'], arch: ['x64'] },
        { tag: 'Unity', variants: ['mono'] },
      ]),
      'exact'
    );
  });

  it('matchesEngineCompatibility returns true for exact and partial-unverified, false for incompatible', () => {
    const unityUnknownArch = makeProfile({ tag: 'Unity', variant: 'mono', arch: 'unknown' });
    assert.equal(
      matchesEngineCompatibility(unityUnknownArch, [{ tag: 'Unity', variants: ['mono'], arch: ['x64'] }]),
      true
    );
    assert.equal(
      matchesEngineCompatibility(makeProfile({ tag: 'Unity', variant: 'mono', arch: 'x64' }), [
        { tag: 'Unity', variants: ['mono'], arch: ['x64'] },
      ]),
      true
    );
    assert.equal(
      matchesEngineCompatibility(makeProfile({ tag: 'Godot', family: 'godot' }), ['Unity']),
      false
    );
  });

  it('rejects arch: ["unknown"] at compile time', () => {
    const invalidRule: EngineCompatibilityRule = {
      tag: 'Unity',
      // @ts-expect-error 'unknown' is excluded from EngineCompatibilityRule['arch']
      arch: ['unknown'],
    };
    assert.equal(invalidRule.tag, 'Unity');
  });
});
