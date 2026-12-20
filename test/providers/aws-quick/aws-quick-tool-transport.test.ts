import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {describe,expect,it} from 'vitest'
import {AwsQuickToolTransportRouter} from '../../../src/host/providers/aws-quick/tool-transport.ts'
import {AwsQuickSettingsStore} from '../../../src/host/providers/aws-quick/settings.ts'
import type {AwsQuickOutpost} from '../../../src/host/providers/aws-quick/outpost.ts'
const tools=[{name:'read',description:'Read a file',parameters:{type:'object',properties:{}}}]
describe('AWS Quick tool transport setting',()=>{
 it('switches from virtual to legacy by disposing temporary outposts and returns to a fresh virtual registration',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-aws-quick-transport-'));const file=path.join(dir,'settings.json')
  try{
   const registered:string[]=[],unregistered:string[]=[]
   const outpost={dispose:async()=>undefined,session:async()=>({}),putVirtualOutpost:async(_s:unknown,id:string)=>{registered.push(id)},unregisterVirtualOutpost:async(_s:unknown,id:string)=>{unregistered.push(id)}} as unknown as AwsQuickOutpost
   const settings=new AwsQuickSettingsStore(file);await settings.update({toolTransport:'virtual'});const router=new AwsQuickToolTransportRouter(settings,outpost,'virtual')
   expect((await router.prepare()).state).toBe('ready');const first=await router.ensure(tools as never,outpost,'session-1');expect(first.fingerprint.startsWith('virtual:')).toBe(true);expect(first.transport).toBe('virtual');expect(registered).toEqual([first.outpostId])
   await settings.update({toolTransport:'connector'});await router.reconfigure();expect(unregistered).toEqual([first.outpostId]);expect(router.status().state).toBe('not_initialized')
   await settings.update({toolTransport:'virtual'});expect((await router.prepare()).state).toBe('ready');const again=await router.ensure(tools as never,outpost,'session-1');expect(again.outpostId).not.toBe(first.outpostId);expect(registered).toHaveLength(2);await router.dispose();expect(unregistered).toHaveLength(2)
  }finally{await fs.unlink(file).catch(()=>undefined);await fs.rmdir(dir).catch(()=>undefined)}
 })
})
