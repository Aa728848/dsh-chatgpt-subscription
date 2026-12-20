import {afterEach,describe,expect,it,vi} from 'vitest'
import {AwsQuickOutpost,type QuickSession} from '../../../src/host/providers/aws-quick/outpost.ts'
const session:QuickSession={jwt:'ephemeral-jwt',wsHost:'cell.enterprise.quick.aws.com',tenantUrl:'https://cell.enterprise.quick.aws.com',surface:'QUICK_WORK_DESKTOP_WINDOWS',provider:'enterprise',appVersion:'1.2.4760'}
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}})
afterEach(()=>vi.unstubAllGlobals())
describe('AWS Quick virtual outpost registry API',()=>{
 it('posts putOutpost capabilities on the tenant QBS endpoint and unregisters by id',async()=>{
  const calls:{url:string;init:RequestInit}[]=[];vi.stubGlobal('fetch',vi.fn(async(url:string,init:RequestInit)=>{calls.push({url,init});return calls.length===1?json({eventResponse:{putOutpostResponse:JSON.stringify({status:200})}}):json({eventResponse:{unregisterOutpostResponse:'{"status":200}'}})}))
  const outpost=new AwsQuickOutpost({} as never);const capability={name:'mcp__client_tools',description:'client tools',tools:[]}
  await outpost.putVirtualOutpost(session,'virtual-1','device abcdef0123456789',[capability]);await outpost.unregisterVirtualOutpost(session,'virtual-1')
  expect(String(calls[0].url)).toBe('https://cell.enterprise.quick.aws.com/integration/quick-work/qbs-event');expect((calls[0].init.headers as Record<string,string>).Authorization).toBe('Bearer ephemeral-jwt');expect(JSON.parse(String(calls[0].init.body))).toEqual({eventType:'putOutpost',eventBody:{putOutpost:{outpostId:'virtual-1',name:'device abcdef0123456789',outpostType:'DESKTOP',capabilities:[capability],status:'ONLINE'}}});expect(JSON.parse(String(calls[1].init.body))).toEqual({eventType:'unregisterOutpost',eventBody:{unregisterOutpost:{outpostId:'virtual-1'}}})
 })
 it('treats an already absent registration as unregistered and surfaces HTTP status on failures',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>json({message:'not found'},404)));const outpost=new AwsQuickOutpost({} as never);await expect(outpost.unregisterVirtualOutpost(session,'gone')).resolves.toBeUndefined()
  vi.stubGlobal('fetch',vi.fn(async()=>json({message:'too many'},429)));await expect(outpost.putVirtualOutpost(session,'x','device x',[])).rejects.toMatchObject({status:429})
 })
 it('refuses to send the session bearer to an untrusted tenant host',async()=>{
  const fetchMock=vi.fn();vi.stubGlobal('fetch',fetchMock);const outpost=new AwsQuickOutpost({} as never);await expect(outpost.putVirtualOutpost({...session,tenantUrl:'https://evil.example'},'x','device x',[])).rejects.toThrow(/untrusted/);expect(fetchMock).not.toHaveBeenCalled()
 })
 it('reads profile usage and derives percentages only from returned numeric buckets',async()=>{
  const raw={session:{used:25,limit:100,resume_in_minutes:12,resets_at:1800000120},monthly:{used:75,limit:600,resets_at:1800086400},subscription:{subscription_type:'AWS_QUICK'}}
  const fetchMock=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>json({eventResponse:{invokeAgentResponse:JSON.stringify({status:200,body:JSON.stringify(raw)})}}));vi.stubGlobal('fetch',fetchMock)
  const outpost=new AwsQuickOutpost({} as never);(outpost as unknown as {fetchSession:()=>Promise<QuickSession>}).fetchSession=async()=>session;outpost.outpostId=async()=> 'registered-desktop-id'
  const usage=await outpost.profileUsage();expect(usage).toEqual({session:{used:25,limit:100,resetsAt:1800000120,resumeInMinutes:12},monthly:{used:75,limit:600,resetsAt:1800086400}})
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({eventType:'invokeAgent',eventBody:{invokeAgent:{path:'profile/usage',queryParams:{surfaceType:session.surface,appVersion:'1.2.4760',_method:'GET'},body:{},outpostId:'registered-desktop-id'}}})
  vi.stubGlobal('fetch',vi.fn(async()=>json({eventResponse:{invokeAgentResponse:JSON.stringify({status:200,body:JSON.stringify({session:{used:'unknown'}})})}})));expect(await outpost.profileUsage()).toEqual({})
 })
})
