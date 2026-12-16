import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import endpoint from '../src/survey-api/index'
import { loadSharp } from '../src/survey-api/sharp'
import {
  JPEG_WITH_ORIENTATION_6_UPRIGHT,
  countJpegStarts,
  jpegWithIccProfile,
  jpegWithJfxxThumbnail,
  jpegWithOrientation6,
  png100Megapixels,
  pngChunkTypes,
  pngWithBytesAfterZlibStream,
  pngWithMetadataChunks,
  pngWithoutPixelData,
  quadrantColours,
  svgWithScript,
  webpImage,
} from './fixtures/crafted'
import { jpeg, png } from './fixtures/images'

// The endpoint gets the sharp installed as a devDependency, the same version as in Directus 11.17.4.
vi.mock('../src/survey-api/sharp', async () => {
  const { default: realSharp } = await import('sharp')
  return { loadSharp: vi.fn(() => realSharp) }
})

type Handler = (req: any, res: any) => unknown

class ForbiddenError extends Error {
  status = 403
  code = 'FORBIDDEN'
  extensions = { reason: 'internal detail' }
}

// Behaves like an Express response: a second send throws ERR_HTTP_HEADERS_SENT.
const createResponse = () => {
  const sent: { status: number, body: unknown }[] = []
  let statusCode = 200
  const res = {
    get headersSent() {
      return sent.length > 0
    },
    status(code: number) {
      statusCode = code
      return res
    },
    json(body: unknown) {
      if (sent.length > 0) {
        throw Object.assign(new Error('Cannot set headers after they are sent to the client'), { code: 'ERR_HTTP_HEADERS_SENT' })
      }
      sent.push({ status: statusCode, body })
      return res
    },
  }
  return { res, sent }
}

const mountRoutes = (
  ItemsService: unknown,
  getSchema: () => Promise<unknown> = async () => ({}),
  context: { FilesService?: unknown, env?: Record<string, unknown> } = {},
) => {
  const routes = new Map<string, Handler>()
  const router = {
    post: (path: string, handler: Handler) => routes.set(`POST ${path}`, handler),
    patch: (path: string, handler: Handler) => routes.set(`PATCH ${path}`, handler),
  }
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  const register = endpoint as unknown as (router: unknown, context: unknown) => void
  register(router, { services: { ItemsService, FilesService: context.FilesService }, getSchema, logger, env: context.env ?? {} })
  return { routes, logger }
}

// Every read and write is denied, as for an anonymous user without permissions.
class DeniedItemsService {
  async readByQuery() { throw new ForbiddenError('denied') }
  async readOne() { throw new ForbiddenError('denied') }
  async createOne() { throw new ForbiddenError('denied') }
  async updateOne() { throw new ForbiddenError('denied') }
}

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => unhandled.push(reason)

beforeEach(() => {
  unhandled.length = 0
  process.on('unhandledRejection', onUnhandled)
})

afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
})

const call = async (routes: Map<string, Handler>, route: string, req: Record<string, unknown>) => {
  const handler = routes.get(route)
  if (!handler) throw new Error(`Route ${route} is not registered`)
  const { res, sent } = createResponse()
  await handler({ accountability: null, ...req }, res)
  // Let any stray rejection surface before asserting.
  await new Promise((resolve) => setTimeout(resolve, 10))
  return sent
}

describe('survey-api when the settings cannot be read', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('answers an anonymous form submission once and does not reject', async () => {
    const readOne = vi.spyOn(DeniedItemsService.prototype, 'readOne')
    const createOne = vi.spyOn(DeniedItemsService.prototype, 'createOne')
    const getSchema = vi.fn(async () => ({}))
    const { routes } = mountRoutes(DeniedItemsService, getSchema)

    const sent = await call(routes, 'POST /form-submission/:formConfigId', {
      params: { formConfigId: '999999' },
      body: { data: {} },
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]?.status).toBe(403)
    expect(unhandled).toEqual([])
    expect(readOne).not.toHaveBeenCalled()
    expect(createOne).not.toHaveBeenCalled()
    expect(getSchema).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['PATCH /form-config-update/:formConfigId', { params: { formConfigId: '1' }, body: {} }],
    ['POST /form-config-create', { params: {}, body: {} }],
  ])('answers %s once and does not reject', async (route, req) => {
    const createOne = vi.spyOn(DeniedItemsService.prototype, 'createOne')
    const updateOne = vi.spyOn(DeniedItemsService.prototype, 'updateOne')
    const getSchema = vi.fn(async () => ({}))
    const { routes } = mountRoutes(DeniedItemsService, getSchema)

    const sent = await call(routes, route, req)

    expect(sent).toHaveLength(1)
    expect(sent[0]?.status).toBe(403)
    expect(unhandled).toEqual([])
    expect(createOne).not.toHaveBeenCalled()
    expect(updateOne).not.toHaveBeenCalled()
    expect(getSchema).toHaveBeenCalledTimes(1)
  })

  it('does not put the raw error into the response', async () => {
    const { routes } = mountRoutes(DeniedItemsService)

    const sent = await call(routes, 'POST /form-submission/:formConfigId', {
      params: { formConfigId: '1' },
      body: { data: {} },
    })

    expect(JSON.stringify(sent[0]?.body)).not.toContain('internal detail')
    expect(JSON.stringify(sent[0]?.body)).not.toContain('FORBIDDEN')
  })
})

describe('survey-api when an unexpected error is thrown', () => {
  it('answers once with a fixed message', async () => {
    class BrokenItemsService {
      async readByQuery() { return [] }
      async readOne() { throw new Error('connection terminated: password=secret') }
    }
    const { routes } = mountRoutes(BrokenItemsService)

    const sent = await call(routes, 'POST /form-submission/:formConfigId', {
      params: { formConfigId: '1' },
      body: { data: {} },
    })

    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent[0]?.body)).not.toContain('secret')
    expect(unhandled).toEqual([])
  })

  it('logs a submission schema error and resolves after sending one fixed response', async () => {
    class SubmissionItemsService {
      async readByQuery() { return [] }
      async readOne() { return { form_submission_collection: 'submissions' } }
    }
    const error = Object.assign(new Error('internal schema lookup failed'), { status: 503 })
    const getSchema = vi.fn(async () => ({}))
      .mockResolvedValueOnce({}) // Settings schema
      .mockResolvedValueOnce({}) // Form config schema
      .mockRejectedValueOnce(error)
    const { routes, logger } = mountRoutes(SubmissionItemsService, getSchema)

    const sent = await call(routes, 'POST /form-submission/:formConfigId', {
      params: { formConfigId: '1' },
      body: { data: { name: 'x' } },
    })

    expect(sent).toEqual([{ status: 503, body: { details: 'The request could not be completed.' } }])
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(error, '[survey-api] Unexpected error')
    expect(JSON.stringify(sent)).not.toContain(error.message)
    expect(unhandled).toEqual([])
  })
})

describe('survey-api when everything is allowed', () => {
  it('creates the submission and answers 201', async () => {
    const created: unknown[] = []
    class AllowedItemsService {
      constructor(private collection: string) {}
      async readByQuery() { return [{ form_config_collection: 'form_configs' }] }
      async readOne() { return { form_submission_collection: 'submissions' } }
      async createOne(item: unknown) {
        created.push([this.collection, item])
        return 7
      }
    }
    const { routes } = mountRoutes(AllowedItemsService)

    const sent = await call(routes, 'POST /form-submission/:formConfigId', {
      params: { formConfigId: '1' },
      body: { data: { name: 'x' } },
    })

    expect(created).toEqual([['submissions', { data: { name: 'x' } }]])
    expect(sent).toEqual([{ status: 201, body: { message: 'Survey submitted successfully', item: 7 } }])
  })
})

describe('survey-api with a file answer', () => {
  const schema = {
    collections: {
      submissions: {
        fields: {
          attachment: { field: 'attachment', special: ['file'] },
          screenshot: { field: 'screenshot', special: ['file'] },
          comment: { field: 'comment', special: [] },
        },
      },
    },
  }
  const toDataUrl = (type: string, bytes: Buffer) => `data:${type};base64,${bytes.toString('base64')}`
  const surveyFile = (type = 'image/png', bytes: Buffer = png) => ({ name: 'IMG_0001.png', type, content: toDataUrl(type, bytes) })
  const html = Buffer.from('<html><script>alert(1)</script></html>')
  const STORAGE = { STORAGE_LOCATIONS: 's3,attachments', SURVEYJS_FILE_STORAGE: 'attachments' }

  const setup = (env: Record<string, unknown> = STORAGE, createOne?: () => Promise<unknown>) => {
    const created: unknown[] = []
    const uploads: { options: unknown, data: unknown, bytes: Buffer }[] = []
    const deleted: unknown[] = []
    class SubmissionItemsService {
      async readByQuery() { return [] }
      async readOne() { return { form_submission_collection: 'submissions' } }
      async createOne(item: unknown) {
        if (createOne) return createOne()
        created.push(item)
        return 7
      }
    }
    class FakeFilesService {
      constructor(private options: unknown) {}
      async uploadOne(stream: AsyncIterable<Buffer>, data: unknown) {
        const chunks: Buffer[] = []
        for await (const chunk of stream) chunks.push(chunk)
        uploads.push({ options: this.options, data, bytes: Buffer.concat(chunks) })
        return `file-${uploads.length}`
      }
      async deleteOne(id: unknown) {
        deleted.push([this.options, id])
        return id
      }
    }
    const { routes, logger } = mountRoutes(SubmissionItemsService, async () => schema, { FilesService: FakeFilesService, env })
    return { routes, logger, created, uploads, deleted }
  }

  const submit = (routes: Map<string, Handler>, body: Record<string, unknown>) =>
    call(routes, 'POST /form-submission/:formConfigId', { params: { formConfigId: '1' }, body })

  it('stores the re-encoded image without accountability, under a generated name, in SURVEYJS_FILE_STORAGE', async () => {
    const { routes, created, uploads } = setup()

    const sent = await submit(routes, { comment: 'hi', attachment: [surveyFile()] })

    expect(sent[0]?.status).toBe(201)
    expect(created).toEqual([{ comment: 'hi', attachment: 'file-1' }])
    expect(uploads).toHaveLength(1)
    expect(uploads[0]?.options).toEqual({ schema })
    expect(uploads[0]?.data).toEqual({ filename_download: 'attachment.png', type: 'image/png', storage: 'attachments' })
    const stored = uploads[0]!.bytes
    expect(stored.equals(png)).toBe(false)
    const metadata = await sharp(stored).metadata()
    expect(metadata.format).toBe('png')
    expect(metadata.exif).toBeUndefined()
    expect(stored.includes('secret-location')).toBe(false)
  })

  it('accepts a JPEG declared as image/jpg', async () => {
    const { routes, uploads } = setup()

    const sent = await submit(routes, { attachment: [surveyFile('image/jpg', jpeg)] })

    expect(sent[0]?.status).toBe(201)
    expect(uploads[0]?.data).toEqual({ filename_download: 'attachment.jpg', type: 'image/jpeg', storage: 'attachments' })
  })

  it.each([
    ['turns a JPEG with EXIF orientation 6 upright', 'image/jpeg', jpegWithOrientation6, async (stored: Buffer) => {
      const metadata = await sharp(stored).metadata()
      expect([metadata.width, metadata.height, metadata.orientation]).toEqual([20, 40, undefined])
      expect(await quadrantColours(stored)).toEqual(JPEG_WITH_ORIENTATION_6_UPRIGHT)
    }],
    ['drops an ICC profile', 'image/jpeg', jpegWithIccProfile, async (stored: Buffer) => {
      expect((await sharp(stored).metadata()).icc).toBeUndefined()
    }],
    ['keeps only the main image of a JPEG with a JFXX thumbnail', 'image/jpeg', jpegWithJfxxThumbnail, async (stored: Buffer) => {
      expect(countJpegStarts(stored)).toBe(1)
    }],
    ['keeps only the image chunks of a PNG', 'image/png', pngWithMetadataChunks, async (stored: Buffer) => {
      expect(pngChunkTypes(stored)).toEqual(['IHDR', 'IDAT', 'IEND'])
    }],
    ['drops bytes hidden after the zlib stream in IDAT', 'image/png', async () => pngWithBytesAfterZlibStream('HIDDEN-PAYLOAD'), async (stored: Buffer) => {
      expect(stored.includes('HIDDEN-PAYLOAD')).toBe(false)
    }],
  ] as const)('%s', async (_label, type, makeInput, checkStored) => {
    const { routes, uploads } = setup()

    const sent = await submit(routes, { attachment: [surveyFile(type, await makeInput())] })

    expect(sent[0]?.status).toBe(201)
    expect(uploads).toHaveLength(1)
    await checkStored(uploads[0]!.bytes)
  })

  it.each([
    ['a type that is not an image', [surveyFile('text/plain', Buffer.from('hello'))]],
    ['a video', [surveyFile('video/mp4', Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64)]))]],
    ['an SVG', [surveyFile('image/svg+xml', svgWithScript)]],
    ['an SVG declared as a PNG', [surveyFile('image/png', svgWithScript)]],
    ['HTML declared as a PNG', [surveyFile('image/png', html)]],
    ['HTML declared as a JPEG', [surveyFile('image/jpeg', html)]],
    ['a PNG declared as a JPEG', [surveyFile('image/jpeg', png)]],
    ['a PNG with no pixel data', [surveyFile('image/png', pngWithoutPixelData)]],
    ['a 100 megapixel PNG', [surveyFile('image/png', png100Megapixels())]],
    ['a PNG data url with the SurveyJS type image/jpeg', [{ ...surveyFile('image/png', png), type: 'image/jpeg' }]],
    ['a JPEG data url with the SurveyJS type image/png', [{ ...surveyFile('image/jpeg', jpeg), type: 'image/png' }]],
    ['an existing file id', 'b3a2c1d0-0000-4000-8000-000000000000'],
    ['a numeric file id', 12],
    ['a nested file object', { id: 'b3a2c1d0-0000-4000-8000-000000000000' }],
    ['a nested file object to create', { storage: 'local', filename_disk: '../attachments/x.jpg', type: 'image/jpeg' }],
    ['a list that is not a survey file answer', [{ id: 'b3a2c1d0-0000-4000-8000-000000000000' }]],
    ['an empty list', []],
    ['a file over the size limit', [surveyFile('image/png', Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]))]],
    ['more than one file', [surveyFile(), surveyFile()]],
    ['content that is not a base64 data url', [{ name: 'a.png', type: 'image/png', content: 'not a data url' }]],
  ])('rejects %s without creating a file or a submission', async (_label, attachment) => {
    const { routes, created, uploads } = setup()

    const sent = await submit(routes, { attachment })

    expect(sent).toHaveLength(1)
    expect(sent[0]?.status).toBe(400)
    expect(uploads).toEqual([])
    expect(created).toEqual([])
  })

  it('rejects a WebP without creating a file or a submission', async () => {
    const { routes, created, uploads } = setup()
    const webp = await webpImage()

    for (const attachment of [[surveyFile('image/webp', webp)], [surveyFile('image/png', webp)]]) {
      const sent = await submit(routes, { attachment })
      expect(sent).toEqual([{ status: 400, body: { details: 'This file type is not allowed.' } }])
    }
    expect(uploads).toEqual([])
    expect(created).toEqual([])
  })

  it('checks every file field before it stores any file', async () => {
    const { routes, created, uploads } = setup()

    const sent = await submit(routes, { attachment: [surveyFile()], screenshot: [surveyFile('image/png', html)] })

    expect(sent[0]?.status).toBe(400)
    expect(uploads).toEqual([])
    expect(created).toEqual([])
  })

  it('stores one file per file field', async () => {
    const { routes, created, uploads } = setup()

    const sent = await submit(routes, { attachment: [surveyFile()], screenshot: [surveyFile('image/jpeg', jpeg)] })

    expect(sent[0]?.status).toBe(201)
    expect(uploads.map((upload) => upload.data)).toEqual([
      { filename_download: 'attachment.png', type: 'image/png', storage: 'attachments' },
      { filename_download: 'screenshot.jpg', type: 'image/jpeg', storage: 'attachments' },
    ])
    expect(created).toEqual([{ attachment: 'file-1', screenshot: 'file-2' }])
  })

  // A sharp that runs the real one and records how many images it re-encodes at the same time.
  const trackingSharp = (toBuffer?: () => Promise<Buffer>) => {
    const counts = { running: 0, most: 0, calls: 0 }
    const tracked = ((input: Buffer, options: sharp.SharpOptions) => {
      const image = sharp(input, options)
      const realToBuffer = image.toBuffer.bind(image) as () => Promise<Buffer>
      image.toBuffer = (async () => {
        counts.calls += 1
        counts.running += 1
        counts.most = Math.max(counts.most, counts.running)
        try {
          await new Promise((resolve) => setTimeout(resolve, 20))
          return await (toBuffer ?? realToBuffer)()
        } finally {
          counts.running -= 1
        }
      }) as typeof image.toBuffer
      return image
    }) as unknown as typeof sharp
    vi.mocked(loadSharp).mockImplementationOnce(() => tracked)
    return counts
  }

  it('re-encodes the images of a submission one at a time', async () => {
    const counts = trackingSharp()
    const { routes, uploads } = setup()

    const sent = await submit(routes, { attachment: [surveyFile()], screenshot: [surveyFile('image/jpeg', jpeg)] })

    expect(sent[0]?.status).toBe(201)
    expect(uploads).toHaveLength(2)
    expect(counts).toEqual({ running: 0, most: 1, calls: 2 })
  })

  it('refuses a file that sharp stops after the timeout, without storing any file', async () => {
    const counts = trackingSharp(async () => { throw new Error('timeout: 82% complete') })
    const { routes, logger, created, uploads } = setup()

    const sent = await submit(routes, { attachment: [surveyFile()], screenshot: [surveyFile('image/jpeg', jpeg)] })

    expect(sent).toEqual([{ status: 400, body: { details: 'This file took too long to process.' } }])
    expect(counts.calls).toBe(1)
    expect(uploads).toEqual([])
    expect(created).toEqual([])
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/82% complete/) }), expect.any(String))
  })

  it('deletes the stored files when the submission cannot be created', async () => {
    const error = Object.assign(new Error('invalid payload'), { status: 400 })
    const { routes, uploads, deleted } = setup(STORAGE, async () => { throw error })

    const sent = await submit(routes, { attachment: [surveyFile()], screenshot: [surveyFile('image/jpeg', jpeg)] })

    expect(sent).toHaveLength(1)
    expect(sent[0]?.status).toBe(400)
    expect(uploads).toHaveLength(2)
    expect(deleted).toEqual([[{ schema }, 'file-1'], [{ schema }, 'file-2']])
  })

  it.each([
    ['a larger size lets a bigger file through', '20mb', 11 * 1024 * 1024, 201],
    ['a smaller size refuses a file over it', '1mb', 1024 * 1024 + 1, 400],
    ['a byte count is read as bytes', 2048, 2049, 400],
    ['a value that is not a size falls back to 10 MB', 'not a size', 10 * 1024 * 1024 + 1, 400],
  ])('takes the file size limit from MAX_PAYLOAD_SIZE: %s', async (_label, maxPayloadSize, bytes, status) => {
    const { routes } = setup({ ...STORAGE, MAX_PAYLOAD_SIZE: maxPayloadSize })
    // A valid PNG followed by padding, which the cleaning drops.
    const padded = Buffer.concat([png, Buffer.alloc(bytes - png.length)])

    const sent = await submit(routes, { attachment: [surveyFile('image/png', padded)] })

    expect(sent[0]?.status).toBe(status)
  })

  describe('on a field that is not a file field', () => {
    const dataUrl = toDataUrl('image/png', png)

    it.each([
      ['a survey file answer', { comment: [surveyFile()] }],
      ['a survey file answer that is not an image', { comment: [surveyFile('text/html', html)] }],
      ['a base64 data url', { comment: dataUrl }],
      ['a base64 data url in capitals, after spaces', { comment: `  DATA:IMAGE/PNG;BASE64,${png.toString('base64')}` }],
      ['a base64 data url with parameters', { comment: `data:image/png;name=a.png;base64,${png.toString('base64')}` }],
      ['a survey file answer in a JSON field', { data: { question1: 'yes', question2: [surveyFile()] } }],
      ['a data url deep in a JSON field', { data: { pages: [{ answers: [{ signature: dataUrl }] }] } }],
      ['a survey file answer on a field that is not in the schema', { notes: [surveyFile()] }],
    ])('refuses %s without creating a file or a submission', async (_label, body) => {
      const { routes, created, uploads } = setup()

      const sent = await submit(routes, { ...body, attachment: [surveyFile()] })

      expect(sent).toEqual([{ status: 400, body: { details: 'Files can only be sent to a file field.' } }])
      expect(uploads).toEqual([])
      expect(created).toEqual([])
    })

    it('refuses a data url even when SURVEYJS_FILE_STORAGE is not set', async () => {
      const { routes, created } = setup({})

      const sent = await submit(routes, { comment: dataUrl })

      expect(sent[0]?.status).toBe(400)
      expect(created).toEqual([])
    })

    it.each([
      ['text that mentions data:', 'data: 42 rows, see https://example.com/data:report'],
      ['a data url after other text', `my logo: ${dataUrl}`],
      ['a data url that is not base64', 'data:text/plain,hello'],
      ['a content key that is not a data url', [{ name: 'a', type: 'b', content: 'data: none' }]],
      ['numbers, booleans and null', { a: 1, b: true, c: null }],
    ])('accepts %s', async (_label, comment) => {
      const { routes, created } = setup()

      const sent = await submit(routes, { comment })

      expect(sent[0]?.status).toBe(201)
      expect(created).toEqual([{ comment }])
    })
  })

  describe('when the instance cannot store survey files', () => {
    const FIXED = { details: 'The attached file could not be saved.' }

    it.each([
      ['SURVEYJS_FILE_STORAGE is not set', { STORAGE_LOCATIONS: 'local,attachments' }, /SURVEYJS_FILE_STORAGE is not set/],
      ['SURVEYJS_FILE_STORAGE is empty', { STORAGE_LOCATIONS: 'local,attachments', SURVEYJS_FILE_STORAGE: '' }, /SURVEYJS_FILE_STORAGE is not set/],
      ['SURVEYJS_FILE_STORAGE is blank', { STORAGE_LOCATIONS: 'local,attachments', SURVEYJS_FILE_STORAGE: '  ' }, /SURVEYJS_FILE_STORAGE is not set/],
      ['SURVEYJS_FILE_STORAGE is not in STORAGE_LOCATIONS', { STORAGE_LOCATIONS: 'local', SURVEYJS_FILE_STORAGE: 'attachments' }, /"attachments" is not one of STORAGE_LOCATIONS \(local\)/],
      ['STORAGE_LOCATIONS is not set and SURVEYJS_FILE_STORAGE is not local', { SURVEYJS_FILE_STORAGE: 'attachments' }, /is not one of STORAGE_LOCATIONS \(local\)/],
    ])('refuses the file and logs why when %s, never using the default storage', async (_label, env, reason) => {
      const { routes, logger, created, uploads } = setup(env)

      const sent = await submit(routes, { comment: 'hi', attachment: [surveyFile()] })

      expect(sent).toEqual([{ status: 500, body: FIXED }])
      expect(uploads).toEqual([])
      expect(created).toEqual([])
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(reason) }), expect.any(String))
    })

    it('accepts a location given as an array and with spaces', async () => {
      const { routes, uploads } = setup({ STORAGE_LOCATIONS: ['local', ' attachments '], SURVEYJS_FILE_STORAGE: ' attachments ' })

      const sent = await submit(routes, { attachment: [surveyFile()] })

      expect(sent[0]?.status).toBe(201)
      expect(uploads[0]?.data).toEqual(expect.objectContaining({ storage: 'attachments' }))
    })

    it('still accepts a submission without a file', async () => {
      const { routes, created } = setup({ STORAGE_LOCATIONS: 'local' })

      const sent = await submit(routes, { comment: 'hi', attachment: null })

      expect(sent[0]?.status).toBe(201)
      expect(created).toEqual([{ comment: 'hi', attachment: null }])
    })

    it('refuses the file and logs why when sharp cannot be loaded', async () => {
      const failure = new Error('sharp could not be loaded through @directus/api from /directus: Cannot find module \'sharp\'')
      vi.mocked(loadSharp).mockImplementationOnce(() => { throw failure })
      const { routes, logger, created, uploads } = setup()

      const sent = await submit(routes, { attachment: [surveyFile()] })

      expect(sent).toEqual([{ status: 500, body: FIXED }])
      expect(uploads).toEqual([])
      expect(created).toEqual([])
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ message: failure.message }), expect.any(String))
    })
  })
})
