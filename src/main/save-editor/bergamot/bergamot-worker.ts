import {
  createBergamotWorkerMessageHandler,
  initBergamotWasmRuntime,
  loadDiskModelIntoWasm,
  type BergamotWorkerRequest,
  type BergamotWorkerResponse,
} from '@yumeshelf/translator/bergamot';

interface ElectronUtilityParentPort {
  on(event: 'message', listener: (event: { readonly data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

function getElectronParentPort(): ElectronUtilityParentPort | undefined {
  return (process as unknown as { parentPort?: ElectronUtilityParentPort }).parentPort;
}

async function bootstrapUtilityProcess(): Promise<void> {
  const parentPort = getElectronParentPort();
  if (!parentPort) {
    return;
  }

  const pkgJsonPath = require.resolve('@browsermt/bergamot-translator/package.json');
  const { wasmModule, service } = await initBergamotWasmRuntime({ pkgJsonPath });
  const handler = createBergamotWorkerMessageHandler({
    loadModel: (_pairId, modelDir) => loadDiskModelIntoWasm(wasmModule, service, modelDir),
    postMessage: (response) => parentPort.postMessage(response),
    onShutdown: () => {
      try {
        service.delete();
      } catch {
        // Best-effort service cleanup
      }
      process.exit(0);
    },
  });

  parentPort.on('message', (event) => {
    const msg = event?.data as BergamotWorkerRequest | undefined;
    if (!msg || typeof msg !== 'object' || !('type' in msg)) {
      return;
    }
    void handler.handleMessage(msg);
  });

  parentPort.postMessage({ type: 'ready' } satisfies BergamotWorkerResponse);
}

if (typeof require !== 'undefined' && require.main === module && getElectronParentPort()) {
  bootstrapUtilityProcess().catch((err) => {
    console.error('[bergamot-worker] Failed to initialize WASM runtime:', err);
    process.exit(1);
  });
}
