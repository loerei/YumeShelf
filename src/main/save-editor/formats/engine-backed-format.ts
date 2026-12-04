import { YumeEngine, type CanonicalSaveStrategy } from '@yumeshelf/engine';
import type { SaveFormatStrategy } from '../engine';

export abstract class EngineBackedSaveFormat implements SaveFormatStrategy {
  abstract readonly strategy: CanonicalSaveStrategy;

  match(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): boolean {
    return YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options) === this.strategy;
  }

  async decode(rawData: Buffer, paths?: any, fileName?: string): Promise<any> {
    return YumeEngine.decodeSaveFile(this.strategy, rawData, {
      fileName,
      options: paths,
    });
  }

  async encode(jsonData: any, paths?: any, fileName?: string): Promise<Buffer> {
    return YumeEngine.encodeSaveFile(this.strategy, jsonData, {
      fileName,
      options: paths,
    });
  }

  abstract metadata(
    jsonData: any,
    paths?: any,
    fileName?: string,
    options?: any
  ): Promise<any>;
}
