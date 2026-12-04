import * as fs from 'node:fs';
import * as path from 'node:path';
import { YumeEngine, type SaveMetadataDto } from '@yumeshelf/engine';
import { adaptFileSystem } from '../../library-state/scanner';
import type { LoadSaveOptions, SaveFormatStrategy } from '../engine';

const MAX_RGSS_METADATA_CACHE_ENTRIES = 16;

interface RgssMetadataCacheEntry {
  metadata: SaveMetadataDto;
  sourcePath: string;
  mtimeMs: number;
}

const metadataCacheByFs = new WeakMap<object, Map<string, RgssMetadataCacheEntry>>();

function getFsCache(fsScopeKey: object): Map<string, RgssMetadataCacheEntry> {
  let cache = metadataCacheByFs.get(fsScopeKey);
  if (!cache) {
    cache = new Map<string, RgssMetadataCacheEntry>();
    metadataCacheByFs.set(fsScopeKey, cache);
  }
  return cache;
}

function buildMetadataCacheKey(paths: any, fileName?: string): string {
  const ext = path.extname(fileName ?? '').toLowerCase();
  return `${paths?.exeDir ?? ''}::${paths?.dataDir ?? ''}::${paths?.saveDir ?? ''}::${ext}`;
}

class RpgMakerRgssFormat implements SaveFormatStrategy {
  readonly strategy = 'rpg-maker-rgss';

  match(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): boolean {
    return YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options) === 'rpg-maker-rgss';
  }

  async decode(rawData: Buffer, paths?: any, fileName?: string): Promise<any> {
    return YumeEngine.decodeSaveFile('rpg-maker-rgss', rawData, {
      fileName,
      options: paths,
    });
  }

  async encode(jsonData: any, paths?: any, fileName?: string): Promise<Buffer> {
    return YumeEngine.encodeSaveFile('rpg-maker-rgss', jsonData, {
      fileName,
      options: paths,
    });
  }

  async metadata(
    _jsonData: any,
    paths?: any,
    fileName?: string,
    options?: LoadSaveOptions
  ): Promise<SaveMetadataDto> {
    const rawFs = options?.fsPromises ?? options?.fs;
    const fsImpl =
      rawFs && typeof rawFs === 'object' && 'promises' in rawFs && rawFs.promises
        ? rawFs.promises
        : (rawFs ?? fs.promises);
    const fsScopeKey = fsImpl as object;
    const fsProvider = adaptFileSystem(fsImpl);

    const cache = getFsCache(fsScopeKey);
    const cacheKey = buildMetadataCacheKey(paths, fileName);
    const cached = cache.get(cacheKey);
    if (cached) {
      try {
        const stat = await (fsImpl as typeof fs.promises).stat(cached.sourcePath);
        if (stat.mtimeMs === cached.mtimeMs) {
          cache.delete(cacheKey);
          cache.set(cacheKey, cached);
          return cached.metadata;
        }
      } catch {
        // Stale or inaccessible sourcePath; evict and reload below
      }
      cache.delete(cacheKey);
    }

    const result = await YumeEngine.loadRpgMakerRgssMetadataWithSource(
      {
        exeDir: paths?.exeDir,
        dataDir: paths?.dataDir,
        saveDir: paths?.saveDir,
        saveFileName: fileName,
      },
      fsProvider,
      { logger: options?.logger }
    );

    if (
      typeof result.sourcePath === 'string' &&
      result.sourcePath.length > 0 &&
      typeof result.mtimeMs === 'number'
    ) {
      if (cache.has(cacheKey)) {
        cache.delete(cacheKey);
      } else if (cache.size >= MAX_RGSS_METADATA_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
          cache.delete(oldestKey);
        }
      }
      cache.set(cacheKey, {
        metadata: result.metadata,
        sourcePath: result.sourcePath,
        mtimeMs: result.mtimeMs,
      });
    }

    return result.metadata;
  }
}

const format = new RpgMakerRgssFormat();
export default format;
