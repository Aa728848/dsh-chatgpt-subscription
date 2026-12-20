import type { AwsQuickToolsDto } from '../../../shared/aws-quick-contracts.ts'
import type { AwsQuickSettings, AwsQuickSettingsStore } from './settings.ts'
import type { AwsQuickOutpost } from './outpost.ts'
import { AwsQuickToolBridge, type QuickToolBridgeApi, type QuickToolCatalog } from './tool-bridge.ts'
import { AwsQuickVirtualToolBridge } from './virtual-tool-bridge.ts'
import type { QuickResultContent } from './images.ts'
type Tool=Parameters<QuickToolBridgeApi['ensure']>[0]
type Mode=AwsQuickSettings['toolTransport']
/**
 * Selects the active tool transport from persisted settings. Catalog fingerprints include
 * the mode, so a settings change invalidates live/dormant turns built on the other transport.
 */
export class AwsQuickToolTransportRouter implements QuickToolBridgeApi{
 private mode:Mode
 private readonly legacy:AwsQuickToolBridge
 private readonly virtual:AwsQuickVirtualToolBridge
 private readonly pending=new Map<string,QuickToolBridgeApi>()
 constructor(private readonly settings:AwsQuickSettingsStore,outpost:AwsQuickOutpost,initialMode?:Mode){this.legacy=new AwsQuickToolBridge(outpost);this.virtual=new AwsQuickVirtualToolBridge(outpost);this.mode=initialMode??(process.env.DSH_AWS_QUICK_TOOL_TRANSPORT==='connector'?'connector':'virtual')}
 private active():QuickToolBridgeApi{return this.mode==='connector'?this.legacy:this.virtual}
 status():AwsQuickToolsDto{return this.active().status()}
 async prepare():Promise<AwsQuickToolsDto>{await this.reconfigure();return this.active().prepare()}
 async ensure(tools:Tool,outpost?:AwsQuickOutpost,scope?:string,signal?:AbortSignal):Promise<QuickToolCatalog>{
  await this.reconfigure();const mode=this.mode;const catalog=await this.active().ensure(tools,outpost,scope,signal);return {...catalog,fingerprint:mode+':'+catalog.fingerprint}
 }
 track(call:{id:string;name:string;argumentsText:string}):void{const bridge=this.active();this.pending.set(call.id,bridge);bridge.track(call)}
 settle(id:string,content:QuickResultContent[],isError=false):void{const bridge=this.pending.get(id)??this.active();this.pending.delete(id);bridge.settle(id,content,isError)}
 /** Called after the settings store was updated; disposes the previous transport before switching. */
 async reconfigure():Promise<void>{
  const desired=(await this.settings.read()).toolTransport;if(desired===this.mode)return
  await this.active().dispose();this.pending.clear();this.mode=desired
 }
 /** Virtual devices for external lanes are always owned by the virtual bridge, even while legacy is active. */
 forgetLane(outpost:AwsQuickOutpost):Promise<void>{return this.virtual.forget(outpost)}
 async dispose():Promise<void>{this.pending.clear();await Promise.allSettled([this.legacy.dispose(),this.virtual.dispose()])}
}
