import { createRequire } from 'node:module'
import { join } from 'node:path'
import type SharpModule from 'sharp'

export type Sharp = typeof SharpModule

// Directus depends on sharp for its thumbnails. The extension uses that copy instead of bundling a native module:
// it resolves @directus/api from the Directus project (its package.json in the working directory), then sharp from there.
export const requireDirectusSharp = (projectDirectory: string): Sharp => {
  try {
    const projectRequire = createRequire(join(projectDirectory, 'package.json'))
    return createRequire(projectRequire.resolve('@directus/api/package.json'))('sharp')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`sharp could not be loaded through @directus/api from ${projectDirectory}: ${reason}`)
  }
}

// Returns a loader that keeps the module once it has loaded. A failed load is not kept, so the next call tries again.
export const createSharpLoader = (projectDirectory: () => string) => {
  let sharp: Sharp | undefined
  return (): Sharp => {
    sharp ??= requireDirectusSharp(projectDirectory())
    return sharp
  }
}

export const loadSharp = createSharpLoader(() => process.cwd())
