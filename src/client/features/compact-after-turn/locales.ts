/** Compaction controls in the model menu. */
export const NS_COMPACT_AFTER_TURN = 'dsh-compact-after-turn'

export const zh = {
  label: '本轮结束后压缩',
  infoLabel: '关于本轮结束后压缩',
  modelRequestLabel: '允许模型申请压缩',
  modelRequestInfoLabel: '关于允许模型申请压缩',
  modelRequestGlobal: '这个对话跟随总设置。',
  modelRequestAncestor: '这个对话跟随上级对话的选择。',
  modelRequestSession: '这个对话已单独设置，不跟随总设置。',
  modelRequestHint: '关掉后，模型不能主动申请压缩，也不会收到阶段提醒。',
  modelRequestError: '未能保存这个对话的压缩设置。',
  hint: '开启后，这一轮对话结束时自动压缩一次上下文，压缩完成后开关自动关闭。手动停止的那一轮不算，开关会保留到下一轮结束。',
  stateArmed: '待压缩',
  stateCompacting: '压缩中…',
  unavailable: '当前 DSH 没有可用的压缩引擎。',
  lastCompacted: '上次：已压缩。',
  lastNothing: '上次：没有可压缩的内容。',
  lastFailed: '上次压缩失败：{detail}',
  errorBusy: '正在压缩，完成后才能切换。',
  errorFailed: '切换失败：{message}',
}

export type CompactAfterTurnLocaleKey = keyof typeof zh

export const en: Record<CompactAfterTurnLocaleKey, string> = {
  label: 'Compact after this turn',
  infoLabel: 'About compacting after this turn',
  modelRequestLabel: 'Allow the model to request compaction',
  modelRequestInfoLabel: 'About model requests for compaction',
  modelRequestGlobal: 'This conversation follows the global setting.',
  modelRequestAncestor: 'This conversation follows a parent conversation’s choice.',
  modelRequestSession: 'This conversation has its own setting, independent of the global setting.',
  modelRequestHint: 'When off, the model can’t request compaction or receive milestone reminders.',
  modelRequestError: 'Could not save the compaction setting for this conversation.',
  hint: 'When on, the context is compacted once as soon as this turn ends, then the switch turns itself off. A turn you stop yourself does not count: the switch stays on until the next turn ends.',
  stateArmed: 'Pending',
  stateCompacting: 'Compacting…',
  unavailable: 'This DSH has no compaction engine available.',
  lastCompacted: 'Last time: compacted.',
  lastNothing: 'Last time: nothing to compact.',
  lastFailed: 'Last compaction failed: {detail}',
  errorBusy: 'Compaction is running; the switch unlocks when it finishes.',
  errorFailed: 'Could not change the switch: {message}',
}

export const dictionaries = { zh, en }
