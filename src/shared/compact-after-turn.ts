
export const COMPACT_AFTER_TURN_PATH = '/api/dsh-compact-after-turn/state'

/**
 * `off` 不动作；`armed` 在下一次 agent 空闲的回合结束时压缩一次并自动关闭；
 * `compacting` 正在运行，不可切换。
 */
export type CompactAfterTurnPhase = 'off' | 'armed' | 'compacting'

export interface CompactAfterTurnOutcomeDto {
  /** `nothing`：引擎找不到可安全压缩的范围。 */
  readonly kind: 'compacted' | 'nothing' | 'failed' | 'deferred'
  /** 失败时的引擎诊断，不作为标题展示。 */
  readonly detail?: string
  /** 尝试结束的 Unix 毫秒时间。 */
  readonly at: number
}

export interface ModelRequestStateDto {
  readonly enabled: boolean
  readonly source: 'global' | 'ancestor' | 'session'
}

export interface CompactAfterTurnStateDto {
  readonly sessionId: string
  readonly phase: CompactAfterTurnPhase
  readonly available: boolean
  readonly last: CompactAfterTurnOutcomeDto | null
  readonly modelRequests?: ModelRequestStateDto
  /** Optional milestone checklist preserved verbatim into the next compaction directive. */
  readonly handoffNotes?: string
}

export interface CompactAfterTurnUpdateDto {
  readonly sessionId: string
  readonly armed: boolean
  readonly handoffNotes?: string
}

export type CompactAfterTurnErrorCode = 'busy' | 'unavailable' | 'bad-request' | 'forbidden'
