import { EngineBackedSaveFormat } from './engine-backed-format';

class UnityUtageFormat extends EngineBackedSaveFormat {
  readonly strategy = 'unity-utage' as const;

  async metadata(): Promise<any> {
    return {
      variables: [],
      switches: [],
      items: {},
      weapons: {},
      armors: {},
      gameTitle: 'Unity Utage Save',
    };
  }
}

const format = new UnityUtageFormat();
export default format;
