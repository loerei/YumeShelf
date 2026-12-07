import type { FileSystemProvider, GameEngineProfile, ResolvedSaveLocation } from '../types.js';
import {
  baseName,
  dirName,
  getExeStem,
  joinPaths,
  normalizePath,
  sanitizePathComponent,
  isStrictlyContained,
} from './path-utils.js';
import { resolveBundleRoot } from '../bundle/app-bundle-inspector.js';
import {
  isDirectory,
  rankSaveCandidates,
  SAVE_DIR_NAMES,
  scanDirectoryForSaveFiles,
  type SaveCandidate,
} from './heuristics.js';

export const RPG_MAKER_MV_MZ_PATTERNS = /\.(rpgsave|rmmvsave|rmmzsave|json|ldb|log)$/i;
export const RPG_MAKER_RGSS_PATTERNS = /\.(rvdata2|rvdata|rxdata|lsd)$/i;
export const RENPY_PATTERNS = /(\.(save|rpyc)$|^persistent)/i;
export const UNREAL_PATTERNS = /\.sav$/i;
export const WOLF_PATTERNS = /\.sav$/i;
export const GODOT_PATTERNS = /\.(sav|save|dat|bin|json)$/i;
export const KIRIKIRI_PATTERNS = /\.(ksd|dat|asd|sav)$/i;
export const UNITY_SAVE_PATTERNS =
  /\.(sav|save|es3|rpgsave|rmmvsave|rmmzsave|rvdata2|rvdata|rxdata|lsd|dat|sol|ksd|asd|bin|bytes|json|ini)$/i;
export const UTAGE_SAVE_PATTERNS =
  /\.(sav|save|es3|rpgsave|rmmvsave|rmmzsave|rvdata2|rvdata|rxdata|lsd|dat|sol|ksd|asd|bin|bytes|json|ini)$|^(save(\d+|auto)|system)$/i;
const UTAGE_SAVE_DIR_PATTERN = /^save/i;

// --- RPG Maker ---
export async function resolveRpgMakerSave(
  exeDir: string,
  profile: GameEngineProfile | undefined,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const isRGSS = profile?.family === 'rpg-maker' && ['vx-ace', 'vx', 'xp', '2000-2003'].includes(profile.variant || '');
  
  if (isRGSS) {
    const candidates: SaveCandidate[] = [
      { path: joinPaths(exeDir, 'Save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpg-maker-rgss' },
      { path: joinPaths(exeDir, 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpg-maker-rgss' },
    ];

    // Check root directory for Save*.rvdata2 / Save*.rxdata / Save*.lsd
    const rootFiles = await scanDirectoryForSaveFiles(exeDir, fs, RPG_MAKER_RGSS_PATTERNS);
    if (rootFiles.some((f) => /^save/i.test(f))) {
      candidates.push({
        path: exeDir,
        confidence: 'high',
        source: 'deterministic',
        matchedStrategy: 'rpg-maker-rgss',
        files: rootFiles,
      });
    }

    const ranked = await rankSaveCandidates(candidates, fs, RPG_MAKER_RGSS_PATTERNS);
    if (ranked) return ranked;

    return null;
  }

  // RPG Maker MV / MZ
  const bundleRoot = resolveBundleRoot(exeDir) || (exeDir.replace(/\\/g, '/').toLowerCase().endsWith('.app') ? exeDir : null);
  const candidates: SaveCandidate[] = [];

  const rawInBundleCandidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpgmaker-bundle-data' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'www', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpgmaker-bundle-data' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpgmaker-bundle-data' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'app', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpgmaker-bundle-data' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'app', 'www', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpgmaker-bundle-data' },
    { path: joinPaths(exeDir, 'www', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpg-maker-mv-mz' },
    { path: joinPaths(exeDir, 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpg-maker-mv-mz' },
    { path: joinPaths(exeDir, 'Save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpg-maker-mv-mz' },
    { path: joinPaths(exeDir, 'bin', 'www', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpg-maker-mv-mz' },
    { path: joinPaths(exeDir, 'bin', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'rpg-maker-mv-mz' },
  ];

  for (const cand of rawInBundleCandidates) {
    if (bundleRoot) {
      if (isStrictlyContained(cand.path, bundleRoot)) {
        candidates.push(cand);
      }
    } else {
      candidates.push(cand);
    }
  }

  // WebStorage LocalStorage discovery via package.json
  const macAppSupport = fs.getMacApplicationSupportHome?.();
  const macPreferences = fs.getMacPreferencesHome?.();

  const packageJsonCandidates = [
    joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'package.json'),
    joinPaths(exeDir, 'Contents', 'Resources', 'app', 'package.json'),
    joinPaths(exeDir, 'Contents', 'Resources', 'package.json'),
    joinPaths(exeDir, 'package.json'),
    joinPaths(exeDir, 'www', 'package.json'),
  ];

  for (const pkgPath of packageJsonCandidates) {
    try {
      if (await fs.exists(pkgPath)) {
        const raw = await fs.readFile(pkgPath, 'utf-8');
        const content = typeof raw === 'string' ? raw : raw.toString('utf-8');
        const pkg = JSON.parse(content);
        const rawName =
          (typeof pkg.name === 'string' && pkg.name) ||
          (typeof pkg['bundle-id'] === 'string' && pkg['bundle-id']) ||
          (typeof pkg.id === 'string' && pkg.id) ||
          (typeof pkg.window?.title === 'string' && pkg.window.title) ||
          '';

        const appName = sanitizePathComponent(rawName);
        if (appName.length > 0) {
          if (macAppSupport && macAppSupport.trim() !== '') {
            const webStoragePaths = [
              joinPaths(macAppSupport, appName, 'Default', 'Local Storage', 'leveldb'),
              joinPaths(macAppSupport, appName, 'Local Storage', 'leveldb'),
              joinPaths(macAppSupport, appName, 'Default', 'Local Storage'),
              joinPaths(macAppSupport, appName, 'save'),
            ];

            for (const wsp of webStoragePaths) {
              if (isStrictlyContained(wsp, macAppSupport, [macAppSupport, macPreferences])) {
                candidates.push({
                  path: wsp,
                  confidence: 'high',
                  source: 'appdata',
                  matchedStrategy: bundleRoot ? 'rpgmaker-bundle-data' : 'rpg-maker-mv-mz',
                });
              }
            }
          }
        }
        break;
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const ranked = await rankSaveCandidates(candidates, fs, RPG_MAKER_MV_MZ_PATTERNS);
  if (ranked) return ranked;

  // Predicted path fallback for unlaunched games
  if (await fs.exists(joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'www'))) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'www', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpgmaker-bundle-data',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'Contents', 'Resources', 'app.nw'))) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpgmaker-bundle-data',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'Contents', 'Resources', 'app', 'www'))) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'app', 'www', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpgmaker-bundle-data',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'Contents', 'Resources', 'app'))) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'app', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpgmaker-bundle-data',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'Contents', 'Resources', 'save'))) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpgmaker-bundle-data',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'bin', 'www'))) {
    return {
      path: joinPaths(exeDir, 'bin', 'www', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpg-maker-mv-mz',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'www'))) {
    return {
      path: joinPaths(exeDir, 'www', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpg-maker-mv-mz',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'data'))) {
    return {
      path: joinPaths(exeDir, 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpg-maker-mv-mz',
      files: [],
    };
  }
  if (bundleRoot) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'save'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'rpgmaker-bundle-data',
      files: [],
    };
  }

  return null;
}

// --- Ren'Py ---
export async function resolveRenPySave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const sanitizedStem = sanitizePathComponent(exeStem);
  if (!sanitizedStem || sanitizedStem.length === 0) {
    return null;
  }

  const candidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'game', 'saves'), confidence: 'high', source: 'deterministic', matchedStrategy: 'renpy-pickle' },
    { path: joinPaths(exeDir, 'saves'), confidence: 'high', source: 'deterministic', matchedStrategy: 'renpy-pickle' },
    { path: joinPaths(exeDir, 'game', 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'renpy-pickle' },
  ];

  const candidateRoots = new Set<string>();

  // 1. macOS Application Support & Library
  const macAppSupport = fs.getMacApplicationSupportHome?.();
  const macPreferences = fs.getMacPreferencesHome?.();
  if (macAppSupport && macAppSupport.trim() !== '') {
    candidateRoots.add(joinPaths(macAppSupport, 'RenPy'));
    const macLibrary = dirName(macAppSupport);
    if (macLibrary && macLibrary.trim() !== '' && macLibrary !== macAppSupport) {
      candidateRoots.add(joinPaths(macLibrary, 'RenPy'));
    }
  }

  // 2. Windows APPDATA
  const appData = fs.getAppDataPath();
  if (appData) {
    candidateRoots.add(joinPaths(appData, 'RenPy'));
  }

  // 3. Linux XDG / Home directories
  const userProfile = fs.getUserProfilePath();
  if (userProfile) {
    candidateRoots.add(joinPaths(userProfile, '.renpy'));
    candidateRoots.add(joinPaths(userProfile, '.local', 'share', 'renpy'));
  }
  if (fs.getXdgDataHome) {
    candidateRoots.add(joinPaths(fs.getXdgDataHome(), 'renpy'));
  }

  // 4. Wine / Proton prefixes
  if (fs.getWinePrefixRoots && fs.getWineAppDataPaths) {
    try {
      const winePrefixes = await fs.getWinePrefixRoots(exeDir);
      for (const prefix of winePrefixes) {
        const roamingPaths = await fs.getWineAppDataPaths(prefix, 'Roaming');
        for (const roaming of roamingPaths) {
          candidateRoots.add(joinPaths(roaming, 'RenPy'));
        }
      }
    } catch {
      // ignore prefix discovery errors
    }
  }

  for (const renpySaveRoot of candidateRoots) {
    try {
      if (!(await fs.exists(renpySaveRoot))) continue;
      const entries = await fs.readdir(renpySaveRoot);

      // Exact prefix match: GameName-1234567890
      const match = entries.find((entry) => {
        const cleanEntry = sanitizePathComponent(entry);
        if (!cleanEntry) return false;
        const normalized = cleanEntry.toLowerCase().split('-')[0];
        return normalized === sanitizedStem.toLowerCase();
      });
      if (match) {
        const candidatePath = joinPaths(renpySaveRoot, match);
        if (macAppSupport && candidatePath.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
          if (!isStrictlyContained(candidatePath, macAppSupport, [macAppSupport, macPreferences])) {
            continue;
          }
        }
        if (macPreferences && candidatePath.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
          continue;
        }

        candidates.push({
          path: candidatePath,
          confidence: 'high',
          source: renpySaveRoot.includes('.wine') || renpySaveRoot.includes('pfx') ? 'wine' : 'appdata',
          matchedStrategy: (macAppSupport && candidatePath.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase()))
            ? 'renpy-appsupport-saves'
            : 'renpy-pickle',
        });
      }

      // Fuzzy match
      const fuzzyMatch = entries.find((entry) => {
        const cleanEntry = sanitizePathComponent(entry);
        return cleanEntry.toLowerCase().includes(sanitizedStem.toLowerCase()) && sanitizedStem.length >= 4;
      });
      if (fuzzyMatch && fuzzyMatch !== match) {
        const candidatePath = joinPaths(renpySaveRoot, fuzzyMatch);
        if (macAppSupport && candidatePath.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
          if (!isStrictlyContained(candidatePath, macAppSupport, [macAppSupport, macPreferences])) {
            continue;
          }
        }
        if (macPreferences && candidatePath.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
          continue;
        }

        candidates.push({
          path: candidatePath,
          confidence: 'medium',
          source: renpySaveRoot.includes('.wine') || renpySaveRoot.includes('pfx') ? 'wine' : 'appdata',
          matchedStrategy: (macAppSupport && candidatePath.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase()))
            ? 'renpy-appsupport-saves'
            : 'renpy-pickle',
        });
      }
    } catch {
      // ignore
    }
  }

  return rankSaveCandidates(candidates, fs, RENPY_PATTERNS);
}

// --- Unity ---
async function collectContainedSubdirs(
  parentDir: string,
  namePattern: RegExp,
  fs: FileSystemProvider
): Promise<string[]> {
  const results: string[] = [];
  try {
    if (!(await isDirectory(parentDir, fs))) return results;
    const realParent = fs.realpath ? await fs.realpath(parentDir) : parentDir;
    const normRealParent = normalizePath(realParent);
    const caseSensitiveReal = !/^[a-zA-Z]:\//.test(normRealParent) && !normRealParent.startsWith('//');
    const entries = [...(await fs.readdir(parentDir))].sort((a, b) => a.localeCompare(b));

    for (const entry of entries) {
      if (!namePattern.test(entry)) continue;
      try {
        const subPath = joinPaths(parentDir, entry);
        if (!isStrictlyContained(subPath, parentDir)) continue;
        if (!(await isDirectory(subPath, fs))) continue;
        let canonicalSub = subPath;
        if (fs.realpath) {
          canonicalSub = await fs.realpath(subPath);
          if (!isStrictlyContained(canonicalSub, realParent, [], caseSensitiveReal)) continue;
        }
        results.push(canonicalSub);
      } catch {
        // Skip disappearing or inaccessible sibling entries without aborting remaining siblings
      }
    }
  } catch {
    // ignore
  }
  return results;
}

async function collectMatchingSaveSubdirs(
  parentDir: string,
  source: SaveCandidate['source'],
  matchedStrategy: string,
  candidates: SaveCandidate[],
  fs: FileSystemProvider
): Promise<void> {
  const dirs = await collectContainedSubdirs(parentDir, SAVE_DIR_NAMES, fs);
  for (const dirPath of dirs) {
    candidates.push({
      path: dirPath,
      confidence: 'high',
      source,
      matchedStrategy,
    });
  }
}

async function collectUtageSubdirCandidates(
  parentDir: string,
  source: SaveCandidate['source'],
  matchedStrategy: string,
  candidates: SaveCandidate[],
  fs: FileSystemProvider
): Promise<void> {
  const dirs = await collectContainedSubdirs(parentDir, UTAGE_SAVE_DIR_PATTERN, fs);
  for (const dirPath of dirs) {
    const files = await scanDirectoryForSaveFiles(dirPath, fs, UTAGE_SAVE_PATTERNS);
    candidates.push({
      path: dirPath,
      confidence: files.length > 0 ? 'high' : 'medium',
      source: files.length > 0 ? source : 'heuristic',
      matchedStrategy,
      saveFilePattern: UTAGE_SAVE_PATTERNS,
    });
  }
}

async function resolveUnityFromAppInfo(
  exeDir: string,
  dataFolder: string,
  candidateRoots: Iterable<string>,
  fs: FileSystemProvider
): Promise<SaveCandidate | null> {
  const appInfoPath = joinPaths(exeDir, dataFolder, 'app.info');
  if (!(await fs.exists(appInfoPath))) return null;

  try {
    const raw = await fs.readFile(appInfoPath, 'utf-8');
    const content = typeof raw === 'string' ? raw : raw.toString('utf-8');
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2) {
      const company = sanitizePathComponent(lines[0]);
      const product = sanitizePathComponent(lines[1]);

      // Non-zero length check: both company and product must be non-empty
      if (company.length === 0 || product.length === 0) {
        return null;
      }

      const macAppSupport = fs.getMacApplicationSupportHome?.();
      const macPreferences = fs.getMacPreferencesHome?.();

      if (macAppSupport && macAppSupport.trim() !== '') {
        const macCandidates = [
          joinPaths(macAppSupport, `unity.${company}.${product}`),
          joinPaths(macAppSupport, company, product),
        ];

        for (const candidatePath of macCandidates) {
          if (isStrictlyContained(candidatePath, macAppSupport, [macAppSupport, macPreferences])) {
            if (await fs.exists(candidatePath)) {
              return {
                path: candidatePath,
                confidence: 'high',
                source: 'appdata',
                matchedStrategy: 'unity-appsupport-playerprefs',
              };
            }
          }
        }
      }

      for (const root of candidateRoots) {
        const savePath = joinPaths(root, company, product);
        if (macAppSupport && root.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
          if (!isStrictlyContained(savePath, macAppSupport, [macAppSupport, macPreferences])) {
            continue;
          }
        }
        if (macPreferences && savePath.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
          continue;
        }

        if (await fs.exists(savePath)) {
          return {
            path: savePath,
            confidence: 'high',
            source: root.includes('.wine') || root.includes('pfx') ? 'wine' : 'appdata',
            matchedStrategy: (macAppSupport && root.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase()))
              ? 'unity-appsupport-playerprefs'
              : 'unity',
          };
        }
      }

      const primaryRoot = Array.from(candidateRoots)[0];
      if (primaryRoot) {
        const savePath = joinPaths(primaryRoot, company, product);
        if (macAppSupport && primaryRoot.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
          if (!isStrictlyContained(savePath, macAppSupport, [macAppSupport, macPreferences])) {
            return null;
          }
        }
        if (macPreferences && savePath.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
          return null;
        }

        return {
          path: savePath,
          confidence: 'high',
          source: primaryRoot.includes('.wine') || primaryRoot.includes('pfx') ? 'wine' : 'appdata',
          matchedStrategy: (macAppSupport && primaryRoot.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase()))
            ? 'unity-appsupport-playerprefs'
            : 'unity',
        };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export async function resolveUnitySave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const candidates: SaveCandidate[] = [];

  await collectMatchingSaveSubdirs(exeDir, 'deterministic', 'unity', candidates, fs);

  const utageDir = joinPaths(exeDir, 'Utage');
  if (await isDirectory(utageDir, fs)) {
    await collectUtageSubdirCandidates(utageDir, 'deterministic', 'unity', candidates, fs);
  }

  const candidateDataFolders = [
    joinPaths('Contents', 'Resources', 'Data'),
    joinPaths('Contents', 'Resources'),
    'Data',
  ];

  // Check Data folders and portable StreamingAssets / Naninovel saves
  try {
    const dirEntries = await fs.readdir(exeDir);
    const discovered = dirEntries.filter((entry) => entry.toLowerCase().endsWith('_data'));
    for (const df of discovered) {
      if (!candidateDataFolders.includes(df)) {
        candidateDataFolders.push(df);
      }
    }
  } catch {
    // ignore
  }

  for (const df of candidateDataFolders) {
    const dataPath = joinPaths(exeDir, df);
    await collectMatchingSaveSubdirs(dataPath, 'deterministic', 'unity', candidates, fs);
    await collectMatchingSaveSubdirs(joinPaths(dataPath, 'StreamingAssets'), 'deterministic', 'unity', candidates, fs);
    candidates.push(
      { path: joinPaths(dataPath, 'StreamingAssets', 'NaninovelData'), confidence: 'high', source: 'deterministic', matchedStrategy: 'unity' },
      { path: joinPaths(dataPath, 'StreamingAssets', 'NaninovelData', 'NaniSaves'), confidence: 'high', source: 'deterministic', matchedStrategy: 'unity' }
    );
  }

  const candidateRoots = new Set<string>();

  const macAppSupport = fs.getMacApplicationSupportHome?.();
  const macPreferences = fs.getMacPreferencesHome?.();

  // 1. macOS Application Support
  if (macAppSupport && macAppSupport.trim() !== '') {
    candidateRoots.add(macAppSupport);
  }

  // 2. Windows LocalLow
  const userProfile = fs.getUserProfilePath();
  if (userProfile) {
    candidateRoots.add(joinPaths(userProfile, 'AppData', 'LocalLow'));
  }

  // 3. Linux XDG / Home unity3d directories
  if (fs.getXdgConfigHome) {
    candidateRoots.add(joinPaths(fs.getXdgConfigHome(), 'unity3d'));
  }
  if (userProfile) {
    candidateRoots.add(joinPaths(userProfile, '.config', 'unity3d'));
  }

  // 4. Wine / Proton prefixes
  if (fs.getWinePrefixRoots && fs.getWineAppDataPaths) {
    try {
      const winePrefixes = await fs.getWinePrefixRoots(exeDir);
      for (const prefix of winePrefixes) {
        const localLowPaths = await fs.getWineAppDataPaths(prefix, 'LocalLow');
        for (const localLow of localLowPaths) {
          candidateRoots.add(localLow);
        }
      }
    } catch {
      // ignore prefix errors
    }
  }

  for (const dataFolder of candidateDataFolders) {
    try {
      const appInfoCandidate = await resolveUnityFromAppInfo(exeDir, dataFolder, candidateRoots, fs);
      if (appInfoCandidate) {
        candidates.push(appInfoCandidate);
      }

      let rawProductName = dataFolder.replace(/_Data$/i, '');
      if (rawProductName === 'Contents/Resources/Data' || rawProductName === 'Contents/Resources' || rawProductName === 'Data') {
        rawProductName = exeStem;
      }
      const productName = sanitizePathComponent(rawProductName);
      if (productName.length === 0) continue;

      if (macAppSupport && macAppSupport.trim() !== '') {
        try {
          if (await fs.exists(macAppSupport)) {
            const entries = await fs.readdir(macAppSupport);
            for (const entry of entries) {
              const cleanEntry = sanitizePathComponent(entry);
              if (
                cleanEntry.toLowerCase().startsWith('unity.') &&
                cleanEntry.toLowerCase().endsWith(`.${productName.toLowerCase()}`)
              ) {
                const unityCandidatePath = joinPaths(macAppSupport, cleanEntry);
                if (isStrictlyContained(unityCandidatePath, macAppSupport, [macAppSupport, macPreferences])) {
                  candidates.push({
                    path: unityCandidatePath,
                    confidence: 'high',
                    source: 'appdata',
                    matchedStrategy: 'unity-appsupport-playerprefs',
                  });
                }
              }
            }
          }
        } catch {
          // ignore
        }
      }

      for (const root of candidateRoots) {
        try {
          if (!(await fs.exists(root))) continue;
          const companyEntries = await fs.readdir(root);
          for (const companyDir of companyEntries) {
            const cleanCompany = sanitizePathComponent(companyDir);
            if (cleanCompany.length === 0) continue;
            const productPath = joinPaths(root, cleanCompany, productName);

            if (macAppSupport && root.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
              if (!isStrictlyContained(productPath, macAppSupport, [macAppSupport, macPreferences])) {
                continue;
              }
            }
            if (macPreferences && productPath.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
              continue;
            }

            candidates.push({
              path: productPath,
              confidence: 'medium',
              source: root.includes('.wine') || root.includes('pfx') ? 'wine' : 'appdata',
              matchedStrategy: (macAppSupport && root.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase()))
                ? 'unity-appsupport-playerprefs'
                : 'unity',
            });
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const appDataCandidates = candidates.filter((c) => c.source === 'appdata' || c.source === 'wine');
  for (const cand of appDataCandidates) {
    if (await isDirectory(cand.path, fs)) {
      await collectUtageSubdirCandidates(cand.path, cand.source, cand.matchedStrategy ?? 'unity', candidates, fs);
    }
  }

  return rankSaveCandidates(candidates, fs, UNITY_SAVE_PATTERNS);
}

// --- Unreal Engine ---
export async function resolveUnrealSave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const candidateRoots = new Set<string>();

  const macAppSupport = fs.getMacApplicationSupportHome?.();
  const macPreferences = fs.getMacPreferencesHome?.();

  // 1. macOS Application Support
  if (macAppSupport && macAppSupport.trim() !== '') {
    candidateRoots.add(joinPaths(macAppSupport, 'Epic'));
  }

  // 2. Windows LOCALAPPDATA
  const localAppData = fs.getLocalAppDataPath();
  if (localAppData) {
    candidateRoots.add(localAppData);
  }

  // 3. Linux XDG directories
  if (fs.getXdgConfigHome) {
    candidateRoots.add(joinPaths(fs.getXdgConfigHome(), 'Epic'));
  }
  if (fs.getXdgDataHome) {
    candidateRoots.add(fs.getXdgDataHome());
  }

  // 4. Wine / Proton prefixes
  if (fs.getWinePrefixRoots && fs.getWineAppDataPaths) {
    try {
      const winePrefixes = await fs.getWinePrefixRoots(exeDir);
      for (const prefix of winePrefixes) {
        const localPaths = await fs.getWineAppDataPaths(prefix, 'Local');
        for (const local of localPaths) {
          candidateRoots.add(local);
        }
      }
    } catch {
      // ignore
    }
  }

  const projectNames = new Set<string>();
  const cleanStem = sanitizePathComponent(exeStem);
  if (cleanStem && cleanStem.length > 0 && !/^(game|launcher|start|app|shipping)$/i.test(cleanStem)) {
    projectNames.add(cleanStem);
  }

  try {
    const entries = await fs.readdir(exeDir);
    for (const e of entries) {
      const cleanEntry = sanitizePathComponent(e);
      if (cleanEntry.length === 0) continue;
      const subContent = joinPaths(exeDir, cleanEntry, 'Content');
      const subBinaries = joinPaths(exeDir, cleanEntry, 'Binaries');
      if ((await fs.exists(subContent)) || (await fs.exists(subBinaries))) {
        projectNames.add(cleanEntry);
      }
    }
  } catch {
    // ignore
  }

  const stemDir = sanitizePathComponent(getExeStem(exeDir));
  if (stemDir && stemDir.length > 0 && !/^(game|launcher|start|app|binaries|win64|win32|linux)$/i.test(stemDir)) {
    projectNames.add(stemDir);
  }

  const candidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'Saved', 'SaveGames'), confidence: 'high', source: 'deterministic', matchedStrategy: 'unreal-sav' }
  ];

  for (const proj of projectNames) {
    candidates.push({
      path: joinPaths(exeDir, proj, 'Saved', 'SaveGames'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'unreal-sav',
    });
  }

  for (const root of candidateRoots) {
    for (const proj of projectNames) {
      const cleanProj = sanitizePathComponent(proj);
      if (cleanProj.length === 0) continue;
      const unrealSavePath = joinPaths(root, cleanProj, 'Saved', 'SaveGames');

      if (macAppSupport && root.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
        if (!isStrictlyContained(unrealSavePath, macAppSupport, [macAppSupport, macPreferences])) {
          continue;
        }
      }
      if (macPreferences && unrealSavePath.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
        continue;
      }

      candidates.push({
        path: unrealSavePath,
        confidence: 'high',
        source: root.includes('.wine') || root.includes('pfx') ? 'wine' : 'appdata',
        matchedStrategy: 'unreal-sav',
      });
    }
  }

  const ranked = await rankSaveCandidates(candidates, fs, UNREAL_PATTERNS);
  if (ranked) return ranked;

  // Predicted path fallback
  const primaryProj = Array.from(projectNames)[0];
  const primaryRoot = Array.from(candidateRoots)[0];
  if (primaryProj && primaryRoot) {
    const cleanProj = sanitizePathComponent(primaryProj);
    if (cleanProj.length > 0) {
      const predictedPath = joinPaths(primaryRoot, cleanProj, 'Saved', 'SaveGames');
      if (macAppSupport && primaryRoot.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
        if (!isStrictlyContained(predictedPath, macAppSupport, [macAppSupport, macPreferences])) {
          return null;
        }
      }
      if (macPreferences && predictedPath.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
        return null;
      }
      return {
        path: predictedPath,
        confidence: 'high',
        source: 'deterministic',
        matchedStrategy: 'unreal-sav',
        files: [],
      };
    }
  }

  return null;
}

// --- Wolf RPG Editor ---
export async function resolveWolfRpgSave(
  exeDir: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const candidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'Save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'wolf-sav' },
    { path: joinPaths(exeDir, 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'wolf-sav' },
    { path: joinPaths(exeDir, 'SaveData'), confidence: 'high', source: 'deterministic', matchedStrategy: 'wolf-sav' },
    { path: joinPaths(exeDir, 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'wolf-sav' },
  ];

  const rootFiles = await scanDirectoryForSaveFiles(exeDir, fs, WOLF_PATTERNS);
  if (rootFiles.length > 0) {
    candidates.push({
      path: exeDir,
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'wolf-sav',
      files: rootFiles,
    });
  }

  const ranked = await rankSaveCandidates(candidates, fs, WOLF_PATTERNS);
  if (ranked) return ranked;

  return {
    path: joinPaths(exeDir, 'Save'),
    confidence: 'high',
    source: 'deterministic',
    matchedStrategy: 'wolf-sav',
    files: [],
  };
}

// --- Godot Engine ---
export async function resolveGodotSave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const sanitizedStem = sanitizePathComponent(exeStem);
  if (!sanitizedStem || sanitizedStem.length === 0) {
    return null;
  }

  const candidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'godot' },
    { path: joinPaths(exeDir, 'saves'), confidence: 'high', source: 'deterministic', matchedStrategy: 'godot' },
    { path: joinPaths(exeDir, 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'godot' },
  ];

  const candidatePaths = new Set<string>();

  const macAppSupport = fs.getMacApplicationSupportHome?.();
  const macPreferences = fs.getMacPreferencesHome?.();

  // 1. macOS Application Support
  if (macAppSupport && macAppSupport.trim() !== '') {
    const macGodotPath = joinPaths(macAppSupport, 'Godot', 'app_userdata', sanitizedStem);
    if (isStrictlyContained(macGodotPath, macAppSupport, [macAppSupport, macPreferences])) {
      candidatePaths.add(macGodotPath);
    }
  }

  // 2. Windows APPDATA
  const appData = fs.getAppDataPath();
  if (appData) {
    candidatePaths.add(joinPaths(appData, 'Godot', 'app_userdata', sanitizedStem));
  }

  // 3. Linux XDG / Home directories
  const userProfile = fs.getUserProfilePath();
  if (userProfile) {
    candidatePaths.add(joinPaths(userProfile, '.local', 'share', 'godot', 'app_userdata', sanitizedStem));
  }
  if (fs.getXdgDataHome) {
    candidatePaths.add(joinPaths(fs.getXdgDataHome(), 'godot', 'app_userdata', sanitizedStem));
  }
  if (fs.getXdgConfigHome) {
    candidatePaths.add(joinPaths(fs.getXdgConfigHome(), 'godot', 'app_userdata', sanitizedStem));
  }

  // 4. Wine / Proton prefixes
  if (fs.getWinePrefixRoots && fs.getWineAppDataPaths) {
    try {
      const winePrefixes = await fs.getWinePrefixRoots(exeDir);
      for (const prefix of winePrefixes) {
        const roamingPaths = await fs.getWineAppDataPaths(prefix, 'Roaming');
        for (const roaming of roamingPaths) {
          candidatePaths.add(joinPaths(roaming, 'Godot', 'app_userdata', sanitizedStem));
        }
      }
    } catch {
      // ignore
    }
  }

  for (const godotUserDir of candidatePaths) {
    if (macAppSupport && godotUserDir.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase())) {
      if (!isStrictlyContained(godotUserDir, macAppSupport, [macAppSupport, macPreferences])) {
        continue;
      }
    }
    if (macPreferences && godotUserDir.toLowerCase() === normalizePath(macPreferences).toLowerCase()) {
      continue;
    }

    candidates.push({
      path: godotUserDir,
      confidence: 'high',
      source: godotUserDir.includes('.wine') || godotUserDir.includes('pfx') ? 'wine' : 'appdata',
      matchedStrategy: (macAppSupport && godotUserDir.toLowerCase().startsWith(normalizePath(macAppSupport).toLowerCase()))
        ? 'godot-appsupport-user'
        : 'godot',
    });
  }

  return rankSaveCandidates(candidates, fs, GODOT_PATTERNS);
}

// --- Flash / AIR ---
const FLASH_SHARED_HOST_NAMES = new Set(['localhost', '127.0.0.1']);
const FLASH_GENERIC_EXE_DIRS = new Set(['bin', 'game', 'games', 'release', 'dist', 'build']);

export async function resolveFlashSave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const appData = fs.getAppDataPath();
  if (!appData) return null;

  const flashObjectsRoot = joinPaths(appData, 'Macromedia', 'Flash Player', '#SharedObjects');
  if (await fs.exists(flashObjectsRoot)) {
    try {
      const identifiers = new Set<string>();
      const addIdentifier = (raw: string): void => {
        const norm = raw.trim().normalize('NFC').toLowerCase();
        if (norm) identifiers.add(norm);
      };

      if (exeStem) addIdentifier(exeStem);
      const exeDirBase = baseName(normalizePath(exeDir)).normalize('NFC').toLowerCase();
      if (exeDirBase && !FLASH_GENERIC_EXE_DIRS.has(exeDirBase)) {
        addIdentifier(exeDirBase);
      }

      try {
        const dirFiles = await fs.readdir(exeDir);
        for (const df of dirFiles) {
          if (df.toLowerCase().endsWith('.swf')) {
            addIdentifier(df.replace(/\.swf$/i, ''));
          }
        }
      } catch {
        // ignore
      }

      const allSolDirs: string[] = [];
      async function scanDir(dir: string, depth = 0): Promise<void> {
        if (depth > 4) return;
        try {
          const entries = await fs.readdir(dir);
          for (const e of entries) {
            const full = joinPaths(dir, e);
            if (await isDirectory(full, fs)) {
              const subFiles = await fs.readdir(full).catch(() => []);
              if (subFiles.some((f) => f.toLowerCase().endsWith('.sol'))) {
                allSolDirs.push(full);
              }
              await scanDir(full, depth + 1);
            }
          }
        } catch {
          // ignore
        }
      }

      await scanDir(flashObjectsRoot);

      const normRoot = normalizePath(flashObjectsRoot);

      // Pass 1: game-specific subdirectory matching strictly below #SharedObjects/<id>/
      for (const solDir of allSolDirs) {
        const normSolDir = normalizePath(solDir);
        const relAfterRoot = normSolDir.startsWith(`${normRoot}/`)
          ? normSolDir.slice(normRoot.length + 1)
          : '';
        const relSegments = relAfterRoot.split('/').slice(1); // drop the <id> hash folder
        const gameSubdirSegments = relSegments
          .filter((seg) => !FLASH_SHARED_HOST_NAMES.has(seg.normalize('NFC').toLowerCase()))
          .map((seg) => seg.normalize('NFC').toLowerCase());

        if (gameSubdirSegments.length > 0) {
          const matched = Array.from(identifiers).some((id) =>
            gameSubdirSegments.some((seg) => (id.length > 2 ? seg.includes(id) : seg === id))
          );
          if (matched) {
            const files = await scanDirectoryForSaveFiles(solDir, fs, /\.sol$/i);
            return {
              path: solDir,
              confidence: 'high',
              source: 'deterministic',
              matchedStrategy: 'flash-sol',
              files,
            };
          }
        }
      }

      // Pass 2: shared host directory file-stem filtering (localhost / 127.0.0.1)
      for (const solDir of allSolDirs) {
        const solDirBase = baseName(normalizePath(solDir)).normalize('NFC').toLowerCase();
        if (!FLASH_SHARED_HOST_NAMES.has(solDirBase)) continue;

        const files = await scanDirectoryForSaveFiles(solDir, fs, /\.sol$/i);
        const matchedFiles = files.filter((fileName) => {
          const stem = fileName.replace(/\.sol$/i, '').normalize('NFC').toLowerCase();
          for (const id of identifiers) {
            if (id.length > 2 ? stem.includes(id) : stem === id) {
              return true;
            }
          }
          return false;
        });

        if (matchedFiles.length > 0) {
          return {
            path: solDir,
            confidence: 'medium',
            source: 'deterministic',
            matchedStrategy: 'flash-sol',
            files: matchedFiles,
          };
        }
      }

      // Fallback: single non-shared-host directory or single-file directory
      if (allSolDirs.length === 1) {
        const onlyDir = allSolDirs[0];
        const onlyDirBase = baseName(normalizePath(onlyDir)).normalize('NFC').toLowerCase();
        const isSharedHost = FLASH_SHARED_HOST_NAMES.has(onlyDirBase);
        const files = await scanDirectoryForSaveFiles(onlyDir, fs, /\.sol$/i);
        if (!isSharedHost || files.length <= 1) {
          return {
            path: onlyDir,
            confidence: 'high',
            source: 'deterministic',
            matchedStrategy: 'flash-sol',
            files,
          };
        }
      }
    } catch {
      // ignore
    }
  }

  return null;
}

// --- TyranoBuilder ---
export async function resolveTyranoBuilderSave(
  exeDir: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const bundleRoot = resolveBundleRoot(exeDir) || (exeDir.replace(/\\/g, '/').toLowerCase().endsWith('.app') ? exeDir : null);
  const candidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'tyrano', 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'tyranobuilder' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'tyranobuilder' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'app', 'tyrano', 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'tyranobuilder' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'tyrano', 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'tyranobuilder' },
    { path: joinPaths(exeDir, 'Contents', 'Resources', 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'tyranobuilder' },
    { path: joinPaths(exeDir, 'tyrano', 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'tyranobuilder' },
    { path: joinPaths(exeDir, 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'tyranobuilder' },
  ];

  const macAppSupport = fs.getMacApplicationSupportHome?.();
  const macPreferences = fs.getMacPreferencesHome?.();

  const packageJsonCandidates = [
    joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'package.json'),
    joinPaths(exeDir, 'Contents', 'Resources', 'app', 'package.json'),
    joinPaths(exeDir, 'Contents', 'Resources', 'package.json'),
    joinPaths(exeDir, 'package.json'),
  ];

  for (const pkgPath of packageJsonCandidates) {
    try {
      if (await fs.exists(pkgPath)) {
        const raw = await fs.readFile(pkgPath, 'utf-8');
        const content = typeof raw === 'string' ? raw : raw.toString('utf-8');
        const pkg = JSON.parse(content);
        const rawName =
          (typeof pkg.name === 'string' && pkg.name) ||
          (typeof pkg['bundle-id'] === 'string' && pkg['bundle-id']) ||
          (typeof pkg.id === 'string' && pkg.id) ||
          (typeof pkg.window?.title === 'string' && pkg.window.title) ||
          '';

        const appName = sanitizePathComponent(rawName);
        if (appName.length > 0 && macAppSupport && macAppSupport.trim() !== '') {
          const webStoragePath = joinPaths(macAppSupport, appName, 'Default', 'Local Storage', 'leveldb');
          if (isStrictlyContained(webStoragePath, macAppSupport, [macAppSupport, macPreferences])) {
            candidates.push({
              path: webStoragePath,
              confidence: 'high',
              source: 'appdata',
              matchedStrategy: 'tyranobuilder',
            });
          }
        }
        break;
      }
    } catch {
      // ignore
    }
  }

  const validCandidates = candidates.filter((c) => {
    if (bundleRoot && c.source === 'deterministic') {
      return isStrictlyContained(c.path, bundleRoot);
    }
    return true;
  });

  const ranked = await rankSaveCandidates(validCandidates, fs);
  if (ranked) return ranked;

  // Predicted fallback
  if (await fs.exists(joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'tyrano'))) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'tyrano', 'savedata'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'tyranobuilder',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'Contents', 'Resources', 'app.nw'))) {
    return {
      path: joinPaths(exeDir, 'Contents', 'Resources', 'app.nw', 'savedata'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'tyranobuilder',
      files: [],
    };
  }
  if (await fs.exists(joinPaths(exeDir, 'tyrano'))) {
    return {
      path: joinPaths(exeDir, 'tyrano', 'savedata'),
      confidence: 'high',
      source: 'deterministic',
      matchedStrategy: 'tyranobuilder',
      files: [],
    };
  }

  return null;
}

// --- GameMaker ---
export async function resolveGameMakerSave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const localAppData = fs.getLocalAppDataPath();
  if (!localAppData) return null;

  const sanitizedStem = exeStem.replace(/\W/g, '_');
  const candidates: SaveCandidate[] = [
    { path: joinPaths(localAppData, sanitizedStem), confidence: 'high', source: 'deterministic', matchedStrategy: 'gamemaker-appdata' },
    { path: joinPaths(localAppData, exeStem), confidence: 'high', source: 'deterministic', matchedStrategy: 'gamemaker-appdata' },
  ];

  const ranked = await rankSaveCandidates(candidates, fs);
  if (ranked) return ranked;

  return {
    path: joinPaths(localAppData, sanitizedStem),
    confidence: 'high',
    source: 'deterministic',
    matchedStrategy: 'gamemaker-appdata',
    files: [],
  };
}

// --- RPG Bakin ---
export async function resolveBakinSave(
  exeDir: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const candidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'data', 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'bakin' },
    { path: joinPaths(exeDir, 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'bakin' },
  ];

  return rankSaveCandidates(candidates, fs);
}

// --- KiriKiri 2 / Z ---
export async function resolveKirikiriSave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const candidates: SaveCandidate[] = [
    { path: joinPaths(exeDir, 'savedata'), confidence: 'high', source: 'deterministic', matchedStrategy: 'kirikiri' },
    { path: joinPaths(exeDir, 'SaveData'), confidence: 'high', source: 'deterministic', matchedStrategy: 'kirikiri' },
    { path: joinPaths(exeDir, 'save'), confidence: 'high', source: 'deterministic', matchedStrategy: 'kirikiri' },
  ];

  const appData = fs.getAppDataPath();
  if (appData) {
    candidates.push({
      path: joinPaths(appData, exeStem, 'savedata'),
      confidence: 'medium',
      source: 'appdata',
      matchedStrategy: 'kirikiri',
    });
  }

  const docs = fs.getDocumentsPath();
  if (docs) {
    candidates.push({
      path: joinPaths(docs, exeStem, 'savedata'),
      confidence: 'medium',
      source: 'user-profile',
      matchedStrategy: 'kirikiri',
    });
  }

  return rankSaveCandidates(candidates, fs, KIRIKIRI_PATTERNS);
}

// --- User Profile / Saved Games / Documents standard locations ---
export async function resolveUserProfileSave(
  exeDir: string,
  exeStem: string,
  fs: FileSystemProvider
): Promise<ResolvedSaveLocation | null> {
  const candidates: SaveCandidate[] = [];

  const savedGames = fs.getSavedGamesPath();
  if (savedGames) {
    candidates.push({
      path: joinPaths(savedGames, exeStem),
      confidence: 'high',
      source: 'user-profile',
      matchedStrategy: 'user-profile-saved-games',
    });
  }

  const docs = fs.getDocumentsPath();
  if (docs) {
    candidates.push(
      {
        path: joinPaths(docs, 'My Games', exeStem),
        confidence: 'high',
        source: 'user-profile',
        matchedStrategy: 'user-profile-documents',
      },
      {
        path: joinPaths(docs, exeStem, 'Saved'),
        confidence: 'medium',
        source: 'user-profile',
        matchedStrategy: 'user-profile-documents',
      },
      {
        path: joinPaths(docs, exeStem, 'Save'),
        confidence: 'medium',
        source: 'user-profile',
        matchedStrategy: 'user-profile-documents',
      }
    );
  }

  return rankSaveCandidates(candidates, fs);
}
