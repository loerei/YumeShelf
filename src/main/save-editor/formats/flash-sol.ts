import { EngineBackedSaveFormat } from './engine-backed-format';

class FlashSolFormat extends EngineBackedSaveFormat {
  readonly strategy = 'flash-sol' as const;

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
