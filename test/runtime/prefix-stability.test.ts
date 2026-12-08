import { describe, expect, it } from 'vitest'
import type { GenerateOptions, Message } from '../../src/host/common/llm-compat.ts'
import {
  classifyPrefixDrift,
  orderStaticPrefixMessages,
  sharedPrefixGroupKey,
  withStaticPrefixOrdering,
} from '../../src/host/common/prefix-stability.ts'

function textMessage(text: string, kind?: string): Message {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    ...(kind === undefined ? {} : { source: { kind } }),
  }
}

const language = () => textMessage('Progress update output language override: use Chinese', 'progress-updates-language')
const instructions = () => textMessage('<system-reminder>\nThe following workspace instructions\n</system-reminder>', 'agent-instructions')
const skills = () => textMessage('<system-reminder>\nA skill is a reusable set of task-specific instructions.\n</system-reminder>', 'skill-catalog')

describe('static prefix ordering', () => {
  it('moves bootstrap tiers ahead of the dynamic task and is idempotent', () => {
    const input = [textMessage('do the task'), skills(), instructions(), language()]
    const once = orderStaticPrefixMessages(input)
    expect(once.map(message => message.source?.kind)).toEqual([
      'progress-updates-language', 'agent-instructions', 'skill-catalog', undefined,
    ])
    expect(orderStaticPrefixMessages(once)).toEqual(once)
  })

  it('leaves mid-conversation instruction deltas at their history position', () => {
    const delta = textMessage('<system-reminder>\nUpdated instructions from: AGENTS.md\n</system-reminder>', 'agent-instructions')
    const input = [textMessage('first'), delta]
    expect(orderStaticPrefixMessages(input)).toEqual(input)
  })

  it('recovers static bootstrap messages after a compaction checkpoint', () => {
    const checkpoint = textMessage('This is an automatically generated checkpoint condensing the conversation', 'compact-checkpoint')
    const input = [checkpoint, textMessage('tail'), skills(), instructions(), language()]
    const ordered = orderStaticPrefixMessages(input)
    expect(ordered.slice(0, 3).map(message => message.source?.kind)).toEqual([
      'progress-updates-language', 'agent-instructions', 'skill-catalog',
    ])
    expect(ordered[3]).toBe(checkpoint)
  })

  it('respects the provider policy and preserves object identity when off', () => {
    const options = { provider: 'codex-chatgpt', model: 'm', messages: [textMessage('task'), instructions()] }
    expect(withStaticPrefixOrdering('ollama', options)).toBe(options)
    expect(withStaticPrefixOrdering('codex-chatgpt', options)).not.toBe(options)
    expect(withStaticPrefixOrdering('codex-chatgpt', options, { staticPrefix: false })).toBe(options)
  })
})

describe('prefix drift classifier', () => {
  const current = { systemPromptHash: 'system', toolsHash: 'tools', cacheKey: 'key' }
  it('classifies lifecycle and each changed input', () => {
    expect(classifyPrefixDrift(undefined, current)).toBe('first-request')
    expect(classifyPrefixDrift(current, current)).toBe('stable')
    expect(classifyPrefixDrift(current, { ...current, cacheKey: null })).toBe('cold-key')
    expect(classifyPrefixDrift(current, { ...current, cacheKey: 'next' })).toBe('cache-key')
    expect(classifyPrefixDrift(current, { ...current, systemPromptHash: 'next' })).toBe('system-prompt')
    expect(classifyPrefixDrift(current, { ...current, toolsHash: 'next' })).toBe('tools')
  })
})

describe('shared prefix group key', () => {
  const assistant = (): Message => ({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] })
  const options = (messages: Message[], tools?: unknown): GenerateOptions => ({
    provider: 'p',
    model: 'm',
    system: 'stable system',
    messages,
    ...(tools === undefined ? {} : { tools: tools as GenerateOptions['tools'] }),
  })

  it('includes every ordered leading bootstrap message in the fingerprint', () => {
    const first = textMessage('<system-reminder>\nThe following workspace instructions\nA\n</system-reminder>', 'agent-instructions')
    const second = textMessage('<system-reminder>\nThe following workspace instructions\nB\n</system-reminder>', 'agent-instructions')
    const one = sharedPrefixGroupKey('p', options([first, assistant()]), 'ns', 'acct')
    const two = sharedPrefixGroupKey('p', options([first, second, assistant()]), 'ns', 'acct')

    expect(one).toBeDefined()
    expect(two).toBeDefined()
    expect(two).not.toBe(one)
  })

  it('keeps message boundaries distinct from message content', () => {
    const one = sharedPrefixGroupKey('p', options([
      textMessage('a\n\nb', 'agent-instructions'),
      assistant(),
    ]), 'ns', 'acct')
    const two = sharedPrefixGroupKey('p', options([
      textMessage('a', 'agent-instructions'),
      textMessage('b', 'agent-instructions'),
      assistant(),
    ]), 'ns', 'acct')

    expect(one).toBeDefined()
    expect(two).toBeDefined()
    expect(two).not.toBe(one)
  })

  it('keeps content block boundaries and non-text payloads distinct', () => {
    const message = (content: unknown[]): Message => ({
      role: 'user',
      source: { kind: 'agent-instructions' },
      content,
    } as unknown as Message)
    const split = sharedPrefixGroupKey('p', options([
      message([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]),
      assistant(),
    ]), 'ns', 'acct')
    const joined = sharedPrefixGroupKey('p', options([
      message([{ type: 'text', text: 'ab' }]),
      assistant(),
    ]), 'ns', 'acct')
    const firstImage = sharedPrefixGroupKey('p', options([
      message([{ type: 'image', data: 'AA', mediaType: 'image/png' }]),
      assistant(),
    ]), 'ns', 'acct')
    const secondImage = sharedPrefixGroupKey('p', options([
      message([{ type: 'image', data: 'BB', mediaType: 'image/png' }]),
      assistant(),
    ]), 'ns', 'acct')

    expect(split).not.toBe(joined)
    expect(firstImage).not.toBe(secondImage)
  })

  it('distinguishes omitted tool fields from empty values', () => {
    const messages = [textMessage('task')]
    const omitted = sharedPrefixGroupKey('p', options(messages, [{ name: 'alpha' }]), 'ns', 'acct')
    const emptyDescription = sharedPrefixGroupKey('p', options(messages, [{ name: 'alpha', description: '' }]), 'ns', 'acct')
    const emptyParameters = sharedPrefixGroupKey('p', options(messages, [{ name: 'alpha', parameters: {} }]), 'ns', 'acct')

    expect(new Set([omitted, emptyDescription, emptyParameters]).size).toBe(3)
  })

  it('recomputes a reused tool array after in-place changes', () => {
    const tools = [{ name: 'alpha', description: 'first', parameters: { type: 'object' } }]
    const request = options([textMessage('task')], tools)
    const before = sharedPrefixGroupKey('p', request, 'ns', 'acct')

    tools.push({ name: 'beta', description: 'second', parameters: { type: 'object' } })
    const afterPush = sharedPrefixGroupKey('p', request, 'ns', 'acct')
    tools[0]!.description = 'changed'
    const afterMutation = sharedPrefixGroupKey('p', request, 'ns', 'acct')
    const fresh = sharedPrefixGroupKey('p', options([textMessage('task')], tools.map(tool => ({ ...tool }))), 'ns', 'acct')

    expect(afterPush).not.toBe(before)
    expect(afterMutation).not.toBe(afterPush)
    expect(afterMutation).toBe(fresh)
  })

  it('recomputes a reused nested tool schema after in-place changes', () => {
    const parameters = { type: 'object', properties: { value: { type: 'string' } } }
    const tools = [{ name: 'alpha', description: 'first', parameters }]
    const request = options([textMessage('task')], tools)
    sharedPrefixGroupKey('p', request, 'ns', 'acct')

    parameters.properties.value.type = 'integer'
    const mutated = sharedPrefixGroupKey('p', request, 'ns', 'acct')
    const fresh = sharedPrefixGroupKey('p', options([textMessage('task')], structuredClone(tools)), 'ns', 'acct')

    expect(mutated).toBe(fresh)
  })

  it('fails closed without reading tool field accessors', () => {
    let description = 'first'
    let reads = 0
    const parameters = Object.freeze({ type: 'object' })
    const tool = Object.freeze({
      name: 'alpha',
      get description(): string {
        reads += 1
        return description
      },
      parameters,
    })
    const tools = Object.freeze([tool])
    const request = options([textMessage('task')], tools)
    sharedPrefixGroupKey('p', request, 'ns', 'acct')

    description = 'changed'
    const mutated = sharedPrefixGroupKey('p', request, 'ns', 'acct')
    expect(mutated).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('does not reuse a cached hash after a JSON prototype hook appears', () => {
    const parameters = Object.freeze({ type: 'object' })
    const tools = Object.freeze([Object.freeze({ name: 'alpha', description: 'first', parameters })])
    const request = options([textMessage('task')], tools)
    sharedPrefixGroupKey('p', request, 'ns', 'acct')
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON')

    try {
      Object.defineProperty(Object.prototype, 'toJSON', {
        value(): string { return 'prototype-hook' },
        configurable: true,
        writable: true,
      })
      const hooked = sharedPrefixGroupKey('p', request, 'ns', 'acct')
      const fresh = sharedPrefixGroupKey('p', options([textMessage('task')], [{ name: 'alpha', description: 'first', parameters }]), 'ns', 'acct')
      expect(hooked).toBe(fresh)
    } finally {
      if (original === undefined) delete (Object.prototype as { toJSON?: unknown }).toJSON
      else Object.defineProperty(Object.prototype, 'toJSON', original)
    }
  })

  it('keeps safety checks stable when hasOwnProperty is replaced later', () => {
    const parameters = Object.freeze({ type: 'object', properties: Object.freeze({ value: Object.freeze({ type: 'string' }) }) })
    const tools = Object.freeze([Object.freeze({ name: 'alpha', description: 'first', parameters })])
    const request = options([textMessage('task')], tools)
    const clean = sharedPrefixGroupKey('p', request, 'ns', 'acct')
    const original = Object.prototype.hasOwnProperty

    try {
      Object.prototype.hasOwnProperty = (() => false) as typeof original
      const replaced = sharedPrefixGroupKey('p', request, 'ns', 'acct')
      const fresh = sharedPrefixGroupKey('p', options([textMessage('task')], [{ name: 'alpha', description: 'first', parameters }]), 'ns', 'acct')
      expect(replaced).toBe(clean)
      expect(replaced).toBe(fresh)
    } finally {
      Object.prototype.hasOwnProperty = original
    }
  })

  it('keeps classification stable when Array.isArray is replaced later', () => {
    const first = textMessage('<system-reminder>\nThe following workspace instructions\nA\n</system-reminder>', 'agent-instructions')
    const second = textMessage('<system-reminder>\nThe following workspace instructions\nB\n</system-reminder>', 'agent-instructions')
    const original = Array.isArray
    let replacedFirst: string | undefined
    let replacedSecond: string | undefined

    try {
      Array.isArray = (() => true) as unknown as typeof original
      replacedFirst = sharedPrefixGroupKey('p', options([first, assistant()]), 'ns', 'acct')
      replacedSecond = sharedPrefixGroupKey('p', options([second, assistant()]), 'ns', 'acct')
    } finally {
      Array.isArray = original
    }

    expect(replacedFirst).toBeDefined()
    expect(replacedSecond).toBeDefined()
    expect(replacedSecond).not.toBe(replacedFirst)
  })

  it('fails closed for own toJSON hooks on tools, schemas, and arrays', () => {
    let version = 'one'
    const objectParameters: Record<string, unknown> = { type: 'object' }
    Object.defineProperty(objectParameters, 'toJSON', {
      value: () => ({ type: 'object', version }),
      enumerable: false,
    })
    const arrayParameters: unknown[] = [{ type: 'object' }]
    Object.defineProperty(arrayParameters, 'toJSON', {
      value: () => ({ version }),
      enumerable: true,
    })
    const tool: Record<string, unknown> = { name: 'alpha', description: 'first', parameters: Object.freeze(objectParameters) }
    Object.defineProperty(tool, 'toJSON', { value: () => ({ name: 'hooked' }), enumerable: false })
    const tools: unknown[] = [Object.freeze(tool)]
    Object.defineProperty(tools, 'toJSON', { value: () => [], enumerable: false })
    const hookedTool: Record<string, unknown> = { name: 'alpha', description: 'first', parameters: {} }
    Object.defineProperty(hookedTool, 'toJSON', { value: () => ({ name: 'hooked' }), enumerable: false })
    const customArray: unknown[] = ['one']
    Object.setPrototypeOf(customArray, { toJSON: () => [version] })
    const customTools: unknown[] = [{ name: 'alpha', parameters: {} }]
    Object.setPrototypeOf(customTools, { toJSON: () => [] })
    const customMessages: Message[] = [textMessage('task')]
    Object.setPrototypeOf(customMessages, { toJSON: () => [] })
    const hiddenHook = new Proxy(Object.freeze(['one']), {
      get(target, property, receiver): unknown {
        if (property === 'toJSON') return () => [version]
        return Reflect.get(target, property, receiver)
      },
      getOwnPropertyDescriptor(target, property): PropertyDescriptor | undefined {
        if (property === 'toJSON') return undefined
        return Reflect.getOwnPropertyDescriptor(target, property)
      },
    })

    expect(sharedPrefixGroupKey('p', options([textMessage('task')], tools), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], [Object.freeze(hookedTool)]), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], [{ name: 'alpha', parameters: Object.freeze(arrayParameters) }]), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], [{ name: 'alpha', parameters: { enum: customArray } }]), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], customTools), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options(customMessages), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], [{ name: 'alpha', parameters: { enum: hiddenHook } }]), 'ns', 'acct')).toBeUndefined()
    version = 'two'
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], [{ name: 'alpha', parameters: Object.freeze(objectParameters) }]), 'ns', 'acct')).toBeUndefined()
  })

  it('fails closed for sparse and accessor-backed parameter arrays', () => {
    const sparse: unknown[] = []
    sparse.length = 1
    const sparseTools = [Object.freeze({ name: 'alpha', description: 'first', parameters: Object.freeze(sparse) })]
    const accessor: unknown[] = []
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      get(): never { throw new Error('array-index-accessor') },
    })
    const accessorTools = [Object.freeze({ name: 'alpha', description: 'first', parameters: Object.freeze(accessor) })]

    expect(sharedPrefixGroupKey('p', options([textMessage('task')], sparseTools), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], accessorTools), 'ns', 'acct')).toBeUndefined()
  })

  it('bounds cyclic tool prototypes and throwing content accessors', () => {
    let tool: { name: string; description?: string; parameters?: unknown }
    tool = new Proxy({ name: 'alpha' }, { getPrototypeOf: () => tool })
    const throwing = {
      get type(): never { throw new Error('getter exploded') },
    }
    const message = { role: 'user', content: [throwing] } as unknown as Message

    expect(() => sharedPrefixGroupKey('p', options([textMessage('task')], [tool]), 'ns', 'acct')).not.toThrow()
    expect(sharedPrefixGroupKey('p', options([message]), 'ns', 'acct')).toBeUndefined()
  })

  it('keeps ordering stable for nested tool-result Proxy content', () => {
    let skill = true
    const nested = new Proxy([{ type: 'text', text: 'ordinary task' }], {
      get(target, property, receiver): unknown {
        if (property === '0') {
          return skill
            ? { type: 'text', text: '<system-reminder>\nA skill is a reusable set of task-specific instructions.\nX\n</system-reminder>' }
            : { type: 'text', text: 'ordinary task' }
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const carrier = {
      role: 'user',
      content: [{ type: 'tool-result', content: nested }],
    } as unknown as Message
    const request = options([textMessage('dynamic task'), carrier])

    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
    skill = false
    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
  })

  it('bounds wide schemas and oversized tool arrays', () => {
    const wide = Object.fromEntries(Array.from({ length: 30_001 }, (_, index) => [`key${index}`, index]))
    const tools = Array.from({ length: 30_001 }, (_, index) => ({ name: `tool${index}`, description: '', parameters: {} }))

    expect(sharedPrefixGroupKey('p', options([textMessage('task')], [{ name: 'alpha', parameters: wide }]), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([textMessage('task')], tools), 'ns', 'acct')).toBeUndefined()
  })

  it('bounds oversized message histories without copying them', () => {
    const request = options(Array.from({ length: 30_001 }, () => textMessage('task')))

    expect(sharedPrefixGroupKey('p', request, 'ns', 'acct')).toBeUndefined()
    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
  })

  it('bounds leading system-message content blocks', () => {
    const system = {
      role: 'system',
      content: Array.from({ length: 30_001 }, (_, index) => ({ type: 'text', text: `system ${index}` })),
    } as unknown as Message

    expect(sharedPrefixGroupKey('p', options([system, textMessage('task')]), 'ns', 'acct')).toBeUndefined()
  })

  it('fails closed for Proxy system messages and content arrays', () => {
    let text = 'system one'
    const content = new Proxy([{ type: 'text', text }], {
      get(target, property, receiver): unknown {
        if (property === '0') return { type: 'text', text }
        return Reflect.get(target, property, receiver)
      },
    })
    const system = { role: 'system', content } as unknown as Message
    const messageProxy = new Proxy({ role: 'system', content: [{ type: 'text', text }] }, {
      get(target, property, receiver): unknown {
        if (property === 'content') return [{ type: 'text', text }]
        return Reflect.get(target, property, receiver)
      },
    }) as unknown as Message

    expect(sharedPrefixGroupKey('p', options([system, textMessage('task')]), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', options([messageProxy, textMessage('task')]), 'ns', 'acct')).toBeUndefined()
    text = 'system two'
    expect(sharedPrefixGroupKey('p', options([system, textMessage('task')]), 'ns', 'acct')).toBeUndefined()
  })

  it('rejects top-level Proxy inputs before invoking their traps', () => {
    let traps = 0
    const trap = <T extends object>(target: T): T => new Proxy(target, {
      get(current, property, receiver): unknown {
        traps += 1
        return Reflect.get(current, property, receiver)
      },
      getPrototypeOf(current): object | null {
        traps += 1
        return Reflect.getPrototypeOf(current)
      },
      ownKeys(current): ArrayLike<string | symbol> {
        traps += 1
        return Reflect.ownKeys(current)
      },
    })
    const request = options([textMessage('task')], [{ name: 'alpha', parameters: {} }])

    expect(sharedPrefixGroupKey('p', trap(request), 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', { ...request, messages: trap(request.messages) }, 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', { ...request, tools: trap(request.tools!) }, 'ns', 'acct')).toBeUndefined()
    expect(traps).toBe(0)
  })

  it('rejects non-primitive group-key scope arguments without traps', () => {
    let traps = 0
    const namespace = new Proxy(new String('ns-one'), {
      get(target, property, receiver): unknown {
        traps += 1
        if (property === 'length') return 6
        if (property === Symbol.toPrimitive) return () => (traps % 2 === 0 ? 'ns-one' : 'ns-two')
        return Reflect.get(target, property, receiver)
      },
    })
    const request = options([textMessage('task')])

    expect(sharedPrefixGroupKey('p', request, namespace as unknown as string, 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', request, namespace as unknown as string, 'acct')).toBeUndefined()
    expect(traps).toBe(0)
  })

  it('rejects boxed model coercion hooks without reading them', () => {
    let reads = 0
    const model = new String('model-one')
    Object.defineProperty(model, Symbol.toPrimitive, {
      configurable: true,
      get(): () => string {
        reads += 1
        return () => (reads % 2 === 0 ? 'model-one' : 'model-two')
      },
    })
    const request = { ...options([textMessage('task')]), model: model as unknown as string }

    expect(sharedPrefixGroupKey('p', request, 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', request, 'ns', 'acct')).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('fails closed for stateful system-block text getters', () => {
    let reads = 0
    const block = {
      type: 'text',
      get text(): string {
        reads += 1
        return reads <= 2 ? 'system one' : 'system two'
      },
    }
    const system = { role: 'system', content: [block] } as unknown as Message

    expect(sharedPrefixGroupKey('p', options([system, textMessage('task')]), 'ns', 'acct')).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('keeps ordering stable for stateful user-block text getters', () => {
    let reads = 0
    const block = {
      type: 'text',
      get text(): string {
        reads += 1
        return reads <= 6
          ? '<system-reminder>\nA skill is a reusable set of task-specific instructions.\nX\n</system-reminder>'
          : 'ordinary task'
      },
    }
    const request = options([textMessage('dynamic task'), { role: 'user', content: [block] } as unknown as Message])

    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
    expect(reads).toBe(0)
  })

  it('fails closed for stateful message role getters', () => {
    let reads = 0
    const message = {
      get role(): string {
        reads += 1
        return reads === 1 ? 'system' : 'user'
      },
      content: 'task',
    } as unknown as Message
    const request = options([message])

    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
    expect(sharedPrefixGroupKey('p', request, 'ns', 'acct')).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('ignores inherited stateful source kind getters', () => {
    let reads = 0
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'kind')
    const dynamic = textMessage('dynamic task')
    const fixed = { role: 'user', source: {}, content: 'fixed skill' } as unknown as Message
    const request = options([dynamic, fixed])
    let first: unknown
    let second: unknown

    try {
      Object.defineProperty(Object.prototype, 'kind', {
        configurable: true,
        get(): string | undefined {
          reads += 1
          return reads <= 6 ? 'skill-catalog' : undefined
        },
      })
      first = withStaticPrefixOrdering('codex-chatgpt', request)
      second = withStaticPrefixOrdering('codex-chatgpt', request)
    } finally {
      if (original === undefined) delete (Object.prototype as Record<string, unknown>).kind
      else Object.defineProperty(Object.prototype, 'kind', original)
    }

    expect(first).toBe(request)
    expect(second).toBe(request)
    expect(reads).toBe(0)
  })

  it('fails closed for stateful top-level option getters', () => {
    let reads = 0
    const request = options([textMessage('task')]) as GenerateOptions & { model: string }
    Object.defineProperty(request, 'model', {
      configurable: true,
      get(): string {
        reads += 1
        return reads === 1 ? 'm1' : 'm2'
      },
    })

    expect(sharedPrefixGroupKey('p', request, 'ns', 'acct')).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('ignores inherited stateful top-level option getters', () => {
    let reads = 0
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'model')
    const { model: _model, ...request } = options([textMessage('task')])
    let key: string | undefined

    try {
      Object.defineProperty(Object.prototype, 'model', {
        configurable: true,
        get(): string {
          reads += 1
          return reads === 1 ? 'model-one' : 'model-two'
        },
      })
      key = sharedPrefixGroupKey('p', request as unknown as GenerateOptions, 'ns', 'acct')
    } finally {
      if (original === undefined) delete (Object.prototype as Record<string, unknown>).model
      else Object.defineProperty(Object.prototype, 'model', original)
    }

    expect(key).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('rejects array accessors before iteration or key construction', () => {
    let traps = 0
    const messages = [textMessage('task')]
    Object.defineProperty(messages, Symbol.iterator, {
      configurable: true,
      get(): never {
        traps += 1
        throw new Error('iterator-getter')
      },
    })
    Object.defineProperty(messages, 'constructor', {
      configurable: true,
      get(): never {
        traps += 1
        throw new Error('constructor-getter')
      },
    })
    const request = options(messages)

    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
    expect(sharedPrefixGroupKey('p', request, 'ns', 'acct')).toBeUndefined()
    expect(traps).toBe(0)
  })

  it('rejects data-valued array iterator and constructor hooks', () => {
    let traps = 0
    const messages = [textMessage('task')]
    Object.defineProperty(messages, Symbol.iterator, {
      configurable: true,
      value(): never {
        traps += 1
        throw new Error('iterator-function')
      },
    })
    Object.defineProperty(messages, 'constructor', {
      configurable: true,
      value: {
        get [Symbol.species](): never {
          traps += 1
          throw new Error('species-getter')
        },
      },
    })
    const request = options(messages)

    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
    expect(sharedPrefixGroupKey('p', request, 'ns', 'acct')).toBeUndefined()
    expect(traps).toBe(0)
  })

  it('rejects nested tool-result array accessors before reading them', () => {
    let reads = 0
    const nested: unknown[] = []
    Object.defineProperty(nested, '0', {
      configurable: true,
      get(): unknown {
        reads += 1
        return { type: 'text', text: 'Progress update output language override: use Chinese' }
      },
    })
    const carrier = {
      role: 'user',
      content: [{ type: 'tool-result', content: nested }],
    } as unknown as Message
    const request = options([textMessage('dynamic task'), carrier])

    expect(withStaticPrefixOrdering('codex-chatgpt', request)).toBe(request)
    expect(reads).toBe(0)
  })

  it('rejects non-primitive ordering providers without traps', () => {
    let traps = 0
    const provider = new Proxy(new String('codex-chatgpt'), {
      get(target, property, receiver): unknown {
        traps += 1
        if (property === Symbol.toPrimitive) return () => (traps % 2 === 0 ? 'codex-chatgpt' : 'unknown')
        return Reflect.get(target, property, receiver)
      },
    })
    const request = options([textMessage('task'), language()])

    expect(withStaticPrefixOrdering(provider as unknown as string, request)).toBe(request)
    expect(withStaticPrefixOrdering(provider as unknown as string, request)).toBe(request)
    expect(traps).toBe(0)
  })

  it('rejects stateful ordering override getters without reading them', () => {
    let reads = 0
    const request = options([textMessage('task'), language()])
    const override = {} as { staticPrefix?: boolean }
    Object.defineProperty(override, 'staticPrefix', {
      configurable: true,
      get(): boolean {
        reads += 1
        return reads === 1
      },
    })

    expect(withStaticPrefixOrdering('codex-chatgpt', request, override)).toBe(request)
    expect(withStaticPrefixOrdering('codex-chatgpt', request, override)).toBe(request)
    expect(reads).toBe(0)
  })

  it('rejects Proxy ordering options before invoking traps', () => {
    let traps = 0
    const request = options([textMessage('task')])
    const counting = new Proxy(request, {
      get(target, property, receiver): unknown {
        traps += 1
        return Reflect.get(target, property, receiver)
      },
    })
    const throwing = new Proxy(request, {
      get(): never {
        traps += 1
        throw new Error('options-get-trap')
      },
    })

    expect(withStaticPrefixOrdering('codex-chatgpt', counting)).toBe(counting)
    expect(withStaticPrefixOrdering('codex-chatgpt', throwing)).toBe(throwing)
    expect(traps).toBe(0)
  })

  it('bounds cyclic tool-result content without failing the request', () => {
    const cyclic: unknown[] = []
    cyclic.push({ type: 'tool-result', content: cyclic })
    const message = { role: 'user', content: cyclic } as unknown as Message

    expect(() => sharedPrefixGroupKey('p', options([message]), 'ns', 'acct')).not.toThrow()
  })

  it('fails closed when the static-prefix traversal budget is exhausted', () => {
    const large = (tail: string): Message => ({
      role: 'user',
      source: { kind: 'agent-instructions' },
      content: [
        ...Array.from({ length: 30_001 }, () => ({ type: 'image', data: 'AA', mediaType: 'image/png' })),
        { type: 'text', text: tail },
      ],
    } as unknown as Message)
    const first = options([large('A'), assistant()])
    const second = options([large('B'), assistant()])

    expect(sharedPrefixGroupKey('p', first, 'ns', 'acct')).toBeUndefined()
    expect(sharedPrefixGroupKey('p', second, 'ns', 'acct')).toBeUndefined()
    expect(withStaticPrefixOrdering('codex-chatgpt', first)).toBe(first)
  })

  it('bounds deep acyclic tool-result content without overflowing the stack', () => {
    let content: unknown[] = [{ type: 'text', text: 'deep' }]
    for (let depth = 0; depth < 20_000; depth += 1) content = [{ type: 'tool-result', content }]
    const message = { role: 'user', content } as unknown as Message

    expect(() => sharedPrefixGroupKey('p', options([message]), 'ns', 'acct')).not.toThrow()
  })

  it('validates deeply frozen tool schemas without overflowing the stack', () => {
    let parameters: Record<string, unknown> = Object.freeze({ leaf: 'first' })
    let mutable: Record<string, unknown> | undefined
    for (let depth = 0; depth < 4_000; depth += 1) {
      const next: Record<string, unknown> = { nested: parameters }
      if (depth === 2_000) mutable = next
      else Object.freeze(next)
      parameters = next
    }
    const tools = Object.freeze([Object.freeze({ name: 'alpha', description: 'first', parameters })])
    const request = options([textMessage('task')], tools)
    const before = sharedPrefixGroupKey('p', request, 'ns', 'acct')
    mutable!.nested = { leaf: 'second' }
    const after = sharedPrefixGroupKey('p', request, 'ns', 'acct')

    expect(before).toBeDefined()
    expect(after).toBeDefined()
    expect(after).not.toBe(before)
  })
})
