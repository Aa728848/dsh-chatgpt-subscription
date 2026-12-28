import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ModelRequestStore } from '../../src/host/runtime/compact-after-turn/model-requests.ts'

let home: string
let file: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-model-requests-'))
  file = join(home, 'choices.json')
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

it('persists only explicit choices and follows the nearest live ancestor before the global setting', async () => {
  let enabled = true
  const parents = new Map([['child', 'middle'], ['middle', 'root']])
  const open = () => new ModelRequestStore(() => enabled, id => parents.get(id), file)
  const store = open()
  await store.hydrate()
  expect(store.state('child')).toEqual({ enabled: true, source: 'global' })
  await store.update('root', false)
  expect(store.state('child')).toEqual({ enabled: false, source: 'ancestor' })
  expect(store.state('unlisted', 'root')).toEqual({ enabled: false, source: 'ancestor' })
  await Promise.all([store.update('middle', true), store.update('other', false)])
  enabled = false
  expect(store.state('child')).toEqual({ enabled: true, source: 'ancestor' })
  expect(store.state('fresh')).toEqual({ enabled: false, source: 'global' })
  await store.update('child', false)
  enabled = true
  const restarted = open()
  await restarted.hydrate()
  expect(restarted.state('fresh')).toEqual({ enabled: true, source: 'global' })
  expect(restarted.state('child')).toEqual({ enabled: false, source: 'session' })
  expect(restarted.state('middle')).toEqual({ enabled: true, source: 'session' })
  expect(restarted.state('other')).toEqual({ enabled: false, source: 'session' })
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
})

it('keeps the last 512 choices and tolerates missing or cyclic lineage', async () => {
  const sessions = Array.from({ length: 512 }, (_, i) => ({ sessionId: `s${i}`, enabled: false }))
  await writeFile(file, JSON.stringify({ sessions }))
  const store = new ModelRequestStore(() => true, id => {
    if (id === 'missing') throw new Error('no registry')
    return id
  }, file)
  await store.update('s511', true)
  await store.update('new', false)
  expect(store.state('new').enabled).toBe(false)
  expect(store.state('s511')).toEqual({ enabled: true, source: 'session' })
  expect(store.state('s510').source).toBe('global')
  expect(store.state('missing').source).toBe('global')
})

it.each(['{', '{"sessions":[{"sessionId":"s1","enabled":"false"}]}'])('ignores a corrupt choices file: %s', async body => {
  await writeFile(file, body)
  const store = new ModelRequestStore(() => false, () => undefined, file)
  await store.hydrate()
  expect(store.state('s1')).toEqual({ enabled: false, source: 'global' })
})
