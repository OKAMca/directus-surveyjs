// Turns the bytes of a survey file answer into a new JPEG or PNG made from its pixels only. Nothing else from the
// input survives: no EXIF, GPS, XMP, ICC profile, comment, text chunk, embedded thumbnail or trailing bytes.
import type { Sharp } from './sharp'

export type ImageType = 'image/jpeg' | 'image/png'
export type CleanImage = { bytes: Buffer, type: ImageType, extension: 'jpg' | 'png' }

// The signature is checked before sharp sees the bytes, so only its JPEG and PNG decoders ever run on a visitor's
// file, never its SVG, WebP, GIF, TIFF or HEIF ones.
const FORMATS: Record<ImageType, { format: 'jpeg' | 'png', extension: CleanImage['extension'], signature: Buffer }> = {
  'image/jpeg': { format: 'jpeg', extension: 'jpg', signature: Buffer.from([0xff, 0xd8, 0xff]) },
  'image/png': { format: 'png', extension: 'png', signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
}

// Browsers report image/jpg for some JPEG files.
const IMAGE_TYPES = new Map<string, ImageType>([['image/jpeg', 'image/jpeg'], ['image/jpg', 'image/jpeg'], ['image/png', 'image/png']])

// Larger images are refused before they are decoded. 40 MP is above any phone camera or screenshot.
export const MAX_INPUT_PIXELS = 40_000_000

// Returns the accepted image type a MIME type stands for, or null when that type is not accepted.
export const imageType = (mimeType: string): ImageType | null => IMAGE_TYPES.get(mimeType.trim().toLowerCase()) ?? null

// Decodes the bytes as the given type and encodes the pixels again, turned upright from the EXIF orientation.
// Throws when the bytes are not an image of that type, cannot be decoded, or have more than MAX_INPUT_PIXELS pixels.
export const reencodeImage = async (sharp: Sharp, bytes: Buffer, type: ImageType): Promise<CleanImage> => {
  const { format, extension, signature } = FORMATS[type]
  if (!bytes.subarray(0, signature.length).equals(signature)) {
    throw new Error(`The file was declared as ${type} but does not start like one.`)
  }
  const image = sharp(bytes, { failOn: 'error', limitInputPixels: MAX_INPUT_PIXELS })
  const metadata = await image.metadata()
  if (metadata.format !== format) {
    throw new Error(`The file was declared as ${type} but decodes as ${metadata.format ?? 'nothing'}.`)
  }
  // sharp writes no metadata unless asked to (withMetadata, keepExif, keepIccProfile...).
  const output = await image.rotate().toFormat(format).toBuffer()
  return { bytes: output, type, extension }
}
