/** Decide when an upstream server, rather than DSH's local summarizer, owns compaction. */
import { codexRemoteCompactionEnabled } from '../../providers/codex-chatgpt/codex-remote-compaction.ts'
import { relayOneRemoteCompactionOwns } from '../../providers/relayone/remote-compaction.ts'
import { sub2ApiRemoteCompactionOwns } from '../../providers/sub2api/remote-compaction.ts'

export const CODEX_COMPACTION_PROVIDER = 'codex-chatgpt'
export const RELAYONE_COMPACTION_PROVIDER = 'relayone'
export const SUB2API_COMPACTION_PROVIDER = 'sub2api'

export interface ServerCompactionTarget {
  readonly provider: string
  readonly model?: string | undefined
  readonly sessionId?: string | undefined
}

/** A boolean is final; a promise lets a provider consult its live settings without blocking ordinary routes. */
export type ServerCompactionOwnership = (target: ServerCompactionTarget) => boolean | Promise<boolean>

/** Lines whose Responses adapters own both the trigger and the opaque checkpoint. */
export function nativeRemoteCompactionOwns(target: ServerCompactionTarget): boolean {
  if (target.provider === CODEX_COMPACTION_PROVIDER) return codexRemoteCompactionEnabled()
  if (target.model === undefined) return false
  if (target.provider === RELAYONE_COMPACTION_PROVIDER) return relayOneRemoteCompactionOwns(target.sessionId, target.model)
  if (target.provider === SUB2API_COMPACTION_PROVIDER) return sub2ApiRemoteCompactionOwns(target.sessionId, target.model)
  return false
}
