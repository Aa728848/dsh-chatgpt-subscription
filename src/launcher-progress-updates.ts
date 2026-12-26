/** Restart-safe entry for the progress-updates row; the main launcher owns deployment and cleanup. */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { readPendingStagedUpdate, updateStagingRoot } from './host/infra/hub/update-staging.ts'

type LoadedEntry = { name: unknown; inject: unknown; apply: (ctx: Context) => void }
const installedRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pending = await readPendingStagedUpdate()
const entryPath = pending === null ? join(installedRoot, 'lib', 'progress-updates.js')
  : join(updateStagingRoot(), 'versions', pending.directory, 'lib', 'progress-updates.js')
const active = await import(pathToFileURL(entryPath).href) as LoadedEntry

export const name = active.name
export const inject = active.inject
export function apply(ctx: Context): void { active.apply(ctx) }
