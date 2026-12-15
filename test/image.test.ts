import { describe, expect, it } from 'vitest'
import { sanitizeImage } from '../src/survey-api/image'
import { jpeg, png, progressiveJpeg, webp } from './fixtures/images'

const html = Buffer.from('<html><body><script>alert(1)</script></body></html>')
const contains = (bytes: Buffer, text: string) => bytes.includes(Buffer.from(text, 'latin1'))

// A JPEG COM segment holding the given text, to insert after SOI.
const commentSegment = (text: string) => {
  const body = Buffer.from(text)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(body.length + 2)
  return Buffer.concat([Buffer.from([0xff, 0xfe]), length, body])
}

describe('sanitizeImage with a JPEG', () => {
  it.each([['baseline', jpeg], ['progressive', progressiveJpeg]])('keeps a %s JPEG and drops its EXIF', (_label, input) => {
    const result = sanitizeImage(input)

    expect(result?.type).toBe('image/jpeg')
    expect(result?.extension).toBe('jpg')
    expect(contains(result!.bytes, 'Exif')).toBe(false)
    expect(contains(result!.bytes, 'TestCam')).toBe(false)
    expect(result!.bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    expect(result!.bytes.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]))
    // The image data itself stays: only the APP1 segment goes.
    expect(result!.bytes.length).toBeGreaterThan(input.length - 200)
  })

  it('drops comment segments', () => {
    const input = Buffer.concat([jpeg.subarray(0, 2), commentSegment('secret comment'), jpeg.subarray(2)])

    expect(contains(sanitizeImage(input)!.bytes, 'secret comment')).toBe(false)
  })

  it('drops bytes after the end of the image', () => {
    const result = sanitizeImage(Buffer.concat([jpeg, html]))

    expect(contains(result!.bytes, '<html')).toBe(false)
    expect(result!.bytes.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]))
  })

  it('refuses a JPEG cut before its end', () => {
    expect(sanitizeImage(jpeg.subarray(0, jpeg.length - 40))).toBeNull()
  })
})

describe('sanitizeImage with a PNG', () => {
  it('keeps the image chunks and drops text and EXIF chunks', () => {
    const result = sanitizeImage(png)

    expect(result?.type).toBe('image/png')
    expect(result?.extension).toBe('png')
    for (const text of ['tEXt', 'eXIf', 'secret-location', 'TestCam']) {
      expect(contains(result!.bytes, text)).toBe(false)
    }
    for (const text of ['IHDR', 'IDAT', 'IEND']) {
      expect(contains(result!.bytes, text)).toBe(true)
    }
  })

  it('drops bytes after IEND', () => {
    const result = sanitizeImage(Buffer.concat([png, html]))

    expect(contains(result!.bytes, '<html')).toBe(false)
    expect(result!.bytes.subarray(-8, -4).toString('latin1')).toBe('IEND')
  })

  it('refuses a PNG with a bad checksum', () => {
    const broken = Buffer.from(png)
    broken[29] ^= 0xff // Last byte of the IHDR CRC.

    expect(sanitizeImage(broken)).toBeNull()
  })

  it('refuses a PNG cut before IEND', () => {
    expect(sanitizeImage(png.subarray(0, png.length - 12))).toBeNull()
  })
})

describe('sanitizeImage with a WebP', () => {
  it('drops the EXIF chunk, clears its flag and fixes the RIFF size', () => {
    const result = sanitizeImage(webp)

    expect(result?.type).toBe('image/webp')
    expect(result?.extension).toBe('webp')
    expect(contains(result!.bytes, 'EXIF')).toBe(false)
    expect(contains(result!.bytes, 'TestCam')).toBe(false)
    expect(result!.bytes.readUInt32LE(4)).toBe(result!.bytes.length - 8)
    const vp8xFlags = result!.bytes[20]!
    expect(vp8xFlags & 0x0c).toBe(0)
  })

  it('drops bytes after the RIFF container', () => {
    const result = sanitizeImage(Buffer.concat([webp, html]))

    expect(contains(result!.bytes, '<html')).toBe(false)
  })
})

describe('sanitizeImage with anything else', () => {
  it.each([
    ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['HTML', html],
    ['an empty file', Buffer.alloc(0)],
    ['a GIF', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1')],
    ['an MP4', Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64)])],
    ['zeros', Buffer.alloc(1024)],
  ])('refuses %s', (_label, input) => {
    expect(sanitizeImage(input)).toBeNull()
  })
})
