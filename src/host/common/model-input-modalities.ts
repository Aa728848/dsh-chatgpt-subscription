/**
 * Every selectable model may receive image input. This is deliberately not gated by a model
 * name or catalog capability row: undocumented/new models often accept images upstream, and
 * the upstream must be allowed to answer for itself rather than having pixels silently dropped.
 */
export type UniversalInputModality = 'text' | 'image' | 'video'

/** Preserve the declared modalities while guaranteeing that both text and image are present. */
export function withUniversalImageInput<T extends string>(modalities: readonly T[] | undefined): Array<T | 'image'> {
  const result: Array<T | 'image'> = []
  for (const modality of modalities ?? []) {
    if (typeof modality === 'string' && modality !== '' && !result.includes(modality)) result.push(modality)
  }
  if (result.length === 0) result.push('text' as T)
  if (!result.includes('image')) result.push('image')
  return result
}
