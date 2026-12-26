import { afterEach, describe, expect, it } from 'vitest'
import {
  isResponsesRemoteCompactionModel,
  isResponsesRemoteCompactionSession,
} from '../../src/host/runtime/compaction/remote-owners.ts'
import {
  noteCodexRemoteCompactionFailure,
  resetCodexRemoteCompaction,
} from '../../src/host/providers/codex-chatgpt/codex-remote-compaction.ts'
import {
  noteRelayOneRemoteCompactionResult,
  resetRelayOneRemoteCompaction,
} from '../../src/host/providers/relayone/remote-compaction.ts'
import {
  noteSub2ApiModelProtocol,
  noteSub2ApiRemoteCompactionResult,
  noteSub2ApiSessionProtocol,
  resetSub2ApiRemoteCompaction,
} from '../../src/host/providers/sub2api/remote-compaction.ts'

afterEach(() => {
  resetCodexRemoteCompaction()
  resetRelayOneRemoteCompaction()
  resetSub2ApiRemoteCompaction()
})

describe('remote compaction owners', () => {
  it('handles codex-chatgpt enablement, env disable flags, and global refusal', () => {
    expect(isResponsesRemoteCompactionModel('codex-chatgpt', 'gpt-5.4', {})).toBe(true)
    expect(isResponsesRemoteCompactionSession('s1', 'codex-chatgpt', 'gpt-5.4', {})).toBe(true)
    expect(isResponsesRemoteCompactionModel('codex-chatgpt', 'custom-model', {})).toBe(true)
    expect(isResponsesRemoteCompactionSession('s1', 'codex-chatgpt', 'custom-model', {})).toBe(true)

    for (const value of ['0', 'false', 'no', 'off', 'none']) {
      const env = { DSH_CODEX_REMOTE_COMPACTION: value }
      expect(isResponsesRemoteCompactionModel('codex-chatgpt', 'gpt-5.4', env), value).toBe(false)
      expect(isResponsesRemoteCompactionSession('s1', 'codex-chatgpt', 'gpt-5.4', env), value).toBe(false)
    }

    expect(noteCodexRemoteCompactionFailure({ status: 404 })).toBe(true)
    expect(isResponsesRemoteCompactionModel('codex-chatgpt', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'codex-chatgpt', 'gpt-5.4', {})).toBe(false)
  })

  it('handles relayone model gating, env disable flags, and per-session fallback', () => {
    const env = { DSH_RELAYONE_REMOTE_COMPACTION: '1' }
    expect(isResponsesRemoteCompactionModel('relayone', 'gpt-5.4', env)).toBe(true)
    expect(isResponsesRemoteCompactionModel('relayone', 'o3-mini', env)).toBe(true)
    expect(isResponsesRemoteCompactionModel('relayone', 'codex-mini', env)).toBe(true)
    expect(isResponsesRemoteCompactionSession('s1', 'relayone', 'gpt-5.4', env)).toBe(true)

    expect(isResponsesRemoteCompactionModel('relayone', 'claude-sonnet-4-6', env)).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'relayone', 'claude-sonnet-4-6', env)).toBe(false)

    const disabled = { DSH_RELAYONE_REMOTE_COMPACTION: 'off' }
    expect(isResponsesRemoteCompactionModel('relayone', 'gpt-5.4', disabled)).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'relayone', 'gpt-5.4', disabled)).toBe(false)

    noteRelayOneRemoteCompactionResult('s1', 'gpt-5.4', false)
    expect(isResponsesRemoteCompactionModel('relayone', 'gpt-5.4', env)).toBe(true)
    expect(isResponsesRemoteCompactionSession('s1', 'relayone', 'gpt-5.4', env)).toBe(false)
    expect(isResponsesRemoteCompactionSession('s2', 'relayone', 'gpt-5.4', env)).toBe(true)

    noteRelayOneRemoteCompactionResult('s1', 'gpt-5.4', true)
    expect(isResponsesRemoteCompactionSession('s1', 'relayone', 'gpt-5.4', env)).toBe(true)
  })

  it('handles sub2api protocol gating, env disable flags, and per-session fallback', () => {
    const env = { DSH_SUB2API_REMOTE_COMPACTION: '1' }
    expect(isResponsesRemoteCompactionModel('sub2api', 'gpt-5.4', env)).toBe(true)
    expect(isResponsesRemoteCompactionModel('sub2api', 'claude-opus-4-6', env)).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'sub2api', 'gpt-5.4', env)).toBe(false)

    noteSub2ApiModelProtocol('gpt-5.4', 'responses')
    expect(isResponsesRemoteCompactionSession('s1', 'sub2api', 'gpt-5.4', env)).toBe(true)
    expect(isResponsesRemoteCompactionSession('s1', 'sub2api', 'claude-opus-4-6', env)).toBe(false)

    noteSub2ApiSessionProtocol('s2', 'gpt-5.4', 'chat')
    expect(isResponsesRemoteCompactionSession('s2', 'sub2api', 'gpt-5.4', env)).toBe(false)

    noteSub2ApiSessionProtocol('s3', 'gpt-5.4', 'responses')
    expect(isResponsesRemoteCompactionSession('s3', 'sub2api', 'gpt-5.4', env)).toBe(true)

    noteSub2ApiRemoteCompactionResult('s1', 'gpt-5.4', false)
    expect(isResponsesRemoteCompactionModel('sub2api', 'gpt-5.4', env)).toBe(true)
    expect(isResponsesRemoteCompactionSession('s1', 'sub2api', 'gpt-5.4', env)).toBe(false)
    expect(isResponsesRemoteCompactionSession('s3', 'sub2api', 'gpt-5.4', env)).toBe(true)

    const disabled = { DSH_SUB2API_REMOTE_COMPACTION: 'false' }
    expect(isResponsesRemoteCompactionModel('sub2api', 'gpt-5.4', disabled)).toBe(false)
    expect(isResponsesRemoteCompactionSession('s3', 'sub2api', 'gpt-5.4', disabled)).toBe(false)
  })

  it('returns false for unknown providers and empty or undefined arguments', () => {
    expect(isResponsesRemoteCompactionModel('claude-api', 'claude-fable-5-2', {})).toBe(false)
    expect(isResponsesRemoteCompactionModel('unknown', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionModel(undefined, 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionModel('', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionModel('codex-chatgpt', undefined, {})).toBe(false)
    expect(isResponsesRemoteCompactionModel('codex-chatgpt', '', {})).toBe(false)
    expect(isResponsesRemoteCompactionModel('relayone', '   ', {})).toBe(false)

    expect(isResponsesRemoteCompactionSession(undefined, 'codex-chatgpt', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('', 'codex-chatgpt', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('   ', 'relayone', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', undefined, 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', '', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'claude-api', 'gpt-5.4', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'codex-chatgpt', undefined, {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'sub2api', '', {})).toBe(false)
    expect(isResponsesRemoteCompactionSession('s1', 'relayone', '   ', {})).toBe(false)
  })
})
