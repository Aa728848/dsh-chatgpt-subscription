import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { makePromptInjectionExtensionInstallRoute, makePromptInjectionExtensionStatusRoute, makePromptInjectionExtensionUpdateRoute } from '../../src/host/runtime/deepseek-v41-flash/prompt-injection-extension.ts'
import { PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL, PROMPT_INJECTION_EXTENSION_PACKAGE, PROMPT_INJECTION_EXTENSION_VERSION } from '../../src/shared/prompt-injection-extension.ts'

function responseOf(): { response: ServerResponse; read: () => { code: number; payload: string } } {
  let code = 0; let payload = ''
  const response = { writeHead: (value: number) => { code = value }, end: (value: string) => { payload = value }, setHeader: () => undefined } as unknown as ServerResponse
  return { response, read: () => ({ code, payload }) }
}
const request = { method: 'POST', headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } } as unknown as IncomingMessage

describe('prompt injection extension routes', () => {
  it('reports installed version and update availability', async () => {
    const { response, read } = responseOf()
    await makePromptInjectionExtensionStatusRoute({ manager: () => ({ listBundles: async () => [{ name: PROMPT_INJECTION_EXTENSION_PACKAGE, version: '0.1.9' }] }) }).handler({} as IncomingMessage, response)
    expect(read().code).toBe(200)
    expect(JSON.parse(read().payload)).toMatchObject({ ok: true, installed: true, installedVersion: '0.1.9', latestVersion: PROMPT_INJECTION_EXTENSION_VERSION, updateAvailable: true })
  })
  it('installs the extension from the 0.2.1 release URL', async () => {
    const seen: string[] = []
    const { response, read } = responseOf()
    await makePromptInjectionExtensionInstallRoute({ manager: () => ({ installBundle: async (spec: string) => { seen.push(spec); return { application: 'applied', version: '0.2.1' } } }) }).handler(request, response)
    expect(seen).toEqual([PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL])
    expect(read().code).toBe(200)
    expect(JSON.parse(read().payload)).toMatchObject({ ok: true, restartRequired: false, version: '0.2.1' })
  })
  it('updates by removing the old bundle then installing the new one', async () => {
    const calls: string[] = []
    const { response, read } = responseOf()
    await makePromptInjectionExtensionUpdateRoute({ manager: () => ({ listBundles: async () => [{ name: PROMPT_INJECTION_EXTENSION_PACKAGE, version: '0.1.9', source: 'https://old.example/0.1.9.tgz' }], removeBundle: async () => { calls.push('remove'); return { application: 'applied', changed: true } }, installBundle: async (spec: string) => { calls.push(spec); return { application: 'applied', version: '0.2.1' } } }) }).handler(request, response)
    expect(calls).toEqual(['remove', PROMPT_INJECTION_EXTENSION_DOWNLOAD_URL])
    expect(read().code).toBe(200)
    expect(JSON.parse(read().payload)).toMatchObject({ ok: true, changed: true, version: '0.2.1' })
  })
  it('returns not-installed when updating an absent extension', async () => {
    const { response, read } = responseOf()
    await makePromptInjectionExtensionUpdateRoute({ manager: () => ({ listBundles: async () => [], removeBundle: async () => ({ application: 'applied' }), installBundle: async () => ({ application: 'applied' }) }) }).handler(request, response)
    expect(read().code).toBe(409)
  })
})
