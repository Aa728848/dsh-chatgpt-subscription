import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {AwsQuickSettingsStore,defaultAwsQuickSettings,parseAwsQuickSettings} from '../../../src/host/providers/aws-quick/settings.ts'
const cleanup:string[]=[]
afterEach(async()=>{for(const file of cleanup.splice(0)){await fs.unlink(file).catch(()=>undefined);await fs.rmdir(path.dirname(file)).catch(()=>undefined)}})
describe('AWS Quick settings',()=>{
 it('keeps unset and explicit empty model selections distinct',()=>{
  expect(parseAwsQuickSettings({enabledModelIds:null}).enabledModelIds).toBeNull()
  expect(parseAwsQuickSettings({enabledModelIds:[]}).enabledModelIds).toEqual([])
  expect(parseAwsQuickSettings({enabled:'bad'}).enabled).toBe(false)
  expect(defaultAwsQuickSettings().accountProvider).toBe('social')
  expect(parseAwsQuickSettings({}).toolTransport).toBe('virtual')
  expect(parseAwsQuickSettings({toolTransport:'connector'}).toolTransport).toBe('connector')
  expect(parseAwsQuickSettings({toolTransport:'unknown'}).toolTransport).toBe('virtual')
 })
 it('round-trips the production writer and reader without credentials',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-'));const file=path.join(dir,'settings.json');cleanup.push(file)
  const store=new AwsQuickSettingsStore(file)
  await store.update({accountProvider:'enterprise',region:'us-east-1',defaultMode:'smart',defaultReasoningEffort:'high',enabledModelIds:[],toolTransport:'connector'})
  const restored=await new AwsQuickSettingsStore(file).read()
  expect(restored).toMatchObject({accountProvider:'enterprise',region:'us-east-1',defaultMode:'smart',defaultReasoningEffort:'high',enabledModelIds:[],toolTransport:'connector'})
  const raw=await fs.readFile(file,'utf8');expect(raw).not.toMatch(/jwt|id_token|refresh_token|access_token/i)
 })
 it('migrates the last upstream-reported window for its own mode and rejects invalid observations',()=>{
  const parsed=parseAwsQuickSettings({lastUsage:{inputTokens:2,outputTokens:3,recordedAt:100,model:'smart',resolvedModelId:'us.anthropic.claude-sonnet-5',contextWindow:1_000_000}})
  expect(parsed.observedContextWindows).toEqual({smart:{contextWindow:1_000_000,resolvedModelId:'us.anthropic.claude-sonnet-5',observedAt:100}})
  expect(parsed.observedContextWindows.fast).toBeUndefined()
  expect(parsed.observedContextWindows.balanced).toBeUndefined()
  const explicit=parseAwsQuickSettings({observedContextWindows:{smart:{contextWindow:500_000,observedAt:200}},lastUsage:{inputTokens:1,outputTokens:1,recordedAt:100,model:'smart',contextWindow:1_000_000}})
  expect(explicit.observedContextWindows.smart?.contextWindow).toBe(500_000)
  const invalid=parseAwsQuickSettings({observedContextWindows:{fast:{contextWindow:0,observedAt:1},balanced:{contextWindow:100.5,observedAt:1},smart:{contextWindow:200_000,observedAt:'later'}},lastUsage:{inputTokens:1,outputTokens:1,recordedAt:1,model:'unknown-mode',contextWindow:1_000_000}})
  expect(invalid.observedContextWindows).toEqual({})
 })
 it('serializes concurrent mode observations and accepts a later smaller window without erasing other modes',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-window-'));const file=path.join(dir,'settings.json');cleanup.push(file)
  const store=new AwsQuickSettingsStore(file)
  await Promise.all([
   store.recordUsage('smart',{inputTokens:1,outputTokens:2,contextWindow:1_000_000,model:'smart',resolvedModelId:'us.anthropic.claude-sonnet-5',recordedAt:100}),
   store.recordUsage('balanced',{inputTokens:1,outputTokens:2,contextWindow:200_000,resolvedModelId:'us.anthropic.test-balanced',recordedAt:101}),
  ])
  const restored=await new AwsQuickSettingsStore(file).read()
  expect(restored.observedContextWindows.smart).toEqual({contextWindow:1_000_000,resolvedModelId:'us.anthropic.claude-sonnet-5',observedAt:100})
  expect(restored.observedContextWindows.balanced).toEqual({contextWindow:200_000,resolvedModelId:'us.anthropic.test-balanced',observedAt:101})
  await store.recordUsage('smart',{inputTokens:1,outputTokens:2,contextWindow:500_000,model:'smart',recordedAt:102})
  await store.recordUsage('smart',{inputTokens:1,outputTokens:2,contextWindow:0,model:'smart',recordedAt:103})
  const lower=await new AwsQuickSettingsStore(file).read()
  expect(lower.observedContextWindows.smart).toEqual({contextWindow:500_000,observedAt:102})
  expect(lower.observedContextWindows.balanced?.contextWindow).toBe(200_000)
  expect(lower.observedContextWindows.fast).toBeUndefined()
 })
})
