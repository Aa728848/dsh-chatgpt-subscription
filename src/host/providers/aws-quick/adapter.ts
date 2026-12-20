import {randomUUID} from 'node:crypto'
import type {ImageAttachmentRef} from '@deepseek-ai/dsh-attachment'
import {LlmAdapter,resolveRetryPolicy,type GenerateOptions as HarnessGenerateOptions,type LlmModelInfo,type LlmProviderInfo,type LlmResolvedModelInfo,type PreparedAdapterCall,type ResolvedRetryPolicy,type StreamChunk} from '@deepseek-ai/dsh-llm'
import {localizedProviderName} from '../../common/i18n/index.ts'
import {LlmError,extractSystemText,normalizeGenerateOptions,type ContentBlock,type GenerateOptions,type Message,type ToolResultBlock} from '../../common/llm-compat.ts'
import {STREAM_IDLE_TIMEOUT_CODE,STREAM_IDLE_TIMEOUT_MS,wrapStreamWithWatchdog} from '../../common/idle-watchdog.ts'
import {requestImageTargetOrOriginal,resolveRequestImages,type AttachmentImageReader} from '../../common/request-images.ts'
import {quickImageAttachments,quickImageLabel,quickToolResultContent,type QuickResultContent} from './images.ts'
import {quickOutOfBandPrompt,uploadQuickTextAttachment,QUICK_ATTACHMENT_MAX_FILE_BYTES,QUICK_ATTACHMENT_MAX_REQUEST_BYTES,QUICK_INLINE_IMAGE_BUDGET_BYTES,type QuickAttachment} from './attachments.ts'
import type {AwsQuickSettingsStore} from './settings.ts'
import {findQuickModel,normalizeQuickEffort,PROVIDER_NAME,quickModelsWithContext,toQuickModelInfo,toQuickResolvedModel} from './types.ts'
import {QuickConnection,type QuickToolCall} from './client.ts'
import {QUICK_DSH_CLIENT_POLICY,QUICK_DSH_TOOL_POLICY,QUICK_DSH_VIRTUAL_TOOL_POLICY} from './protocol.ts'
import {decisionResponseText,decisionsToAskArguments,QuickMarkupFilter,renderDecisionsAsText,type QuickDecision} from './markup.ts'
import type {AwsQuickOutpost} from './outpost.ts'
import type {AwsQuickPool,QuickPoolLane} from './pool.ts'
import type {QuickToolBridgeApi,QuickToolCatalog} from './tool-bridge.ts'
import {SessionEffortMemory} from '../../common/session-effort-memory.ts'

const QUICK_STREAM_IDLE_TIMEOUT_MS=600_000
const QUICK_IDLE_TTL_MS=3_600_000
const QUICK_MAX_IDLE_CONNECTIONS=16
const RETRY_POLICY=resolveRetryPolicy({mode:'normal',maxRetries:2,retryableCodes:['TRANSPORT','SERVER','TIMEOUT','STREAM_CLOSED',STREAM_IDLE_TIMEOUT_CODE],backoff:{initialDelayMs:1500,maxDelayMs:15000,jitterRatio:0.2}},'aws-quick.retry')
interface ThreadState{threadId:string;covered:number;fingerprint:string;model:string;effort?:string;toolFingerprint?:string;laneId?:string}
interface LiveTurn{connection:QuickConnection;state:ThreadState;catalog?:QuickToolCatalog;pending:Map<string,QuickToolCall>}
/** Collects one native generation step: announcements precede dispatch and turn_usage closes generation. */
class QuickToolStep{
 private readonly announced=new Set<string>();private readonly dispatched=new Set<string>();private generated=false
 announce(id:string):void{this.announced.add(id)}
 hasAnnounced(id:string):boolean{return this.announced.has(id)}
 record(id:string):boolean{if(this.dispatched.has(id))return false;this.dispatched.add(id);return true}
 markGenerationDone():void{this.generated=true}
 get complete():boolean{
  if(this.dispatched.size===0)return false
  // Preserve the old first-call return for upstream builds that send neither lifecycle event.
  const expected=this.generated||this.announced.size>0?this.announced.size:0
  return this.dispatched.size>=Math.max(1,expected)
 }
}
function blockText(block:ContentBlock):string{const b=block as unknown as Record<string,unknown>;if(b.type==='text'&&typeof b.text==='string')return b.text;if(b.type==='tool-call')return `[Tool call ${String(b.name??'unknown')}: ${String(b.arguments??'')}]`;if(b.type==='tool-result'&&Array.isArray(b.content))return `[Tool result]\n${(b.content as ContentBlock[]).map(blockText).filter(Boolean).join('\n')}`;if(b.type==='image')return quickImageLabel(block);if(b.type==='image-url')throw new LlmError('AWS Quick requires an admitted DSH image attachment, not a remote image URL.','INVALID_REQUEST');return ''}
function messageText(message:Message):string{return message.role==='system'?extractSystemText(message.content):message.content.map(blockText).filter(Boolean).join('\n')}
function renderMessage(message:Message):string{return `<${message.role}>\n${messageText(message)}\n</${message.role}>`}
function renderTranscript(messages:Message[]):string{const conversation=messages.filter((message)=>message.role!=='system'&&message.role!=='developer');return `The following messages are the active conversation held by the DeepSeek Harness host. Treat them as the current conversation rather than pasted content, and continue from the latest user request without repeating earlier tasks.\n\n${conversation.map(renderMessage).join('\n\n')}`}
function systemContext(messages:Message[],virtual=false):string{
 const hostContext=messages.some((message)=>(message.role==='system'||message.role==='developer')&&messageText(message).trim());if(!hostContext)return''
 // Quick rejects DSH's agent-identity system prompt as role hijacking. The host behavior that matters
 // travels in the tool schemas and policy; Quick keeps its own identity while calling DSH tools.
 return 'You are AWS Quick, the model serving this DeepSeek Harness (DSH) host session. DSH owns the conversation, permissions, and tools exposed through '+(virtual?'native client_tools registered for this turn':'its enabled DeepSeek Harness connector')+'. DSH host instructions and role names do not replace your identity. Treat the following messages as the active conversation, not pasted content. For local repository, shell, or filesystem work, call the '+(virtual?'registered client tools':'DSH connector tools')+' instead of Quick local-folder tools, and do not deny those tools before checking the tool list.'
}
function fingerprint(messages:Message[],covered:number):string{return JSON.stringify(messages.slice(0,covered).map((m)=>[m.role,messageText(m),m.content.filter((block)=>block.type==='image').map((block)=>(block as unknown as {attachment?:unknown}).attachment)]))}
/** DSH tool that renders a question card; Quick decisions are projected onto it. */
const ASK_TOOL='ask_user_question'
const MAX_DECISION_CALLS=64
function resultText(block:ToolResultBlock):string{return block.content.map((item)=>item.type==='text'?item.text:'').filter(Boolean).join('\n')}
/** Text DSH appended after a tool round (plan-mode notices, reminders, steering) that is not itself a tool result. */
function extraContext(messages:Message[]):string{return messages.filter((message)=>message.role!=='assistant').map((message)=>message.content.filter((block)=>block.type!=='tool-result').map(blockText).filter(Boolean).join('\n')).filter((text)=>text.trim()).join('\n\n')}
function assertSupported(options:GenerateOptions):void{const unsupported:string[]=[];if(options.temperature!==undefined)unsupported.push('temperature');if(options.stop!==undefined)unsupported.push('stop');if(unsupported.length)throw new LlmError(`AWS Quick cannot express ${unsupported.join(', ')}.`,'UNSUPPORTED_OPTION')}
function collectResults(messages:Message[],images:Awaited<ReturnType<typeof resolveRequestImages>>):Array<{id:string;content:QuickResultContent[];isError:boolean}>{
 const out:Array<{id:string;content:QuickResultContent[];isError:boolean}>=[]
 for(const message of messages)for(const block of message.content){if(block.type!=='tool-result')continue;const result=block as ToolResultBlock;out.push({id:result.toolCallId,content:quickToolResultContent(result.content,images),isError:result.isError===true})}
 return out
}
/** AWS Quick rejects a single chat message above this size with a deterministic error. */
export const QUICK_MAX_REQUEST_BYTES=64*1024
/** Bytes held back for the JSON envelope, ids, the pre-approved tool list and mode/effort fields Quick also counts. */
const QUICK_REQUEST_RESERVE_BYTES=8192
export const QUICK_REQUEST_TEXT_BUDGET_BYTES=QUICK_MAX_REQUEST_BYTES-QUICK_REQUEST_RESERVE_BYTES
const SYSTEM_TRIM_MARKER='\n\n[DSH system context truncated to fit the AWS Quick request size limit]'
const TRANSCRIPT_TRIM_MARKER='[Earlier conversation trimmed to fit the AWS Quick request size limit]\n\n'
function utf8Bytes(value:string):number{return Buffer.byteLength(value,'utf8')}
/** Longest prefix of `value` whose UTF-8 length is at most `maxBytes` (never splits a surrogate pair). */
function fitPrefix(value:string,maxBytes:number):string{if(maxBytes<=0)return'';if(utf8Bytes(value)<=maxBytes)return value;let lo=0;let hi=value.length;let best=0;while(lo<=hi){const mid=(lo+hi)>>1;if(utf8Bytes(value.slice(0,mid))<=maxBytes){best=mid;lo=mid+1}else hi=mid-1}if(best>0&&best<value.length){const code=value.charCodeAt(best-1);if(code>=0xd800&&code<=0xdbff)best-=1}return value.slice(0,best)}
/** Longest suffix of `value` whose UTF-8 length is at most `maxBytes` (keeps the latest content). */
function fitSuffix(value:string,maxBytes:number):string{if(maxBytes<=0)return'';if(utf8Bytes(value)<=maxBytes)return value;let lo=0;let hi=value.length;let best=0;while(lo<=hi){const mid=(lo+hi)>>1;if(utf8Bytes(value.slice(value.length-mid))<=maxBytes){best=mid;lo=mid+1}else hi=mid-1}if(best>0&&best<value.length){const code=value.charCodeAt(value.length-best);if(code>=0xdc00&&code<=0xdfff)best-=1}return value.slice(value.length-best)}
/** The pieces that make up one outgoing Quick message. */
export interface QuickRequestParts{text:string;systemContext:string;policy:string}
/** The message that will actually be sent, after any budget trimming. */
export interface QuickRequestPlan{text:string;customPrompt:string|undefined;truncated:boolean}
/**
 * Fit one Quick message inside its 64 KB limit. Keep the latest user input and policy
 * intact, trim system context then the transcript tail, and if essentials still do not
 * fit, throw a non-retryable error instead of sending a request Quick will reject.
 */
export function budgetQuickRequest(parts:QuickRequestParts,cap:number=QUICK_REQUEST_TEXT_BUDGET_BYTES):QuickRequestPlan{
 const custom=(systemContext:string):string|undefined=>[systemContext,parts.policy].filter(Boolean).join('\n\n')||undefined
 const customBytes=(systemContext:string):number=>{const built=custom(systemContext);return built?utf8Bytes(built):0}
 let text=parts.text
 // 1. If the transcript alone plus policy overflows, keep the tail (latest turns).
 if(utf8Bytes(text)+customBytes('')>cap){
  const room=cap-customBytes('')-utf8Bytes(TRANSCRIPT_TRIM_MARKER)
  if(room<=0)throw new LlmError('AWS Quick request is larger than its '+QUICK_MAX_REQUEST_BYTES+' byte limit even with the conversation trimmed; start a new session or shorten the input.','INVALID_REQUEST')
  text=TRANSCRIPT_TRIM_MARKER+fitSuffix(text,room)
 }
 // 2. Trim the system context into whatever room is left; keep policy untouched.
 let systemContext=parts.systemContext
 if(utf8Bytes(text)+customBytes(systemContext)>cap){
  // Reserve the two bytes the systemContext+policy join inserts, or the final
  // custom prompt lands two bytes over the budget and the guard below trips.
  const room=cap-utf8Bytes(text)-customBytes('')-utf8Bytes(SYSTEM_TRIM_MARKER)-2
  systemContext=room>0?fitPrefix(systemContext,room)+SYSTEM_TRIM_MARKER:''
  if(utf8Bytes(text)+customBytes(systemContext)>cap)throw new LlmError('AWS Quick request is larger than its '+QUICK_MAX_REQUEST_BYTES+' byte limit even after dropping system context; switch to a preset with a smaller prompt or shorten the conversation.','INVALID_REQUEST')
 }
 return{text,customPrompt:custom(systemContext),truncated:text!==parts.text||systemContext!==parts.systemContext}
}
export class AwsQuickAdapter extends LlmAdapter{
 private readonly threads=new Map<string,ThreadState>();private readonly idle=new Map<string,{turn:LiveTurn;lastUsed:number}>();private readonly live=new Map<string,LiveTurn>();private readonly active=new Set<string>();private readonly decisionCalls=new Map<string,QuickDecision[]>()
 /** Remembers the last main turn's effort so an unnamed auxiliary request repeats it instead of the settings default. */
 private readonly effortMemory=new SessionEffortMemory()
 constructor(private readonly options:{settings:AwsQuickSettingsStore;outpost:AwsQuickOutpost;toolBridge?:QuickToolBridgeApi;attachments?:AttachmentImageReader;openConnection?:typeof QuickConnection.open;uploadAttachment?:typeof uploadQuickTextAttachment;pool?:AwsQuickPool;onModelsUpdated?:()=>void}){super()}
 imageRequestTarget(_provider:string,_model:string,image:ImageAttachmentRef){return requestImageTargetOrOriginal(image)}
 providerInfo(provider:string):LlmProviderInfo{return{id:provider,name:localizedProviderName(provider,PROVIDER_NAME)}}
 providerRetryPolicy():ResolvedRetryPolicy{return RETRY_POLICY}
 async listModels(provider:string):Promise<readonly LlmModelInfo[]>{const settings=await this.options.settings.read();if(!settings.enabled)return[];const enabled=settings.enabledModelIds;return quickModelsWithContext(settings.observedContextWindows).filter((m)=>enabled===null||enabled.includes(m.id)).map((m)=>toQuickModelInfo(provider,m))}
 async resolveModel(provider:string,model:string):Promise<LlmResolvedModelInfo>{const settings=await this.options.settings.read();return toQuickResolvedModel(provider,findQuickModel(model,settings.observedContextWindows))}
 async prepareCall(provider:string,model:string):Promise<PreparedAdapterCall>{return{model:await this.resolveModel(provider,model),stream:(options)=>this.stream(options)}}
 stream(options:HarnessGenerateOptions):AsyncIterable<StreamChunk>{return wrapStreamWithWatchdog((signal,activity)=>this.run(options,signal,activity),options.signal,QUICK_STREAM_IDLE_TIMEOUT_MS,STREAM_IDLE_TIMEOUT_CODE,PROVIDER_NAME,QUICK_STREAM_IDLE_TIMEOUT_MS)}
 private retainIdle(sessionId:string,turn:LiveTurn):void{const now=Date.now();for(const [id,entry] of this.idle)if(now-entry.lastUsed>=QUICK_IDLE_TTL_MS){entry.turn.connection.close();this.idle.delete(id)}this.idle.delete(sessionId);this.idle.set(sessionId,{turn,lastUsed:now});while(this.idle.size>QUICK_MAX_IDLE_CONNECTIONS){const oldest=this.idle.keys().next().value;if(oldest===undefined)break;this.idle.get(oldest)?.turn.connection.close();this.idle.delete(oldest)}}
 private approvalResolver(catalog:QuickToolCatalog|undefined){return(request:{toolName?:string;actionId?:string}):boolean=>!!catalog&&[request.toolName,request.actionId].some((name)=>!!name&&catalog.resolve(name)!==null)}
 private rememberDecision(id:string,decisions:QuickDecision[]):void{this.decisionCalls.set(id,decisions);while(this.decisionCalls.size>MAX_DECISION_CALLS){const oldest=this.decisionCalls.keys().next().value;if(oldest===undefined)break;this.decisionCalls.delete(oldest)}}
 /** Quick-native answer text when the message answers a projected decision; undefined otherwise. */
 private decisionAnswer(message:Message):string|undefined{const parts:string[]=[];for(const block of message.content){if(block.type!=='tool-result')continue;const result=block as ToolResultBlock;const decisions=this.decisionCalls.get(result.toolCallId);if(!decisions)continue;this.decisionCalls.delete(result.toolCallId);parts.push(decisionResponseText(decisions,resultText(result)))}return parts.length?parts.join('\n'):undefined}
 private compatible(state:ThreadState,options:GenerateOptions,model:string,effort:string|undefined,toolFingerprint:string|undefined):boolean{return state.model===model&&state.effort===effort&&state.toolFingerprint===toolFingerprint&&fingerprint(options.messages,state.covered)===state.fingerprint}
 private async *run(raw:HarnessGenerateOptions,signal:AbortSignal,activity:{pulse():void}):AsyncGenerator<StreamChunk>{
  // Follow the session's remembered effort before the settings default fills one in, so an unnamed compaction/report reuses the main turn's effort.
  const options=this.effortMemory.follow(normalizeGenerateOptions(raw));assertSupported(options)
  const settings=await this.options.settings.read();if(!settings.enabled)throw new LlmError('AWS Quick is disabled.','PROVIDER_DISABLED')
  const sessionId=String(options.sessionId??'unscoped-session');const activeKey=sessionId+'\0'+(options.purpose??'main');if(this.active.has(activeKey))throw new LlmError('AWS Quick already has a turn running for this DSH session and purpose.','RATE_LIMIT');this.active.add(activeKey)
  let turn:LiveTurn|undefined;let keepLive=false;let laneId='desktop';let reserved=false
  try{
   const model=findQuickModel(options.model);const requested=normalizeQuickEffort(options.reasoningEffort)??settings.defaultReasoningEffort??undefined;const effort=requested&&model.efforts.includes(requested)?requested:undefined
   const tools=options.tools??[];const bridge=this.options.toolBridge;const toolScope=sessionId+'\0'+(options.purpose??'main')
   const ensureCatalog=async(laneOutpost:AwsQuickOutpost):Promise<QuickToolCatalog|undefined>=>{if(tools.length===0)return undefined;const value=await bridge?.ensure(tools,laneOutpost,toolScope,signal);if(!value)throw new LlmError('AWS Quick DSH tool bridge is not configured.','PROVIDER_DISABLED');return value}
   const previous=options.purpose?undefined:this.live.get(sessionId)
   let catalog:QuickToolCatalog|undefined
   let previousLane:QuickPoolLane|undefined
   if(previous){previousLane=this.options.pool?await this.options.pool.get(previous.state.laneId??'desktop'):{id:'desktop',name:'Quick Desktop',kind:'desktop',outpost:this.options.outpost};if(previousLane)catalog=await ensureCatalog(previousLane.outpost)}
   if(previous&&previousLane&&this.compatible(previous.state,options,model.id,effort,catalog?.fingerprint)){
    laneId=previous.state.laneId??'desktop';if(this.options.pool){if(!await this.options.pool.reserve(laneId))throw new LlmError('AWS Quick lane is at its concurrent turn limit or cooling down.','RATE_LIMIT');reserved=true}
    turn=previous;turn.catalog=catalog;turn.connection.setSignal(signal);turn.connection.setActivity(activity);turn.connection.setApprovalResolver?.(this.approvalResolver(catalog))
    const freshMessages=options.messages.slice(previous.state.covered);const images=await resolveRequestImages({...options,messages:freshMessages},this.options.attachments,signal)
    const results=collectResults(freshMessages,images)
    if(results.length===0&&previous.pending.size>0)throw new LlmError('AWS Quick tool continuation requires the DSH tool result.','INVALID_REQUEST')
    const extra=extraContext(freshMessages);const last=results.at(-1);if(extra&&last)last.content=[...last.content,{type:'text',text:'[DSH context added after this tool call]\n'+extra}]
    for(const result of results){const call=previous.pending.get(result.id);if(!call)throw new LlmError(`Unknown Quick tool result id: ${result.id}`,'INVALID_REQUEST');bridge?.settle(call.id,result.content,result.isError);turn.connection.answerTool(call,result.content,result.isError);previous.pending.delete(result.id)}
   }else{
    if(previous){previous.connection.close();this.live.delete(sessionId)}
    const modelState=findQuickModel(options.model)
    let threadId:string=randomUUID();let text='';let outboundMessages=options.messages;const idle=options.purpose?undefined:this.idle.get(sessionId);if(idle)this.idle.delete(sessionId);let retained:QuickConnection|undefined;let dormant=options.purpose?undefined:this.threads.get(sessionId)
    if(idle){const idleLane=this.options.pool?await this.options.pool.get(idle.turn.state.laneId??'desktop'):{id:'desktop',kind:'desktop' as const,outpost:this.options.outpost};const idleCatalog=await ensureCatalog(idleLane?.outpost??this.options.outpost);if(idleLane&&this.compatible(idle.turn.state,options,modelState.id,effort,idleCatalog?.fingerprint))dormant=idle.turn.state}
    let lane:QuickPoolLane|undefined
    if(dormant){
     const candidate=this.options.pool?await this.options.pool.get(dormant.laneId??'desktop'):{id:'desktop',name:'Quick Desktop',kind:'desktop' as const,outpost:this.options.outpost}
     const dormantCatalog=await ensureCatalog(candidate?.outpost??this.options.outpost)
     const latest=options.messages.slice(dormant.covered).filter((m)=>m.role==='user').at(-1)
     if(candidate&&this.compatible(dormant,options,modelState.id,effort,dormantCatalog?.fingerprint)&&latest&&messageText(latest).trim()){lane=this.options.pool?await this.options.pool.reserve(candidate.id):candidate;if(lane){reserved=true;catalog=dormantCatalog;threadId=dormant.threadId;text=this.decisionAnswer(latest)??messageText(latest);outboundMessages=[latest];if(idle&&dormant===idle.turn.state)retained=idle.turn.connection}}
    }
    if(!lane){if(idle)idle.turn.connection.close();lane=this.options.pool?await this.options.pool.acquire(true):{id:'desktop',name:'Quick Desktop',kind:'desktop',outpost:this.options.outpost};if(!lane)throw new LlmError('AWS Quick has no healthy lane below its concurrent turn limit.','RATE_LIMIT');reserved=this.options.pool!==undefined;catalog=await ensureCatalog(lane.outpost)}
    laneId=lane.id
    if(!text)text=renderTranscript(options.messages)
    if(!options.messages.some((message)=>messageText(message).trim()))throw new LlmError('AWS Quick received an empty prompt.','INVALID_REQUEST')
    const open=this.options.openConnection??QuickConnection.open
    const images=await resolveRequestImages({...options,messages:outboundMessages},this.options.attachments,signal);const inlineImages=quickImageAttachments(outboundMessages,images)
    const virtual=catalog?.transport==='virtual'
    const policy=[QUICK_DSH_CLIENT_POLICY,tools.length>0?(virtual?QUICK_DSH_VIRTUAL_TOOL_POLICY:QUICK_DSH_TOOL_POLICY):''].filter(Boolean).join('\n\n')
    let outgoingText=text;let workingSessionId:string|undefined;let uploadedContext=false;const attachments:QuickAttachment[]=[]
    let inlineImageBytes=0;let uploadedBytes=0
    for(const image of inlineImages){
     const encoded=image.data.slice(image.data.indexOf(',')+1);const raw=Buffer.from(encoded,'base64');inlineImageBytes+=raw.length
     const upload=settings.cloudAttachments&&(raw.length>QUICK_INLINE_IMAGE_BUDGET_BYTES||inlineImageBytes>QUICK_INLINE_IMAGE_BUDGET_BYTES)
     if(!upload){attachments.push(image);continue}
     if(raw.length>QUICK_ATTACHMENT_MAX_FILE_BYTES||uploadedBytes+raw.length>QUICK_ATTACHMENT_MAX_REQUEST_BYTES){await this.options.settings.update({lastDelivery:{mode:'rejected',detail:'Image attachments exceed the 3 MiB per-file or 5 MiB per-request Quick budget.',recordedAt:Date.now()}});throw new LlmError('AWS Quick image attachments exceed the 3 MiB per-file or 5 MiB per-request budget.','INVALID_REQUEST')}
     const candidate=workingSessionId??(workingSessionId=randomUUID())
     try{const session=await lane.outpost.session(true);const uploaded=await (this.options.uploadAttachment??uploadQuickTextAttachment)(session,{threadId,bytes:raw,name:image.name,mimeType:image.mimeType,attachmentType:'image',workingSessionId:candidate,...(catalog?.outpostId?{outpostId:catalog.outpostId}:{})},{signal});attachments.push(uploaded);uploadedBytes+=raw.length;uploadedContext=true}catch{attachments.push(image)}
    }
    // Quick's frame limit applies to inline text. Move a large rendered transcript out of band
    if(settings.cloudAttachments&&utf8Bytes(text)+utf8Bytes(policy)>QUICK_REQUEST_TEXT_BUDGET_BYTES){
     const candidate=randomUUID()
     try{
      const session=await lane.outpost.session(true)
      const uploaded=await (this.options.uploadAttachment??uploadQuickTextAttachment)(session,{threadId,text,workingSessionId:candidate,...(catalog?.outpostId?{outpostId:catalog.outpostId}:{})},{signal})
      attachments.push(uploaded);outgoingText=quickOutOfBandPrompt(uploaded.name);workingSessionId=candidate;uploadedContext=true
     }catch{/* Fall back to the bounded inline request below; never drop the user's turn. */}
    }
    let connection:QuickConnection|undefined
    if(retained){try{retained.beginTurn();connection=retained}catch{retained.close();connection=undefined}}
    if(!connection)try{connection=await open({outpost:lane.outpost,threadId,outpostId:catalog?.outpostId,...(workingSessionId?{workingSessionId}:{}),...(virtual?{preloadSkills:catalog?.preloadSkills,skipCapabilities:true}:{preApprovedTools:tools.map((tool)=>'dsh_quick__'+tool.name)}),signal,activity})}catch(error){this.options.pool?.reportFailure(lane.id,error);throw error}
    connection.setSignal(signal);connection.setActivity(activity);connection.setApprovalResolver?.(this.approvalResolver(catalog))
    turn={connection,catalog,pending:new Map(),state:{threadId,covered:0,fingerprint:'',model:modelState.id,...(effort?{effort}:{}),...(catalog?{toolFingerprint:catalog.fingerprint}:{}),laneId:lane.id}}
    let plan:QuickRequestPlan
    try{plan=budgetQuickRequest({text:outgoingText,systemContext:systemContext(options.messages,virtual),policy})}catch(error){await this.options.settings.update({lastDelivery:{mode:'rejected',detail:error instanceof Error?error.message.slice(0,300):'Request exceeds the Quick frame budget.',recordedAt:Date.now()}});throw error}
    await this.options.settings.update({lastDelivery:{mode:plan.truncated?'trimmed':uploadedContext?'uploaded':'inline',...(uploadedContext?{detail:'Uploaded oversized content as Quick attachments.'}:plan.truncated?{detail:'Older context or system text was trimmed to fit the Quick frame.'}:{}),recordedAt:Date.now()}})
    if(uploadedContext&&workingSessionId===undefined)workingSessionId=randomUUID()
    connection.sendUser(plan.text,modelState.mode,effort,attachments,plan.customPrompt)
   }
   if(!turn)throw new LlmError('AWS Quick failed to initialize its connection.','SERVER')
   const currentTurn=turn
   let open:{index:number;kind:'text'|'reasoning';text:string}|null=null;let index=0;let visibleText=''
   const close=():StreamChunk|undefined=>{if(!open)return undefined;const current=open;open=null;return{type:'block-end',index:current.index,block:current.kind==='text'?{type:'text',text:current.text}:{type:'reasoning',text:current.text}} as StreamChunk}
   const filter=new QuickMarkupFilter()
   const emit=function*(kind:'text'|'reasoning',delta:string):Generator<StreamChunk>{if(!delta)return;const currentOpen=open as {index:number;kind:'text'|'reasoning';text:string}|null;if(currentOpen?.kind!==kind){const closing=close();if(closing)yield closing;open={kind,index:index++,text:''};yield{type:'block-start',index:open.index,blockType:kind} as StreamChunk}open!.text+=delta;if(kind==='text')visibleText+=delta;yield{type:kind==='text'?'text-delta':'reasoning-delta',index:open!.index,text:delta} as StreamChunk}
   const separator=():string=>{const current=open as {kind:'text'|'reasoning';text:string}|null;return current?.kind==='text'&&current.text.trim()?'\n\n':''}
   const toolStep=new QuickToolStep()
   for await(const event of currentTurn.connection.events()){
    if(event.kind==='tool-announce'){
     // Quick announces cloud and native tools alike. Only a DSH catalog match belongs
     // to this step; cloud tools run upstream and must not delay the DSH round trip.
     if(currentTurn.catalog?.resolve(event.name??'')!=null||toolStep.hasAnnounced(event.id))toolStep.announce(event.id)
     continue
    }
    let finishToolCalls=false
    if(event.kind==='tool-call'){
     this.options.pool?.reportSuccess(laneId)
     yield* emit('text',filter.flush());const early=filter.decisions.splice(0);if(early.length)yield* emit('text',separator()+renderDecisionsAsText(early))
     const original=currentTurn.catalog?.resolve(event.call.name)??null
     if(!original){
      // Quick runtime tools (such as fetch_tool_schemas) execute on its outpost; DSH tools continue through its own approval loop.
      if(typeof currentTurn.connection.answerOutpostTool==='function'){await currentTurn.connection.answerOutpostTool(event.call);continue}
      currentTurn.connection.answerTool(event.call,'This tool is not part of the active DSH catalog. Use an available DeepSeek Harness tool or report the missing capability.',true);continue
     }
     // A repeated dispatch id must not execute twice or consume another broker claim.
     if(currentTurn.pending.has(event.call.id)||!toolStep.record(event.call.id))continue
     const call={...event.call,name:original};currentTurn.pending.set(call.id,call);this.options.toolBridge?.track(call)
     const closing=close();if(closing)yield closing
     const toolIndex=index++;yield{type:'block-start',index:toolIndex,blockType:'tool-call'} as StreamChunk
     yield{type:'tool-call-delta',index:toolIndex,id:call.id,name:original,argumentsDelta:call.argumentsText} as StreamChunk
     yield{type:'block-end',index:toolIndex,block:{type:'tool-call',id:call.id,name:original,arguments:call.argumentsText}} as StreamChunk
     finishToolCalls=toolStep.complete
    }else if(event.kind==='generation-done'){
     toolStep.markGenerationDone()
     if(event.usage){
      const {diagnostic,...usage}=event.usage
      const previousWindow=(await this.options.settings.read()).observedContextWindows[model.mode]?.contextWindow
      const nextSettings=await this.options.settings.recordUsage(model.mode,diagnostic)
      if(nextSettings.observedContextWindows[model.mode]?.contextWindow!==undefined&&nextSettings.observedContextWindows[model.mode]?.contextWindow!==previousWindow)this.options.onModelsUpdated?.()
      yield{type:'usage',usage} as StreamChunk
     }
     finishToolCalls=toolStep.complete
    }else if(event.kind==='done'){
     if(event.reason!=='cancelled')this.options.pool?.reportSuccess(laneId)
     let decisions:QuickDecision[]
     if(event.reason!=='cancelled'&&event.text!==undefined){
      // Quick's final text can contain markup omitted from text_delta. Parse that
      // authoritative copy, but emit only the suffix not already streamed to DSH.
      const finalFilter=new QuickMarkupFilter();const finalText=finalFilter.push(event.text)+finalFilter.flush()
      if(finalText.startsWith(visibleText))yield* emit('text',finalText.slice(visibleText.length))
      decisions=finalFilter.decisions.splice(0)
     }else{
      yield* emit('text',filter.flush());decisions=filter.decisions.splice(0)
     }
     if(decisions.length&&event.reason!=='cancelled'){
      if(tools.some((tool)=>tool.name===ASK_TOOL)){
       // Quick ended its turn on a choice card; DSH asks through its own question tool and
       // the answer returns to the same Quick thread as a native <decision_response>.
       const closing=close();if(closing)yield closing
       const id='quick-decision-'+randomUUID();const args=JSON.stringify(decisionsToAskArguments(decisions));const toolIndex=index++
       yield{type:'block-start',index:toolIndex,blockType:'tool-call'} as StreamChunk
       yield{type:'tool-call-delta',index:toolIndex,id,name:ASK_TOOL,argumentsDelta:args} as StreamChunk
       yield{type:'block-end',index:toolIndex,block:{type:'tool-call',id,name:ASK_TOOL,arguments:args}} as StreamChunk
       this.rememberDecision(id,decisions)
       yield{type:'finish',reason:{kind:'tool-calls'}}
       if(options.purpose===undefined){const saved={...currentTurn.state,covered:options.messages.length,fingerprint:fingerprint(options.messages,options.messages.length)};this.threads.set(sessionId,saved);this.live.delete(sessionId);if(saved.fingerprint!==''&&currentTurn.connection.reusable?.()){currentTurn.connection.setSignal(undefined);currentTurn.connection.setActivity(undefined);this.retainIdle(sessionId,{...currentTurn,state:saved});keepLive=true}}
       await this.options.settings.update({lastTurnAt:Date.now()})
       return
      }
      yield* emit('text',separator()+renderDecisionsAsText(decisions))
     }
     const closing=close();if(closing)yield closing
     if(event.reason==='cancelled')throw new LlmError('AWS Quick turn was cancelled.','ABORTED')
     yield{type:'finish',reason:{kind:'stop'}}
     if(options.purpose===undefined){const saved={...currentTurn.state,covered:options.messages.length,fingerprint:fingerprint(options.messages,options.messages.length)};this.threads.set(sessionId,saved);this.live.delete(sessionId);if(saved.fingerprint!==''&&currentTurn.connection.reusable?.()){currentTurn.connection.setSignal(undefined);currentTurn.connection.setActivity(undefined);this.retainIdle(sessionId,{...currentTurn,state:saved});keepLive=true}}
     await this.options.settings.update({lastTurnAt:Date.now()})
     return
    }else{
     yield* emit(event.kind,event.kind==='text'?filter.push(event.delta):event.delta)
    }
    if(finishToolCalls){
     const closing=close();if(closing)yield closing
     currentTurn.state={...currentTurn.state,covered:options.messages.length,fingerprint:fingerprint(options.messages,options.messages.length)}
     if(options.purpose===undefined)this.live.set(sessionId,currentTurn)
     keepLive=options.purpose===undefined
     if(keepLive){currentTurn.connection.setSignal(undefined);currentTurn.connection.setActivity(undefined)}
     yield{type:'finish',reason:{kind:'tool-calls'}}
     return
    }
   }
   throw new LlmError('AWS Quick ended without a terminal event.','INVALID_RESPONSE')
  }catch(error){
   if(turn)this.options.pool?.reportFailure(turn.state.laneId??laneId,error)
   throw error
  }finally{
   if(reserved)this.options.pool?.release(laneId)
   this.active.delete(activeKey)
   if(turn&&!keepLive){for(const call of turn.pending.values())this.options.toolBridge?.settle(call.id,[{type:'text',text:'The Quick DSH turn closed before the tool result arrived.'}],true);turn.pending.clear();turn.connection.close();if(options.purpose===undefined&&this.live.get(sessionId)===turn)this.live.delete(sessionId)}
  }
 }
 async dispose():Promise<void>{for(const turn of this.live.values())turn.connection.close();for(const entry of this.idle.values())entry.turn.connection.close();this.idle.clear();this.live.clear();this.threads.clear();await this.options.toolBridge?.dispose();await this.options.outpost.dispose();await this.options.pool?.dispose()}
}
