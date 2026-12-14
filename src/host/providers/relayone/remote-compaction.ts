import {
  createScopedRemoteCompaction,
  type ScopedRemoteCompactionCheckpoint,
} from '../_shared/scoped-remote-compaction.ts'

export type RelayOneRemoteCompactionCheckpoint = ScopedRemoteCompactionCheckpoint

const rc = createScopedRemoteCompaction({
  envVar: 'DSH_RELAYONE_REMOTE_COMPACTION',
  statusField: 'relayOneStatus',
})

export const {
  isEnabled: relayOneRemoteCompactionEnabled,
  isCompactionModel: relayOneRemoteCompactionModel,
  owns: relayOneRemoteCompactionOwns,
  noteResult: noteRelayOneRemoteCompactionResult,
  reset: resetRelayOneRemoteCompaction,
  estimatePayloadTokens: estimateRelayOnePayloadTokens,
  shouldCompactPayload: shouldCompactRelayOnePayload,
  shouldCompactTokens: shouldCompactRelayOneTokens,
  withTrigger: withRelayOneCompactionTrigger,
  projectFresh: projectFreshRelayOneCompaction,
  checkpointFromItems: relayOneCheckpointFromOutputItems,
  latestCompaction: latestRelayOneCompaction,
  replayMetadata: relayOneCompactionReplayMetadata,
  withMetadata: withRelayOneCompactionMetadata,
  isDefiniteFailure: isDefiniteRelayOneCompactionFailure,
} = rc
