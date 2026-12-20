import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {describe,expect,it} from 'vitest'
import type {StreamChunk} from '@deepseek-ai/dsh-llm'
import {AwsQuickAdapter,budgetQuickRequest,QUICK_MAX_REQUEST_BYTES} from '../../../src/host/providers/aws-quick/adapter.ts'
import {AwsQuickSettingsStore} from '../../../src/host/providers/aws-quick/settings.ts'
import type {AwsQuickOutpost} from '../../../src/host/providers/aws-quick/outpost.ts'
import type {QuickConnection,QuickStreamEvent} from '../../../src/host/providers/aws-quick/client.ts'
import type {AwsQuickToolBridge} from '../../../src/host/providers/aws-quick/tool-bridge.ts'
import {AwsQuickVirtualToolBridge,virtualToolAlias} from '../../../src/host/providers/aws-quick/virtual-tool-bridge.ts'
async function collect(stream:AsyncIterable<StreamChunk>):Promise<StreamChunk[]>{const out:StreamChunk[]=[];for await(const chunk of stream)out.push(chunk);return out}
function request(text:string,tools:unknown[]=[],sessionId='s'):Record<string,unknown>{return{model:'quick-balanced',sessionId,messages:[{role:'user',content:[{type:'text',text}]}],tools}}
function fakeConnection(batches:QuickStreamEvent[][]){
 const state={closed:false,answers:[] as {result:unknown;isError:boolean}[],answerIds:[] as string[],outpostCalls:[] as {name:string;argumentsText:string;timeoutMs?:number}[],sent:'',attachments:undefined as unknown,policy:undefined as unknown};let subscribed:AbortSignal|undefined;let onAbort:()=>void
 const setSignal=(signal:AbortSignal|undefined)=>{if(subscribed&&onAbort)subscribed.removeEventListener('abort',onAbort);subscribed=signal;onAbort=()=>{state.closed=true};if(signal?.aborted)onAbort();else signal?.addEventListener('abort',onAbort,{once:true})}
 return{state,connection:{sendUser:(text:string,_mode:unknown,_effort:unknown,attachments:unknown,policy:unknown)=>{state.sent=text;state.attachments=attachments;state.policy=policy},setSignal,setActivity:()=>{},events:async function*(){const events=batches.shift()??[];for(const event of events)yield event},answerTool:(_call:{id:string},result:unknown,isError=false)=>{state.answers.push({result,isError});state.answerIds.push(_call.id)},answerOutpostTool:async(call:{name:string;argumentsText:string;timeoutMs?:number})=>{state.outpostCalls.push(call)},close:()=>{state.closed=true}} as unknown as QuickConnection}
}
const outpost={dispose:async()=>{}} as unknown as AwsQuickOutpost
async function cleanup(file:string){await fs.unlink(file).catch(()=>undefined);await fs.rmdir(path.dirname(file)).catch(()=>undefined)}
describe('AWS Quick adapter',()=>{
 it('maps reasoning/text/finish and reuses the Quick thread for the next user turn',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-adapter-')),'settings.json')
  try{
   const inputs:{text:string;threadId:string}[]=[]
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,openConnection:async(input)=>{const fake=fakeConnection([[{kind:'reasoning',delta:'think'},{kind:'text',delta:'answer'},{kind:'done',reason:'stop'}]]);inputs.push({get text(){return fake.state.sent},threadId:input.threadId});return fake.connection}})
   const first=await collect(adapter.stream(request('first') as never));expect(first.map((x)=>x.type)).toEqual(['block-start','reasoning-delta','block-end','block-start','text-delta','block-end','finish']);expect(first[2]).toMatchObject({block:{text:'think'}});expect(first[5]).toMatchObject({block:{text:'answer'}})
   const second=request('next') as {messages:Record<string,unknown>[]};second.messages=[{role:'user',content:[{type:'text',text:'first'}]},{role:'assistant',content:[{type:'text',text:'answer'}]},{role:'user',content:[{type:'text',text:'next'}]}]
   await collect(adapter.stream(second as never));expect(inputs[1].threadId).toBe(inputs[0].threadId);expect(inputs[1].text).toBe('next');await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('continues the same Quick connection with a real DSH tool result',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-tools-')),'settings.json')
  try{
   const tool={name:'read',description:'Read file',parameters:{type:'object',properties:{}}}
   const first=fakeConnection([[{kind:'tool-call',call:{id:'call-1',name:'mcp__dsh_quick__read',argumentsText:'{"path":"a.ts"}'}}],[{kind:'text',delta:'done'},{kind:'done',reason:'stop'}]]);let opens=0
   const bridge={ensure:async()=>({id:'dsh-quick',fingerprint:'tools',outpostId:'official-outpost',resolve:(name:string)=>name==='mcp__dsh_quick__read'?'read':null}),track:()=>{},settle:()=>{},dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const imageRef={attachmentId:'image-1',mediaType:'image/png',bytes:4,width:1,height:1,name:'pixel.png'};const attachments={readImage:async()=>({ref:imageRef,data:Uint8Array.from([1,2,3,4])}),readImageRequest:async()=>{throw new Error('unexpected scale')}}
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,attachments:attachments as never,openConnection:async()=>{opens++;return first.connection}})
   const initial=await collect(adapter.stream(request('read a.ts',[tool]) as never));expect(initial.map((x)=>x.type)).toEqual(['block-start','tool-call-delta','block-end','finish']);expect(initial.at(-1)).toMatchObject({reason:{kind:'tool-calls'}});expect(first.state.closed).toBe(false);expect(first.state.policy).toContain('Prefer tools exposed by the DeepSeek Harness connector')
   const next=request('unused',[tool]) as {messages:Record<string,unknown>[]};next.messages=[{role:'user',content:[{type:'text',text:'read a.ts'}]},{role:'assistant',content:[{type:'tool-call',id:'call-1',name:'read',arguments:'{"path":"a.ts"}'}]},{role:'user',content:[{type:'tool-result',toolCallId:'call-1',content:[{type:'text',text:'file body'},{type:'image',attachment:imageRef}]}]}]
   const final=await collect(adapter.stream(next as never));expect(opens).toBe(1);expect(first.state.answers).toEqual([{result:[{type:'text',text:'file body'},{type:'image',data:'AQIDBA==',mimeType:'image/png'}],isError:false}]);expect(final.map((x)=>x.type)).toEqual(['block-start','text-delta','block-end','finish']);expect(first.state.closed).toBe(true);await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('forwards Quick schema discovery to its outpost instead of treating it as a DSH tool call',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-schema-')),'settings.json')
  try{
   const tool={name:'read',description:'Read file',parameters:{type:'object',properties:{}}}
   const schemaCall={kind:'tool-call' as const,call:{id:'schema-1',name:'fetch_tool_schemas',argumentsText:'{\"connector_ids\":[\"mcp__dsh_quick\"]}',timeoutMs:30000}}
   const fake=fakeConnection([[schemaCall,{kind:'text',delta:'工具已就绪'},{kind:'done',reason:'stop'}]])
   const bridge={ensure:async()=>({id:'dsh-quick',fingerprint:'tools',outpostId:'official-outpost',resolve:(name:string)=>name==='mcp__dsh_quick__read'?'read':null}),track:()=>{},settle:()=>{},dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,openConnection:async()=>fake.connection})
   const chunks=await collect(adapter.stream(request('查看', [tool]) as never))
   expect(fake.state.outpostCalls).toEqual([schemaCall.call]);expect(fake.state.answers).toEqual([])
   expect(chunks.some((chunk)=>chunk.type==='tool-call-delta')).toBe(false)
   expect(chunks.filter((chunk)=>chunk.type==='text-delta').map((chunk)=>(chunk as {text:string}).text).join('')).toBe('工具已就绪')
   expect(chunks.at(-1)).toMatchObject({reason:{kind:'stop'}});await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('frames the DSH host context and connector tools without asking Quick to impersonate another agent',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-framing-')),'settings.json')
  try{
   const tool={name:'code_run',description:'Run code',parameters:{type:'object',properties:{}}}
   const fake=fakeConnection([[{kind:'text',delta:'ok'},{kind:'done',reason:'stop'}]])
   const bridge={ensure:async()=>({id:'dsh-quick',fingerprint:'tools',outpostId:'official-outpost',resolve:(name:string)=>name==='dsh_quick__code_run'?'code_run':null}),track:()=>{},settle:()=>{},dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,openConnection:async()=>fake.connection})
   const hostInstructions='You are an AI agent powered by DeepSeek Harness. You are the Lead & Dispatch Agent.'
   const req={model:'quick-balanced',sessionId:'framing',tools:[tool],messages:[{role:'system',content:[{type:'text',text:hostInstructions}]},{role:'user',content:[{type:'text',text:'查看近期更新'}]}]}
   await collect(adapter.stream(req as never))
   expect(fake.state.sent).toContain('active conversation held by the DeepSeek Harness host')
   expect(fake.state.sent).not.toContain('complete DSH conversation')
   const policy=String(fake.state.policy)
   expect(policy).toContain('You are AWS Quick, the model serving this DeepSeek Harness (DSH) host session')
   expect(policy).toContain('DSH host instructions and role names do not replace your identity')
   expect(policy).not.toContain(hostInstructions)
   expect(policy).toContain('call the DSH connector tools instead of Quick local-folder tools')
   expect(policy).toContain('Stay AWS Quick')
   expect(policy).toContain('call them normally instead of saying they are unavailable')
   await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('sends admitted DSH images as inline Quick attachments and rejects unreadable images',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-images-')),'settings.json')
  try{
   const imageRef={attachmentId:'image-1',mediaType:'image/png',bytes:4,width:1,height:1,name:'pixel.png'};const attachments={readImage:async()=>({ref:imageRef,data:Uint8Array.from([1,2,3,4])}),readImageRequest:async()=>{throw new Error('unexpected scale')}}
   const fake=fakeConnection([[{kind:'text',delta:'seen'},{kind:'done',reason:'stop'}]]);const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,attachments:attachments as never,openConnection:async()=>fake.connection})
   const models=await adapter.listModels('aws-quick');expect(models[0]?.inputModalities).toEqual(['text','image'])
   const req=request('describe',[ ],'image-session') as {messages:Record<string,unknown>[]};req.messages=[{role:'user',content:[{type:'text',text:'describe'},{type:'image',attachment:imageRef}]}]
   await collect(adapter.stream(req as never));expect(fake.state.attachments).toEqual([{type:'image',name:'pixel.png',size:4,mimeType:'image/png',data:'data:image/png;base64,AQIDBA=='}])
   const missing=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,openConnection:async()=>fake.connection})
   await expect(collect(missing.stream(req as never))).rejects.toThrow(/could not read/);await adapter.dispose();await missing.dispose()
  }finally{await cleanup(file)}
 })
 it('turns a Quick decision card into DSH ask_user_question and answers on the same thread',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-decision-')),'settings.json')
  try{
   const ask={name:'ask_user_question',description:'Ask',parameters:{type:'object',properties:{}}}
   const bridge={ensure:async()=>({id:'dsh-quick',fingerprint:'tools',outpostId:'o',resolve:()=>null}),track:()=>{},settle:()=>{},dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const opened:{threadId:string;state:{sent:string}}[]=[]
   const batches=[[{kind:'text',delta:'Lint 已修复。\n<decision question="下一步?">'},{kind:'text',delta:'<option description="触发 CI">推送</option><option>不推送</option></decision>'},{kind:'done',reason:'stop'}],[{kind:'text',delta:'已推送'},{kind:'done',reason:'stop'}]] as QuickStreamEvent[][]
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,openConnection:async(input)=>{const fake=fakeConnection([batches.shift()!]);opened.push({threadId:input.threadId,state:fake.state});return fake.connection}})
   const first=await collect(adapter.stream(request('修复 lint',[ask]) as never))
   const text=first.filter((c)=>c.type==='text-delta').map((c)=>(c as {text:string}).text).join('');expect(text).toBe('Lint 已修复。\n');expect(text).not.toContain('<decision')
   const call=first.find((c)=>c.type==='tool-call-delta') as unknown as {id:string;name:string;argumentsDelta:string};expect(call.name).toBe('ask_user_question')
   expect(JSON.parse(call.argumentsDelta)).toEqual({questions:[{id:'q1',question:'下一步?',options:[{label:'推送',description:'触发 CI'},{label:'不推送'}]}]});expect(first.at(-1)).toMatchObject({reason:{kind:'tool-calls'}})
   const next=request('unused',[ask]) as {messages:Record<string,unknown>[]};next.messages=[{role:'user',content:[{type:'text',text:'修复 lint'}]},{role:'assistant',content:[{type:'text',text:'Lint 已修复。\n'},{type:'tool-call',id:call.id,name:'ask_user_question',arguments:call.argumentsDelta}]},{role:'user',content:[{type:'tool-result',toolCallId:call.id,content:[{type:'text',text:JSON.stringify({answers:[{id:'q1',selected:['推送']}]})}]}]}]
   await collect(adapter.stream(next as never));expect(opened[1].threadId).toBe(opened[0].threadId);expect(opened[1].state.sent).toBe('<decision_response>下一步?: 推送</decision_response>');await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('lifts decisions carried only by the final message text without duplicating streamed prose',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-final-decision-')),'settings.json')
  try{
   const ask={name:'ask_user_question',description:'Ask',parameters:{type:'object',properties:{}}}
   const bridge={ensure:async()=>({id:'dsh-quick',fingerprint:'tools',outpostId:'o',resolve:()=>null}),track:()=>{},settle:()=>{},dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const decision='<decision question="接下来怎么做?"><option description="继续验证">重新授权</option><option>先停在这里</option></decision>'
   const fake=fakeConnection([[{kind:'text',delta:'接下来怎么做？\n'},{kind:'done',reason:'stop',text:'接下来怎么做？\n'+decision}]])
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,openConnection:async()=>fake.connection})
   const chunks=await collect(adapter.stream(request('选择下一步',[ask]) as never))
   const text=chunks.filter((c)=>c.type==='text-delta').map((c)=>(c as {text:string}).text).join('')
   expect(text).toBe('接下来怎么做？\n')
   const call=chunks.find((c)=>c.type==='tool-call-delta') as unknown as {name:string;argumentsDelta:string}
   expect(call.name).toBe('ask_user_question')
   expect(JSON.parse(call.argumentsDelta)).toEqual({questions:[{id:'q1',question:'接下来怎么做?',options:[{label:'重新授权',description:'继续验证'},{label:'先停在这里'}]}]})
   expect(chunks.at(-1)).toMatchObject({reason:{kind:'tool-calls'}});await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('passes an exit_plan_mode connector call through as the native DSH tool',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-exit-plan-')),'settings.json')
  try{
   const plan={name:'exit_plan_mode',description:'Submit plan',parameters:{type:'object',properties:{}}}
   const args='{"plan":"1. Verify the protocol"}'
   const fake=fakeConnection([[{kind:'tool-call',call:{id:'plan-1',name:'mcp__dsh-quick__exit_plan_mode',argumentsText:args}}]])
   const bridge={ensure:async()=>({id:'dsh-quick',fingerprint:'tools',outpostId:'o',resolve:(name:string)=>name==='mcp__dsh-quick__exit_plan_mode'?'exit_plan_mode':null}),track:()=>{},settle:()=>{},dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,openConnection:async()=>fake.connection})
   const chunks=await collect(adapter.stream(request('submit the plan',[plan]) as never))
   expect(chunks.find((c)=>c.type==='tool-call-delta')).toMatchObject({id:'plan-1',name:'exit_plan_mode',argumentsDelta:args})
   expect(chunks.at(-1)).toMatchObject({reason:{kind:'tool-calls'}});await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('falls back to numbered text when the session offers no question tool',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-decision-text-')),'settings.json')
  try{
   const fake=fakeConnection([[{kind:'text',delta:'选一个：<decision question="模式?"><option description="快">A</option><option>B</option></decision>'},{kind:'done',reason:'stop'}]])
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,openConnection:async()=>fake.connection})
   const chunks=await collect(adapter.stream(request('q') as never));const text=chunks.filter((c)=>c.type==='text-delta').map((c)=>(c as {text:string}).text).join('')
   expect(text).toBe('选一个：\n\n**模式?**\n1. A — 快\n2. B');expect(chunks.at(-1)).toMatchObject({reason:{kind:'stop'}});expect(fake.state.policy).toContain('ask_user_question');await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('carries context DSH appended after a tool round together with the tool result',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-extra-')),'settings.json')
  try{
   const tool={name:'enter_plan_mode',description:'Plan',parameters:{type:'object',properties:{}}}
   const fake=fakeConnection([[{kind:'tool-call',call:{id:'call-p',name:'dsh_quick__enter_plan_mode',argumentsText:'{}'}}],[{kind:'text',delta:'ok'},{kind:'done',reason:'stop'}]])
   const bridge={ensure:async()=>({id:'dsh-quick',fingerprint:'tools',outpostId:'o',resolve:(name:string)=>name==='dsh_quick__enter_plan_mode'?'enter_plan_mode':null}),track:()=>{},settle:()=>{},dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,openConnection:async()=>fake.connection})
   await collect(adapter.stream(request('plan it',[tool]) as never))
   const next=request('unused',[tool]) as {messages:Record<string,unknown>[]};next.messages=[{role:'user',content:[{type:'text',text:'plan it'}]},{role:'assistant',content:[{type:'tool-call',id:'call-p',name:'enter_plan_mode',arguments:'{}'}]},{role:'user',content:[{type:'tool-result',toolCallId:'call-p',content:[{type:'text',text:'entered'}]}]},{role:'user',content:[{type:'text',text:'Plan mode is active: submit with exit_plan_mode.'}]}]
   await collect(adapter.stream(next as never));expect(fake.state.answers).toHaveLength(1);expect(fake.state.answers[0].result).toEqual([{type:'text',text:'entered'},{type:'text',text:'[DSH context added after this tool call]\nPlan mode is active: submit with exit_plan_mode.'}]);await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('rejects unsupported sampling controls without starting a connection',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-sampling-')),'settings.json')
  try{const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,openConnection:async()=>{throw new Error('must not start')}});const req=request('x');req.temperature=0.2;await expect(collect(adapter.stream(req as never))).rejects.toThrow(/cannot express.*temperature/);await adapter.dispose()}finally{await cleanup(file)}
 })
 it('omits the huge DSH host prompt from Quick custom_prompt so a short user message stays under the 64 KB limit',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-budget-')),'settings.json')
  try{
   const fake=fakeConnection([[{kind:'text',delta:'OK'},{kind:'done',reason:'stop'}]])
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,openConnection:async()=>fake.connection})
    const big='Writing code for run_code. '.repeat(4000) // ~104 KB, large enough to exceed the request budget
   const req={model:'quick-balanced',sessionId:'s',tools:[],messages:[{role:'system',content:[{type:'text',text:big}]},{role:'user',content:[{type:'text',text:'OK'}]}]}
   const chunks=await collect(adapter.stream(req as never));expect(chunks.at(-1)).toMatchObject({reason:{kind:'stop'}})
   // The latest user input is preserved verbatim, not trimmed.
   expect(fake.state.sent).toContain('OK')
   // The whole message Quick receives (customPrompt) now fits inside its limit.
   const sentPolicy=String(fake.state.policy)
   expect(Buffer.byteLength(sentPolicy,'utf8')).toBeLessThanOrEqual(QUICK_MAX_REQUEST_BYTES)
   // The tool/client policy survives; the raw DSH agent-identity block is host-only and never forwarded.
   expect(sentPolicy).toContain('To ask the user a question')
   expect(sentPolicy).toContain('You are AWS Quick, the model serving this DeepSeek Harness (DSH) host session')
   expect(sentPolicy).not.toContain('Writing code for run_code.')
   expect(sentPolicy).not.toContain('truncated to fit the AWS Quick request size limit')
   expect(sentPolicy.length).toBeLessThan(big.length)
   await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('budgets the quick request by UTF-8 bytes and keeps text+policy ahead of system context',()=>{
  const policy='POLICY:'+ 'p'.repeat(200)
  // Everything fits: untouched, no truncation.
  const fits=budgetQuickRequest({text:'hello',systemContext:'ctx',policy})
  expect(fits).toEqual({text:'hello',customPrompt:'ctx\n\n'+policy,truncated:false})
  // System context overflows: trimmed to fit, text and policy intact.
  const big='S'.repeat(70000)
  const plan=budgetQuickRequest({text:'user input',systemContext:big,policy})
  expect(plan.text).toBe('user input')
  expect(plan.truncated).toBe(true)
  expect(plan.customPrompt).toContain(policy)
  expect(plan.customPrompt).toContain('truncated to fit the AWS Quick request size limit')
  expect(Buffer.byteLength(plan.customPrompt ?? '','utf8')).toBeLessThanOrEqual(QUICK_MAX_REQUEST_BYTES-4096)
  // Transcript itself overflows: kept as a tail, still within budget.
  const hugeText='line\n'.repeat(20000)
  const tail=budgetQuickRequest({text:hugeText,systemContext:'',policy})
  expect(tail.text.startsWith('[Earlier conversation trimmed')).toBe(true)
  expect(tail.text.endsWith('line\n')).toBe(true)
  expect(Buffer.byteLength(tail.text,'utf8')+(tail.customPrompt?Buffer.byteLength(tail.customPrompt,'utf8'):0)).toBeLessThanOrEqual(QUICK_MAX_REQUEST_BYTES-4096)
  // Nothing can fit: a non-retryable, actionable error rather than a doomed send.
  expect(()=>budgetQuickRequest({text:'x'.repeat(100),systemContext:'y'.repeat(100),policy:'z'.repeat(100)},10)).toThrow(/byte limit/)
 })

 it('collects every announced native call before returning one parallel tool-calls finish and resumes all results on the same connection',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-parallel-')),'settings.json')
  try{
   const tool={name:'read',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}}}}
   const catalog={id:'dsh-quick',fingerprint:'tools',outpostId:'official-outpost',resolve:(name:string)=>name.includes('dsh_quick__')||name.includes('dsh-quick__')||name==='read'?'read':null}
   const tracked:string[]=[];const settled:string[]=[];const bridge={ensure:async()=>catalog,track:(call:{id:string})=>tracked.push(call.id),settle:(id:string)=>settled.push(id),dispose:async()=>{}} as unknown as AwsQuickToolBridge
   const usage={inputTokens:12,outputTokens:3,diagnostic:{inputTokens:12,outputTokens:3,recordedAt:1}}
   const first=fakeConnection([[
    {kind:'tool-announce',id:'call-1',name:'mcp__dsh_quick__read'},
    {kind:'tool-announce',id:'cloud-1',name:'web_search'},
    {kind:'tool-announce',id:'call-2',name:'mcp__dsh_quick__read'},
    {kind:'generation-done',usage:usage as never},
    {kind:'tool-call',call:{id:'call-1',name:'mcp__dsh_quick__read',argumentsText:'{"path":"a.ts"}'}},
    {kind:'tool-call',call:{id:'call-1',name:'mcp__dsh_quick__read',argumentsText:'{"path":"a.ts"}'}},
    {kind:'tool-call',call:{id:'call-2',name:'mcp__dsh_quick__read',argumentsText:'{"path":"b.ts"}'}},
   ],[{kind:'text',delta:'both done'},{kind:'done',reason:'stop'}]])
   let opens=0
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost,toolBridge:bridge,openConnection:async()=>{opens++;return first.connection}})
   const initial=await collect(adapter.stream(request('read both',[tool]) as never))
   expect(initial.filter((chunk)=>chunk.type==='tool-call-delta').map((chunk)=>({id:chunk.id,name:chunk.name}))).toEqual([{id:'call-1',name:'read'},{id:'call-2',name:'read'}])
   expect(initial.filter((chunk)=>chunk.type==='finish')).toEqual([{type:'finish',reason:{kind:'tool-calls'}}])
   expect(initial.filter((chunk)=>chunk.type==='usage')).toHaveLength(1)
   expect(first.state.closed).toBe(false);expect(first.state.answers).toEqual([]);expect(tracked).toEqual(['call-1','call-2'])
   const next=request('unused',[tool]) as {messages:Record<string,unknown>[]};next.messages=[{role:'user',content:[{type:'text',text:'read both'}]},{role:'assistant',content:[{type:'tool-call',id:'call-1',name:'read',arguments:'{"path":"a.ts"}'},{type:'tool-call',id:'call-2',name:'read',arguments:'{"path":"b.ts"}'}]},{role:'user',content:[{type:'tool-result',toolCallId:'call-1',content:[{type:'text',text:'A'}]},{type:'tool-result',toolCallId:'call-2',content:[{type:'text',text:'B'}]}]}]
   const final=await collect(adapter.stream(next as never))
   expect(opens).toBe(1);expect(first.state.answerIds).toEqual(['call-1','call-2']);expect(first.state.answers).toEqual([{result:[{type:'text',text:'A'}],isError:false},{result:[{type:'text',text:'B'}],isError:false}]);expect(settled).toEqual(['call-1','call-2'])
   expect(final.filter((chunk)=>chunk.type==='text-delta').map((chunk)=>chunk.text).join('')).toBe('both done')
   expect(final.at(-1)).toMatchObject({reason:{kind:'stop'}});expect(first.state.closed).toBe(true);await adapter.dispose()
  }finally{await cleanup(file)}
 })
 it('uses a virtual outpost on a pooled external account without connector approval and resumes its results',async()=>{
  const file=path.join(await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-virtual-adapter-')),'settings.json')
  try{
   const tool={name:'read',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}}}}
   const wire='mcp__client_tools__'+virtualToolAlias('read');const batches:QuickStreamEvent[][]=[[{kind:'tool-announce',id:'call-v',name:wire},{kind:'generation-done'},{kind:'tool-call',call:{id:'call-v',name:wire,argumentsText:'{"path":"x.ts"}'}}],[{kind:'text',delta:'virtual complete'},{kind:'done',reason:'stop'}]]
   const first=fakeConnection(batches);let opens=0,seenAllowExternal=false;let opened:Record<string,unknown>|undefined
   const registrations:{outpostId:string;name:string;capabilities:any[]}[]=[];const unregistered:string[]=[]
   const externalOutpost={session:async()=>({tenantUrl:'https://cell.enterprise.quick.aws.com'}),putVirtualOutpost:async(_session:unknown,outpostId:string,name:string,capabilities:any[])=>{registrations.push({outpostId,name,capabilities})},unregisterVirtualOutpost:async(_session:unknown,id:string)=>{unregistered.push(id)},dispose:async()=>{}} as unknown as AwsQuickOutpost
   const lane={id:'account-a',name:'Account A',kind:'external' as const,outpost:externalOutpost};const pool={get:async(id:string)=>id==='account-a'?lane:undefined,reserve:async(id:string)=>id==='account-a'?lane:undefined,acquire:async(flag:boolean)=>{seenAllowExternal=flag;return lane},release:()=>{},reportSuccess:()=>{},reportFailure:()=>{},dispose:async()=>{}} as unknown as import('../../../src/host/providers/aws-quick/pool.ts').AwsQuickPool
   const bridge=new AwsQuickVirtualToolBridge({dispose:async()=>{}} as unknown as AwsQuickOutpost)
   const adapter=new AwsQuickAdapter({settings:new AwsQuickSettingsStore(file),outpost:{dispose:async()=>{}} as unknown as AwsQuickOutpost,toolBridge:bridge,pool,openConnection:async(input)=>{opens++;opened=input as unknown as Record<string,unknown>;return first.connection}})
   const initial=await collect(adapter.stream(request('read x.ts',[tool],'virtual-session') as never));expect(seenAllowExternal).toBe(true);expect(registrations).toHaveLength(1);expect(opened?.outpostId).toBe(registrations[0].outpostId);expect(opened?.preloadSkills).toEqual(['client_tools']);expect(opened?.skipCapabilities).toBe(true);expect(opened?.preApprovedTools).toBeUndefined();expect(first.state.policy).toContain('mcp__client_tools');expect(first.state.policy).not.toContain('enabled DeepSeek Harness connector');expect(initial.find((chunk)=>chunk.type==='tool-call-delta')).toMatchObject({name:'read'});expect(initial.at(-1)).toMatchObject({reason:{kind:'tool-calls'}})
   const next=request('unused',[tool],'virtual-session') as {messages:Record<string,unknown>[]};next.messages=[{role:'user',content:[{type:'text',text:'read x.ts'}]},{role:'assistant',content:[{type:'tool-call',id:'call-v',name:'read',arguments:'{"path":"x.ts"}'}]},{role:'user',content:[{type:'tool-result',toolCallId:'call-v',content:[{type:'text',text:'virtual file'}]}]}]
   const final=await collect(adapter.stream(next as never));expect(opens).toBe(1);expect(first.state.answers).toEqual([{result:[{type:'text',text:'virtual file'}],isError:false}]);expect(final.at(-1)).toMatchObject({reason:{kind:'stop'}});await adapter.dispose();expect(unregistered).toEqual([registrations[0].outpostId])
  }finally{await cleanup(file)}
 })
})