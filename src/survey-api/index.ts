/* eslint-disable @typescript-eslint/naming-convention */
import { Readable } from 'node:stream'
import { defineEndpoint } from '@directus/extensions-sdk'
import { isEmpty } from 'lodash'

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
const BYTE_UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }
const ALLOWED_FILE_TYPE = /^(image|video)\//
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

  // Created without accountability on purpose: the public role must never be allowed to create files itself.
  const uploadSurveyFile = async (files: SurveyFile[], schema: any) => {
    const [file] = files
    if (!file || files.length > 1) {
      throw new FileFieldError('Only one file can be attached per field.')
    }

    const match = DATA_URL.exec(file.content)
    const type = match?.[1]
    if (!match || !type || !ALLOWED_FILE_TYPE.test(type)) {
      throw new FileFieldError('This file type is not allowed.')
    }

    const buffer = Buffer.from(match[2] ?? '', 'base64')
    if (buffer.length > (parseByteSize(env['MAX_PAYLOAD_SIZE']) ?? DEFAULT_MAX_FILE_BYTES)) {
      throw new FileFieldError('This file is too large.')
    }

    const storage = String(env['STORAGE_LOCATIONS'] ?? 'local').split(',')[0]?.trim()
    const filesService = new FilesService({ schema })
    return filesService.uploadOne(Readable.from(buffer), { filename_download: file.name, type, storage })
  }

  // Replaces survey file answers on file fields with the id of the Directus file created from them.
  const uploadFileFields = async (data: Record<string, unknown>, collectionName: string, schema: any) => {
    const fields = Object.entries<any>(schema?.collections?.[collectionName]?.fields ?? {})
    const fileFieldNames = fields
      .filter(([name, field]) => field?.special?.includes('file') && isSurveyFileList(data[name]))
      .map(([name]) => name)

    const uploaded = await Promise.all(
      fileFieldNames.map(async (name) => [name, await uploadSurveyFile(data[name] as SurveyFile[], schema)] as const),
    )
    return { ...data, ...Object.fromEntries(uploaded) }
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
        try {
          item = await uploadFileFields(itemData, collectionName, schema)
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
