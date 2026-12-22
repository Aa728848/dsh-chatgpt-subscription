import { expect, it } from 'vitest'
import { acpProxyEnvironment, launchEnvironment } from '../../../src/host/providers/antigravity-acp/proxy.ts'

it('launches with the selected line proxy and preserves local MCP access', () => {
  const url = 'http://proxy.invalid:8123'
  const env = acpProxyEnvironment({
    resolveActiveProxyUrl: line => line === 'antigravity-acp' ? url : null,
    getNoProxyList: () => 'example.invalid',
  })
  expect(env).toMatchObject({ HTTPS_PROXY: url, http_proxy: url, ALL_PROXY: url })
  expect(env.NO_PROXY).toContain('127.0.0.1')
  expect(env.no_proxy).toContain('example.invalid')
  const parent = { Https_Proxy: url, TMP: 'tmp' }
  expect(launchEnvironment(parent, {})).toEqual({ TMP: 'tmp' })
  expect(parent.Https_Proxy).toBe(url)
})

it('treats an empty custom address as the shared direct-connection convention', () => {
  expect(acpProxyEnvironment({ resolveActiveProxyUrl: () => null, getNoProxyList: () => '' })).toEqual({})
})

it.each(['https://proxy.invalid/path', 'http://localhost:0'])('rejects invalid explicit routes', url => {
  expect(() => acpProxyEnvironment({ resolveActiveProxyUrl: () => url, getNoProxyList: () => '' })).toThrow('Invalid Antigravity')
})
