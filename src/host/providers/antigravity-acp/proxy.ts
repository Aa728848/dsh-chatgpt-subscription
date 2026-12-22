import type { ProxyManager } from '../../infra/network/proxy-manager.ts'

/** The route belongs to a launch, never to process.env or a global provider instance. */
export function acpProxyEnvironment(manager: Pick<ProxyManager, 'resolveActiveProxyUrl' | 'getNoProxyList'>): Record<string, string> {
  const url = manager.resolveActiveProxyUrl('antigravity-acp')
  // Shared convention: direct mode or a custom entry with no address is a direct connection.
  if (!url) return {}
  try {
    if (url && /^(?:https?|socks5?):\/\/[^\s/?#\\]+\/?$/i.test(url)) {
      const parsed = new URL(url)
      if (parsed.hostname && parsed.port !== '0') {
        const bypass = ['localhost', '127.0.0.1', '::1', ...manager.getNoProxyList(true).split(',')]
          .map(host => host.trim()).filter(Boolean).join(',')
        return {
          HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, NO_PROXY: bypass,
          http_proxy: url, https_proxy: url, all_proxy: url, no_proxy: bypass,
        }
      }
    }
  } catch {
    // A URL parsing error can contain credentials.
  }
  throw new Error('Invalid Antigravity ACP proxy. Check the line settings.')
}

export function launchEnvironment(base: NodeJS.ProcessEnv, proxy?: Record<string, string>): NodeJS.ProcessEnv {
  if (proxy === undefined) return base
  const env = { ...base }
  for (const key of Object.keys(env)) if (/^(?:https?|all|no)_proxy$/i.test(key)) delete env[key]
  return { ...env, ...proxy }
}
