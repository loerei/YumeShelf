import { RegisterIpcOptions } from '../types';

export class TranslationIpcController {
    constructor(private readonly options: RegisterIpcOptions) {}

    public registerHandlers(): void {
        const { ipcMain, languagePackServices } = this.options;
        if (!ipcMain) return;

        ipcMain.handle('get-language-pack-manifest', async () => {
            if (!languagePackServices) {
                return {
                    ok: false,
                    offline: false,
                    source: null,
                    error: 'services-unavailable',
                    repoUrl: null,
                    packs: []
                };
            }
            const result = await languagePackServices.fetchLanguageManifest();
            return {
                ok: result.ok,
                offline: result.offline,
                source: result.source,
                error: result.error,
                repoUrl: languagePackServices.repoUrl,
                packs: result.manifest ? result.manifest.packs : []
            };
        });

        ipcMain.handle('install-language-pack', async (_event, code) => languagePackServices?.installLanguagePack(code));
    }
}
