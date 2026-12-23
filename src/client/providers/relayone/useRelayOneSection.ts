import { useCallback, useState } from 'react'
import type {
  RelayOneAccountAction,
  RelayOneConnectionDto,
  RelayOneEndpointId,
  RelayOneProtocol,
  RelayOneReasoningEffort,
  RelayOneSettingsUpdateDto,
  RelayOneStatusDto,
} from '../../../shared/relayone-contracts.ts'
import { useApiKeyLineSection, type ApiKeyLineClientApi } from '../../common/useApiKeyLineSection.ts'
import type { AccountProtocolMode, ProtocolMode } from '../../../shared/protocol-preference.ts'
import { get, messageOf, post, request } from './api.ts'

const relayOneApi: ApiKeyLineClientApi = { get, post, request, messageOf }

export interface RelayOneSectionProps { onModelChange?: () => void }

export function useRelayOneSection({ onModelChange }: RelayOneSectionProps = {}) {
  const [connection, setConnection] = useState<RelayOneConnectionDto | null>(null)
  const base = useApiKeyLineSection<RelayOneStatusDto, RelayOneSettingsUpdateDto, RelayOneConnectionDto>({
    api: relayOneApi,
    onModelChange,
    onKeyRemoved: () => setConnection(null),
  })
  const { adopt, keyValue, loadStatus, runAction, setKeyValue, update } = base

  /** Add one key to the pool; host verifies it upstream before touching rotation. */
  const saveKey = useCallback(async () => {
    const apiKey = keyValue.trim()
    if (apiKey === '') return
    await runAction('key', async () => {
      adopt(await post<RelayOneStatusDto>('/accounts', { action: 'add', apiKey }))
      setKeyValue('')
      setConnection(null)
      onModelChange?.()
    })
  }, [adopt, keyValue, onModelChange, runAction, setKeyValue])

  const testKey = useCallback(async () => {
    const apiKey = keyValue.trim()
    if (apiKey === '') return
    await runAction('test-key', async () => {
      adopt(await post<RelayOneStatusDto>('/accounts', { action: 'test', apiKey }))
      setConnection(null)
      onModelChange?.()
    })
  }, [adopt, keyValue, onModelChange, runAction])

  const accountAction = useCallback(async (
    label: string,
    action: RelayOneAccountAction,
    body: Record<string, unknown> = {},
  ) => {
    await runAction(label, async () => {
      adopt(await post<RelayOneStatusDto>('/accounts', { action, ...body }))
      onModelChange?.()
    })
  }, [adopt, onModelChange, runAction])

  const testConnection = useCallback(async () => {
    await runAction('connection', async () => {
      setConnection(await post<RelayOneConnectionDto>('/connection', {}))
      await loadStatus(true)
    })
  }, [loadStatus, runAction])

  const setEndpoint = useCallback(async (endpoint: RelayOneEndpointId) => {
    // The shown latency belongs to the address being left.
    setConnection(null)
    await update({ endpoint }, 'endpoint')
    onModelChange?.()
  }, [onModelChange, update])

  const refreshCatalog = useCallback(async () => {
    await runAction('catalog', async () => {
      adopt(await post<RelayOneStatusDto>('/catalog/refresh', {}))
      onModelChange?.()
    })
  }, [adopt, onModelChange, runAction])

  const { resetCache: _resetCache, ...baseView } = base.view

  return {
    ...baseView,
    connection,
    accountAction,
    testKey,
    saveKey,
    testConnection,
    refreshCatalog,
    setEndpoint,
    setProtocol: (protocol: ProtocolMode<RelayOneProtocol>) => update({ protocol }, 'protocol'),
    setAccountProtocol: (accountId: string, protocol: AccountProtocolMode<RelayOneProtocol>) => update({ accountProtocols: { [accountId]: protocol } }, 'protocol:' + accountId),
    setDefaultEffort: (defaultReasoningEffort: RelayOneReasoningEffort | null) => update({ defaultReasoningEffort }, 'effort'),
    setImageModel: (imageModel: string | null) => update({ imageModel }, 'media'),
    setImageTools: (imageTools: boolean) => update({ imageTools }, 'media'),
    setVideoModel: (videoModel: string | null) => update({ videoModel }, 'media'),
  }
}
