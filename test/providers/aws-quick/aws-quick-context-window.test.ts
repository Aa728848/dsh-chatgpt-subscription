import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {describe,expect,it} from 'vitest'
import type {StreamChunk} from '@deepseek-ai/dsh-llm'
import {AwsQuickAdapter} from '../../../src/host/providers/aws-quick/adapter.ts'
import {AwsQuickSettingsStore,parseAwsQuickSettings} from '../../../src/host/providers/aws-quick/settings.ts'
import {resolveDshCompactionCeiling} from '../../../src/host/runtime/compaction-gate.ts'
import {quickModelsWithContext} from '../../../src/host/providers/aws-quick/types.ts'
import type {AwsQuickOutpost} from '../../../src/host/providers/aws-quick/outpost.ts'
import type {QuickConnection,QuickStreamEvent} from '../../../src/host/providers/aws-quick/client.ts'
const outpost={dispose:async()=>undefined} as unknown as AwsQuickOutpost
function connection(events:QuickStreamEvent[]):QuickConnection{return{sendUser:()=>undefined,setSignal:()=>undefined,setActivity:()=>undefined,events:async function*(){for(const event of events)yield event},answerTool:()=>undefined,close:()=>undefined} as unknown as QuickConnection}
function usageEvent(model:string,contextWindow:number,resolvedModelId:string,recordedAt:number):QuickStreamEvent{return{kind:'generation-done',usage:{inputTokens:12,outputTokens:3,diagnostic:{inputTokens:12,outputTokens:3,model,resolvedModelId,contextWindow,recordedAt}} as never}}
function request(model:string,sessionId:string):Record<string,unknown>{return{model,sessionId,messages:[{role:'user',content:[{type:'text',text:'hi'}]}]}}
async function collect(stream:AsyncIterable<StreamChunk>):Promise<StreamChunk[]>{const chunks:StreamChunk[]=[];for await(const chunk of stream)chunks.push(chunk);return chunks}
async function cleanup(file:string):Promise<void>{await fs.unlink(file).catch(()=>undefined);await fs.rmdir(path.dirname(file)).catch(()=>undefined)}
describe('AWS Quick observed context windows',()=>{
 it('adopts upstream telemetry per mode, notifies only on change, and survives restart',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-context-')),'settings.json')
  try{
   let opens=0;let updates=0
   const events:QuickStreamEvent[][]=[
    [{kind:'text',delta:'smart ok'},usageEvent('smart',1_000_000,'us.anthropic.claude-sonnet-5',100),{kind:'done',reason:'stop'}],
    [{kind:'text',delta:'smart again'},usageEvent('smart',1_000_000,'us.anthropic.claude-sonnet-5',101),{kind:'done',reason:'stop'}],
    [{kind:'text',delta:'balanced ok'},usageEvent('balanced',200_000,'us.anthropic.test-balanced',102),{kind:'done',reason:'stop'}],
   ]
   const store=new AwsQuickSettingsStore(file)
   const adapter=new AwsQuickAdapter({settings:store,outpost,onModelsUpdated:()=>{updates++},openConnection:async()=>{const next=events[opens];opens++;if(!next)throw new Error('unexpected connection');return connection(next)}})
   expect((await adapter.resolveModel('aws-quick','quick-smart')).context?.contextWindow).toBe(131_072)
   const smart=await collect(adapter.stream(request('quick-smart','smart-1') as never))
   expect(smart.some((chunk)=>chunk.type==='usage')).toBe(true)
   expect(updates).toBe(1)
   expect((await adapter.resolveModel('aws-quick','quick-smart')).context?.contextWindow).toBe(1_000_000)
   expect((await adapter.resolveModel('aws-quick','quick-balanced')).context?.contextWindow).toBe(131_072)
   expect((await adapter.resolveModel('aws-quick','quick-fast')).context?.contextWindow).toBe(131_072)
   expect((await store.read()).lastUsage).toMatchObject({model:'smart',resolvedModelId:'us.anthropic.claude-sonnet-5',contextWindow:1_000_000})
   await collect(adapter.stream(request('quick-smart','smart-2') as never))
   expect(updates).toBe(1)
   await collect(adapter.stream(request('quick-balanced','balanced-1') as never))
   expect(updates).toBe(2)
   expect((await adapter.resolveModel('aws-quick','quick-balanced')).context?.contextWindow).toBe(200_000)
   expect((await adapter.resolveModel('aws-quick','quick-smart')).context?.contextWindow).toBe(1_000_000)
   expect((await adapter.resolveModel('aws-quick','quick-fast')).context?.contextWindow).toBe(131_072)
   expect((await adapter.resolveModel('aws-quick','quick-unlisted')).context?.contextWindow).toBe(131_072)
   expect(quickModelsWithContext((await store.read()).observedContextWindows).map((model)=>[model.id,model.contextWindow])).toEqual([['quick-fast',131_072],['quick-balanced',200_000],['quick-smart',1_000_000]])
   const restartedStore=new AwsQuickSettingsStore(file)
   const restarted=new AwsQuickAdapter({settings:restartedStore,outpost,openConnection:async()=>{throw new Error('must not connect')}})
   expect((await restarted.resolveModel('aws-quick','quick-smart')).context?.contextWindow).toBe(1_000_000)
   expect((await restarted.resolveModel('aws-quick','quick-balanced')).context?.contextWindow).toBe(200_000)
   await restartedStore.recordUsage('smart',{inputTokens:1,outputTokens:1,contextWindow:900_000,model:'smart',recordedAt:103})
   expect((await restarted.resolveModel('aws-quick','quick-smart')).context?.contextWindow).toBe(900_000)
   expect((await restarted.resolveModel('aws-quick','quick-balanced')).context?.contextWindow).toBe(200_000)
   await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('turns the migrated 1M Smart window into an 800k DSH compaction ceiling',()=>{
  const settings=parseAwsQuickSettings({lastUsage:{inputTokens:2,outputTokens:3,recordedAt:100,model:'smart',resolvedModelId:'us.anthropic.claude-sonnet-5',contextWindow:1_000_000}})
  const models=quickModelsWithContext(settings.observedContextWindows)
  expect(models.find((model)=>model.id==='quick-smart')?.contextWindow).toBe(1_000_000)
  expect(models.find((model)=>model.id==='quick-fast')?.contextWindow).toBe(131_072)
  expect(resolveDshCompactionCeiling({contextWindow:models.find((model)=>model.id==='quick-smart')!.contextWindow})).toBe(800_000)
  expect(resolveDshCompactionCeiling({contextWindow:models.find((model)=>model.id==='quick-fast')!.contextWindow})).toBe(131_072-65_536)
 })
})
