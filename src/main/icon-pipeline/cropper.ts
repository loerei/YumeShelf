import { nativeImage } from 'electron';

export interface NativeImageSummary {
    empty: boolean;
    width?: number;
    height?: number;
    opaquePixels?: number;
    opaqueBounds?: {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
    } | null;
    bitmapError?: string;
    error?: string;
    cropRect?: {
        left: number;
        top: number;
        width: number;
        height: number;
    };
    cropError?: string;
}

export interface CropRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface NativeImageLike {
    isEmpty(): boolean;
    getSize?(): { width: number; height: number };
    toBitmap?(): Buffer;
    crop?(rect: CropRect): { toPNG(): Buffer };
    toPNG?(): Buffer;
}

export interface NativeImageFactoryLike {
    createFromBuffer?(buffer: Buffer): NativeImageLike;
    createFromBitmap?(bitmap: Buffer, options: { width: number; height: number }): NativeImageLike;
    createFromPath?(imagePath: string): NativeImageLike;
}

export interface CropTransparentPaddingOptions {
    nativeImage?: NativeImageFactoryLike | null;
}

function formatUnknownError(error: unknown): string {
    return error instanceof Error && error.message ? error.message : String(error);
}

export function summarizeNativeImageForDebug(image: NativeImageLike | null | undefined): NativeImageSummary {
    if (!image || typeof image.isEmpty !== 'function' || image.isEmpty()) {
        return {
            empty: true
        };
    }

    if (typeof image.getSize !== 'function') {
        return {
            empty: false
        };
    }

    const size = image.getSize();
    const summary: NativeImageSummary = {
        empty: false,
        width: size.width,
        height: size.height
    };

    if (typeof image.toBitmap !== 'function') {
        return summary;
    }

    try {
        const bitmap = image.toBitmap();
        if (!bitmap || !size.width || !size.height) {
            return summary;
        }

        let minX = size.width;
        let minY = size.height;
        let maxX = -1;
        let maxY = -1;
        let opaquePixels = 0;

        for (let y = 0; y < size.height; y += 1) {
            for (let x = 0; x < size.width; x += 1) {
                const alpha = bitmap[(y * size.width + x) * 4 + 3];
                if (alpha > 0) {
                    opaquePixels += 1;
                    if (x < minX) minX = x;
                    if (y < minY) minY = y;
                    if (x > maxX) maxX = x;
                    if (y > maxY) maxY = y;
                }
            }
        }

        summary.opaquePixels = opaquePixels;
        if (opaquePixels > 0) {
            summary.opaqueBounds = {
                left: minX,
                top: minY,
                right: maxX,
                bottom: maxY,
                width: maxX - minX + 1,
                height: maxY - minY + 1
            };
        } else {
            summary.opaqueBounds = null;
        }
    } catch (error: unknown) {
        summary.bitmapError = formatUnknownError(error);
    }

    return summary;
}

export interface CropBufferResult {
    buffer: Buffer;
    cropped: boolean;
    summary: NativeImageSummary | null;
}

function calculateCropParameters(image: NativeImageLike | null | undefined): {
    shouldCrop: boolean;
    summary: NativeImageSummary;
    cropRect?: { left: number; top: number; width: number; height: number };
} {
    const summary = summarizeNativeImageForDebug(image);
    const bounds = summary?.opaqueBounds;
    if (!bounds || !summary || summary.empty) {
        return { shouldCrop: false, summary };
    }

    const fullWidth = summary.width || 0;
    const fullHeight = summary.height || 0;
    const contentWidth = bounds.width || 0;
    const contentHeight = bounds.height || 0;
    if (!fullWidth || !fullHeight || !contentWidth || !contentHeight) {
        return { shouldCrop: false, summary };
    }

    const widthRatio = contentWidth / fullWidth;
    const heightRatio = contentHeight / fullHeight;
    const shouldCrop = widthRatio < 0.82 || heightRatio < 0.82;
    if (!shouldCrop) {
        return { shouldCrop: false, summary };
    }

    const padding = Math.max(2, Math.round(Math.min(fullWidth, fullHeight) * 0.02));
    const cropLeft = Math.max(0, bounds.left - padding);
    const cropTop = Math.max(0, bounds.top - padding);
    const cropRight = Math.min(fullWidth, bounds.right + padding + 1);
    const cropBottom = Math.min(fullHeight, bounds.bottom + padding + 1);
    const cropWidth = Math.max(1, cropRight - cropLeft);
    const cropHeight = Math.max(1, cropBottom - cropTop);

    return {
        shouldCrop: true,
        summary,
        cropRect: {
            left: cropLeft,
            top: cropTop,
            width: cropWidth,
            height: cropHeight
        }
    };
}

export function cropTransparentPaddingFromBuffer(
    buffer: Buffer,
    options: CropTransparentPaddingOptions = {}
): CropBufferResult {
    if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
        return { buffer, cropped: false, summary: null };
    }

    const nativeImageFactory: NativeImageFactoryLike | null = options?.nativeImage ?? nativeImage ?? null;
    if (!nativeImageFactory || typeof nativeImageFactory.createFromBuffer !== 'function') {
        return { buffer, cropped: false, summary: null };
    }

    let image: NativeImageLike;
    try {
        image = nativeImageFactory.createFromBuffer(buffer);
    } catch (error: unknown) {
        return {
            buffer,
            cropped: false,
            summary: {
                empty: true,
                error: formatUnknownError(error)
            }
        };
    }

    const { shouldCrop, summary, cropRect } = calculateCropParameters(image);
    if (!shouldCrop || !cropRect || !image || typeof image.crop !== 'function') {
        return { buffer, cropped: false, summary };
    }

    try {
        const croppedImage = image.crop({
            x: cropRect.left,
            y: cropRect.top,
            width: cropRect.width,
            height: cropRect.height
        });
        const croppedBuffer = croppedImage.toPNG();
        return {
            buffer: croppedBuffer,
            cropped: true,
            summary: {
                ...summary,
                cropRect
            }
        };
    } catch (error: unknown) {
        return {
            buffer,
            cropped: false,
            summary: {
                ...summary,
                cropError: formatUnknownError(error)
            }
        };
    }
}
