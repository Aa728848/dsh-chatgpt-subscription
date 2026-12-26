/** Stable entry point: verifies and loads the restart-staged package without touching the running plugin. */
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  clearPendingStagedUpdate, deployStagedUpdate, readPendingStagedUpdate, updateStagingRoot, writeUpdateBootReport,
} from './host/infra/hub/update-staging.ts'

type LoadedPlugin = {
  Config: unknown
  inject: unknown
  apply: (ctx: Context, config: never) => void
  name?: unknown
}

const installedRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const installedEntry = join(installedRoot, 'lib', 'index.js')

async function installedVersion(): Promise<string | null> {
  try { return String((JSON.parse(await readFile(join(installedRoot, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '') || null }
  catch { return null }
}

async function loadInstalled(): Promise<LoadedPlugin> {
  return await import(pathToFileURL(installedEntry).href) as LoadedPlugin
}

const root = updateStagingRoot()
const pending = await readPendingStagedUpdate(root)
let active: LoadedPlugin | undefined
if (pending !== null) {
  try {
    const stagedModule = await import(pathToFileURL(join(root, 'versions', pending.directory, 'lib', 'index.js')).href) as LoadedPlugin
    if (typeof stagedModule.apply !== 'function') throw new Error('The staged package does not export a plugin apply function.')
    active = stagedModule
    try {
      await deployStagedUpdate(pending, installedRoot, root)
      await clearPendingStagedUpdate(root)
      await writeUpdateBootReport({ status: 'applied', version: pending.version, activeVersion: pending.version }, root)
    } catch (error) {
      // The staged copy is complete and already verified, so keep it active. The retained pointer
      // asks the next startup to retry copying files that could not replace the running install.
      await writeUpdateBootReport({
        status: 'applied', version: pending.version, activeVersion: pending.version,
        message: `The update is active from staging, but writing it to the installed directory needs another restart: ${error instanceof Error ? error.message : String(error)}`,
      }, root).catch(() => undefined)
    }
  } catch (error) {
    await writeUpdateBootReport({
      status: 'fallback', version: pending.version, activeVersion: await installedVersion(),
      message: `The staged update could not start; the installed version is still active: ${error instanceof Error ? error.message : String(error)}`,
    }, root).catch(() => undefined)
  }
}
if (active === undefined) active = await loadInstalled()

export const Config = active.Config
export const inject = active.inject
export const name = typeof active.name === 'string' ? active.name : 'dsh-chatgpt-subscription'
export function apply(ctx: Context, config: never): void {
  active?.apply(ctx, config)
}
