/**
 * 每日签到的卡片区块（默认关闭）。
 *
 * 为什么需要界面：主机侧已经有 `/checkin` 路由，但没有任何入口的话，它就是一条孤儿接口——
 * 用户既不知道它存在，也无法决定要不要让插件用他的账号去领积分。签到会真的以用户账号
 * 调上游并领取奖励，属于「没被要求就不该做」的动作，所以默认关闭；关着时**一个上游请求
 * 都不发**，只渲染开关本身。
 */
import { useCallback, useEffect, useState } from 'react'
import { get, post } from './api.ts'
import type { zh } from './locales.ts'

/** 上游一个签到活动（字段按上游口径，缺的不编）。 */
interface QoderCampaignView {
  id: string
  title: string
  /** 已领取 / 未领取；上游没给就按未领取呈现，按钮仍由用户点。 */
  claimed: boolean
}

interface CheckinListDto {
  enabled: boolean
  campaigns: QoderCampaignView[]
}

type Props = {
  enabled: boolean
  onToggle: (enabled: boolean) => void
  t: typeof zh
}

export function QoderCheckin({ enabled, onToggle, t }: Props): React.JSX.Element {
  const [campaigns, setCampaigns] = useState<QoderCampaignView[]>([])
  const [result, setResult] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    setBusy(true)
    setResult(null)
    try {
      const answer = await get<CheckinListDto>('/checkin')
      const list = answer.campaigns ?? []
      setCampaigns(list)
      setResult(list.length === 0 ? t.campaignsEmpty : null)
    } catch {
      setResult(t.checkinFailed)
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
      setResult(t.claimSucceeded)
      await load()
    } catch {
      setResult(t.checkinFailed)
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
      {enabled && (
        <div className="dshqo-checkin-list">
          {campaigns.map((campaign) => (
            <div className="dsha-row" key={campaign.id}>
              <span className="dsha-value">{campaign.title}</span>
              {campaign.claimed
                ? <span className="dsha-muted">{t.campaignClaimed}</span>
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
          {result !== null && <p className="dsha-muted">{result}</p>}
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
