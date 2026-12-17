import type { SaveEngineFamily } from '../types.js';

export function normalizeSaveEngineFamily(engine?: string | null): SaveEngineFamily | null {
  if (typeof engine !== 'string') {
    return null;
  }
  const lower = engine.trim().toLowerCase();
  if (!lower || lower === 'user-override' || lower === 'unknown') {
    return null;
  }
  if (lower === 'unity') {
    return 'unity';
  }
  if (lower === 'unreal' || lower === 'unreal engine' || lower === 'unreal-sav') {
    return 'unreal';
  }
  if (lower === 'wolf' || lower === 'wolf-rpg' || lower === 'wolf rpg' || lower === 'wolf-sav') {
    return 'wolf-rpg';
  }
  if (lower === 'renpy' || lower === "ren'py" || lower === 'renpy-pickle') {
    return 'renpy';
  }
  if (
    lower === 'rpgm' ||
    lower === 'rpg-maker' ||
    lower === 'rpg-mv-mz' ||
    lower === 'rpg-vxace' ||
    lower.startsWith('rpg maker') ||
    lower.startsWith('rpg-maker-')
  ) {
    return 'rpg-maker';
  }
  if (lower === 'bakin' || lower === 'bakin-sgs') {
    return 'bakin';
  }
  if (lower === 'flash' || lower === 'adobe flash' || lower === 'flash-sol') {
    return 'flash';
  }
  return 'other';
}
