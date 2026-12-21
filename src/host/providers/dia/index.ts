/** Public host surface of the Dia subscription line; shared/client registration stays outside this directory. */
export {
  DiaAdapter,
  clearDiaRuntimeState,
  diaCooldownRemaining,
  type DiaAdapterOptions,
  type DiaQuotaResult,
} from './adapter.ts'
export {
  createDiaDeviceAccess,
  ensureDiaDevice,
  type DiaDeviceAccess,
} from './device-identity.ts'
export {
  DIA_QUOTA_CACHE_TTL_MS,
  DIA_QUOTA_PATH,
  DiaQuotaManager,
  fetchDiaQuota,
  parseDiaQuota,
  type DiaQuotaOptions,
} from './quota.ts'
export {
  createDiaRoutes,
  parseDiaSettingsUpdate,
  registerDiaRoutes,
  type DiaRouteOptions,
  type DiaRoutesOptions,
} from './routes.ts'
export { DiaTransport } from './transport.ts'
export {
  DiaCredentialStore,
  DiaDeviceStore,
  DiaSettingsStore,
  credentialPath,
  defaultDiaSettings,
  devicePath,
  parseDiaCredentials,
  parseDiaDevice,
  parseDiaSettings,
  settingsPath,
  type DiaCredentials,
  type DiaDeviceRecord,
  type DiaSettings,
  type DiaSettingsPatch,
} from './token-store.ts'
export {
  DIA_MODELS,
  DIA_DEFAULT_REASONING_EFFORT,
  DIA_REASONING_EFFORTS,
  DIA_PROVIDER_ID,
  DIA_PROVIDER_NAME,
  DIA_ROUTE_PREFIX,
  type DiaConnectionDto,
  type DiaLoginBeginDto,
  type DiaLoginCompleteDto,
  type DiaModelId,
  type DiaModelOption,
  type DiaReasoningEffort,
  isDiaReasoningEffort,
  type DiaQuotaDto,
  type DiaQuotaRefreshDto,
  type DiaQuotaWindow,
  type DiaSettingsUpdateDto,
  type DiaStatusDto,
} from '../../../shared/dia-contracts.ts'
export { diaModelOptions, resolveDiaModel, type DiaModelEntry } from './model-catalog.ts'
export { buildDiaIncoming, buildDiaWireBody, sseRaw, type DiaIncomingRequest, type DiaWireIds } from './mapper.ts'
export {
  assertClaudeApiStreamComplete,
  closeClaudeApiStream,
  createClaudeApiStreamState,
  feedClaudeApiPayload,
  processClaudeApiLine,
  type ClaudeApiCompactionEvent,
  type ClaudeApiStreamState,
  type ClaudeApiTokenUsage,
} from './stream.ts'
export { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

import type { DiaAdapter as DiaAdapterClass, DiaAdapterOptions as DiaAdapterOptionsType } from './adapter.ts'
import { DiaAdapter } from './adapter.ts'
import { DiaCredentialStore as Credentials, DiaDeviceStore as DeviceStore, DiaSettingsStore as Settings } from './token-store.ts'

/** Convenience factory for wiring; callers may also construct DiaAdapter directly. */
export function createDiaAdapter(
  credentials: Credentials = new Credentials(),
  settings: Settings = new Settings(),
  options: DiaAdapterOptionsType = {},
): DiaAdapterClass {
  return new DiaAdapter(credentials, settings, options)
}
export function createDiaLineAdapter(credentials: Credentials = new Credentials(), settings: Settings = new Settings(), options: DiaAdapterOptionsType = {}): DiaAdapterClass {
  return new DiaAdapter(credentials, settings, options)
}
export type { DeviceStore }
