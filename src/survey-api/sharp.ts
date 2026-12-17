import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type SharpModule from 'sharp'

export type Sharp = typeof SharpModule

const readable = (start: string) => (start.startsWith('file:') ? fileURLToPath(start) : start)

// Directus depends on sharp for its thumbnails. The extension uses that copy instead of bundling a native module:
// it resolves @directus/api the way Node would from `start` (a file path or a file: URL), then sharp from there.
export const requireDirectusSharp = (start: string): Sharp => {
  try {
    const startRequire = createRequire(start)
    return createRequire(startRequire.resolve('@directus/api/package.json'))('sharp')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`sharp could not be loaded through @directus/api from ${readable(start)}: ${reason}`)
  }
}

// Tries each start in order and returns the first sharp that loads. When none does, the error gives every reason.
export const requireDirectusSharpFrom = (starts: string[]): Sharp => {
  const reasons: string[] = []
  for (const start of starts) {
    try {
      return requireDirectusSharp(start)
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error))
    }
  }
  throw new Error(reasons.join('\n') || 'sharp could not be loaded: nowhere to look for @directus/api.')
}

// Where to look for @directus/api. First the extension's own file, which sits inside the Directus project wherever
// it is installed (extensions folder, node_modules, a pnpm store). Then the working directory, where Directus runs.
export const sharpStarts = () => [import.meta.url, join(process.cwd(), 'package.json')]

// Returns a loader that keeps the module once it has loaded. A failed load is not kept, so the next call tries again.
export const createSharpLoader = (starts: () => string[]) => {
  let sharp: Sharp | undefined
  return (): Sharp => {
    sharp ??= requireDirectusSharpFrom(starts())
    return sharp
  }
}

export const loadSharp = createSharpLoader(sharpStarts)
