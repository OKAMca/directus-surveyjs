/* eslint-disable @typescript-eslint/naming-convention */
import { Readable } from 'node:stream'
import { defineEndpoint } from '@directus/extensions-sdk'
import { isEmpty } from 'lodash'
import { type CleanImage, ImageTimeoutError, imageType, reencodeImage } from './image'
import { type Sharp, loadSharp } from './sharp'

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
const BYTE_UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }
const DATA_URL = /^data:([^;,]+);base64,([A-Za-z0-9+/=]*)$/

// Reads sizes the way Directus reads MAX_PAYLOAD_SIZE: a byte count or a number with a unit, like 10mb.
const parseByteSize = (value: unknown) => {
  if (typeof value === 'number') return value > 0 ? value : null
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(String(value ?? '').trim())
  const unit = BYTE_UNITS[(match?.[2] ?? 'b').toLowerCase()]
  const size = match && unit ? Math.floor(Number(match[1]) * unit) : 0
  return size > 0 ? size : null
}

type SurveyFile = { name: string, type: string, content: string }

const isSurveyFile = (value: unknown): value is SurveyFile => {
  const file = value as Partial<SurveyFile> | null
  return typeof file?.name === 'string' && typeof file?.type === 'string' && typeof file?.content === 'string'
}

const isSurveyFileList = (value: unknown): value is SurveyFile[] =>
  Array.isArray(value) && value.length > 0 && value.every(isSurveyFile)

// A base64 data url: how SurveyJS sends a file question's files ({ name, type, content }) and a signature pad's drawing.
const BASE64_DATA_URL = /^\s*data:[^,]*;base64,/i

// True when a string anywhere in the value, at any depth of arrays and objects, is a base64 data url. That covers a
// SurveyJS file answer. Text that only mentions "data:", or has a data url after other text, is not one.
const containsDataUrl = (value: unknown) => {
  const pending = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    if (typeof next === 'string') {
      if (BASE64_DATA_URL.test(next)) return true
    } else if (next && typeof next === 'object') {
      for (const item of Object.values(next)) pending.push(item)
    }
  }
  return false
}

// Splits a list setting the way Directus does: an array, or a comma-separated string.
const toList = (value: unknown) => (Array.isArray(value) ? value : String(value ?? '').split(','))
  .map((item) => String(item).trim())
  .filter(Boolean)

// The visitor's file is refused: the message is safe to send back.
class FileFieldError extends Error {
  status = 400
}

// The instance can't store survey files: a setup problem, not the visitor's. The message is for the logs only.
class FileUploadUnavailableError extends Error {
  status = 500
}

export default defineEndpoint((router, { services, getSchema, logger, env }) => {

  const { ItemsService, FilesService } = services

  const settingsCollectionKey = "module_extension_survey_settings"

  const errorStatus = (error: unknown) => {
    const status = (error as {status?: unknown} | null)?.status
    return typeof status === 'number' && status >= 400 && status < 600 ? status : 404
  }

  // Sends a status and a fixed message, never the error object, and never a second response.
  const sendError = (res: any, status: number, message: string) => {
    if (res.headersSent) return
    res.status(status).json({ details: message })
  }

  const catchError = (error: unknown, res: any, message: string) => {
    logger.warn(error, `[survey-api] ${message}`)
    sendError(res, errorStatus(error), message)
  }

  // Express 4 does not catch a rejected async handler, and an unhandled rejection stops Directus.
  const handle = (handler: (req: any, res: any) => Promise<void>) => async (req: any, res: any) => {
    try {
      await handler(req, res)
    } catch (error) {
      logger.error(error, '[survey-api] Unexpected error')
      sendError(res, errorStatus(error), 'The request could not be completed.')
    }
  }

  // Survey files go to their own storage location so that permissions can keep them private. Never falls back to the
  // default location: without a valid SURVEYJS_FILE_STORAGE, file answers are refused.
  const fileStorage = () => {
    const storage = String(env['SURVEYJS_FILE_STORAGE'] ?? '').trim()
    const locations = toList(env['STORAGE_LOCATIONS'] ?? 'local')
    if (!storage) {
      throw new FileUploadUnavailableError(
        `SURVEYJS_FILE_STORAGE is not set. Set it to one of STORAGE_LOCATIONS (${locations.join(', ')}) to accept file answers.`,
      )
    }
    if (!locations.includes(storage)) {
      throw new FileUploadUnavailableError(
        `SURVEYJS_FILE_STORAGE "${storage}" is not one of STORAGE_LOCATIONS (${locations.join(', ')}).`,
      )
    }
    return storage
  }

  const sharpModule = (): Sharp => {
    try {
      return loadSharp()
    } catch (error) {
      throw new FileUploadUnavailableError(error instanceof Error ? error.message : String(error))
    }
  }

  // Reads one survey file answer and returns a new image made from its pixels, or throws a FileFieldError.
  // Only JPEG and PNG are accepted, and the data url type, the SurveyJS type and the decoded format must all match.
  const readSurveyImage = async (sharp: Sharp, files: SurveyFile[]): Promise<CleanImage> => {
    const [file] = files
    if (!file || files.length > 1) {
      throw new FileFieldError('Only one file can be attached per field.')
    }

    const match = DATA_URL.exec(file.content)
    const type = match && imageType(match[1]!)
    if (!match || !type || imageType(file.type) !== type) {
      throw new FileFieldError('This file type is not allowed.')
    }

    const buffer = Buffer.from(match[2] ?? '', 'base64')
    if (buffer.length > (parseByteSize(env['MAX_PAYLOAD_SIZE']) ?? DEFAULT_MAX_FILE_BYTES)) {
      throw new FileFieldError('This file is too large.')
    }

    try {
      return await reencodeImage(sharp, buffer, type)
    } catch (error) {
      logger.warn(error, '[survey-api] A survey file could not be read as an image')
      if (error instanceof ImageTimeoutError) throw new FileFieldError('This file took too long to process.')
      throw new FileFieldError('This file type is not allowed.')
    }
  }

  // Created without accountability on purpose: the public role must never be allowed to create or delete files itself.
  const deleteFiles = async (ids: (string | number)[], schema: any) => {
    const filesService = new FilesService({ schema })
    for (const id of ids) {
      try {
        await filesService.deleteOne(id)
      } catch (error) {
        logger.error(error, `[survey-api] Could not delete the file ${String(id)} of a failed submission`)
      }
    }
  }

  // Checks every answer first: files only on file fields, and only clean images there. Then stores each image and puts
  // its id in the field. Returns the item to create and the ids of the stored files.
  const uploadFileFields = async (data: Record<string, unknown>, collectionName: string, schema: any) => {
    const fields = Object.entries<any>(schema?.collections?.[collectionName]?.fields ?? {})
    const fileFieldNames = new Set(fields.filter(([, field]) => field?.special?.includes('file')).map(([name]) => name))

    // Any other field would keep the file as sent, unchecked, in the database: a text or JSON field, a field that is not
    // in the schema, or an answer nested in an object.
    if (Object.entries(data).some(([name, value]) => !fileFieldNames.has(name) && containsDataUrl(value))) {
      throw new FileFieldError('Files can only be sent to a file field.')
    }

    const fileFields = fields.filter(([name]) => fileFieldNames.has(name) && data[name] != null)
    if (fileFields.length === 0) return { item: data, fileIds: [] }

    // A file field takes a survey file answer only, never an existing file id or a nested file object.
    if (fileFields.some(([name]) => !isSurveyFileList(data[name]))) {
      throw new FileFieldError('This file type is not allowed.')
    }

    const storage = fileStorage()
    const sharp = sharpModule()
    // One image at a time, so a submission with many file fields can't keep several sharp jobs busy at once.
    const images: [string, CleanImage][] = []
    for (const [name] of fileFields) {
      images.push([name, await readSurveyImage(sharp, data[name] as SurveyFile[])])
    }

    // Known gaps, see the README: the files are stored before Directus checks the create permission on the submission,
    // and a file whose upload fails after the write (in the stat that follows) has no id here, so it can't be deleted.
    const filesService = new FilesService({ schema })
    const fileIdByField: Record<string, string | number> = {}
    try {
      for (const [name, image] of images) {
        fileIdByField[name] = await filesService.uploadOne(Readable.from(image.bytes), {
          filename_download: `${name}.${image.extension}`,
          type: image.type,
          storage,
        })
      }
    } catch (error) {
      await deleteFiles(Object.values(fileIdByField), schema)
      throw error
    }
    return { item: { ...data, ...fileIdByField }, fileIds: Object.values(fileIdByField) }
  }

  // Returns null after sending an error response; the caller must stop.
  const getSettings =async (req: any, res: any): Promise<Record<string, any>[] | null> => {
    try {
      const settingsService = new ItemsService(settingsCollectionKey, {
        schema: await getSchema(),
				// @ts-ignore
        accountability: req.accountability,
      })
        return await settingsService.readByQuery({
          limit: 1
        })
      } catch (error) {
        catchError(error, res, 'Your module_extension_survey_settings or related collection READ permissions must be allowed.')
        return null
      }
  }

  router.post('/form-submission/:formConfigId', handle(async (req, res) => {

    const settings = await getSettings(req, res)
    if (!settings) return

      const { formConfigId } = req.params 

      const formConfigCollection = settings?.[0]?.['form_config_collection'] ?? 'form_configs'

      let formConfig
      try {
        // Fetch the survey definition from the form_config collection
        const formConfigService = new ItemsService(formConfigCollection, {
          schema: await getSchema(),
          // @ts-ignore
          accountability: req.accountability,
        })
  
        formConfig = await formConfigService.readOne(formConfigId)

      } catch (error) {
        return catchError(error, res, `Your ${formConfigCollection} or related collection READ permissions must be allowed.`)
      }
      const formSubmissionCollection = formConfig?.form_submission_collection

      if (!formConfig || !formSubmissionCollection) {
        return sendError(res, 404, 'No form config found.')
      }

      const data = req.body
      if (!data || typeof data !== 'object') {
        return sendError(res, 404, 'Body should be an object encoded in JSON.')
      }

      if (isEmpty(data)) {
        return sendError(res, 404, 'Body is empty')
      }

      const createItemInCollection = async (collectionName: string, itemData: Record<string, unknown>) => {
        const schema = await getSchema()

        let item
        let fileIds: (string | number)[]
        try {
          ({ item, fileIds } = await uploadFileFields(itemData, collectionName, schema))
        } catch (error) {
          if (error instanceof FileFieldError) return catchError(error, res, error.message)
          logger.error(error, '[survey-api] The attached file could not be saved')
          return sendError(res, errorStatus(error), 'The attached file could not be saved.')
        }

        // If validation passes, save the data to your collection
        const responseService = new ItemsService(collectionName, {
          schema,
					// @ts-ignore
          accountability: req.accountability,
        })
        let newItem
        try {
          newItem = await responseService.createOne(item)
        } catch (error) {
          await deleteFiles(fileIds, schema)
          return catchError(error, res, `Your ${collectionName} or related collection CREATE permissions must be allowed.`)
        }

        res.status(201).json({
          message: 'Survey submitted successfully',
          item: newItem,
        })
      }

      await createItemInCollection(formSubmissionCollection, data)
  }))

  router.patch('/form-config-update/:formConfigId', handle(async (req, res) => {
      const { formConfigId } = req.params

      const settings = await getSettings(req, res)
      if (!settings) return

      const formConfigCollection = settings?.[0]?.['form_config_collection'] ?? 'form_configs'

      let data
      try {
      // Fetch the survey definition from the form_config collection
      const formConfigService = new ItemsService(formConfigCollection, {
        schema: await getSchema(),
				// @ts-ignore
        accountability: req.accountability,
      })

      data = await formConfigService.updateOne(formConfigId, {
        ...req.body
      })
    } catch (error) {
      return catchError(error, res, `Your ${formConfigCollection} or related collection PATCH permissions must be allowed.`)
    }

      res.json({
        id: data,
        updatedSchema: req.body,
      })
  }))

  router.post('/form-config-create', handle(async (req, res) => {

      const settings = await getSettings(req, res)
      if (!settings) return

      const formConfigCollection = settings?.[0]?.['form_config_collection'] ?? 'form_configs'
      let data
      try {

        // Fetch the survey definition from the form_config collection
        const formConfigService = new ItemsService(formConfigCollection, {
          schema: await getSchema(),
          // @ts-ignore
          accountability: req.accountability,
        })
        data = await formConfigService.createOne({
          ...req.body
        })
      } catch (error) {
        return catchError(error, res, `Your ${formConfigCollection} or related collection CREATE permissions must be allowed.`)
      }

      res.json(data)
  }))
})
