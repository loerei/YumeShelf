import { YumeEngine } from '@yumeshelf/engine';
import type { SaveFormatStrategy } from '../engine';

class FlashSolFormat implements SaveFormatStrategy {
  readonly strategy = 'flash-sol';

  match(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): boolean {
    return YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options) === 'flash-sol';
  }

  async decode(rawData: Buffer, paths?: any, fileName?: string): Promise<any> {
    return YumeEngine.decodeSaveFile('flash-sol', rawData, {
      fileName,
      options: paths,
    });
  }

  async encode(jsonData: any, paths?: any, fileName?: string): Promise<Buffer> {
    return YumeEngine.encodeSaveFile('flash-sol', jsonData, {
      fileName,
      options: paths,
    });
  }

  async metadata(): Promise<any> {
    return {
      variables: [],
      switches: [],
      items: {},
      weapons: {},
      armors: {},
      gameTitle: 'Flash (.sol) Save',
    };
  }
}

const format = new FlashSolFormat();
export default format;
