import { YumeEngine } from '@yumeshelf/engine';
import type { SaveFormatStrategy } from '../engine';

class UnityEs3Format implements SaveFormatStrategy {
  readonly strategy = 'unity-es3';

  match(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): boolean {
    return YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options) === 'unity-es3';
  }

  async decode(rawData: Buffer, paths?: any, fileName?: string): Promise<any> {
    return YumeEngine.decodeSaveFile('unity-es3', rawData, {
      fileName,
      options: paths,
    });
  }

  async encode(jsonData: any, paths?: any, fileName?: string): Promise<Buffer> {
    return YumeEngine.encodeSaveFile('unity-es3', jsonData, {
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
      gameTitle: 'Unity Easy Save 3',
    };
  }
}

const format = new UnityEs3Format();
export default format;
