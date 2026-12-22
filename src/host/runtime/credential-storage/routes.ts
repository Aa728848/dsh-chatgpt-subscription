/** Loopback settings endpoint for the plugin-wide credential-storage choice. */

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import type { PoolStorageDto, PoolStorageMode } from '../../../shared/contracts.ts'
import { CREDENTIAL_STORAGE_PATH } from '../../../shared/credential-storage.ts'

const MAX_BODY_BYTES = 8 * 1024
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } satisfies OutgoingHttpHeaders

export interface CredentialStorageControl {
  read(): Promise<PoolStorageDto>
  update(mode: PoolStorageMode): Promise<PoolStorageDto>
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { ...JSON_HEADERS })
  response.end(JSON.stringify(body))
}

function refuse(response: ServerResponse, status: number, code: string, message: string): void {
  send(response, status, { ok: false, error: { code, message } })
}

async function readMode(request: IncomingMessage): Promise<PoolStorageMode | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('Request body too large.')
    chunks.push(buffer)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    return null
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const mode = (body as { mode?: unknown }).mode
  return mode === 'keyring' || mode === 'credentials' ? mode : null
}

export function makeCredentialStorageRoute(control: CredentialStorageControl): WebRoute {
  return {
    kind: 'exact',
    path: CREDENTIAL_STORAGE_PATH,
    handler: async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      try {
        if (request.method === 'GET') {
          send(response, 200, { ok: true, value: await control.read() })
          return
        }
        if (request.method === 'POST') {
          if (!isSameOriginMutation(request)) {
            refuse(response, 403, 'csrf-rejected', 'Cross-origin request rejected.')
            return
          }
          const mode = await readMode(request)
          if (mode === null) {
            refuse(response, 400, 'bad-request', 'Expected { mode: "keyring" | "credentials" }.')
            return
          }
          send(response, 200, { ok: true, value: await control.update(mode) })
          return
        }
        response.setHeader('allow', 'GET, POST')
        refuse(response, 405, 'bad-request', 'Method not allowed.')
      } catch (error) {
        refuse(response, 400, 'bad-request', error instanceof Error ? error.message : String(error))
      }
    },
  }
}
