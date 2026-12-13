import type { F95EngineTag, GameEngineProfile } from '../types.js';
import type { EngineCompatibilityInput } from './compatibility.js';

const F95_ENGINE_TAGS: ReadonlySet<F95EngineTag> = new Set<F95EngineTag>([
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

const CLASSIFIED_OTHER_ENGINE_LABELS: ReadonlySet<string> = new Set<string>([
  'GameMaker',
  'KiriKiri',
  'TyranoBuilder',
  'BGI / Ethornell',
  'CatSystem 2',
  'Siglus / RealLive',
  'Nitro+',
  'Majiro',
  'NScripter',
  'Artemis',
  'LiLiM',
  'LiveMaker',
  'AdvPlayer',
  'Silky',
  'SystemNNN',
  'Circus',
  'E-mote',
]);

/**
 * Authoritative formatter converting GameEngineProfile into a human-readable display label.
 * Returns undefined for native binaries or unclassified profiles to prevent generic noise.
 */
export function formatEngineName(profile?: GameEngineProfile | null): string | undefined {
  if (!profile || profile.family === 'native' || profile.family === 'unknown') {
    return undefined;
  }

  if (profile.family === 'rpg-maker') {
    switch (profile.variant) {
      case 'mz':
        return 'RPG Maker MZ';
      case 'mv':
        return 'RPG Maker MV';
      case 'vx-ace':
        return 'RPG Maker VX Ace';
      case 'vx':
        return 'RPG Maker VX';
      case 'xp':
        return 'RPG Maker XP';
      case '2000-2003':
        return 'RPG Maker 2000/2003';
      default:
        return 'RPG Maker';
    }
  }

  switch (profile.family) {
    case 'unity':
      return 'Unity';
    case 'wolf-rpg':
      return 'Wolf RPG';
    case 'renpy':
      return "Ren'Py";
    case 'godot':
      return 'Godot';
    case 'unreal':
      return 'Unreal Engine';
    case 'flash':
      return 'Adobe Flash';
    case 'java':
      return 'Java';
    case 'qsp':
      return 'QSP';
    case 'rags':
      return 'RAGS';
    case 'adrift':
      return 'ADRIFT';
    case 'tads':
      return 'Tads';
    case 'html-webgl':
      return 'HTML / WebGL';
    case 'gamemaker':
      return 'GameMaker';
    case 'kirikiri':
      return 'KiriKiri';
    case 'tyranobuilder':
      return 'TyranoBuilder';
    case 'bgi-ethornell':
      return 'BGI / Ethornell';
    case 'catsystem':
      return 'CatSystem 2';
    case 'siglus-reallive':
      return 'Siglus / RealLive';
    case 'nitroplus':
      return 'Nitro+';
    case 'majiro':
      return 'Majiro';
    case 'nscripter':
      return 'NScripter';
    case 'artemis':
      return 'Artemis';
    case 'lilim':
      return 'LiLiM';
    case 'livemaker':
      return 'LiveMaker';
    case 'advplayer':
      return 'AdvPlayer';
    case 'silky':
      return 'Silky';
    case 'system-nnn':
      return 'SystemNNN';
    case 'circus':
      return 'Circus';
    case 'emote':
      return 'E-mote';
    default:
      return profile.tag && profile.tag !== 'Others' ? profile.tag : undefined;
  }
}

/**
 * Converts a stored display engine label (e.g. from StoredGameRecord.engine)
 * into a structured EngineCompatibilityInput for evaluateEngineCompatibility.
 */
export function mapStoredEngineToCompatibilityInput(
  engine: string | null | undefined
): EngineCompatibilityInput {
  const trimmed = engine?.trim();
  if (!trimmed || trimmed === 'Unknown') {
    return null;
  }

  switch (trimmed) {
    case 'RPG Maker MZ':
      return { tag: 'RPGM', family: 'rpg-maker', variant: 'mz', arch: 'unknown' };
    case 'RPG Maker MV':
      return { tag: 'RPGM', family: 'rpg-maker', variant: 'mv', arch: 'unknown' };
    case 'RPG Maker VX Ace':
      return { tag: 'RPGM', family: 'rpg-maker', variant: 'vx-ace', arch: 'unknown' };
    case 'RPG Maker VX':
      return { tag: 'RPGM', family: 'rpg-maker', variant: 'vx', arch: 'unknown' };
    case 'RPG Maker XP':
      return { tag: 'RPGM', family: 'rpg-maker', variant: 'xp', arch: 'unknown' };
    case 'RPG Maker 2000/2003':
      return { tag: 'RPGM', family: 'rpg-maker', variant: '2000-2003', arch: 'unknown' };
    case 'RPG Maker':
      return { tag: 'RPGM', family: 'rpg-maker', arch: 'unknown' };
    case 'Adobe Flash':
      return 'Flash';
    case 'HTML / WebGL':
      return 'HTML';
  }

  if (F95_ENGINE_TAGS.has(trimmed as F95EngineTag)) {
    return trimmed as F95EngineTag;
  }

  if (CLASSIFIED_OTHER_ENGINE_LABELS.has(trimmed)) {
    return 'Others';
  }

  return null;
}
