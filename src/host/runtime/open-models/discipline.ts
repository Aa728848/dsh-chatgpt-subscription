/**
 * 开源模型家族静态尾部纪律注入器。仅在画像命中并声明了 `disciplineText` 时注入；
 * DeepSeek V4.1 Flash 与闭源模型保持原引用，零字节改动。正文逐字节恒定。
 */
import { matchOpenModelScope } from './profiles.ts'

/**
 * 恒定排序值，高于所有内置分节，保证纪律段落于系统提示词末尾且跨步不触发增量更新。
 */
export const OPEN_MODEL_DISCIPLINE_ORDER = 20_000

interface AssembledSectionLike {
  readonly name?: unknown
  readonly order?: unknown
  readonly text?: unknown
  readonly interpolate?: unknown
}

interface PresentationLike {
  readonly sections?: readonly AssembledSectionLike[]
  readonly [key: string]: unknown
}

interface AssembleContextLike {
  readonly scope?: unknown
  readonly agent?: unknown
  readonly modelSelection?: unknown
}

interface EventHostLike {
  on?(name: string, listener: (...args: never[]) => unknown, options?: unknown): unknown
  off?(name: string, listener: (...args: never[]) => unknown): unknown
}

export interface OpenModelDisciplineOptions {
  readonly enabled?: () => boolean
}

function isEnabled(read: (() => boolean) | undefined): boolean {
  if (read === undefined) return true
  try {
    return read() !== false
  } catch {
    return false
  }
}

function subscribeAssemble(
  host: EventHostLike | undefined,
  listener: (
    assembly: PresentationLike,
    context: AssembleContextLike,
    next: () => Promise<PresentationLike>,
  ) => Promise<PresentationLike>,
): (() => void) | undefined {
  if (typeof host?.on !== 'function') return undefined
  const attempts: readonly unknown[] = [{ global: true }, undefined]
  for (const options of attempts) {
    try {
      const handle = options === undefined
        ? host.on('system-prompt/assemble', listener as never)
        : host.on('system-prompt/assemble', listener as never, options)
      if (typeof handle === 'function') return handle as () => void
      if (handle !== null && typeof handle === 'object' && typeof (handle as { dispose?: unknown }).dispose === 'function') {
        return () => { (handle as { dispose(): void }).dispose() }
      }
      return () => {
        try {
          host.off?.('system-prompt/assemble', listener as never)
        } catch {
        }
      }
    } catch {
      continue
    }
  }
  return undefined
}

/** 安装面向各开源模型家族的静态尾部纪律注入器。 */
export function installOpenModelDiscipline(
  ctx: unknown,
  options: OpenModelDisciplineOptions = {},
): () => void {
  const host = typeof ctx === 'object' && ctx !== null ? (ctx as EventHostLike) : undefined
  let disposed = false

  const onAssemble = async (
    _assembly: PresentationLike,
    context: AssembleContextLike,
    next: () => Promise<PresentationLike>,
  ): Promise<PresentationLike> => {
    const result = await next()
    if (disposed || !isEnabled(options.enabled)) return result
    const scope = context?.scope ?? context?.agent
    const matched = matchOpenModelScope(scope, context?.modelSelection)
    if (matched === undefined) return result
    const { disciplineSectionName, disciplineText } = matched.profile
    if (disciplineSectionName === undefined || disciplineText === undefined) return result

    const sections = Array.isArray(result?.sections) ? result.sections : undefined
    if (sections === undefined) return result
    if (sections.some(section => section?.name === disciplineSectionName)) return result

    const entry: AssembledSectionLike = {
      name: disciplineSectionName,
      order: OPEN_MODEL_DISCIPLINE_ORDER,
      text: disciplineText,
      interpolate: false,
    }
    return { ...result, sections: [...sections, entry] }
  }

  const off = subscribeAssemble(host, onAssemble)
  return () => {
    if (disposed) return
    disposed = true
    try {
      off?.()
    } catch {
    }
  }
}
