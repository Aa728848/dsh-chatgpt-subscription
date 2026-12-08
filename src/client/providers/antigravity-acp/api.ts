import type {
  AntigravityAcpLoginStartDto,
  AntigravityAcpLoginStartRequestDto,
  AntigravityAcpLoginStatusDto,
  AntigravityAcpSettingsUpdateDto,
  AntigravityAcpStatusDto,
} from '../../../shared/antigravity-acp-contracts.ts'
import { createStrictEnvelopeApi } from '../../common/line-api.ts'

const api = createStrictEnvelopeApi('/antigravity-acp/api', 'Antigravity')

export class AntigravityAcpApi {
  status(): Promise<AntigravityAcpStatusDto> {
    return api.get<AntigravityAcpStatusDto>('/status')
  }

  update(patch: AntigravityAcpSettingsUpdateDto): Promise<AntigravityAcpStatusDto> {
    return api.post<AntigravityAcpStatusDto>('/settings', patch)
  }

  refresh(): Promise<AntigravityAcpStatusDto> {
    return api.post<AntigravityAcpStatusDto>('/refresh', {})
  }

  doctor(): Promise<{ ok: boolean; steps: { id: string; ok: boolean; detail: string }[] }> {
    return api.post('/doctor', {})
  }

  startLogin(options: AntigravityAcpLoginStartRequestDto = {}): Promise<AntigravityAcpLoginStartDto> {
    return api.post<AntigravityAcpLoginStartDto>('/login/start', options)
  }

  submitLoginCode(code: string): Promise<AntigravityAcpStatusDto> {
    return api.post<AntigravityAcpStatusDto>('/login/code', { code })
  }

  cancelLogin(): Promise<{ cancelled: boolean }> {
    return api.post<{ cancelled: boolean }>('/login/cancel', {})
  }

  logout(): Promise<AntigravityAcpStatusDto> {
    return api.post<AntigravityAcpStatusDto>('/logout', {})
  }

  loginStatus(): Promise<AntigravityAcpLoginStatusDto> {
    return api.get<AntigravityAcpLoginStatusDto>('/login/status')
  }
}
