import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import os from 'node:os'
import type { AwsQuickAccountProvider, AwsQuickAuthDto, AwsQuickLoginDto } from '../../../shared/aws-quick-contracts.ts'
import type { AwsQuickSettingsStore } from './settings.ts'
import { resolveQuickAgent } from './binary.ts'
import { isQuickChatHost } from './protocol.ts'

export interface QuickSession {
  jwt: string
  actorArn?: string
  wsHost: string
  tenantUrl: string
  wsPath?: string
  surface: string
  provider: string
  accountId?: string
  accountName?: string
  region?: string
  usableUntil?: number
  appVersion?: string
}
export interface QuickQuotaBucket { used: number; limit: number; resetsAt?: number; resumeInMinutes?: number }
export interface QuickQuotaSnapshot { session?: QuickQuotaBucket; monthly?: QuickQuotaBucket }
export interface AwsQuickOutpostOptions { outpostUrl: string; outpostToken: string }
interface QuickAgentProcess {
  child?: ChildProcess
  token: string
  port: number
  version?: string
}
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/** Resolve the same active-profile QUICKWORK_ROOT that Quick Desktop uses. */
export async function activeQuickProfileRoot(base=path.join(os.homedir(),'.quickwork')):Promise<string>{
 try{
  const manifest=JSON.parse(await fs.readFile(path.join(base,'profiles.json'),'utf8')) as {last_active?:string;entries?:Array<{id?:string;data_path?:string}>}
  const entry=manifest.entries?.find((candidate)=>candidate.id===manifest.last_active)
  if(typeof entry?.data_path!=='string'||!entry.data_path||path.isAbsolute(entry.data_path))return base
  const resolved=path.resolve(base,entry.data_path)
  return resolved===base||resolved.startsWith(base+path.sep)?resolved:base
 }catch{return base}
}
export class AwsQuickOutpost {
  private agent: QuickAgentProcess | null = null
  private starting: Promise<QuickAgentProcess> | null = null
  private sessionCache: { value: QuickSession; at: number } | null = null
  private sessionInFlight: Promise<QuickSession> | null = null
  private loginState: AwsQuickLoginDto = { state: 'idle' }
  private disposed = false
  private account: Partial<AwsQuickAuthDto> = {}
  private readonly remote: AwsQuickOutpostOptions | undefined
  constructor(private readonly settings: AwsQuickSettingsStore, options?: AwsQuickOutpostOptions) {
    this.remote = options
  }
  loginStatus(): AwsQuickLoginDto { return this.loginState }
  cachedAuth(): AwsQuickAuthDto { return { ...this.account, authenticated: this.account.authenticated === true } }
  private async request<T>(agent: QuickAgentProcess, route: string, init: RequestInit = {}): Promise<T> {
    const base = this.remote ? this.remote.outpostUrl : `http://127.0.0.1:${agent.port}`
    const token = this.remote ? this.remote.outpostToken : agent.token
    const response = await fetch(base + route, {
      ...init,
      headers: { ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    })
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      const error = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : `HTTP ${response.status}`
      const failure = new Error(error) as Error & { status?: number; code?: string }
      failure.status = response.status
      failure.code = typeof body.error === 'string' ? body.error : undefined
      throw failure
    }
    return body as T
  }
  private async launch(): Promise<QuickAgentProcess> {
    const settings = await this.settings.read()
    const resolved = await resolveQuickAgent(settings.binaryPath)
    if (!resolved.path) throw new Error(resolved.error ?? 'AWS Quick agent was not found.')
    const port = await freePort()
    const token = randomBytes(32).toString('hex')
    // Reuse Quick Desktop's profile and OS credential vault through the official agent.
    // The plugin never reads those credentials itself and no second account is created.
    const dataDir = path.join(os.homedir(), '.quickwork')
    const activeRoot = await activeQuickProfileRoot(dataDir)
    const child = spawn(resolved.path, ['--outpost-only', '--manifest', 'desktop', '--port', String(port)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        QUICKWORK_CLOUD_MODE: '1',
        QUICKWORK_OUTPOST_PORT: String(port),
        QUICKWORK_BASE: dataDir,
        QUICKWORK_USER_DATA_DIR: dataDir,
        QUICKWORK_ROOT: activeRoot,
        QUICKWORK_RESOURCES_PATH: path.dirname(path.dirname(resolved.path)),
        QUICKWORK_NODE_PATH: process.execPath,
        ...(resolved.version ? { APP_VERSION: resolved.version } : {}),
        QUICKWORK_BUILD_STAGE: 'prod',
        QUICKWORK_PROFILE_STAGE: 'prod',
        APP_CHANNEL: 'prod',
        PYTHONUTF8: '1',
      },
      windowsHide: true,
    })
    const agent: QuickAgentProcess = { child, token, port, ...(resolved.version?{version:resolved.version}:{}) }
    child.stdin?.write(`${token}\n`)
    child.stdin?.end()
    const announced = new Promise<void>((resolveAnnounce, reject) => {
      let stdout = ''
      let timer: ReturnType<typeof setTimeout> | null = null
      const done = () => { if (timer) clearTimeout(timer); child.off('close', onClose); child.off('error', onError) }
      const onClose = (code: number | null) => { done(); reject(new Error(`AWS Quick outpost exited before readiness (code ${String(code)}).`)) }
      const onError = (error: Error) => { done(); reject(error) }
      child.on('close', onClose)
      child.on('error', onError)
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        if (/^OUTPOST_PORT:\s*\d+/m.test(stdout)) { done(); resolveAnnounce() }
      })
      // Never forward OUTPOST_TOKEN or raw stderr: either may contain authentication material.
      child.stderr?.resume()
      timer = setTimeout(() => { done(); reject(new Error('AWS Quick outpost did not become ready within 90 seconds.')) }, 90_000)
    })
    await announced.catch((error) => { child.kill(); throw error })
    const deadline = Date.now() + 15_000
    while (true) {
      try { await this.request(agent, '/health', { signal: AbortSignal.timeout(2_000) }); break } catch (error) {
        if (Date.now() >= deadline) { child.kill(); throw error }
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }
    return agent
  }
  async ensureStarted(): Promise<QuickAgentProcess> {
    if (this.disposed) throw new Error('AWS Quick outpost is disposed.')
    if (this.remote) return { token: this.remote.outpostToken, port: 0 }
    if (this.agent?.child && this.agent.child.exitCode === null && !this.agent.child.killed) return this.agent
    if (this.starting) return this.starting
    this.starting = this.launch().then((agent) => { this.agent = agent; return agent }).finally(() => { this.starting = null })
    return this.starting
  }
  private async fetchSession(fresh: boolean): Promise<QuickSession> {
    if (!fresh && this.sessionCache && Date.now() - this.sessionCache.at < 30_000) return this.sessionCache.value
    if (this.sessionInFlight) return this.sessionInFlight
    this.sessionInFlight = (async () => {
      const agent = await this.ensureStarted()
      const body = await this.request<Record<string, unknown>>(agent, '/auth/sncs-session')
      const jwt = typeof body.id_token === 'string' ? body.id_token : ''
      const wsHost = typeof body.ws_host === 'string' ? body.ws_host : ''
      if (!jwt || !wsHost) throw new Error('AWS Quick returned an incomplete chat session.')
      const value: QuickSession = {
        jwt, wsHost,
        tenantUrl: typeof body.tenant_url === 'string' ? body.tenant_url : `https://${wsHost}`,
        ...(typeof body.actor_arn === 'string' ? { actorArn: body.actor_arn } : {}),
        ...(typeof body.ws_path === 'string' ? { wsPath: body.ws_path } : {}),
        surface: process.platform === 'win32' ? 'QUICK_WORK_DESKTOP_WINDOWS' : 'QUICK_WORK_DESKTOP_MAC',
        provider: typeof body.provider === 'string' ? body.provider : 'social',
        ...(typeof body.aws_account_id === 'string' ? { accountId: body.aws_account_id } : {}),
        ...(typeof body.account_name === 'string' ? { accountName: body.account_name } : {}),
        ...(typeof body.region === 'string' ? { region: body.region } : {}),
        ...(typeof body.usable_until === 'number' ? { usableUntil: body.usable_until } : {}),
        ...(agent.version?{appVersion:agent.version}:{})
      }
      this.sessionCache = { value, at: Date.now() }
      this.account = { ...this.account, authenticated: true, provider: value.provider, accountName: value.accountName, region: value.region }
      return value
    })().finally(() => { this.sessionInFlight = null })
    return this.sessionInFlight
  }
  session(fresh = false): Promise<QuickSession> { return this.fetchSession(fresh) }
  async mcp<T>(action:string,body:Record<string,unknown>={}):Promise<T>{
    const agent=await this.ensureStarted()
    const read=action==='list'||action==='known-sources'
    return this.request<T>(agent,`/local/mcp/${action}`,{method:read?'GET':'POST',...(read?{}:{body:JSON.stringify(body)})})
  }
  private async qbsEvent<T=Record<string,unknown>>(session:QuickSession,eventType:string,eventBody:Record<string,unknown>,options:{signal?:AbortSignal;timeoutMs?:number}={}):Promise<T>{
   const base=new URL(session.tenantUrl)
   if(base.protocol!=='https:'||!isQuickChatHost(base.hostname))throw new Error('Refusing untrusted AWS Quick tenant host.')
   const response=await fetch(new URL('/integration/quick-work/qbs-event',base),{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.jwt}`,'x-amzn-qs-internal-trace-id':crypto.randomUUID()},body:JSON.stringify({eventType,eventBody:{[eventType]:eventBody}}),signal:options.signal??AbortSignal.timeout(options.timeoutMs??30_000)})
   const text=await response.text();let raw:Record<string,unknown>={};try{raw=text.trim()?JSON.parse(text) as Record<string,unknown>:{}}catch{throw new Error(`AWS Quick ${eventType} returned malformed JSON.`)}
   if(!response.ok){const failure=Object.assign(new Error(`AWS Quick ${eventType} failed (HTTP ${response.status}).`),{status:response.status,code:eventType});throw failure}
   const envelope=raw.eventResponse&&typeof raw.eventResponse==='object'?raw.eventResponse as Record<string,unknown>:undefined
   let parsed:unknown=envelope?.[`${eventType}Response`]??raw[`${eventType}Response`]??envelope??raw
   if(typeof parsed==='string'){try{parsed=parsed.trim()?JSON.parse(parsed) as unknown:{}}catch{throw new Error(`AWS Quick ${eventType} returned malformed response payload.`)}}
   if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)){const record=parsed as Record<string,unknown>;const status=typeof record.status==='number'?record.status:typeof record.statusCode==='number'?record.statusCode:undefined;if(record.errorMessage||(typeof status==='number'&&status>=400)){const failure=Object.assign(new Error(`AWS Quick ${eventType} failed${status?` (status ${status})`:''}: ${String(record.errorMessage??record.error??record.message??'unknown error').slice(0,240)}`),{status:status??502,code:eventType});throw failure}return record as T}
   return parsed as T
  }
  /** Read the official outpost's own usage report; numbers are never synthesized when fields are absent. */
  async profileUsage():Promise<QuickQuotaSnapshot>{
   const session=await this.fetchSession(false);const outpostId=await this.outpostId()
   const raw=await this.qbsEvent<Record<string,unknown>>(session,'invokeAgent',{path:'profile/usage',queryParams:{surfaceType:session.surface,appVersion:session.appVersion??'1.2.4760',_method:'GET'},body:{},outpostId})
   let inv:unknown=raw.invokeAgentResponse??raw;if(typeof inv==='string'){try{inv=JSON.parse(inv) as unknown}catch{return {}}}
   if(!inv||typeof inv!=='object'||Array.isArray(inv))return {}
   let body:unknown=(inv as Record<string,unknown>).body??inv;if(typeof body==='string'){try{body=JSON.parse(body) as unknown}catch{return {}}}
   if(!body||typeof body!=='object'||Array.isArray(body))return {}
   const record=body as Record<string,unknown>;const bucket=(value:unknown):QuickQuotaBucket|undefined=>{if(!value||typeof value!=='object'||Array.isArray(value))return undefined;const item=value as Record<string,unknown>;const used=item.used,limit=item.limit;if(typeof used!=='number'||!Number.isFinite(used)||typeof limit!=='number'||!Number.isFinite(limit)||used<0||limit<=0)return undefined;const resetsAt=typeof item.resets_at==='number'&&Number.isFinite(item.resets_at)&&item.resets_at>0?item.resets_at:undefined;const resume=typeof item.resume_in_minutes==='number'&&Number.isFinite(item.resume_in_minutes)&&item.resume_in_minutes>0?item.resume_in_minutes:undefined;return {used,limit,...(resetsAt===undefined?{}:{resetsAt}),...(resume===undefined?{}:{resumeInMinutes:resume})}}
   const sessionBucket=bucket(record.session),monthly=bucket(record.monthly);return {...(sessionBucket?{session:sessionBucket}:{}),...(monthly?{monthly}:{})}
  }
  async invokeAgentCapabilities(session:QuickSession,workingSessionId:string,outpostId:string):Promise<void>{
   const parsed=await this.qbsEvent<Record<string,unknown>>(session,'invokeAgent',{path:'api/capabilities',queryParams:{_method:'GET'},body:{},workingSessionId,outpostId})
   if(parsed?.type==='api_response'&&typeof parsed.status==='number'&&(parsed.status<200||parsed.status>=300))throw new Error(`AWS Quick capabilities initialization failed (status ${parsed.status}).`)
  }
  /** Register a temporary outpost whose tools are implemented by the connected client. */
  async putVirtualOutpost(session:QuickSession,outpostId:string,name:string,capabilities:unknown[],signal?:AbortSignal):Promise<void>{
   await this.qbsEvent(session,'putOutpost',{outpostId,name,outpostType:'DESKTOP',capabilities,status:'ONLINE'},{...(signal?{signal}:{}),timeoutMs:30_000})
  }
  /** Best-effort removal of a virtual outpost; an already absent registration is success. */
  async unregisterVirtualOutpost(session:QuickSession,outpostId:string):Promise<void>{
   try{await this.qbsEvent(session,'unregisterOutpost',{outpostId},{timeoutMs:15_000})}catch(error){const status=(error as {status?:unknown}).status;if(status===404||/404|nots*found/i.test(error instanceof Error?error.message:String(error)))return;throw error}
  }
  async deviceTools():Promise<Record<string,unknown>>{
    const agent=await this.ensureStarted()
    return this.request<Record<string,unknown>>(agent,'/local/device-tools')
  }
  async localTools():Promise<Record<string,unknown>>{
    const agent=await this.ensureStarted()
    return this.request<Record<string,unknown>>(agent,'/local/list_tools')
  }
  /** Run a Quick runtime tool (for example schema discovery) on this outpost instead of DSH. */
  async invokeTool(toolName:string,args:unknown,options:{toolCallId?:string;timeoutMs?:number}={}):Promise<unknown>{
    const agent=await this.ensureStarted()
    const requested=options.timeoutMs;const timeout=typeof requested==='number'&&Number.isFinite(requested)&&requested>0?Math.min(Math.floor(requested),600_000):300_000
    return this.request(agent,'/local/invoke_tool',{method:'POST',body:JSON.stringify({tool_name:toolName,arguments:args??{},wire_paths:true,...(options.toolCallId?{tool_call_id:options.toolCallId}:{}),request_timeout_ms:timeout}),signal:AbortSignal.timeout(timeout)})
  }
  async outpostId():Promise<string>{
    const agent=await this.ensureStarted()
    const body=await this.request<Record<string,unknown>>(agent,'/local/outpost-id')
    const id=body.outpost_id??body.outpostId??body.id
    if(typeof id!=='string'||!id)throw new Error('AWS Quick outpost returned no registered outpost id.')
    return id
  }
  async auth(force = false): Promise<AwsQuickAuthDto> {
    try {
      const session = await this.fetchSession(force)
      return { ...this.account, authenticated: true, provider: session.provider, accountName: session.accountName ?? this.account.accountName, region: session.region ?? this.account.region }
    } catch (error) {
      const failure = error as Error & { code?: string; status?: number }
      if (failure.code === 'refresh_unavailable') return { ...this.account, authenticated: false, error: 'Quick session refresh is temporarily unavailable.' }
      return { authenticated: false, ...(this.loginState.state === 'error' ? { error: this.loginState.error } : {}) }
    }
  }
  async login(): Promise<AwsQuickLoginDto> {
    if (this.remote) return { state: 'error', error: 'Sign-in is managed by the external Quick outpost.' }
    if (this.loginState.state === 'pending') return this.loginState
    this.loginState = { state: 'pending' }
    try {
      const settings = await this.settings.read()
      const agent = await this.ensureStarted()
      const provider: AwsQuickAccountProvider = settings.accountProvider
      const body = await this.request<Record<string, unknown>>(agent, '/auth/profile-login', {
        method: 'POST',
        body: JSON.stringify({ provider, ...(provider === 'enterprise' && settings.region ? { login_metadata: { region: settings.region } } : {}) }),
      })
      if (body.success !== true) throw new Error(typeof body.error === 'string' ? body.error : 'AWS Quick sign-in did not complete.')
      const metadata = typeof body.login_metadata === 'object' && body.login_metadata ? body.login_metadata as Record<string, unknown> : {}
      this.account = {
        authenticated: true,
        provider: typeof body.provider_type === 'string' ? body.provider_type : provider,
        accountName: typeof body.display_name === 'string' ? body.display_name : typeof metadata.display_name === 'string' ? metadata.display_name : undefined,
        email: typeof metadata.email === 'string' ? metadata.email : undefined,
        region: typeof metadata.region === 'string' ? metadata.region : settings.region ?? undefined,
      }
      this.sessionCache = null
      this.loginState = { state: 'complete' }
    } catch (error) {
      this.loginState = { state: 'error', error: errorText(error) }
    }
    return this.loginState
  }
  async cancelLogin(): Promise<void> {
    if (this.remote) return
    const agent = await this.ensureStarted()
    await this.request(agent, '/auth/profile-login-cancel', { method: 'POST', body: '{}' }).catch(() => undefined)
    if (this.loginState.state === 'pending') this.loginState = { state: 'idle' }
  }
  async logout(): Promise<void> {
    if (this.remote) throw new Error('Sign-out is managed by the external Quick outpost.')
    const agent = await this.ensureStarted()
    await this.request(agent, '/auth/logout', { method: 'POST', body: '{}' })
    this.sessionCache = null
    this.account = {}
    this.loginState = { state: 'idle' }
  }
  async dispose(): Promise<void> {
    this.disposed = true
    if (this.remote) { this.sessionCache = null; return }
    if (this.starting) await this.starting.then((agent) => { if (agent.child && agent.child.exitCode === null) agent.child.kill() }).catch(() => undefined)
    const current = this.agent
    this.agent = null
    this.sessionCache = null
    if (current?.child && current.child.exitCode === null) {
      current.child.kill()
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 2_000); current.child?.once('close', () => { clearTimeout(timer); resolve() }) })
    }
  }
}
