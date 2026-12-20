import {createHash,randomUUID} from 'node:crypto'
import type {GenerateOptions} from '../../common/llm-compat.ts'
import type {AwsQuickToolsDto} from '../../../shared/aws-quick-contracts.ts'
import type {AwsQuickOutpost} from './outpost.ts'
import type {QuickToolCatalog} from './tool-bridge.ts'
import type {QuickResultContent} from './images.ts'
type Tool=NonNullable<GenerateOptions['tools']>[number]
const MAX_TOOLS=128
const MAX_DESCRIPTION=8_000
const CLIENT_CONNECTOR='mcp__client_tools'
/** Virtual Outpost names tools independently of their DSH names. Keep Bedrock's 64-char ceiling. */
export function virtualToolAlias(name:string):string{const hash=createHash('sha256').update(name).digest('hex').slice(0,16);const slug=name.toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,17)||'tool';return `tool__${hash}_${slug}`}
function chooseTools(tools:Tool[]):Tool[]{const seen=new Set<string>();const unique=tools.filter((tool)=>{if(seen.has(tool.name))return false;seen.add(tool.name);return true});if(unique.length<=MAX_TOOLS)return unique;const core=/^(?:bash|sh|shell|exec|read|write|edit|apply_patch|multi_edit|grep|glob|list|web_fetch|web_search|todo|task|agent)$/i;return unique.map((tool,index)=>({tool,index,score:/^w+$/.test(tool.name)&&core.test(tool.name)?0:1})).sort((a,b)=>a.score!==b.score?a.score-b.score:a.index-b.index).slice(0,MAX_TOOLS).sort((a,b)=>a.index-b.index).map((entry)=>entry.tool)}
function digest(tools:Tool[]):string{return createHash('sha256').update(JSON.stringify(tools.map((tool)=>[tool.name,tool.description,tool.parameters]))).digest('hex').slice(0,16)}
interface Registration{ready:Promise<void>;catalog:QuickToolCatalog}
/**
 * Virtual outpost tool transport. Tools are registered as temporary DESKTOP outpost
 * capabilities instead of a persistent Quick UI connector, so no manual approval is needed.
 * Every lane's own outpost session registers its own device and every result returns on the
 * WebSocket that dispatched the call. Registrations are removed when the bridge is disposed.
 */
export class AwsQuickVirtualToolBridge{
 private readonly registrations=new Map<AwsQuickOutpost,Map<string,Registration>>()
 private readonly pending=new Map<string,{id:string;name:string;argumentsText:string}>()
 private tools:AwsQuickToolsDto={state:'not_initialized'}
 constructor(private readonly primary:AwsQuickOutpost){}
 status():AwsQuickToolsDto{return{...this.tools}}
 async prepare():Promise<AwsQuickToolsDto>{this.tools={state:'ready'};return this.status()}
 async ensure(tools:Tool[],outpost?:AwsQuickOutpost,scope='shared',signal?:AbortSignal):Promise<QuickToolCatalog>{
  const target=outpost??this.primary
  if(tools.length===0)throw new Error('Cannot register an empty Quick tool catalog.')
  const selected=chooseTools(tools);const fingerprint=digest(selected);const registrationKey=scope+'\0'+fingerprint;let entries=this.registrations.get(target)
  if(!entries){entries=new Map();this.registrations.set(target,entries)}
  const existing=entries.get(registrationKey);if(existing){await existing.ready;return existing.catalog}
  const outpostId=randomUUID();const deviceName='device '+createHash('sha256').update(outpostId).digest('hex').slice(0,16);const slug=deviceName.replace(/ /g,'_')
  const byOriginal=new Map<string,string>();const byWire=new Map<string,string>();const byModel=new Map<string,string>()
  for(const tool of selected){const alias=virtualToolAlias(tool.name);const model=`${slug}_${alias}`.length<=64?`${slug}_${alias}`:`t_${createHash('sha256').update(alias).digest('hex').slice(0,8)}_${alias.slice(-53)}`;byOriginal.set(tool.name,tool.name);byWire.set(alias,tool.name);byModel.set(model,tool.name)}
  const resolve=(name:string):string|null=>{
   const trimmed=name.trim();if(!trimmed)return null
   if(/^device_[0-9a-f]{8,}_/i.test(trimmed)&&!trimmed.toLowerCase().startsWith(slug.toLowerCase()+'_'))return null
   const exact=byOriginal.get(trimmed)??byWire.get(trimmed)??byModel.get(trimmed);if(exact)return exact
   for(const prefix of [slug+'__',slug+'_',CLIENT_CONNECTOR+'__',CLIENT_CONNECTOR+'_']){if(trimmed.startsWith(prefix)){const found=byWire.get(trimmed.slice(prefix.length));if(found)return found}}
   if(/^t_[0-9a-f]{8}_/i.test(trimmed))return null
   return byOriginal.get(trimmed)??null
  }
  const catalog:QuickToolCatalog={id:'dsh-quick-virtual-'+outpostId,fingerprint,outpostId,transport:'virtual',preloadSkills:['client_tools'],resolve}
  const capability={name:CLIENT_CONNECTOR,description:'Tools provided by the connected client',tools:selected.map((tool)=>({name:virtualToolAlias(tool.name),description:tool.description.slice(0,MAX_DESCRIPTION),inputSchema:tool.parameters??{type:'object',properties:{}},isReadTool:false}))}
  this.tools={state:'pending'}
  const registration:Registration={catalog,ready:(async()=>{try{const session=await target.session(true);await target.putVirtualOutpost(session,outpostId,deviceName,[capability],signal);this.tools={state:'ready'}}catch(error){entries.delete(registrationKey);if(entries.size===0)this.registrations.delete(target);this.tools={state:'error',detail:error instanceof Error?error.message.slice(0,240):'Virtual outpost registration failed.'};throw error}})()}
  entries.set(registrationKey,registration);await registration.ready;return catalog
 }
 track(call:{id:string;name:string;argumentsText:string}):void{this.pending.set(call.id,call)}
 settle(id:string,_content:QuickResultContent[],_isError=false):void{this.pending.delete(id)}
 /** Remove registrations belonging to an external lane before that outpost is disposed. */
 async forget(outpost:AwsQuickOutpost):Promise<void>{
  const entries=this.registrations.get(outpost);if(!entries)return;this.registrations.delete(outpost)
  await this.unregister(outpost,entries)
 }
 private async unregister(outpost:AwsQuickOutpost,entries:Map<string,Registration>):Promise<void>{
  try{const session=await outpost.session(false);for(const {catalog} of entries.values())await outpost.unregisterVirtualOutpost(session,catalog.outpostId)}catch{/* The lane may already be gone; never retain credentials or block removal. */}
 }
 async dispose():Promise<void>{
  const all=[...this.registrations.entries()];this.registrations.clear();this.pending.clear();this.tools={state:'not_initialized'}
  await Promise.allSettled(all.map(([outpost,entries])=>this.unregister(outpost,entries)))
 }
}
