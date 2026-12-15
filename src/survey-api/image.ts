// Checks that bytes are a JPEG, PNG or WebP image and returns a copy without metadata
// (EXIF, GPS, comments, text chunks) and without any bytes after the end of the image.
// Returns null for anything else, including a damaged image. It does not decode pixels:
// it walks the file structure and keeps only the parts needed to show the image.

export type CleanImage = { bytes: Buffer, type: 'image/jpeg' | 'image/png' | 'image/webp', extension: 'jpg' | 'png' | 'webp' }

const JPEG_SOI = 0xd8
const JPEG_EOI = 0xd9
const JPEG_SOS = 0xda
const JPEG_COM = 0xfe
const JPEG_APP0 = 0xe0
const JPEG_APP2 = 0xe2
const JPEG_APP14 = 0xee
const ICC_PROFILE = Buffer.from('ICC_PROFILE\0', 'latin1')

const isJpegSof = (marker: number) => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
const isJpegRst = (marker: number) => marker >= 0xd0 && marker <= 0xd7

// APP0 (JFIF), APP2 when it holds an ICC profile, and APP14 (Adobe colour transform) are kept.
// Every other APPn segment (EXIF, XMP, IPTC, MPF thumbnails) and comments are dropped.
const keepJpegSegment = (marker: number, segment: Buffer) => {
  if (marker === JPEG_COM) return false
  if (marker < JPEG_APP0 || marker > 0xef) return true
  if (marker === JPEG_APP0 || marker === JPEG_APP14) return true
  return marker === JPEG_APP2 && segment.subarray(4, 4 + ICC_PROFILE.length).equals(ICC_PROFILE)
}

const cleanJpeg = (bytes: Buffer): Buffer | null => {
  const parts: Buffer[] = [bytes.subarray(0, 2)]
  let pos = 2
  let hasFrame = false
  let hasScan = false
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) return null
    while (bytes[pos + 1] === 0xff) pos++
    const marker = bytes[pos + 1]!
    if (marker === JPEG_EOI) {
      if (!hasFrame || !hasScan) return null
      parts.push(Buffer.from([0xff, JPEG_EOI]))
      return Buffer.concat(parts)
    }
    if (isJpegRst(marker) || marker === 0x01) {
      parts.push(bytes.subarray(pos, pos + 2))
      pos += 2
      continue
    }
    if (pos + 4 > bytes.length) return null
    const length = bytes.readUInt16BE(pos + 2)
    const end = pos + 2 + length
    if (length < 2 || end > bytes.length) return null
    const segment = bytes.subarray(pos, end)
    if (isJpegSof(marker)) hasFrame = true
    if (keepJpegSegment(marker, segment)) parts.push(segment)
    pos = end
    if (marker === JPEG_SOS) {
      hasScan = true
      // Entropy-coded data runs until a marker that is not a stuffed 0xFF00 or a restart marker.
      let scanEnd = pos
      while (scanEnd + 1 < bytes.length) {
        if (bytes[scanEnd] === 0xff) {
          const next = bytes[scanEnd + 1]!
          if (next !== 0x00 && !isJpegRst(next) && next !== 0xff) break
        }
        scanEnd++
      }
      parts.push(bytes.subarray(pos, scanEnd))
      pos = scanEnd
    }
  }
  return null
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs', 'bKGD'])

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

const crc32 = (bytes: Buffer) => {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const cleanPng = (bytes: Buffer): Buffer | null => {
  const parts: Buffer[] = [PNG_SIGNATURE]
  let pos = PNG_SIGNATURE.length
  while (pos + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(pos)
    const end = pos + 12 + length
    if (end > bytes.length) return null
    const type = bytes.toString('latin1', pos + 4, pos + 8)
    if (pos === PNG_SIGNATURE.length && type !== 'IHDR') return null
    if (crc32(bytes.subarray(pos + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return null
    const isCritical = type.charCodeAt(0) >= 0x41 && type.charCodeAt(0) <= 0x5a
    if (PNG_KEEP.has(type)) parts.push(bytes.subarray(pos, end))
    else if (isCritical) return null
    if (type === 'IEND') return Buffer.concat(parts)
    pos = end
  }
  return null
}

const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP'])
const WEBP_IMAGE = new Set(['VP8 ', 'VP8L', 'VP8X'])
const VP8X_EXIF_AND_XMP_FLAGS = 0x08 | 0x04

const cleanWebp = (bytes: Buffer): Buffer | null => {
  if (bytes.length < 12) return null
  const end = 8 + bytes.readUInt32LE(4)
  if (end > bytes.length || end < 12) return null
  const chunks: Buffer[] = []
  let pos = 12
  while (pos + 8 <= end) {
    const type = bytes.toString('latin1', pos, pos + 4)
    const size = bytes.readUInt32LE(pos + 4)
    const chunkEnd = pos + 8 + size + (size % 2)
    if (chunkEnd > end) return null
    if (pos === 12 && !WEBP_IMAGE.has(type)) return null
    if (WEBP_KEEP.has(type)) {
      const chunk = Buffer.from(bytes.subarray(pos, chunkEnd))
      if (type === 'VP8X' && size >= 1) chunk[8] = chunk[8]! & ~VP8X_EXIF_AND_XMP_FLAGS
      chunks.push(chunk)
    }
    pos = chunkEnd
  }
  if (pos !== end || chunks.length === 0) return null
  const header = Buffer.from(bytes.subarray(0, 12))
  const body = Buffer.concat(chunks)
  header.writeUInt32LE(4 + body.length, 4)
  return Buffer.concat([header, body])
}

export const sanitizeImage = (bytes: Buffer): CleanImage | null => {
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === JPEG_SOI && bytes[2] === 0xff) {
    const clean = cleanJpeg(bytes)
    return clean && { bytes: clean, type: 'image/jpeg', extension: 'jpg' }
  }
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const clean = cleanPng(bytes)
    return clean && { bytes: clean, type: 'image/png', extension: 'png' }
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    const clean = cleanWebp(bytes)
    return clean && { bytes: clean, type: 'image/webp', extension: 'webp' }
  }
  return null
}
