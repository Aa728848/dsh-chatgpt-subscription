/**
 * 本进程实际使用的 `cosy-clienttype`。
 *
 * 上游按 **(clienttype, cosy-version) 这一对**决定下发哪套模型清单：旧协议的 5 只拿得到
 * 缩减目录（types.ts 记录：13 个模型、看不到新档位），10 搭配新版 Cosy-Version 才下发完整
 * 清单。types.ts 的注释说明来源是三份同源实现的记录，**我们没有真凭据验证过 10 在套餐账号
 * 上的实际下发结果**——所以这里是「先试新的、观察结果、必要时回落到旧的」，而不是写死。
 *
 * 回落规则（`resolveCatalogWithFallback`，只在拉目录时判定一次）：
 *
 *   - 用 10 取到的目录为空，或比旧协议族的基准条数更少 → 用 5 再取一次，取到更多就用 5；
 *   - 判定结果记在进程内存里，后续请求直接用，不再试探（每个进程最多多花一次请求）；
 *   - 已经回落到 5 之后不再回头试 10：一次进程内的稳定选择比反复试探更可预测。
 *
 * 只影响**模型目录**这条只读路径；对话请求的头仍用同一个取值，保证「目录看到的模型」与
 * 「对话实际调用的协议族」是同一套。
 */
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

/** 测试用：把本进程的取舍清回默认。 */
export function resetQoderClientType(): void {
  activeClientType = undefined
  legacyProbeDone = false
}
