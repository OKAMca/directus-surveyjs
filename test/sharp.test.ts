import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSharpLoader, requireDirectusSharp } from '../src/survey-api/sharp'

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
  writeFileSync(join(sharp, 'index.js'), 'module.exports = function fakeSharp() {}; module.exports.loads = (globalThis.sharpLoads = (globalThis.sharpLoads ?? 0) + 1)')
}

afterEach(() => {
  for (const project of projects.splice(0)) rmSync(project, { recursive: true, force: true })
  delete (globalThis as { sharpLoads?: number }).sharpLoads
})

describe('requireDirectusSharp', () => {
  it('loads the sharp that @directus/api depends on', () => {
    const project = makeProject({ withApi: true, withSharp: true })

    const sharp = requireDirectusSharp(project) as unknown as { name: string }

    expect(sharp.name).toBe('fakeSharp')
  })

  it.each([
    ['@directus/api is not installed', { withApi: false, withSharp: false }, /@directus\/api/],
    ['@directus/api has no sharp', { withApi: true, withSharp: false }, /'sharp'/],
  ])('explains why when %s', (_label, options, cause) => {
    const project = makeProject(options)

    expect(() => requireDirectusSharp(project)).toThrow(`sharp could not be loaded through @directus/api from ${project}:`)
    expect(() => requireDirectusSharp(project)).toThrow(cause)
  })
})

describe('createSharpLoader', () => {
  it('loads sharp once and keeps it', () => {
    const project = makeProject({ withApi: true, withSharp: true })
    const load = createSharpLoader(() => project)

    const first = load()
    const second = load()

    expect(second).toBe(first)
    expect((globalThis as { sharpLoads?: number }).sharpLoads).toBe(1)
  })

  it('does not keep a failed load', () => {
    const project = makeProject({ withApi: true, withSharp: false })
    const load = createSharpLoader(() => project)

    expect(() => load()).toThrow(/sharp could not be loaded/)
    addSharp(project)

    expect((load() as unknown as { name: string }).name).toBe('fakeSharp')
  })
})
