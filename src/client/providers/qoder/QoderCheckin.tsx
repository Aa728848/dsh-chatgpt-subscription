/** 每日签到的卡片区块（默认关闭）。 为什么需要界面：主机侧已经有 `/checkin` 路由，但没有任何入口的话，它就是一条孤儿接口——
 * 用户既不知道它存在，也无法决定要不要让插件用他的账号去领积分。签到会真的以用户账号 调上游并领取奖励，属于「没被要求就不该做」的动作，所以默认关闭；关着时**一个上游请求
 * 都不发**，只渲染开关本身。
 */
import { useCallback, useEffect, useState } from 'react'
import { get, messageOf, post } from './api.ts'
import type { QoderCheckinCampaignDto, QoderCheckinListDto } from '../../../shared/qoder-contracts.ts'
import type { zh } from './locales.ts'

type Props = {
  enabled: boolean
  onToggle: (enabled: boolean) => void
  autoClaim: boolean
  onAutoClaimToggle: (enabled: boolean) => void
  t: typeof zh
}

/** 结果行：一句话结论 + 上游/主机给的原因（没有就只显示结论）。 */
type Outcome = { text: string; detail: string | null }

export function QoderCheckin({ enabled, onToggle, autoClaim, onAutoClaimToggle, t }: Props): React.JSX.Element {
  const [campaigns, setCampaigns] = useState<QoderCheckinCampaignDto[]>([])
  const [result, setResult] = useState<Outcome | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<boolean> => {
    setBusy(true)
    setResult(null)
    try {
      const answer = await get<QoderCheckinListDto>('/checkin')
      const list = answer.campaigns ?? []
      setCampaigns(list)
      setResult(list.length === 0 ? { text: t.campaignsEmpty, detail: null } : null)
      return true
    } catch (cause) {
      // 结论与原因分开给：只说「失败了」的话，用户分不清是上游没有活动还是端点本身坏了。
      setResult({ text: t.checkinFailed, detail: messageOf(cause) })
      return false
    } finally {
      setBusy(false)
    }
  }, [t])

  // 关着的时候一个请求都不发：这正是「默认关闭」的意义。
  useEffect(() => {
    if (!enabled) {
      setCampaigns([])
      setResult(null)
      return
    }
    void load()
  }, [enabled, load])

  const claim = async (campaignId: string): Promise<void> => {
    setBusy(true)
    setResult(null)
    try {
      await post('/checkin', { campaignId })
      // 领完要重读列表（那一行会变成「已领取」），而重读会把结果行清掉——
      // 只有重读也成功时才盖上「已提交领取」，否则用户看不到任何确认。
      if (await load()) setResult({ text: t.claimSucceeded, detail: null })
    } catch (cause) {
      setResult({ text: t.checkinFailed, detail: messageOf(cause) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="dsha-group dshqo-checkin">
      <div className="dsha-grouphead">
        <h3>{t.checkinTitle}</h3>
      </div>
      <p className="dsha-muted">{t.checkinHint}</p>
      <div className="dsha-pref-row">
        <label>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => { onToggle(event.target.checked) }}
          />
          {' '}
          {t.checkinToggle}
        </label>
      </div>
      {autoClaimVisible(enabled) && (
        <div className="dsha-pref-row">
          <div>
            <label>
              <input
                type="checkbox"
                checked={autoClaim}
                onChange={(event) => { onAutoClaimToggle(event.target.checked) }}
              />
              {' '}
              {t.checkinAutoToggle}
            </label>
            <p className="dsha-muted">{t.checkinAutoHint}</p>
          </div>
        </div>
      )}
      {enabled && (
        <div className="dshqo-checkin-list">
          {campaigns.map((campaign) => (
            <div className="dsha-row" key={campaign.id}>
              <span className="dsha-value">{campaign.title}</span>
              {campaign.rewardCredits !== undefined && (
                <span className="dsha-muted">
                  {t.campaignReward.replace('{count}', String(campaign.rewardCredits))}
                </span>
              )}
              {campaign.claimed
                ? <span className="dsha-muted">{t.campaignClaimed}</span>
                : campaign.claimable === false
                  ? <span className="dsha-muted">{t.campaignNotClaimable}</span>
                  : (
                    <button
                      className="dsha-btn"
                      disabled={busy}
                      onClick={() => { void claim(campaign.id) }}
                    >
                      {busy ? t.claiming : t.claim}
                    </button>
                  )}
            </div>
          ))}
          {result !== null && (
            <>
              <p className="dsha-muted">{result.text}</p>
              {result.detail !== null && result.detail !== '' && (
                <p className="dsha-muted">{result.detail}</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * 「关着就什么都不渲染」的判定（抽成纯函数便于测试直接断言）。
 *
 * 它是默认关闭的可见保证：关闭时列表、空态文案、领取按钮一律不出现。
 */
export function checkinBodyVisible(enabled: boolean): boolean {
  return enabled
}

/** 自动领取是签到开启后的二级动作；签到关闭时既不显示也不运行。 */
export function autoClaimVisible(enabled: boolean): boolean {
  return enabled
}
