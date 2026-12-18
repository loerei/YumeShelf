---
bump: patch
---

- Eliminate 9-second Electron main-thread freezes when converting extracted `.ico` icons by removing the `nativeImage.createFromPath` temp-file fallback in `src/main/icon-pipeline/service.ts` and decoding single-frame uncompressed 32-bit bottom-up BMP-in-ICO buffers directly into `nativeImage.createFromBitmap`. Ambiguous or legacy ICO formats fall through to the existing off-thread worker pool / raw `image/x-icon` path.
