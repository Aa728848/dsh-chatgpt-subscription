/** Runtime-optional probe for DSH >=0.4.1-alpha.1 `DisclosureAccessory` without adding a static `ui-primitives` dependency. */
import { createElement, type ComponentType, type ReactNode } from 'react'

type LoaderRequire = (specifier: string) => unknown

function resolveDisclosureAccessory(): ComponentType | null {
  try {
    const loader = (globalThis as {
      __ModuleLoader__?: { require?: LoaderRequire; get?: (id: string) => unknown }
    }).__ModuleLoader__
    const candidate = loader?.require?.('@deepseek-ai/dsh-client-ui-primitives/client')
      ?? loader?.get?.('@deepseek-ai/dsh-client-ui-primitives/client')
    if (typeof candidate !== 'object' || candidate === null) return null
    const component = (candidate as { DisclosureAccessory?: unknown }).DisclosureAccessory
    return typeof component === 'function' ? (component as ComponentType) : null
  } catch {
    return null
  }
}

export function renderHostDisclosureAccessory(): ReactNode {
  const Component = resolveDisclosureAccessory()
  return Component === null ? undefined : createElement(Component)
}
