import type { ImageResolver } from './protocol.js'

const MAX_PIXELS = 640_000
const MAX_BYTES = 1024 * 1024
const MAX_WARNED_IMAGES = 128

// 与宿主 requestImageDimensions 一致，按原始纵横比缩小，取整后仍满足像素上限。
function requestImageDimensions(
  width: number,
  height: number,
  maxPixels: number,
): { width: number; height: number } {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('Invalid image dimensions')
  }
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)))
  if (scale === 1) return { width, height }
  if (width >= height) {
    let projectedWidth = Math.min(maxPixels, Math.max(1, Math.floor(width * scale)))
    let projectedHeight = Math.max(1, Math.round((projectedWidth * height) / width))
    while (projectedWidth * projectedHeight > maxPixels && projectedWidth > 1) {
      projectedWidth -= 1
      projectedHeight = Math.max(1, Math.round((projectedWidth * height) / width))
    }
    return { width: projectedWidth, height: projectedHeight }
  }
  let projectedHeight = Math.min(maxPixels, Math.max(1, Math.floor(height * scale)))
  let projectedWidth = Math.max(1, Math.round((projectedHeight * width) / height))
  while (projectedWidth * projectedHeight > maxPixels && projectedHeight > 1) {
    projectedHeight -= 1
    projectedWidth = Math.max(1, Math.round((projectedHeight * width) / height))
  }
  return { width: projectedWidth, height: projectedHeight }
}

/**
 * 估算与实际编码使用同一份目标。各代附件服务按字段读取：
 * 0.1.5 用像素上限，0.1.7/0.2 用尺寸，0.3 区分首选字节数和硬上限。
 */
export function imageRequestTarget(image: { width: number; height: number }) {
  return {
    ...requestImageDimensions(image.width, image.height, MAX_PIXELS),
    maxPixels: MAX_PIXELS,
    maxBytes: MAX_BYTES,
    maxImageBytes: MAX_BYTES,
    imageTargetBytes: MAX_BYTES,
  }
}

export interface ImageAttachmentService {
  readImageRequest(
    ref: Parameters<ImageResolver>[0]['attachment'],
    target: ReturnType<typeof imageRequestTarget>,
    signal?: AbortSignal,
  ): Promise<{ data: Uint8Array; mediaType: string }>
}

export function createImageResolver(
  getAttachments: () => ImageAttachmentService | undefined,
  warn: (id: string, message: string) => void,
): ImageResolver {
  const warned = new Set<string>()
  return async (block, signal) => {
    signal?.throwIfAborted()
    const attachments = getAttachments()
    if (attachments === undefined) return undefined
    const ref = block.attachment
    try {
      const projected = await attachments.readImageRequest(ref, imageRequestTarget(ref), signal)
      return `data:${projected.mediaType};base64,${Buffer.from(projected.data).toString('base64')}`
    } catch (error) {
      signal?.throwIfAborted()
      const id = String(ref.attachmentId)
      if (!warned.has(id)) {
        if (warned.size >= MAX_WARNED_IMAGES) warned.delete(warned.values().next().value!)
        warned.add(id)
        warn(id.slice(0, 23), error instanceof Error ? error.message : String(error))
      }
      throw error
    }
  }
}
