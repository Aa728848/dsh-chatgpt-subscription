import { COSY_CLIENT_TYPE, COSY_CLIENT_TYPE_LEGACY } from './types.ts'

let activeClientType: string | undefined
/** 本进程是否已经为回落判定花过一次旧协议族的探测请求。 */
let legacyProbeDone = false

/** 本进程此刻使用的 clienttype（默认是新协议族）。 */
export function qoderActiveClientType(): string {
  return activeClientType ?? COSY_CLIENT_TYPE
}

/** 记住本进程的取舍（回落或确认）。 */
export function qoderRememberClientType(clientType: string): void {
  activeClientType = clientType
}

/** 本进程是否已经回落到旧协议族。 */
export function qoderClientTypeFellBack(): boolean {
  return activeClientType === COSY_CLIENT_TYPE_LEGACY
}

/** 本进程是否已经做过一次旧协议族探测（无论结果如何）。 */
export function qoderLegacyProbeDone(): boolean {
  return legacyProbeDone
}

/** 标记「本次已经探过旧协议族」。 */
export function markQoderLegacyProbeDone(): void {
  legacyProbeDone = true
}

export function resetQoderClientType(): void {
  activeClientType = undefined
  legacyProbeDone = false
}
