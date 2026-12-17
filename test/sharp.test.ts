import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createSharpLoader, requireDirectusSharp, requireDirectusSharpFrom, sharpStarts } from '../src/survey-api/sharp'

type FakeSharp = { name: string, project: string }

// A Directus project folder: package.json, and @directus/api with its own copy of sharp when withSharp is true.
const projects: string[] = []
const makeProject = (options: { withApi: boolean, withSharp: boolean }) => {
  const project = mkdtempSync(join(tmpdir(), 'survey-sharp-'))
  projects.push(project)
  writeFileSync(join(project, 'package.json'), '{"name":"directus-project"}')
  if (options.withApi) {
    const api = join(project, 'node_modules', '@directus', 'api')
    mkdirSync(api, { recursive: true })
    writeFileSync(join(api, 'package.json'), '{"name":"@directus/api","version":"0.0.0"}')
    if (options.withSharp) addSharp(project)
  }
  return project
}
const addSharp = (project: string) => {
  const sharp = join(project, 'node_modules', '@directus', 'api', 'node_modules', 'sharp')
  mkdirSync(sharp, { recursive: true })
  writeFileSync(join(sharp, 'package.json'), '{"name":"sharp","main":"index.js"}')
  writeFileSync(join(sharp, 'index.js'), [
    'module.exports = function fakeSharp() {}',
    `module.exports.project = ${JSON.stringify(project)}`,
    'module.exports.loads = (globalThis.sharpLoads = (globalThis.sharpLoads ?? 0) + 1)',
  ].join('\n'))
}
const projectFile = (project: string) => join(project, 'package.json')
// Where npm with pnpm puts the extension bundle inside a Directus project. The file itself does not need to exist.
const pnpmBundle = (project: string) => join(
  project, 'node_modules', '.pnpm', 'directus-extension-surveyjs@1.1.2', 'node_modules', 'directus-extension-surveyjs', 'dist', 'api.js',
)

afterEach(() => {
  for (const project of projects.splice(0)) rmSync(project, { recursive: true, force: true })
  delete (globalThis as { sharpLoads?: number }).sharpLoads
})

describe('requireDirectusSharp', () => {
  it('loads the sharp that @directus/api depends on', () => {
    const project = makeProject({ withApi: true, withSharp: true })

    const sharp = requireDirectusSharp(projectFile(project)) as unknown as FakeSharp

    expect(sharp.name).toBe('fakeSharp')
  })

  it.each([
    ['a path', (project: string) => pnpmBundle(project)],
    ['a file url', (project: string) => pathToFileURL(pnpmBundle(project)).href],
  ])('finds @directus/api from the extension bundle in a pnpm store, given as %s', (_label, start) => {
    const project = makeProject({ withApi: true, withSharp: true })

    const sharp = requireDirectusSharp(start(project)) as unknown as FakeSharp

    expect(sharp.project).toBe(project)
  })

  it.each([
    ['@directus/api is not installed', { withApi: false, withSharp: false }, /@directus\/api/],
    ['@directus/api has no sharp', { withApi: true, withSharp: false }, /'sharp'/],
  ])('explains why when %s', (_label, options, cause) => {
    const project = makeProject(options)

    expect(() => requireDirectusSharp(projectFile(project))).toThrow(`sharp could not be loaded through @directus/api from ${projectFile(project)}:`)
    expect(() => requireDirectusSharp(projectFile(project))).toThrow(cause)
  })

  it('names a file url start by its path', () => {
    const project = makeProject({ withApi: false, withSharp: false })

    expect(() => requireDirectusSharp(pathToFileURL(pnpmBundle(project)).href)).toThrow(`from ${pnpmBundle(project)}:`)
  })
})

describe('requireDirectusSharpFrom', () => {
  it('takes the first start that loads', () => {
    const first = makeProject({ withApi: true, withSharp: true })
    const second = makeProject({ withApi: true, withSharp: true })

    const sharp = requireDirectusSharpFrom([pnpmBundle(first), projectFile(second)]) as unknown as FakeSharp

    expect(sharp.project).toBe(first)
  })

  it('falls back to the next start', () => {
    const elsewhere = makeProject({ withApi: false, withSharp: false })
    const project = makeProject({ withApi: true, withSharp: true })

    const sharp = requireDirectusSharpFrom([pnpmBundle(elsewhere), projectFile(project)]) as unknown as FakeSharp

    expect(sharp.project).toBe(project)
  })

  it('gives the reason for every start when none loads', () => {
    const first = makeProject({ withApi: false, withSharp: false })
    const second = makeProject({ withApi: true, withSharp: false })

    const load = () => requireDirectusSharpFrom([pnpmBundle(first), projectFile(second)])

    expect(load).toThrow(`sharp could not be loaded through @directus/api from ${pnpmBundle(first)}:`)
    expect(load).toThrow(`sharp could not be loaded through @directus/api from ${projectFile(second)}:`)
  })
})

describe('sharpStarts', () => {
  it('looks from the extension file first, then from the working directory', () => {
    expect(sharpStarts()).toEqual([
      pathToFileURL(join(__dirname, '..', 'src', 'survey-api', 'sharp.ts')).href,
      join(process.cwd(), 'package.json'),
    ])
  })
})

describe('createSharpLoader', () => {
  it('loads sharp once and keeps it', () => {
    const project = makeProject({ withApi: true, withSharp: true })
    const load = createSharpLoader(() => [projectFile(project)])

    const first = load()
    const second = load()

    expect(second).toBe(first)
    expect((globalThis as { sharpLoads?: number }).sharpLoads).toBe(1)
  })

  it('does not keep a failed load', () => {
    const project = makeProject({ withApi: true, withSharp: false })
    const load = createSharpLoader(() => [projectFile(project)])

    expect(() => load()).toThrow(/sharp could not be loaded/)
    addSharp(project)

    expect((load() as unknown as FakeSharp).name).toBe('fakeSharp')
  })
})
