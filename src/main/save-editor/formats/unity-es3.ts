import { EngineBackedSaveFormat } from './engine-backed-format';

class UnityEs3Format extends EngineBackedSaveFormat {
  readonly strategy = 'unity-es3' as const;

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
