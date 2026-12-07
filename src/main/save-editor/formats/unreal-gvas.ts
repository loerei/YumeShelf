import { EngineBackedSaveFormat } from './engine-backed-format';

class UnrealGvasFormat extends EngineBackedSaveFormat {
  readonly strategy = 'unreal-gvas' as const;

  async metadata(): Promise<any> {
    return {
      variables: [],
      switches: [],
      items: {},
      weapons: {},
      armors: {},
      gameTitle: 'Unreal Engine (.sav) Save',
    };
  }
}

const format = new UnrealGvasFormat();
export default format;
