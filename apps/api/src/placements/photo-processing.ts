import sharp from 'sharp'
import type { PhotoExtension } from './photo-storage'

/** Longest side of a stored photo, in pixels. Larger uploads are scaled down, smaller ones kept. */
export const MAX_PHOTO_EDGE = 1600

/** Refuses decompression bombs: a small file that would decode to a huge bitmap. */
const MAX_INPUT_PIXELS = 50_000_000

/**
 * Decodes an uploaded photo and encodes it again in the same format. Re-encoding drops every
 * metadata block (EXIF with GPS position, camera model and date, XMP, IPTC, comments), so a public
 * listing photo cannot reveal where or with what it was taken. It also bounds the size, and a file
 * whose header looks like an image but whose body is not one fails here instead of being stored.
 *
 * Returns `null` when the bytes are not a decodable image.
 */
export async function cleanPhoto(bytes: Buffer, extension: PhotoExtension): Promise<Buffer | null> {
  try {
    const image = sharp(bytes, { failOn: 'error', limitInputPixels: MAX_INPUT_PIXELS })
      // Apply the EXIF orientation to the pixels first: it is about to be dropped with the rest.
      .rotate()
      .resize({
        width: MAX_PHOTO_EDGE,
        height: MAX_PHOTO_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })

    switch (extension) {
      case 'jpg':
        return await image.jpeg({ quality: 82, mozjpeg: true }).toBuffer()
      case 'png':
        return await image.png({ compressionLevel: 9 }).toBuffer()
      case 'webp':
        return await image.webp({ quality: 82 }).toBuffer()
    }
  } catch {
    return null
  }
}
