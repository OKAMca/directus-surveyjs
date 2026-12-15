/* eslint-disable @typescript-eslint/naming-convention */
import { Readable } from 'node:stream'
import { defineEndpoint } from '@directus/extensions-sdk'
import { isEmpty } from 'lodash'
import { type CleanImage, sanitizeImage } from './image'

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
const BYTE_UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }
// Browsers report image/jpg for some JPEG files.
const TYPE_ALIASES: Record<string, string> = { 'image/jpg': 'image/jpeg' }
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

class FileFieldError extends Error {
  status = 400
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

  // Reads one survey file answer and returns a clean copy of the image, or throws a FileFieldError.
  // Only JPEG, PNG and WebP are accepted, and the declared type must match the bytes.
  const readSurveyImage = (files: SurveyFile[]): CleanImage => {
    const [file] = files
    if (!file || files.length > 1) {
      throw new FileFieldError('Only one file can be attached per field.')
    }

    const match = DATA_URL.exec(file.content)
    if (!match) {
      throw new FileFieldError('This file type is not allowed.')
    }

    const buffer = Buffer.from(match[2] ?? '', 'base64')
    if (buffer.length > (parseByteSize(env['MAX_PAYLOAD_SIZE']) ?? DEFAULT_MAX_FILE_BYTES)) {
      throw new FileFieldError('This file is too large.')
    }

    const declaredType = match[1]!.toLowerCase()
    const image = sanitizeImage(buffer)
    if (!image || image.type !== (TYPE_ALIASES[declaredType] ?? declaredType)) {
      throw new FileFieldError('This file type is not allowed.')
    }
    return image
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

  // Checks every file answer on a file field first, then stores each image and puts its id in the field.
  // Returns the item to create and the ids of the stored files.
  const uploadFileFields = async (data: Record<string, unknown>, collectionName: string, schema: any) => {
    const fields = Object.entries<any>(schema?.collections?.[collectionName]?.fields ?? {})
    const images = fields
      .filter(([name, field]) => field?.special?.includes('file') && isSurveyFileList(data[name]))
      .map(([name]) => [name, readSurveyImage(data[name] as SurveyFile[])] as const)
    if (images.length === 0) return { item: data, fileIds: [] }

    const storage = String(env['STORAGE_LOCATIONS'] ?? 'local').split(',')[0]?.trim()
    const filesService = new FilesService({ schema })
    const fileIds: Record<string, string | number> = {}
    try {
      for (const [name, image] of images) {
        fileIds[name] = await filesService.uploadOne(Readable.from(image.bytes), {
          filename_download: `${name}.${image.extension}`,
          type: image.type,
          storage,
        })
      }
    } catch (error) {
      await deleteFiles(Object.values(fileIds), schema)
      throw error
    }
    return { item: { ...data, ...fileIds }, fileIds: Object.values(fileIds) }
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
          return catchError(error, res, error instanceof FileFieldError ? error.message : 'The attached file could not be saved.')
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
