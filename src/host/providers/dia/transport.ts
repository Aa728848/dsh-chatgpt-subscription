import { ChromiumTransport } from './vendor/chromium.mjs'
import { DiaError, CODES } from './vendor/errors.mjs'

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Single-hop transport. Chromium owns the wire request; tests inject fetchFn and never open a browser. */
export class DiaTransport {
  private browser: ChromiumTransport | null = null
  private readonly injected: FetchFn | null
  private readonly stateDir: string

  constructor(options: { stateDir: string; fetchFn?: FetchFn }) {
    this.stateDir = options.stateDir
    this.injected = options.fetchFn ?? null
  }

  get browserDiscoverable(): boolean {
    if (this.injected !== null) return true
    this.browser ??= this.createBrowser()
    return this.browser.available
  }

  private createBrowser(): ChromiumTransport {
    const timeout = Number(process.env.DIA_BROWSER_TIMEOUT_MS)
    const idle = Number(process.env.DIA_BROWSER_IDLE_MS ?? 10 * 60 * 1000)
    return new ChromiumTransport({
      stateDir: this.stateDir,
      timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 300_000,
      idleMs: Number.isFinite(idle) && idle >= 0 ? idle : 10 * 60 * 1000,
    })
  }

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    if (this.injected !== null) return this.injected(input, init)
    this.browser ??= this.createBrowser()
    if (!this.browser.available) {
      throw new DiaError('Dia 的防封传输需要本机 Chrome 或 Edge；未发现可用浏览器，已拒绝改用裸 Node 发送。', { code: CODES.CHROMIUM })
    }
    return this.browser.fetch(input, init, { launch: true })
  }

  close(): void {
    this.browser?.close()
    this.browser = null
  }
}
