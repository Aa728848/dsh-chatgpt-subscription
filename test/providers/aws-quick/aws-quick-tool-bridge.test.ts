import fs from 'node:fs/promises'
import type {RequestListener,Server} from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {describe,expect,it,vi} from 'vitest'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {AwsQuickToolBridge,resolveQuickNode} from '../../../src/host/providers/aws-quick/tool-bridge.ts'
import type {AwsQuickOutpost} from '../../../src/host/providers/aws-quick/outpost.ts'
describe('AWS Quick stdio tool bridge',()=>{
 it('publishes DSH schemas through a real stdio MCP client and uses a stable named connector',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-stdio-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  const calls:{action:string;body:Record<string,unknown>}[]=[]
  let registered=false
  const outpost={
   mcp:async(action:string,body:Record<string,unknown>)=>{
    calls.push({action,body});if(action==='add')registered=true;if(action==='remove')registered=false
    if(action==='list')return{servers:registered?[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,transport:'stdio',command:process.execPath,args:[entryFile,statePath],tools:[{name:'read'}]}]:[]}
    if(action==='add')return{success:true,server:{id:'dsh-quick'}}
    return{success:true}
   },
   outpostId:async()=> 'official-outpost',
  } as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  try{
   const catalog=await bridge.ensure([{name:'read',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}}}}])
   const add=calls.find((call)=>call.action==='add')!.body as {name:string;transport:string;command:string;args:string[];url?:string}
   expect(add).toMatchObject({name:'DeepSeek Harness',transport:'stdio',command:process.execPath,env:{ELECTRON_RUN_AS_NODE:'1'}});expect(add.url).toBeUndefined()
   const client=new Client({name:'test-client',version:'1.0.0'})
   const transport=new StdioClientTransport({command:process.execPath,args:[entryFile,statePath],stderr:'pipe'})
   await client.connect(transport)
   const listed=await client.listTools()
   expect(listed.tools).toEqual([{name:'read',description:'Read file',inputSchema:{type:'object',properties:{path:{type:'string'}}}}])
   bridge.track({id:'call-1',name:'read',argumentsText:'{"path":"a.ts"}'})
   const pending=client.callTool({name:'dsh_quick__read',arguments:{path:'a.ts'}})
   await vi.waitFor(()=>{expect((bridge as never as {broker:{matchedCount:number}}).broker.matchedCount).toBe(1)},{timeout:5000,interval:10});bridge.settle('call-1',[{type:'text',text:'file body'}])
   await expect(pending).resolves.toMatchObject({content:[{type:'text',text:'file body'}]})
   await client.close()
  }finally{await bridge.dispose();expect(calls.some((call)=>call.action==='remove')).toBe(false);const persisted=JSON.parse(await fs.readFile(statePath,'utf8'));expect(persisted.tools).toEqual([{name:'read',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}}}}]);expect(persisted.execution).toBeUndefined();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('reuses an approved connector as-is and never fires a nonce-gated update for it',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-reuse-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  const actions:string[]=[]
  const outpost={mcp:async(action:string)=>{actions.push(action);return action==='list'?{servers:[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,status:'connected',transport:'stdio',command:process.execPath,args:[entryFile,statePath],tools:[]}]}:{success:true}}} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  try{
   await expect(Promise.all([bridge.prepare(),bridge.prepare()])).resolves.toEqual([{state:'ready'},{state:'ready'}])
   // A matching launcher must never be updated: Quick's update requires a UI confirmation nonce,
   // so firing one on every start is exactly the "Invalid or missing confirmation nonce" regression.
   expect(actions).not.toContain('update')
  }finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('falls back to native approval when a real launcher change is refused for the confirmation nonce',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-approval-nonce-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  let updated=false
  const outpost={mcp:async(action:string)=>{
   if(action==='update'){updated=true;return{success:false,error:'Invalid or missing confirmation nonce'}}
   return action==='list'?{servers:[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,status:'connected',transport:'stdio',command:'C:/old/node.exe',args:[entryFile,statePath],tools:[]}]}:{success:true}
  }} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  try{
   await expect(bridge.prepare()).resolves.toMatchObject({state:'approval_required'})
   expect(updated).toBe(true)
  }finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('restores persisted tool schemas when preparing after a host restart',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-restore-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  const tool={name:'read',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}}}}
  await fs.writeFile(statePath,JSON.stringify({version:1,tools:[tool]}))
  const outpost={mcp:async(action:string)=>action==='list'?{servers:[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,status:'connected',transport:'stdio',command:process.execPath,args:[entryFile,statePath],env:{ELECTRON_RUN_AS_NODE:'1'},tools:[{name:'read'}]}]}:{success:true}} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  try{await expect(bridge.prepare()).resolves.toEqual({state:'ready'});expect(JSON.parse(await fs.readFile(statePath,'utf8')).tools).toEqual([tool])}finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('merges saved schemas on the first chat and prefers the live tool definition',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-first-chat-'))
  const statePath=path.join(dir,'tools.json')
  const saved={name:'read',description:'Read',parameters:{type:'object' as const}}
  const live={name:'write',description:'Current schema',parameters:{type:'object' as const}}
  await fs.writeFile(statePath,JSON.stringify({version:1,tools:[saved,{...live,description:'Old schema'}]}))
  const outpost={
   mcp:async(action:string)=>action==='list'?{servers:[{id:'dsh-quick',enabled:true,tools:[saved,live]}]}:{success:true},
   outpostId:async()=>'outpost',
  } as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath})
  try{
   const catalog=await bridge.ensure([live])
   const {tools}=JSON.parse(await fs.readFile(statePath,'utf8'))
   expect(tools).toHaveLength(2)
   expect(tools).toEqual(expect.arrayContaining([saved,live]))
   expect(catalog.resolve(saved.name)).toBeNull()
  }finally{await bridge.dispose();await fs.unlink(statePath);await fs.rmdir(dir)}
 })
 it('keeps saved tools when an unused bridge is disposed',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-idle-'))
  const statePath=path.join(dir,'tools.json')
  const state={version:1,tools:[{name:'read',description:'Read',parameters:{type:'object'}}]}
  await fs.writeFile(statePath,JSON.stringify(state))
  try{
   const bridge=new AwsQuickToolBridge({} as AwsQuickOutpost,{statePath})
   await bridge.dispose()
   expect(JSON.parse(await fs.readFile(statePath,'utf8'))).toEqual(state)
  }finally{await fs.unlink(statePath);await fs.rmdir(dir)}
 })
 it('keeps a disabled legacy connector pending native approval during migration',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-approval-'))
  const statePath=path.join(dir,'tools.json');const entryFile=path.join(dir,'entry.js')
  const actions:string[]=[]
  const outpost={mcp:async(action:string)=>{
   actions.push(action)
   return action==='list'?{servers:[{id:'dsh-quick',name:'DeepSeek Harness',transport:'stdio',command:process.execPath,args:[entryFile,statePath],enabled:false}]}:{success:true}
  }} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  try{
   await expect(bridge.prepare()).resolves.toEqual({state:'approval_required'})
   expect(actions.filter(action=>action!=='list')).toEqual([])
  }finally{await bridge.dispose();await fs.unlink(statePath);await fs.rmdir(dir)}
 })
 it('prepares a connector before any tool request and reports native approval without bypassing it',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-prepare-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts');let added=false
  const outpost={mcp:async(action:string)=>{if(action==='add'){added=true;return{success:true}}if(action==='list')return{servers:added?[{id:'dsh-quick',name:'DeepSeek Harness',enabled:false,transport:'stdio',command:process.execPath,args:[entryFile,statePath]}]:[]};return{success:true}}} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  try{await expect(bridge.prepare()).resolves.toEqual({state:'approval_required'});expect(added).toBe(true);expect(JSON.parse(await fs.readFile(statePath,'utf8'))).toMatchObject({version:1,tools:[],execution:{url:expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/call$/),token:expect.any(String)}})}finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('marks an already approved connector ready even before it exposes tools',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-ready-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  let published=false;const outpost={mcp:async(action:string)=>{if(action==='reload')published=true;return action==='list'?{servers:[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,status:'connected',transport:'stdio',command:process.execPath,args:[entryFile,statePath],tools:published?[{name:'dsh_quick__read'}]:[]}]}:{success:true}},outpostId:async()=> 'outpost'} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  try{await expect(bridge.prepare()).resolves.toEqual({state:'ready'});expect(bridge.status()).toEqual({state:'ready'});const catalog=await bridge.ensure([{name:'read',description:'Read',parameters:{type:'object'}}]);expect(published).toBe(true);expect(catalog.resolve('dsh_quick__read')).toBe('read')}finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('maps Quick MCP-qualified tool names back to the DSH name',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-names-'));const statePath=path.join(dir,'tools.json')
  const outpost={mcp:async(action:string)=>action==='list'?{servers:[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,tools:[{name:'read'}]}]}:{success:true},outpostId:async()=> 'outpost'} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile:path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')})
  try{const catalog=await bridge.ensure([{name:'read',description:'Read',parameters:{type:'object'}}]);expect(catalog.resolve('mcp__dsh_quick__read')).toBe('read');expect(catalog.resolve('other')).toBeNull()}finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('runs the MCP bridge on bundled Node, never the Electron app, under a desktop host (issue #126)',()=>{
  // Paths are built with the host's own sep so this runs on Windows and POSIX CI alike.
  const isWin=process.platform==='win32';const bin=isWin?'node.exe':'node'
  const root=path.join(path.parse(process.cwd()).root,'DeepSeek Harness')
  const resources=path.join(root,'resources')
  const execPath=path.join(root,isWin?'DeepSeek Harness.exe':'DeepSeek Harness')
  const bundled=path.join(resources,'runtime','primary-runtime','dependencies','node','bin',bin)
  const electron={platform:process.platform as NodeJS.Platform,execPath,resourcesPath:resources,isElectron:true}
  const exists=(file:string)=>file===bundled
  // The bundled primary-runtime node wins over the Electron executable.
  expect(resolveQuickNode({...electron,exists,pathEnv:''})).toBe(bundled)
  // With no bundled node the executable-adjacent resources dir is tried next.
  expect(resolveQuickNode({...electron,resourcesPath:undefined,exists,pathEnv:''})).toBe(bundled)
  // A PATH node is the last resort when the bundled runtime is absent.
  const pathDir=path.join(path.parse(process.cwd()).root,'nodejs');const pathNode=path.join(pathDir,bin)
  expect(resolveQuickNode({...electron,resourcesPath:undefined,exists:(f)=>f===pathNode,pathEnv:pathDir})).toBe(pathNode)
  // A plain Node host keeps process.execPath exactly as before.
  expect(resolveQuickNode({platform:'linux',execPath:'/usr/bin/node',isElectron:false,exists:()=>false,pathEnv:''})).toBe('/usr/bin/node')
  // Nothing usable is a clear error, not a silent fall back to Electron.
  expect(()=>resolveQuickNode({...electron,resourcesPath:undefined,exists:()=>false,pathEnv:''})).toThrow(/Node executable/)
 })
 it('keeps identical concurrent MCP requests attached to distinct Quick WSS calls',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-concurrent-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  const outpost={mcp:async(action:string)=>action==='list'?{servers:[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,transport:'stdio',command:process.execPath,args:[entryFile,statePath],tools:[{name:'dsh_quick__read'}]}]}:{success:true},outpostId:async()=> 'outpost'} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile});const client=new Client({name:'test-client',version:'1.0.0'})
  try{
   await bridge.ensure([{name:'read',description:'Read',parameters:{type:'object'}}])
   await client.connect(new StdioClientTransport({command:process.execPath,args:[entryFile,statePath],stderr:'pipe'}))
   // Delay the first HTTP handler to exercise receipt order across independent connections.
   const broker=(bridge as unknown as {broker:{server:Server;matchedCount:number}}).broker
   const [handle]=broker.server.listeners('request') as RequestListener[]
   broker.server.removeListener('request',handle)
   let firstRequest=true
   broker.server.on('request',(request,response)=>{
    if(firstRequest){firstRequest=false;setTimeout(()=>handle(request,response),100)}
    else handle(request,response)
   })
   bridge.track({id:'call-1',name:'read',argumentsText:'{"path":"same.ts"}'});bridge.track({id:'call-2',name:'read',argumentsText:'{"path":"same.ts"}'})
   const first=client.callTool({name:'dsh_quick__read',arguments:{path:'same.ts'}});const second=client.callTool({name:'dsh_quick__read',arguments:{path:'same.ts'}})
   await vi.waitFor(()=>{expect(broker.matchedCount).toBe(2)},{timeout:5000,interval:10})
   bridge.settle('call-1',[{type:'text',text:'first'}]);bridge.settle('call-2',[{type:'text',text:'second'}])
   await expect(first).resolves.toMatchObject({content:[{type:'text',text:'first'}]});await expect(second).resolves.toMatchObject({content:[{type:'text',text:'second'}]})
  }finally{await client.close();await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('recreates a connector deleted from Quick even when the tool digest is unchanged',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-recreate-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  const actions:string[]=[];let present=false;let outpost='outpost-1';const published=[{name:'dsh_quick__read'}]
  const outpostClient={mcp:async(action:string)=>{
   actions.push(action)
   if(action==='list')return{servers:present?[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,status:'connected',transport:'stdio',command:process.execPath,args:[entryFile,statePath],tools:published}]:[]}
   if(action==='add'){present=true;return{success:true}}
   return{success:true}
  },outpostId:async()=>outpost} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpostClient,{statePath,entryFile})
  const tools=[{name:'read',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}}}}]
  try{
   const first=await bridge.ensure(tools)
   const cached=await bridge.ensure(tools)
   expect(cached).toBe(first);expect(first.outpostId).toBe('outpost-1')
   expect(actions.filter((action)=>action==='add')).toHaveLength(1)
   expect(actions.filter((action)=>action==='reload')).toHaveLength(0)
   // Deleting the connector in Quick must not be hidden by the in-memory digest cache.
   present=false;outpost='outpost-2'
   const rebuilt=await bridge.ensure(tools)
   expect(rebuilt).not.toBe(first);expect(rebuilt.outpostId).toBe('outpost-2');expect(rebuilt.resolve('dsh_quick__read')).toBe('read')
   expect(actions.filter((action)=>action==='add')).toHaveLength(2)
  }finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('waits for native approval after recreating without adding duplicates or bypassing Quick',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-recreate-approval-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  let present=false;let enabled=false;let adds=0
  const outpost={mcp:async(action:string)=>{
   if(action==='list')return{servers:present?[{id:'dsh-quick',name:'DeepSeek Harness',enabled,status:'connected',transport:'stdio',command:process.execPath,args:[entryFile,statePath],tools:[{name:'dsh_quick__read'}]}]:[]}
   if(action==='add'){present=true;adds++;return{success:true}}
   return{success:true}
  },outpostId:async()=> 'outpost'} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  const tools=[{name:'read',description:'Read file',parameters:{type:'object'}}]
  try{
   await expect(bridge.ensure(tools)).rejects.toThrow(/one-time native approval/)
   await expect(bridge.ensure(tools)).rejects.toThrow(/one-time native approval/)
   expect(adds).toBe(1);expect(bridge.status().state).toBe('approval_required')
   enabled=true
   await expect(bridge.ensure(tools)).resolves.toMatchObject({outpostId:'outpost'})
   expect(bridge.status().state).toBe('ready')
  }finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
 it('reloads once when a healthy connector lacks the newly requested schemas',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-quick-schema-reload-'));const statePath=path.join(dir,'tools.json');const entryFile=path.join(process.cwd(),'src/entries/aws-quick-mcp.ts')
  const actions:string[]=[];let published=[{name:'dsh_quick__read'}]
  const outpost={mcp:async(action:string)=>{
   actions.push(action)
   if(action==='list')return{servers:[{id:'dsh-quick',name:'DeepSeek Harness',enabled:true,status:'connected',transport:'stdio',command:process.execPath,args:[entryFile,statePath],tools:published}]}
   if(action==='reload'){published=[...published,{name:'dsh_quick__write'}];return{success:true}}
   return{success:true}
  },outpostId:async()=> 'outpost'} as unknown as AwsQuickOutpost
  const bridge=new AwsQuickToolBridge(outpost,{statePath,entryFile})
  const read={name:'read',description:'Read file',parameters:{type:'object'}};const write={name:'write',description:'Write file',parameters:{type:'object'}}
  try{
   await bridge.ensure([read]);expect(actions.filter((action)=>action==='reload')).toHaveLength(0)
   const catalog=await bridge.ensure([read,write])
   expect(actions.filter((action)=>action==='reload')).toHaveLength(1);expect(catalog.resolve('dsh_quick__write')).toBe('write')
   await bridge.ensure([read,write]);expect(actions.filter((action)=>action==='reload')).toHaveLength(1)
  }finally{await bridge.dispose();await fs.unlink(statePath).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
})
