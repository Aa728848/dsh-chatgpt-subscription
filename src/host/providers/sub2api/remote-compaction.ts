import {
  createScopedRemoteCompaction,
  type ScopedRemoteCompactionCheckpoint,
} from '../_shared/scoped-remote-compaction.ts'

export type Sub2ApiRemoteCompactionCheckpoint = ScopedRemoteCompactionCheckpoint

const rc = createScopedRemoteCompaction({
  envVar: 'DSH_SUB2API_REMOTE_COMPACTION',
  statusField: 'sub2ApiStatus',
  providerTag: 'sub2api',
  requireResponsesProtocol: true,
})

export const {
  isEnabled: sub2ApiRemoteCompactionEnabled,
  isCompactionModel: sub2ApiRemoteCompactionModel,
  noteModelProtocol: noteSub2ApiModelProtocol,
  noteModelProtocols: noteSub2ApiModelProtocols,
  noteSessionProtocol: noteSub2ApiSessionProtocol,
  owns: sub2ApiRemoteCompactionOwns,
  noteResult: noteSub2ApiRemoteCompactionResult,
  reset: resetSub2ApiRemoteCompaction,
  estimatePayloadTokens: estimateSub2ApiPayloadTokens,
  shouldCompactPayload: shouldCompactSub2ApiPayload,
  shouldCompactTokens: shouldCompactSub2ApiTokens,
  withTrigger: withSub2ApiCompactionTrigger,
  projectFresh: projectFreshSub2ApiCompaction,
  checkpointFromItems: sub2ApiCheckpointFromOutputItems,
  latestCompaction: latestSub2ApiCompaction,
  replayMetadata: sub2ApiCompactionReplayMetadata,
  withMetadata: withSub2ApiCompactionMetadata,
  isDefiniteFailure: isDefiniteSub2ApiCompactionFailure,
} = rc
