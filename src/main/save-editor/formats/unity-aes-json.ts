import { EngineBackedSaveFormat } from './engine-backed-format';

class UnityAesJsonFormat extends EngineBackedSaveFormat {
  readonly strategy = 'unity-aes-json' as const;

  async metadata(): Promise<any> {
    return {
      variables: [],
      switches: [],
      items: {},
      weapons: {},
      armors: {},
      gameTitle: 'Unity Encrypted JSON',
    };
  }
}

const format = new UnityAesJsonFormat();
export default format;
