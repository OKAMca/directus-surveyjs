import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { ImageTimeoutError, MAX_INPUT_PIXELS, REENCODE_TIMEOUT_SECONDS, imageType, keepPngImageChunks, reencodeImage } from '../src/survey-api/image'
import {
  JPEG_WITH_ORIENTATION_6_STORED,
  JPEG_WITH_ORIENTATION_6_UPRIGHT,
  countJpegStarts,
  html,
  jpegWithIccProfile,
  jpegWithJfxxThumbnail,
  jpegWithOrientation6,
  png100Megapixels,
  pngChunk,
  pngChunkTypes,
  pngWithBytesAfterZlibStream,
  pngWithMetadataChunks,
  pngWithoutPixelData,
  quadrantColours,
  solid,
  svgWithScript,
} from './fixtures/crafted'
import { jpeg, png, progressiveJpeg, webp } from './fixtures/images'

const contains = (bytes: Buffer, text: string) => bytes.includes(Buffer.from(text, 'latin1'))

describe('imageType', () => {
  it.each([
    ['image/jpeg', 'image/jpeg'],
    ['image/jpg', 'image/jpeg'],
    [' IMAGE/JPEG ', 'image/jpeg'],
    ['image/png', 'image/png'],
  ])('accepts %s as %s', (mimeType, type) => {
    expect(imageType(mimeType)).toBe(type)
  })

  it.each(['image/webp', 'image/svg+xml', 'image/gif', 'text/html', 'video/mp4', '', 'constructor'])('refuses %j', (mimeType) => {
    expect(imageType(mimeType)).toBeNull()
  })
})

describe('reencodeImage', () => {
  it.each([
    ['a baseline JPEG', jpeg, 'image/jpeg', 'jpeg'],
    ['a progressive JPEG', progressiveJpeg, 'image/jpeg', 'jpeg'],
    ['a PNG', png, 'image/png', 'png'],
  ] as const)('re-encodes %s without its metadata', async (_label, input, type, format) => {
    const result = await reencodeImage(sharp, input, type)

    expect(result.type).toBe(type)
    expect(result.extension).toBe(format === 'jpeg' ? 'jpg' : 'png')
    expect(result.bytes.equals(input)).toBe(false)
    const metadata = await sharp(result.bytes).metadata()
    expect(metadata.format).toBe(format)
    expect([metadata.width, metadata.height]).toEqual([4, 4])
    expect(metadata.exif).toBeUndefined()
    expect(metadata.xmp).toBeUndefined()
    expect(metadata.icc).toBeUndefined()
    expect(metadata.comments).toBeUndefined()
    // The fixtures carry GPS EXIF from a camera called TestCam, and the PNG a tEXt chunk.
    for (const text of ['Exif', 'TestCam', 'secret-location', 'tEXt']) {
      expect(contains(result.bytes, text)).toBe(false)
    }
  })

  it('turns a JPEG with EXIF orientation 6 upright', async () => {
    const input = await jpegWithOrientation6()
    expect((await sharp(input).metadata()).orientation).toBe(6)
    expect(await quadrantColours(input)).toEqual(JPEG_WITH_ORIENTATION_6_STORED)

    const result = await reencodeImage(sharp, input, 'image/jpeg')

    const metadata = await sharp(result.bytes).metadata()
    expect([metadata.width, metadata.height]).toEqual([20, 40])
    expect(metadata.orientation).toBeUndefined()
    expect(await quadrantColours(result.bytes)).toEqual(JPEG_WITH_ORIENTATION_6_UPRIGHT)
  })

  it('drops an ICC profile', async () => {
    const input = await jpegWithIccProfile()
    expect((await sharp(input).metadata()).icc).toBeDefined()

    const result = await reencodeImage(sharp, input, 'image/jpeg')

    expect((await sharp(result.bytes).metadata()).icc).toBeUndefined()
    expect(contains(result.bytes, 'ICC_PROFILE')).toBe(false)
  })

  it('keeps only the main image of a JPEG with a JFXX thumbnail', async () => {
    const input = await jpegWithJfxxThumbnail()
    expect(countJpegStarts(input)).toBe(2)

    const result = await reencodeImage(sharp, input, 'image/jpeg')

    expect(countJpegStarts(result.bytes)).toBe(1)
    expect(contains(result.bytes, 'JFXX')).toBe(false)
    const metadata = await sharp(result.bytes).metadata()
    expect([metadata.width, metadata.height]).toEqual([16, 16])
  })

  it('keeps only the image chunks of a PNG, dropping its print density and text', async () => {
    const input = await pngWithMetadataChunks()
    expect(pngChunkTypes(input)).toEqual(['IHDR', 'tEXt', 'zTXt', 'iTXt', 'iCCP', 'pHYs', 'eXIf', 'IDAT', 'IEND'])
    expect((await sharp(input).metadata()).density).toBe(300)

    const result = await reencodeImage(sharp, input, 'image/png')

    expect(pngChunkTypes(result.bytes)).toEqual(['IHDR', 'IDAT', 'IEND'])
    const metadata = await sharp(result.bytes).metadata()
    // With no pHYs chunk, sharp reads the PNG default of 72 dpi.
    expect(metadata.density).toBe(72)
    expect([metadata.width, metadata.height]).toEqual([4, 4])
    expect(await sharp(result.bytes).raw().toBuffer()).toEqual(await sharp(input).raw().toBuffer())
  })

  it('keeps the palette and transparency chunks of a palette PNG', () => {
    const chunk = (type: string) => pngChunk(type, Buffer.from([1, 2, 3]))
    const signature = png.subarray(0, 8)
    const input = Buffer.concat([signature, ...['IHDR', 'PLTE', 'tRNS', 'pHYs', 'IDAT', 'tIME', 'IEND'].map(chunk)])

    expect(pngChunkTypes(keepPngImageChunks(input))).toEqual(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'])
  })

  it('refuses a PNG that ends inside a chunk', () => {
    expect(() => keepPngImageChunks(png.subarray(0, png.length - 4))).toThrow(/ends inside a chunk/)
  })

  it('drops bytes hidden after the zlib stream in IDAT', async () => {
    const input = pngWithBytesAfterZlibStream('HIDDEN-PAYLOAD')
    expect(contains(input, 'HIDDEN-PAYLOAD')).toBe(true)

    const result = await reencodeImage(sharp, input, 'image/png')

    expect(contains(result.bytes, 'HIDDEN-PAYLOAD')).toBe(false)
    expect((await sharp(result.bytes).metadata()).format).toBe('png')
  })

  it('drops bytes after the end of the image', async () => {
    const result = await reencodeImage(sharp, Buffer.concat([png, html]), 'image/png')

    expect(contains(result.bytes, '<html')).toBe(false)
  })

  it.each([
    ['a PNG with no pixel data', pngWithoutPixelData, 'image/png'],
    ['a JPEG cut before its end', jpeg.subarray(0, jpeg.length - 40), 'image/jpeg'],
    ['HTML declared as a PNG', html, 'image/png'],
    ['HTML declared as a JPEG', html, 'image/jpeg'],
    ['an SVG declared as a PNG', svgWithScript, 'image/png'],
    ['a WebP declared as a PNG', webp, 'image/png'],
    ['a WebP declared as a JPEG', webp, 'image/jpeg'],
    ['a PNG declared as a JPEG', png, 'image/jpeg'],
    ['a JPEG declared as a PNG', jpeg, 'image/png'],
    ['empty bytes', Buffer.alloc(0), 'image/png'],
  ] as const)('refuses %s', async (_label, input, type) => {
    await expect(reencodeImage(sharp, input, type)).rejects.toThrow()
  })

  it(`refuses a 100 megapixel PNG (the limit is ${MAX_INPUT_PIXELS / 1_000_000} MP)`, async () => {
    const input = png100Megapixels()
    expect(input.length).toBeLessThan(64 * 1024)

    await expect(reencodeImage(sharp, input, 'image/png')).rejects.toThrow(/pixel limit/)
  })

  it.each([
    ['an SVG declared as a PNG', svgWithScript, 'image/png'],
    ['a WebP declared as a JPEG', webp, 'image/jpeg'],
    ['HTML declared as a PNG', html, 'image/png'],
  ] as const)('never hands %s to sharp', async (_label, input, type) => {
    const spy = vi.fn(sharp) as unknown as typeof sharp

    await expect(reencodeImage(spy, input, type)).rejects.toThrow(/does not start like one/)
    expect(spy).not.toHaveBeenCalled()
  })

  it('refuses bytes that start like a PNG but that sharp decodes as another format', async () => {
    const decodesAsSvg = ((input: Buffer) => {
      const image = sharp(input)
      image.metadata = async () => ({ format: 'svg' }) as sharp.Metadata
      return image
    }) as unknown as typeof sharp

    await expect(reencodeImage(decodesAsSvg, png, 'image/png')).rejects.toThrow(/decodes as svg/)
  })

  it('sets the pixel limit at 40 megapixels', async () => {
    const calls: unknown[] = []
    const spy = ((input: Buffer, options: unknown) => {
      calls.push(options)
      return sharp(input, options as sharp.SharpOptions)
    }) as unknown as typeof sharp

    await reencodeImage(spy, await solid(2, 2, '#ffffff').png().toBuffer(), 'image/png')

    expect(MAX_INPUT_PIXELS).toBe(40_000_000)
    expect(calls).toEqual([expect.objectContaining({ limitInputPixels: 40_000_000 })])
  })

  it(`gives sharp ${REENCODE_TIMEOUT_SECONDS} seconds per image`, async () => {
    const timeouts: unknown[] = []
    const spy = ((input: Buffer, options: sharp.SharpOptions) => {
      const image = sharp(input, options)
      const timeout = image.timeout.bind(image)
      image.timeout = (value) => {
        timeouts.push(value)
        return timeout(value)
      }
      return image
    }) as unknown as typeof sharp

    await reencodeImage(spy, png, 'image/png')

    expect(REENCODE_TIMEOUT_SECONDS).toBe(10)
    expect(timeouts).toEqual([{ seconds: 10 }])
  })

  it('throws an ImageTimeoutError when sharp stops the image after the timeout', async () => {
    const timesOut = ((input: Buffer, options: sharp.SharpOptions) => {
      const image = sharp(input, options)
      image.toBuffer = (async () => {
        throw new Error('timeout: 82% complete\nVipsImage: killed for image "temp-16"')
      }) as typeof image.toBuffer
      return image
    }) as unknown as typeof sharp

    await expect(reencodeImage(timesOut, png, 'image/png')).rejects.toBeInstanceOf(ImageTimeoutError)
    await expect(reencodeImage(timesOut, png, 'image/png')).rejects.toThrow(/longer than 10 s.*82% complete/s)
  })
})
