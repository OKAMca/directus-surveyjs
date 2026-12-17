// Crafted images for the sharp re-encoding tests, built in code. PNGs are assembled chunk by chunk with zlib;
// JPEGs are made with sharp and then edited byte by byte.
import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export const pngChunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

const pngHeader = (width: number, height: number, bitDepth: number, colourType: number) => {
  const data = Buffer.alloc(13)
  data.writeUInt32BE(width, 0)
  data.writeUInt32BE(height, 4)
  data[8] = bitDepth
  data[9] = colourType
  return pngChunk('IHDR', data)
}

const PNG_END = pngChunk('IEND', Buffer.alloc(0))

// A 4x4 RGB PNG with a header and no pixel data at all.
export const pngWithoutPixelData = Buffer.concat([PNG_SIGNATURE, pngHeader(4, 4, 8, 2), PNG_END])

// A 4x4 RGB PNG whose IDAT chunk carries the payload after the end of its zlib stream.
export const pngWithBytesAfterZlibStream = (payload: string) => {
  const rows = Buffer.alloc(4 * (1 + 4 * 3), 0x40)
  for (let row = 0; row < 4; row++) rows[row * 13] = 0 // filter byte: none
  const data = Buffer.concat([deflateSync(rows), Buffer.from(payload, 'latin1')])
  return Buffer.concat([PNG_SIGNATURE, pngHeader(4, 4, 8, 2), pngChunk('IDAT', data), PNG_END])
}

// A 10000x10000 black-and-white PNG: 100 megapixels in about 12 KB.
export const png100Megapixels = () => {
  const side = 10_000
  const rows = Buffer.alloc(side * (1 + side / 8))
  return Buffer.concat([PNG_SIGNATURE, pngHeader(side, side, 1, 0), pngChunk('IDAT', deflateSync(rows, { level: 9 })), PNG_END])
}

export const solid = (width: number, height: number, background: string) =>
  sharp({ create: { width, height, channels: 3, background } })

const COLOURS = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], white: [255, 255, 255] } as const
type Colour = keyof typeof COLOURS
type Quadrants = { topLeft: Colour, topRight: Colour, bottomLeft: Colour, bottomRight: Colour }

// The colour of the pixel at the centre of each quarter of the image, as stored: sharp does not apply the EXIF
// orientation unless asked to.
export const quadrantColours = async (bytes: Buffer): Promise<Quadrants> => {
  const { data, info } = await sharp(bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const at = (x: number, y: number): Colour => {
    const offset = (Math.floor(y * info.height) * info.width + Math.floor(x * info.width)) * info.channels
    const pixel = [data[offset]!, data[offset + 1]!, data[offset + 2]!]
    const distance = (colour: Colour) => COLOURS[colour].reduce((sum, value, index) => sum + (value - pixel[index]!) ** 2, 0)
    return (Object.keys(COLOURS) as Colour[]).reduce((best, colour) => (distance(colour) < distance(best) ? colour : best))
  }
  return { topLeft: at(0.25, 0.25), topRight: at(0.75, 0.25), bottomLeft: at(0.25, 0.75), bottomRight: at(0.75, 0.75) }
}

// A 40x20 JPEG with a different colour in each quarter, whose EXIF says to turn it 90° clockwise (orientation 6), so
// it shows as 20x40. Turned the right way, each colour lands in a known quarter; any other turn or flip moves them.
export const JPEG_WITH_ORIENTATION_6_STORED: Quadrants = { topLeft: 'red', topRight: 'green', bottomLeft: 'blue', bottomRight: 'white' }
export const JPEG_WITH_ORIENTATION_6_UPRIGHT: Quadrants = { topLeft: 'blue', topRight: 'red', bottomLeft: 'white', bottomRight: 'green' }
export const jpegWithOrientation6 = () => {
  const [width, height] = [40, 20]
  const pixels = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const quadrant = `${y < height / 2 ? 'top' : 'bottom'}${x < width / 2 ? 'Left' : 'Right'}` as keyof Quadrants
      pixels.set(COLOURS[JPEG_WITH_ORIENTATION_6_STORED[quadrant]], (y * width + x) * 3)
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer()
}

// A JPEG carrying a Display P3 ICC profile.
export const jpegWithIccProfile = () => solid(16, 16, '#0a78c8').jpeg().withIccProfile('p3').toBuffer()

// A 16x16 JPEG with a JFXX extension segment (APP0) holding a second, complete 8x8 JPEG as its thumbnail.
export const jpegWithJfxxThumbnail = async () => {
  const image = await solid(16, 16, '#c82828').jpeg().toBuffer()
  const thumbnail = await solid(8, 8, '#00ff00').jpeg().toBuffer()
  // "JFXX\0", then extension code 0x10: thumbnail coded with JPEG.
  const body = Buffer.concat([Buffer.from('JFXX\0', 'latin1'), Buffer.from([0x10]), thumbnail])
  const length = Buffer.alloc(2)
  length.writeUInt16BE(body.length + 2)
  return Buffer.concat([image.subarray(0, 2), Buffer.from([0xff, 0xe0]), length, body, image.subarray(2)])
}

// The type of each chunk of a PNG, in order.
export const pngChunkTypes = (png: Buffer) => {
  const types: string[] = []
  for (let offset = 8; offset + 12 <= png.length; offset += 12 + png.readUInt32BE(offset)) {
    types.push(png.toString('latin1', offset + 4, offset + 8))
  }
  return types
}

// A 4x4 PNG at 300 dpi with every kind of metadata chunk: iCCP, pHYs and eXIf written by sharp, then tEXt, zTXt and
// iTXt added after IHDR.
export const pngWithMetadataChunks = async () => {
  const input = await solid(4, 4, '#0a78c8').png().withMetadata({ density: 300 }).toBuffer()
  const ihdrEnd = 8 + 12 + input.readUInt32BE(8)
  const text = [
    pngChunk('tEXt', Buffer.from('Comment\0tEXt-secret', 'latin1')),
    pngChunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0', 'latin1'), deflateSync('zTXt-secret')])),
    pngChunk('iTXt', Buffer.from('Comment\0\0\0en\0\0iTXt-secret', 'latin1')),
  ]
  return Buffer.concat([input.subarray(0, ihdrEnd), ...text, input.subarray(ihdrEnd)])
}

export const webpImage = () => solid(4, 4, '#000000').webp().toBuffer()

export const svgWithScript = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>alert(1)</script></svg>')
export const html = Buffer.from('<html><body><script>alert(1)</script></body></html>')

// Number of JPEG start-of-image markers: an embedded thumbnail adds one.
export const countJpegStarts = (bytes: Buffer) => bytes.toString('latin1').split('\xff\xd8\xff').length - 1
