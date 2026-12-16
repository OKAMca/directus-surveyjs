
![Design sans titre](https://github.com/user-attachments/assets/90bcacdf-c118-44c1-a61c-c297280f8720)

# Directus Extension for SurveyJS

A Directus Module extension that integrates the SurveyJS Creator into Directus.

## Table of Contents

- [Introduction](#introduction)
- [Installation](#installation)
- [Configuration](#configuration)
- [Using the Builder](#using-the-builder)
- [API Endpoints](#api-endpoints)
- [Handling Form Submissions](#handling-form-submissions)
- [Notifications](#notifications)
- [Contributing](#contributing)
- [License](#license)

## Introduction

This extension allows you to create and manage surveys using the SurveyJS Creator directly within Directus. It provides a seamless interface for building, updating, and storing survey configurations.

## Installation

- [Official Guide](https://docs.directus.io/extensions/installing-extensions.html)
- NPM Package: https://www.npmjs.com/package/directus-extension-surveyjs

## Configuration

### Basic Setup

#### Using template (recommended)

https://github.com/user-attachments/assets/1c7b7861-6338-4641-aed3-ea36e4c958d1

1. Install the extension using the provided npm package in your directus instance
2. Download the directus template (directus-surveyjs-template directory in repository) containing basic collections and flows to work with the extension. The template contains:
   - The form configuration collection (2 already configured forms as example available)
   - The languages collection (if not already created)
   - A basic generic form submission collection
   - A basic form submission collection named Registrations (can be deleted) as an example.
   - A Notifications Template collection
   - A Notifications collection
   - Flows to handle notifications
3. Apply the the directus template to your directus instance using the following command :
   ```bash
   npx directus-template-cli@latest apply -p --directusUrl="your-directus-url" --directusToken="directus-admin-token" --templateLocation="local-path-to-template" --templateType="local" --partial --no-users --no-settings --no-files --no-dashboards --no-extensions
   ```
See [next steps -> Translations](#translations)

#### Without template

After installation, the first time you will open the module page, you will be prompted with a form to finish the basic configuration.
The first field allows you to give the name to the collection that will be used to store all your form configurations. Default is `form_configs`

If you don't already have the `languages` collection made by directus, make sure to create one. <br/>
**languages**
   - `code` (String): Text.
   - `name` (String): Text.
   - `direction` (String): Text. <br/>
   See video for more details :


https://github.com/user-attachments/assets/019e914a-3284-472c-a9a1-38c92ff33aec

Clicking the `Finish setup` button will create the basic necessary collections for the creator to work.
Collections created :
- form_configs
- module_extension_survey_settings <br />

Permissions: 
- `form_configs`: READ
- `module_extension_survey_settings`: READ
- `[form_submission_collection]`: CREATE


### Translations

The translations available in the creator are based on the languages you have setup in your directus instance https://docs.directus.io/guides/headless-cms/content-translations.html#create-a-languages-collection

Module translations strings to add to your directus instance : 
- `$t:extension_survey_form_creator` : Title used in the page navigation of the module "Form Creator"
- `$t:extension_survey_no_forms` : Message displayed when no forms are found, should be something like "No forms available"
- `$t:extension_survey_module_name` : Name of the module, should be something like "Forms"

Handle default form creator form language:
Add a field M2O inside the `module_extension_survey_settings` collection named `default_form_language`.
From there, choose in the settings your default language.

### Settings
The settings provide the default SurveyJS options available to the creator listed here https://surveyjs.io/survey-creator/documentation/api-reference/icreatoroptions
In addition, there is the `licence_key` option that allows you to put your license for SurveyJS.
You can also add manually a field with the key `default_form_language` M2O to `languages` collection to handle the default form language

### Activation

Activate the module by navigating to:
`Settings -> Settings -> Modules` and enabling the Survey module.

## Using the Builder

### Creating / updating and saving a form

1. **Create Form Configuration**: Create a `form_configs` content object and assign it a `friendly_id`.
2. **Access Surveys Tab**: Navigate to the Surveys Tab on the far left sidebar of Directus. All `form_configs` content objects will be listed with their `friendly_id` as the title.
3. **Open the Builder**: Click on a form configuration to access its builder.
4. **Build Your Form**: Use the builder to create your form. Remember to save your work!
5. **Verify Schema**: After saving, go back to your Directus content and find the modified `form_config`. The `schema` should be updated with the new schema generated from the builder.

### How translations work

- Builder interface language : The interface language of the builder is based on the language selected by the user inside his directus settings.
- How to translate a form :
  1. The available languages provided to translate the form are based on the instances of your `languages` directus collection. So if you only have one language, your forms won't be translatable.
  2. Having 2 languages setup, all translations are handled inside the `Translations` tab of the builder. There you can add languages you wish to translate your forms in the left sidebar. For each language added, a new column will be added to translate every 
     string your form could contain.

### Custom question types

In addition to the built-in SurveyJS questions, the builder registers two **List Box** question types — an always-visible, scrollable selectable list (no popover):

| Toolbox title (en / fr)                              | Schema `type`      | Based on     | Selection |
| ---------------------------------------------------- | ------------------ | ------------ | --------- |
| List Box / Liste de sélection                        | `listbox`          | `radiogroup` | single    |
| List Box (multiple) / Liste à sélection multiple     | `multilistbox`     | `checkbox`   | multiple  |

Because they inherit from `radiogroup` / `checkbox`, they expose the **same options as the built-in choice questions** (choices, "choices by URL", "choices from question", validators, visibility rules, etc.) and are localized through the same Directus language setup. The list is keyboard navigable (arrow / Home / End / Enter / Space) and follows the WAI-ARIA `listbox` pattern.

## API Endpoints

The extension provides several API endpoints for interacting with surveys. To access each route, you need to use the domain where your directus instance is hosted followed by `/survey-api` followed by the route. <br/>
Example: `https://directus-domain-example/survey-api/form-config-create`

### Create Form Entry

- **Endpoint**: `POST /form-submission/:formConfigId`
- **Description**: Creates a form entry from a form submission.
- **URL Parameters**:
  - `formConfigId`: The ID of the `form_configs` object.
- **Request Requirements**:
  - **Body**: The data from the form.
  - **Headers**: `{'Content-Type': 'application/json'}`

#### File answers

A SurveyJS file question sends its answer as a list of `{ name, type, content }` objects, with the file as a base64 data url. When the answer goes to a file field of the submission collection (a many-to-one to `directus_files`), the endpoint stores the file and puts its id in the field. The file is stored without the caller's permissions, so the role that submits the form needs no access to `directus_files`.

- **Images only**: JPEG and PNG. The data url type and the SurveyJS `type` must both match the decoded image. Anything else gets a `400`: WebP, SVG, HTML, video, an existing file id or a nested file object.
- **Re-encoded**: the image is decoded and encoded again with the `sharp` that Directus depends on, turned upright. Metadata (EXIF, GPS, ICC profile, comments, print density), embedded thumbnails and extra bytes are not kept: a stored PNG has only its `IHDR`, `PLTE`, `tRNS`, `IDAT` and `IEND` chunks. Images over 40 megapixels are refused. Images are re-encoded one at a time, and an image that takes more than 10 seconds is refused with a `400`.
- **One file per field**, named after the field (`attachment.jpg`). The visitor's file name is not kept.
- **Size**: the limit follows `MAX_PAYLOAD_SIZE`. The file travels as base64 inside the JSON body, so it can be about three quarters of that size.
- **Files go to file fields only**: any other field (text, JSON, a field not in the schema) that holds a base64 data url (`data:<type>;base64,...`) gets a `400`, at any depth inside an object or a list. That covers a SurveyJS file answer sent to the wrong field and a `signaturepad` answer: a signature can't be stored in a text or JSON field. Text that only mentions `data:`, that has a data url after other text, or a data url that is not base64 (`data:text/plain,hello`) is accepted as text.
- **All or nothing**: every file field is checked before any file is stored, and the stored files are deleted when the submission can't be created.

Two known gaps:

- The files are stored before Directus checks that the caller may create the submission. A caller without create permission still gets the error and the files are deleted, but they were written first.
- When the storage fails while Directus reads back a file it has just written (the stat after the write), the upload fails without returning an id, so the extension can't delete that file. It can stay in the storage location as an orphan.

Anyone who can submit the form can upload a file, so the files go to a storage location of their own, named by `SURVEYJS_FILE_STORAGE`. It must be one of `STORAGE_LOCATIONS`. Keep that location private: a private bucket (ACL `private`), and a filter on `storage` in every `directus_files` read permission except the one for the staff who handle the submissions, such as `{"storage": {"_neq": "attachments"}}`.

```env
STORAGE_LOCATIONS=local,attachments
STORAGE_ATTACHMENTS_DRIVER=s3
STORAGE_ATTACHMENTS_BUCKET=my-private-bucket
STORAGE_ATTACHMENTS_ACL=private
# and the location's other STORAGE_ATTACHMENTS_* settings
SURVEYJS_FILE_STORAGE=attachments
```

A submission with a file is refused with a `500` and the reason is logged when `SURVEYJS_FILE_STORAGE` is not set or not in `STORAGE_LOCATIONS`, or when `sharp` can't be loaded from `@directus/api`. The extension looks for `@directus/api` from its own folder first, then from the working directory of Directus. The file never goes to the default location. Submissions without a file are not affected.

### Update Form Configuration

- **Endpoint**: `PATCH /form-config-update/:formConfigId`
- **Description**: Used internally by the extension to update a `form_config` when saved inside the builder.

### Create Form Configuration

- **Endpoint**: `POST /form-config-create`
- **Description**: Used internally to potentially add a create form button inside the listing of the module.

## Handling Form Submissions

To handle form submissions, you need to create a collection that will be used as a type of submission.
Each form configuration accepts one type of form submission by passing it the name of the collection created in the field `form_submission_collection`.
When submitting a form with this config, an entry will be created in that collection.

Example : If your form submission collection is called `registrations`, your field should contain the exact name `registrations` in your form_config's form_submission_collection field

### Create your form submission collection
This collection can take the name you wish.
Add the fields you wish to collect data from the form. 
Examples : 
- form_data -> Code (JSON): all data from the form
- last_name -> Text : a field that would have the a last name as an input

If you create a form submission collection for a specific form config, you need to specify it in the form config in the form_submission_collection field. The field value should be the name of your form submission collection.
Example : 

You created a form submission collection called `registrations`. You need to put `registrations` as the value of the form_submission_collection field.

You can use the **Field Map** in the form config to map fields created from SurveyJS to a field inside you form submission collection.
If you use the same function to map your fields as the one used in the code example showed below, your mapping should look like the example below.

Example: 

Data received from SurveyJS :
```js
{
   firstName: "John",
   lastName: "Doe"
}
```

Field names in form submission collection:
```js
{
   first_name: Text,
   last_name: Text
}
```

Your field map should look like 

```json
{
   "first_name": "firstName",
   "last_name": "lastName"
}
```

### Example code for submission in React
```tsx
import { useCallback } from 'react'
import { Model } from 'survey-core'
import { Survey } from 'survey-react-ui'
import 'survey-core/survey-core.min.css'
import 'survey-core/survey.i18n'

interface TDirectusSurveyProps {
  formConfigId: string
  schema: JsonObject
  locale?: string
  versionDate?: string
  fieldMap?: JsonObject
  additionalData?: JsonObject
}

type JsonValue = string | number | boolean | null | JsonObject | JsonArray
interface JsonObject {
  [key: string]: JsonValue
}

type JsonArray = Array<JsonValue>

const DirectusSurvey = (props: TDirectusSurveyProps) => {
  const { locale = 'default', schema, formConfigId, fieldMap, additionalData, versionDate } = props

  const survey = new Model(schema)
  survey.locale = locale

  // Survey onComplete handler
  const saveSurveyResults = (url: string, json: JSONObject) => {
    const entriesFieldMap = Object.entries(fieldMap ?? {})

    const mappedFields = entriesFieldMap
      .map(([key, value]: string[]) => {
        if (json?.[value]) {
          return [key, json?.[value]]
        }
        return null
      })
      .filter((el) => el !== null)

    const body = {
      ...Object.fromEntries(mappedFields),
      ...additionalData,
      default_fields: {
        form_data: {
          ...json,
          ...additionalData,
        },
        form_config: formConfigId,
        form_language: locale,
        form_config_version_date: versionDate,
      },
    }

    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
      },
      body: JSON.stringify(body),
    })
      .then((response) => {
        if (response.ok) {
          // Handle success
        } else {
          // Handle error
        }
      })
      .catch((error) => {
        // Handle error
      })
  }

  const handleComplete = useCallback((form: Model) => {
    saveSurveyResults(`{{ your domain here }}/survey-api/form-submission/${formConfigId}`, form.data)
  }, [])

  survey.onComplete.add(handleComplete)

  return <Survey model={survey} />
}

export default DirectusSurvey

```

## Notifications

Notifications play a crucial role in managing email alerts triggered by form submissions.

Each `form_config` is associated with the `notifications_template` collection through a many-to-many relationship. Notification templates use a simple templating engine that supports the insertion of variables from form submissions, formatted as {{ variable_name }}.

Key components of a notification template include:

- **Recipients**: This field lists the email addresses that will receive the notification when a form is submitted.
- **Title**: This is used to identify different templates within Directus.
- **Subject**: The subject line of the email.
- **Template**: The content body of the email.
- **Conditions**: You can specify JavaScript expressions here to determine whether the notification should be sent.

When a notification is successfully dispatched, a new item is created in the `notifications` collection.


## Contributing

Contributions are welcome! Please open an issue or submit a pull request for any improvements or bug fixes.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

---

Feel free to contribute or suggest improvements!

