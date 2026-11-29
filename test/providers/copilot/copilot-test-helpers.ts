import type { CopilotCredentials } from '../../../src/host/providers/copilot/types.ts'

/** A fetch that answers from a queue and records what was asked. */
export function queuedFetch(answers: Array<() => Response | Promise<Response>>): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const fetchFn = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    calls.push(String(input))
    const next = answers.shift()
    if (next === undefined) throw new Error('unexpected fetch: ' + String(input))
    return await next()
  }) as typeof fetch
  return { fetchFn, calls }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

export function sseResponse(lines: string[]): Response {
  return new Response(lines.join('\n'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

export function credentials(overrides: Partial<CopilotCredentials> = {}): CopilotCredentials {
  return {
    githubToken: 'ghu_test',
    login: 'octocat',
    plan: 'individual',
    accessTypeSku: 'individual',
    planLabel: 'Pro',
    host: 'github.com',
    authenticatedAt: 1_700_000_000_000,
    ...overrides,
  }
}
