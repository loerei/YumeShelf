/**
 * Local type declarations for `@browsermt/bergamot-translator` Emscripten WASM bindings
 * loaded directly from `worker/bergamot-translator-worker.js` and `worker/bergamot-translator-worker.wasm`.
 */

export interface BergamotAlignedMemory {
  getByteArrayView(): Int8Array;
  size(): number;
  delete(): void;
}

export interface BergamotAlignedMemoryList {
  push_back(memory: BergamotAlignedMemory): void;
  size(): number;
  delete(): void;
}

export interface BergamotTranslationModel {
  delete(): void;
}

export interface BergamotVectorString {
  push_back(text: string): void;
  size(): number;
  delete(): void;
}

export interface BergamotResponseOptions {
  readonly alignment: boolean;
  readonly html: boolean;
  readonly qualityScores: boolean;
}

export interface BergamotVectorResponseOptions {
  push_back(options: BergamotResponseOptions): void;
  size(): number;
  delete(): void;
}

export interface BergamotTranslationResponse {
  getTranslatedText(): string;
  delete?(): void;
}

export interface BergamotVectorResponse {
  size(): number;
  get(index: number): BergamotTranslationResponse;
  delete(): void;
}

export interface BergamotBlockingService {
  translate(
    model: BergamotTranslationModel,
    input: BergamotVectorString,
    options: BergamotVectorResponseOptions
  ): BergamotVectorResponse;
  delete(): void;
}

export interface BergamotWasmModule {
  readonly asm: Record<string, (...args: number[]) => number>;
  readonly AlignedMemory: new (byteLength: number, alignmentSize: number) => BergamotAlignedMemory;
  readonly AlignedMemoryList: new () => BergamotAlignedMemoryList;
  readonly TranslationModel: new (
    configYaml: string,
    modelMemory: BergamotAlignedMemory,
    shortlistMemory: BergamotAlignedMemory | null,
    vocabs: BergamotAlignedMemoryList,
    qualityModel: BergamotAlignedMemory | null
  ) => BergamotTranslationModel;
  readonly BlockingService: new (options: { readonly cacheSize: number }) => BergamotBlockingService;
  readonly VectorString: new () => BergamotVectorString;
  readonly VectorResponseOptions: new () => BergamotVectorResponseOptions;
}

export interface BergamotEmscriptenBootstrapModule {
  asm?: Record<string, (...args: number[]) => number>;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance) => void
  ) => WebAssembly.Exports;
  onRuntimeInitialized?: () => void;
}
