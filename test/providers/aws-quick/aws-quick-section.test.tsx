// @vitest-environment jsdom
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act,createElement} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {AwsQuickSection} from '../../../src/client/providers/aws-quick/AwsQuickSection.tsx'
import {QUICK_MODELS} from '../../../src/host/providers/aws-quick/types.ts'
const STATUS={enabled:true,agent:{kind:'installed',path:'/quick/agent',version:'1.2.3'},auth:{authenticated:true,accountName:'Example',email:'user@example.com'},models:QUICK_MODELS,enabledModelIds:null,accountProvider:'social',region:null,defaultMode:'balanced',defaultReasoningEffort:null,login:{state:'idle'},accounts:[{id:'desktop',name:'Quick Desktop',kind:'desktop',state:'ready'}]}
describe('AwsQuickSection',()=>{
 let container:HTMLDivElement;let root:Root
 beforeEach(()=>{container=document.createElement('div');document.body.appendChild(container);root=createRoot(container);vi.stubGlobal('fetch',vi.fn(async()=>Response.json({ok:true,value:STATUS})))})
 afterEach(()=>{act(()=>root.unmount());container.remove();vi.unstubAllGlobals();vi.restoreAllMocks()})
 it('renders three official response modes, the desktop pool lane, and no invented quota',async()=>{
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  expect(container.querySelectorAll('.dsh-mcl-option')).toHaveLength(3)
  expect(container.querySelector('.dsha-accounts-list')).not.toBeNull()
  expect(container.querySelector('.dshaq-account-name')?.textContent).toBe('Quick Desktop');expect(container.querySelector('.dshaq-kind')?.textContent).toBe('主账号')
  expect(container.textContent).not.toMatch(/d+s*%/)
  expect(container.textContent).toContain('Quick Smart')
  expect([...container.querySelectorAll('.dsha-grouphead h3')].map((heading)=>heading.textContent)).toEqual(['AWS Quick','账号池','账号','默认行为','DSH 工具','模型','最近一次用量（只读）','运行环境'])
 })
 it('guides a first-time user to the official download without requiring an AWS account',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({ok:true,value:{...STATUS,agent:{kind:'missing'},auth:{authenticated:false},tools:{state:'not_initialized'}}})));const open=vi.spyOn(window,'open').mockImplementation(()=>null)
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  const download=[...container.querySelectorAll('button')].find(button=>button.textContent==='下载 Quick Desktop');expect(download).toBeDefined()
  await act(async()=>download!.click());expect(open).toHaveBeenCalledWith('https://aws.amazon.com/quick/download/','_blank','noopener,noreferrer')
  expect(container.textContent).toContain('无需 AWS 账户');expect(container.textContent).toContain('初始化 DSH 工具');expect([...container.querySelectorAll('.dsha-grouphead h3')].slice(0,3).map((heading)=>heading.textContent)).toEqual(['AWS Quick','运行环境','账号池'])
  const prepare=[...container.querySelectorAll('button')].find(button=>button.textContent==='初始化 DSH 工具');expect(prepare?.disabled).toBe(true)
 })
 it('initializes the approval-free virtual tool transport through the same-origin route',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>Response.json({ok:true,value:init?.method==='POST'?{...STATUS,tools:{state:'ready'}}:{...STATUS,tools:{state:'pending'}}})))
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  expect(container.textContent).toContain('正在准备临时工具通道')
  expect(container.textContent).not.toContain('请在 Quick → 自定义 → 连接器中启用 DeepSeek Harness')
  const prepare=[...container.querySelectorAll('button')].find(button=>button.textContent==='初始化 DSH 工具');expect(prepare?.disabled).toBe(false)
  await act(async()=>prepare!.click());expect(vi.mocked(fetch).mock.calls.some(([input,init])=>String(input).endsWith('/aws-quick/api/tools/prepare')&&init?.method==='POST')).toBe(true)
  expect(container.textContent).toContain('虚拟 outpost 工具通道已就绪')
 })
 it('persists the tool transport switch from settings and unchecks when legacy is selected',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(_input:RequestInfo|URL,init?:RequestInit)=>Response.json({ok:true,value:init?.method==='POST'?{...STATUS,toolTransport:'connector',tools:{state:'ready'}}:{...STATUS,toolTransport:'virtual',tools:{state:'ready'}}})))
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  const toggle=container.querySelector('input[aria-label="使用虚拟 outpost 工具通道"]') as HTMLInputElement;expect(toggle).not.toBeNull();expect(toggle.checked).toBe(true)
  expect(toggle.getAttribute('role')).toBe('switch');expect(toggle.classList.contains('dsha-switch')).toBe(true)
  const row=toggle.closest('.dsha-pref-row');expect(row?.querySelector('strong')?.textContent).toBe('使用虚拟 outpost 工具通道');expect(row?.querySelector('p.dsha-muted')?.textContent).toContain('关闭后回退旧持久 MCP 连接器');expect(container.textContent).toContain('无需在 Quick 中手动启用连接器')
  const attachments=container.querySelector('input[aria-label="启用长文本附件旁路"]') as HTMLInputElement;expect(attachments.getAttribute('role')).toBe('switch');expect(attachments.classList.contains('dsha-switch')).toBe(true);expect(attachments.closest('.dsha-pref-row')?.querySelector('p.dsha-muted')?.textContent).toContain('超过单帧预算')
  await act(async()=>toggle.click());const post=vi.mocked(fetch).mock.calls.find(([,init])=>init?.method==='POST');expect(post).toBeDefined();expect(JSON.parse(String(post![1]?.body))).toEqual({toolTransport:'connector'});expect((container.querySelector('input[aria-label="使用虚拟 outpost 工具通道"]') as HTMLInputElement).checked).toBe(false)
 })
 it('renders only measured session and monthly quota percentages',async()=>{
  const withQuota={...STATUS,accounts:[{...STATUS.accounts[0],quota:{session:{used:25,limit:100,remainingPercent:75},monthly:{used:300,limit:600,remainingPercent:50}}}]}
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({ok:true,value:withQuota})))
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  expect(container.textContent).toContain('会话池剩余 75%');expect(container.textContent).toContain('月度池剩余 50%')
 })
 it('renders quota meters, reset hints and a collapsed add-account form in the account card',async()=>{
  const withQuota={...STATUS,accounts:[{...STATUS.accounts[0],accountName:'user@example.com',activeTurns:1,maxConcurrentTurns:4,lastCheckedAt:Date.now(),quota:{session:{used:25,limit:100,remainingPercent:75,resumeInMinutes:12},monthly:{used:300,limit:600,remainingPercent:50,resetsAt:1800086400}}}]}
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({ok:true,value:withQuota})))
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  const card=container.querySelector('article.dshaq-account-card')!;expect(card).not.toBeNull();expect(card.querySelector('.dshaq-account-identity-name')?.textContent).toBe('user@example.com')
  const meters=[...card.querySelectorAll('[role="progressbar"]')] as HTMLElement[];expect(meters.map((meter)=>[meter.getAttribute('aria-label'),meter.getAttribute('aria-valuenow')])).toEqual([['5 小时会话池','75'],['月度池','50']]);expect((meters[0].querySelector('.dshaq-quota-fill') as HTMLElement).style.width).toBe('75%');expect((meters[1].querySelector('.dshaq-quota-fill') as HTMLElement).style.width).toBe('50%')
  expect(card.textContent).toContain('剩余 75%');expect(card.textContent).toContain('约 12 分钟后恢复');expect(card.textContent).toContain('后重置');expect(card.querySelector('.dshaq-account-foot')?.textContent).toContain('进行中回合 1/4')
  const addForm=card.parentElement!.parentElement!.querySelector('details.dshaq-add-account');expect(addForm).not.toBeNull();expect(addForm?.hasAttribute('open')).toBe(false);expect(addForm?.querySelector('summary')?.textContent).toBe('添加账号')
 })
 it('does not claim signed-out or missing-agent diagnostics while disabled',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({ok:true,value:{...STATUS,enabled:false,agent:{kind:'missing'},auth:{authenticated:false},models:[]}})))
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  expect(container.textContent).toContain('线路已停用，未查询登录状态')
  expect(container.textContent).not.toContain('未登录')
  expect(container.textContent).not.toContain('未找到 AWS Quick agent')
 })
 it('adds an external outpost without echoing its bearer token',async()=>{
  const calls:{url:string;init?:RequestInit}[]=[]
  vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{const url=String(input);calls.push({url,...(init?{init}:{})});return Response.json({ok:true,value:url.endsWith('/accounts/add')?{...STATUS,accounts:[...STATUS.accounts,{id:'ext-1',name:'Backup',kind:'external',state:'ready'}]}:STATUS})}))
  await act(async()=>root.render(createElement(AwsQuickSection,{})))
  const input=(placeholder:string)=>container.querySelector('input[placeholder="'+placeholder+'"]') as HTMLInputElement
  const write=(element:HTMLInputElement,value:string)=>{const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;act(()=>{setter?.call(element,value);element.dispatchEvent(new Event('input',{bubbles:true}))})}
  write(input('例如：备用 Quick 账号'),'Backup');write(input('例如 http://127.0.0.1:8781，仅接受回环地址'),'http://127.0.0.1:8781');write(input('启动该 outpost 时从 stdin 写入的 Bearer 令牌'),'local-secret-token')
  const add=[...container.querySelectorAll('button')].find(button=>button.textContent==='添加账号');expect(add?.disabled).toBe(false)
  await act(async()=>add!.click());await act(async()=>{await Promise.resolve()})
  const post=calls.find(call=>call.url.endsWith('/aws-quick/api/accounts/add'));expect(post).toBeDefined();expect(JSON.parse(String(post?.init?.body))).toEqual({name:'Backup',outpostUrl:'http://127.0.0.1:8781',outpostToken:'local-secret-token'})
  expect(container.textContent).toContain('Backup');expect(container.textContent).not.toContain('local-secret-token')
  expect(input('启动该 outpost 时从 stdin 写入的 Bearer 令牌').value).toBe('')
 })
})
