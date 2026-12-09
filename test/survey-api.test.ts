import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import endpoint from '../src/survey-api/index'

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
          comment: { field: 'comment', special: [] },
        },
      },
    },
  }
  const toDataUrl = (type: string, bytes: Buffer) => `data:${type};base64,${bytes.toString('base64')}`
  const surveyFile = (type = 'image/png', bytes = Buffer.from('png')) => ({ name: 'photo.png', type, content: toDataUrl(type, bytes) })

  const setup = (env: Record<string, unknown> = {}) => {
    const created: unknown[] = []
    const uploads: { options: unknown, data: unknown, bytes: Buffer }[] = []
    class SubmissionItemsService {
      async readByQuery() { return [] }
      async readOne() { return { form_submission_collection: 'submissions' } }
      async createOne(item: unknown) {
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
        return 'file-id'
      }
    }
    const { routes } = mountRoutes(SubmissionItemsService, async () => schema, {
      FilesService: FakeFilesService,
      env: { STORAGE_LOCATIONS: 's3,local', ...env },
    })
    return { routes, created, uploads }
  }

  const submit = (routes: Map<string, Handler>, body: Record<string, unknown>) =>
    call(routes, 'POST /form-submission/:formConfigId', { params: { formConfigId: '1' }, body })

  it('creates the file without accountability and stores its id in the file field', async () => {
    const { routes, created, uploads } = setup()

    const sent = await submit(routes, { comment: 'hi', attachment: [surveyFile()] })

    expect(sent[0]?.status).toBe(201)
    expect(created).toEqual([{ comment: 'hi', attachment: 'file-id' }])
    expect(uploads).toHaveLength(1)
    expect(uploads[0]?.options).toEqual({ schema })
    expect(uploads[0]?.data).toEqual({ filename_download: 'photo.png', type: 'image/png', storage: 's3' })
    expect(uploads[0]?.bytes.toString()).toBe('png')
  })

  it.each([
    ['a type that is not an image or a video', [surveyFile('text/plain')]],
    ['a file over the size limit', [surveyFile('image/png', Buffer.alloc(10 * 1024 * 1024 + 1))]],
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

  it.each([
    ['a larger size lets a bigger file through', '20mb', 11 * 1024 * 1024, 201],
    ['a smaller size refuses a file over it', '1mb', 1024 * 1024 + 1, 400],
    ['a byte count is read as bytes', 2048, 2049, 400],
    ['a value that is not a size falls back to 10 MB', 'not a size', 10 * 1024 * 1024 + 1, 400],
  ])('takes the file size limit from MAX_PAYLOAD_SIZE: %s', async (_label, maxPayloadSize, bytes, status) => {
    const { routes } = setup({ MAX_PAYLOAD_SIZE: maxPayloadSize })

    const sent = await submit(routes, { attachment: [surveyFile('image/png', Buffer.alloc(bytes))] })

    expect(sent[0]?.status).toBe(status)
  })

  it('leaves a file-shaped answer on a field that is not a file field untouched', async () => {
    const { routes, created, uploads } = setup()
    const comment = [surveyFile()]

    const sent = await submit(routes, { comment })

    expect(sent[0]?.status).toBe(201)
    expect(uploads).toEqual([])
    expect(created).toEqual([{ comment }])
  })
})
