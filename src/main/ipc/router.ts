import { AddonsIpcController } from './controllers/addons.controller';
import { AppIpcController } from './controllers/app.controller';
import { BergamotIpcController } from './controllers/bergamot.controller';
import { LibraryIpcController } from './controllers/library.controller';
import { SaveEditorIpcController } from './controllers/save-editor.controller';
import { TranslationIpcController } from './controllers/translation.controller';
import { RegisterIpcOptions } from './types';

export class IpcRouter {
    private readonly addonsController: AddonsIpcController;
    private readonly appController: AppIpcController;
    private readonly bergamotController: BergamotIpcController;
    private readonly libraryController: LibraryIpcController;
    private readonly translationController: TranslationIpcController;
    private readonly saveEditorController: SaveEditorIpcController;

    constructor(options: RegisterIpcOptions) {
        this.addonsController = new AddonsIpcController(options);
        this.appController = new AppIpcController(options);
        this.bergamotController = new BergamotIpcController(options);
        this.libraryController = new LibraryIpcController(options);
        this.translationController = new TranslationIpcController(options);
        this.saveEditorController = new SaveEditorIpcController(options);
    }

    public registerAll(): void {
        this.addonsController.registerHandlers();
        this.appController.registerHandlers();
        this.bergamotController.registerHandlers();
        this.libraryController.registerHandlers();
        this.translationController.registerHandlers();
        this.saveEditorController.registerHandlers();
    }
}
