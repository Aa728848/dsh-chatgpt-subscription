import {describe,expect,it,vi} from 'vitest'
import type {AwsQuickOutpost} from '../../../src/host/providers/aws-quick/outpost.ts'
import type {QuickStreamEvent} from '../../../src/host/providers/aws-quick/client.ts'
const {sockets}=vi.hoisted(()=>({sockets:[] as Array<{readyState:number;sent:unknown[];onopen?:()=>void;onmessage?:(event:{data:string})=>void;emit(value:unknown):void}>}))
vi.mock('undici',()=>({WebSocket:class{
 static readonly CONNECTING=0;static readonly OPEN=1
 readyState=0;sent:unknown[]=[];onopen?:()=>void;onmessage?:(event:{data:string})=>void;onerror?:()=>void;onclose?:()=>void;binaryType=''
 constructor(){sockets.push(this);queueMicrotask(()=>{this.readyState=1;this.onopen?.()})}
 send(data:unknown):void{this.sent.push(data)}
 emit(value:unknown):void{this.onmessage?.({data:JSON.stringify(value)})}
 close():void{this.readyState=3}
}}))
import {QuickConnection} from '../../../src/host/providers/aws-quick/client.ts'
const outpost={session:async()=>({wsHost:'cell.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev',wsPath:'/streaming/quickwork-chat-bidirectional-stream',provider:'social',actorArn:'actor',jwt:'token',surface:'QUICK_WORK_DESKTOP_WINDOWS',appVersion:'1.2.4660'})} as unknown as AwsQuickOutpost
async function flush():Promise<void>{await Promise.resolve();await Promise.resolve()}
describe('AWS Quick connection final text',()=>{
 it('carries text_complete through message_complete even when deltas omit decision markup',async()=>{
  const opening=QuickConnection.open({outpost,threadId:'thread-1'})
  await vi.waitFor(()=>expect(sockets[0]?.readyState).toBe(1));await flush()
  const finalText='接下来怎么做？\n<decision question="继续?"><option>继续</option><option>停止</option></decision>'
  sockets[0].emit({type:'connected',payload:{user:{}}});const connection=await opening
  const received:(Promise<QuickStreamEvent[]>)=(async()=>{const out:QuickStreamEvent[]=[];for await(const event of connection.events())out.push(event);return out})()
  sockets[0].emit({type:'text_delta',payload:{delta:'接下来怎么做？\n'}});await flush()
  sockets[0].emit({type:'text_complete',payload:{text:finalText}});await flush()
  sockets[0].emit({type:'message_complete',payload:{}})
  await expect(received).resolves.toEqual([{kind:'text',delta:'接下来怎么做？\n'},{kind:'done',reason:'stop',text:finalText}])
  connection.close()
 })
 it('proxies Quick schema discovery to the outpost and returns its structured tool_result',async()=>{
  const schema={schemas:{mcp__dsh_quick:{dsh_quick__code_run:{type:'object',properties:{code:{type:'string'}}}}}}
  const invokeTool=vi.fn(async()=>schema)
  const localOutpost={session:async()=>({wsHost:'cell.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev',wsPath:'/streaming/quickwork-chat-bidirectional-stream',provider:'social',actorArn:'actor',jwt:'token',surface:'QUICK_WORK_DESKTOP_WINDOWS',appVersion:'1.2.4760'}),invokeTool} as unknown as AwsQuickOutpost
  const opening=QuickConnection.open({outpost:localOutpost,threadId:'thread-schema'})
  await vi.waitFor(()=>expect(sockets[1]?.readyState).toBe(1));await flush()
  sockets[1].emit({type:'connected',payload:{user:{}}})
  const connection=await opening
  const events=connection.events()[Symbol.asyncIterator]()
  sockets[1].emit({type:'tool_call',payload:{tool_call_id:'schema-1',tool_name:'fetch_tool_schemas',timeout_ms:30000,arguments:{params:{arguments:{connector_ids:['mcp__dsh_quick']}}}}})
  const event=await events.next();expect(event.value).toMatchObject({kind:'tool-call',call:{id:'schema-1',name:'fetch_tool_schemas',timeoutMs:30000}})
  if(event.value?.kind!=='tool-call')throw new Error('expected a tool-call event')
  await connection.answerOutpostTool(event.value.call)
  const sentToolResult=()=>sockets[1].sent.map((data)=>{const outer=JSON.parse(Buffer.from(data as Uint8Array).toString('utf8'));return JSON.parse(Buffer.from(outer.payload.payload,'base64').toString('utf8'))}).find((message)=>message.type==='tool_result')
  await vi.waitFor(()=>expect(sentToolResult()).toEqual({type:'tool_result',payload:{tool_call_id:'schema-1',result:schema,error:null}}))
  expect(invokeTool).toHaveBeenCalledWith('fetch_tool_schemas',{connector_ids:['mcp__dsh_quick']},{toolCallId:'schema-1',timeoutMs:30000})
  connection.close()
 })
})
