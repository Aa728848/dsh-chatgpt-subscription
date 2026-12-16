import { describe, expect, it } from 'vitest'
import { fetchTaskExecutionSeedExtensionStatus, installTaskExecutionSeedExtension, parseTaskExecutionSeedExtensionStatus, uninstallTaskExecutionSeedExtension } from '../../src/client/features/progress-updates/task-execution-seed-extension.ts'
import { TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL } from '../../src/shared/task-execution-seed-extension.ts'

describe('task execution seed extension client status', () => {
  it('parses only a complete status and falls back to the GitHub download when unavailable', async () => {
    expect(parseTaskExecutionSeedExtensionStatus(null)).toBeUndefined()
    expect(parseTaskExecutionSeedExtensionStatus({ installed: false })).toEqual({ installed: false, downloadUrl: TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL, githubUrl: expect.any(String) })
    const fetchImpl = (async () => ({ ok: true, json: async () => ({ installed: true, downloadUrl: 'https://github.com/example/releases/app.tgz' }) })) as unknown as typeof fetch
    await expect(fetchTaskExecutionSeedExtensionStatus(fetchImpl)).resolves.toEqual({ installed: true, downloadUrl: 'https://github.com/example/releases/app.tgz', githubUrl: expect.any(String) })
    const broken = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    await expect(fetchTaskExecutionSeedExtensionStatus(broken)).resolves.toEqual({ installed: false, downloadUrl: TASK_EXECUTION_SEED_EXTENSION_DOWNLOAD_URL, githubUrl: expect.any(String) })
  })

  it('posts the uninstall request and reports a rejected outcome honestly', async () => {
    const url: string[] = []
    const fetchImpl = (async (input: string, init?: RequestInit) => { url.push(String(input)); if (init?.method !== 'POST') throw new Error('method'); return { ok: true, json: async () => ({ ok: true, changed: true }) } }) as unknown as typeof fetch
    await expect(uninstallTaskExecutionSeedExtension(fetchImpl)).resolves.toEqual({ ok: true, changed: true })
    expect(url).toEqual(['api/dsh-chatgpt-subscription/task-execution-seed/extension/uninstall'])
    const denied = (async () => ({ ok: false, json: async () => ({ ok: false, error: 'csrf-rejected' }) })) as unknown as typeof fetch
    await expect(uninstallTaskExecutionSeedExtension(denied)).resolves.toEqual({ ok: false, error: 'csrf-rejected' })
  })

  it('posts the install request and returns restartRequired', async () => {
    const seen: { url: string; method?: string }[] = []
    const fetchImpl = (async (input: string, init?: RequestInit) => { seen.push({ url: String(input), method: init?.method }); return { ok: true, json: async () => ({ ok: true, restartRequired: true }) } }) as unknown as typeof fetch
    await expect(installTaskExecutionSeedExtension(fetchImpl)).resolves.toEqual({ ok: true, restartRequired: true })
    expect(seen).toEqual([{ url: 'api/dsh-chatgpt-subscription/task-execution-seed/extension/install', method: 'POST' }])
    const failed = (async () => ({ ok: false, json: async () => ({ ok: false, error: 'install-failed' }) })) as unknown as typeof fetch
    await expect(installTaskExecutionSeedExtension(failed)).resolves.toEqual({ ok: false, error: 'install-failed' })
  })
})