import { YumeEngine } from '@yumeshelf/engine';

class RpgMakerMvFormat {
    match(fileName: string, rawData?: Buffer, jsonData?: any, options?: any): boolean {
        return YumeEngine.detectSaveStrategy(fileName, rawData, jsonData, options) === 'rpg-maker-mv';
    }

    async decode(rawData: Buffer): Promise<any> {
        return YumeEngine.decodeSaveFile('rpg-maker-mv', rawData);
    }

    async encode(jsonData: any): Promise<Buffer> {
        return YumeEngine.encodeSaveFile('rpg-maker-mv', jsonData);
    }
}

const format = new RpgMakerMvFormat();
export default format;
