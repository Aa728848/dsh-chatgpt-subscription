import { CODEX_CHATGPT_PROVIDER_ID } from '../../../compat.ts'
import { RELAYONE_PROVIDER_ID } from '../../../shared/relayone-contracts.ts'
import { SUB2API_PROVIDER_ID } from '../../../shared/sub2api-contracts.ts'
import { codexRemoteCompactionEnabled } from '../../providers/codex-chatgpt/codex-remote-compaction.ts'
import {
  relayOneRemoteCompactionEnabled,
  relayOneRemoteCompactionModel,
  relayOneRemoteCompactionOwns,
} from '../../providers/relayone/remote-compaction.ts'
import {
  sub2ApiRemoteCompactionEnabled,
  sub2ApiRemoteCompactionModel,
  sub2ApiRemoteCompactionOwns,
} from '../../providers/sub2api/remote-compaction.ts'

/** Whether a provider/model pair can be taken over by Responses remote compaction, without checking session fallback state. */
export function isResponsesRemoteCompactionModel(
  provider: string | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!provider || !model || model.trim() === '') return false
  if (provider === CODEX_CHATGPT_PROVIDER_ID) return codexRemoteCompactionEnabled(env)
  if (provider === RELAYONE_PROVIDER_ID) {
    return relayOneRemoteCompactionEnabled(env) && relayOneRemoteCompactionModel(model)
  }
  if (provider === SUB2API_PROVIDER_ID) {
    return sub2ApiRemoteCompactionEnabled(env) && sub2ApiRemoteCompactionModel(model)
  }
  return false
}

/** Whether a concrete session/provider/model tuple is currently owned by Responses remote compaction. */
export function isResponsesRemoteCompactionSession(
  sessionId: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!sessionId || sessionId.trim() === '' || !provider || !model || model.trim() === '') return false
  if (provider === CODEX_CHATGPT_PROVIDER_ID) return codexRemoteCompactionEnabled(env)
  if (provider === RELAYONE_PROVIDER_ID) return relayOneRemoteCompactionOwns(sessionId, model, env)
  if (provider === SUB2API_PROVIDER_ID) return sub2ApiRemoteCompactionOwns(sessionId, model, env)
  return false
}
