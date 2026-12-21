import {describe,expect,it} from 'vitest'
import {AwsQuickVirtualToolBridge,virtualToolAlias} from '../../../src/host/providers/aws-quick/virtual-tool-bridge.ts'
import type {AwsQuickOutpost} from '../../../src/host/providers/aws-quick/outpost.ts'
function outpost(){const state={registered:[] as {outpostId:string;name:string;capabilities:any[]}[],unregistered:[] as string[]};return{state,outpost:{session:async()=>({tenantUrl:'https://cell.enterprise.quick.aws.com'}),putVirtualOutpost:async(_session:unknown,outpostId:string,name:string,capabilities:any[])=>{state.registered.push({outpostId,name,capabilities})},unregisterVirtualOutpost:async(_session:unknown,outpostId:string)=>{state.unregistered.push(outpostId)}} as unknown as AwsQuickOutpost}}
const tools=[{name:'read',description:'Read a file',parameters:{type:'object',properties:{path:{type:'string'}}}},{name:'mcp__dsh_quick__bash',description:'Run shell',parameters:{type:'object',properties:{command:{type:'string'}}}}]
describe('AWS Quick virtual outpost tool bridge',()=>{
 it('registers per-lane mcp__client_tools capabilities without Quick approval and resolves only its own aliases',async()=>{
  const primary=outpost(),lane=outpost();const bridge=new AwsQuickVirtualToolBridge(primary.outpost)
  const first=await bridge.ensure(tools as never,primary.outpost);const again=await bridge.ensure(tools as never,primary.outpost);const external=await bridge.ensure(tools as never,lane.outpost)
  expect(first).toBe(again);expect(first.transport).toBe('virtual');expect(first.preloadSkills).toEqual(['client_tools']);expect(first.outpostId).not.toBe(external.outpostId)
  expect(bridge.status().state).toBe('ready');expect(primary.state.registered).toHaveLength(1);expect(lane.state.registered).toHaveLength(1)
  const reg=primary.state.registered[0];expect(reg.outpostId).toBe(first.outpostId);expect(reg.name).toMatch(/^device [0-9a-f]{16}$/);expect(reg.capabilities).toEqual([expect.objectContaining({name:'mcp__client_tools',description:expect.any(String),tools:expect.arrayContaining([expect.objectContaining({name:virtualToolAlias('read'),inputSchema:tools[0].parameters,isReadTool:false})])})])
  const alias=virtualToolAlias('read');const model=reg.name.replace(/ /g,'_')+'_'+alias
  for(const name of ['read',alias,model,'mcp__client_tools__'+alias,'mcp__client_tools_'+alias,reg.name.replace(/ /g,'_')+'__'+alias])expect(first.resolve(name)).toBe('read')
  expect(first.resolve('mcp__client_tools__'+virtualToolAlias('mcp__dsh_quick__bash'))).toBe('mcp__dsh_quick__bash')
  expect(first.resolve('device_0123456789abcdef_'+alias)).toBeNull();expect(first.resolve('other')).toBeNull()
  bridge.track({id:'call-1',name:'read',argumentsText:'{}'});bridge.settle('call-1',[]);
  await bridge.dispose();expect(primary.state.unregistered).toEqual([first.outpostId]);expect(lane.state.unregistered).toEqual([external.outpostId]);expect(bridge.status().state).toBe('not_initialized')
 })
 it('keeps write/edit/apply_patch in the advertised catalog when more than 128 tools are available',async()=>{
  const primary=outpost();const bridge=new AwsQuickVirtualToolBridge(primary.outpost)
  const filler=Array.from({length:128},(_,i)=>({name:`mcp_extra_${i}`,description:'Extra tool',parameters:{type:'object',properties:{}}}))
  const writers=['write','edit','apply_patch'].map((name)=>({name,description:`Use ${name}`,parameters:{type:'object',properties:{}}}))
  const catalog=await bridge.ensure([...filler,...writers] as never,primary.outpost)
  const advertised=primary.state.registered[0].capabilities[0].tools.map((tool:{name:string})=>tool.name)
  for(const name of ['write','edit','apply_patch'])expect(advertised).toContain(virtualToolAlias(name))
  const device=primary.state.registered[0].name.replace(/ /g,'_')
  expect(catalog.resolve('mcp__client_tools__'+virtualToolAlias('write'))).toBe('write')
  expect(catalog.resolve(device+'_'+virtualToolAlias('apply_patch'))).toBe('apply_patch')
  expect(catalog.resolve('mcp__client_tools__'+virtualToolAlias('mcp_extra_124'))).toBe('mcp_extra_124')
  expect(catalog.resolve('mcp__client_tools__'+virtualToolAlias('mcp_extra_127'))).toBeNull()
  await bridge.dispose()
 })
 it('changes virtual registration when schemas change and retries after a failed registration',async()=>{
  const primary=outpost();const bridge=new AwsQuickVirtualToolBridge(primary.outpost);const a=await bridge.ensure([tools[0]] as never,primary.outpost);const b=await bridge.ensure([{...tools[0],description:'Changed'} ] as never,primary.outpost);expect(a.outpostId).not.toBe(b.outpostId);expect(primary.state.registered).toHaveLength(2);await bridge.dispose();expect(primary.state.unregistered.sort()).toEqual([a.outpostId,b.outpostId].sort())
  const failing={...primary.outpost,putVirtualOutpost:async()=>{throw Object.assign(new Error('denied'),{status:403})}} as unknown as AwsQuickOutpost
  let attempts=0;const target={session:async()=>({}),putVirtualOutpost:async()=>{attempts++;if(attempts===1)throw Object.assign(new Error('temporary'),{status:503})},unregisterVirtualOutpost:async()=>{}} as unknown as AwsQuickOutpost
  const retry=new AwsQuickVirtualToolBridge(target);await expect(retry.ensure(tools as never,target)).rejects.toThrow('temporary');expect(retry.status()).toMatchObject({state:'error'});await expect(retry.ensure(tools as never,target)).resolves.toMatchObject({transport:'virtual'});expect(attempts).toBe(2);await retry.dispose();void failing
 })
 it('isolates the same account and tool catalog between DSH sessions',async()=>{
  const primary=outpost();const bridge=new AwsQuickVirtualToolBridge(primary.outpost);const a=await bridge.ensure(tools as never,primary.outpost,'session-a');const b=await bridge.ensure(tools as never,primary.outpost,'session-b');expect(a.outpostId).not.toBe(b.outpostId);expect(await bridge.ensure(tools as never,primary.outpost,'session-a')).toBe(a);expect(primary.state.registered).toHaveLength(2);expect(a.resolve('mcp__client_tools__'+virtualToolAlias('read'))).toBe('read');expect(b.resolve(a.resolve('mcp__client_tools__'+virtualToolAlias('read'))??'')).toBe('read');expect(a.resolve('device_0123456789abcdef_'+virtualToolAlias('read'))).toBeNull();await bridge.dispose();expect(primary.state.unregistered.sort()).toEqual([a.outpostId,b.outpostId].sort())
 })
})