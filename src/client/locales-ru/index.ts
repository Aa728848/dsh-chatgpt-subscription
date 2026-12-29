/** Russian language pack: language definition plus one dictionary per plugin-owned namespace; the declared fallback is `en`. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { NS_CLAUDE } from '../providers/claude/locales.ts'
import { NS_CLINE_PASS } from '../providers/cline-pass/locales.ts'
import { NS_COMMAND_CODE } from '../providers/command-code/locales.ts'
import { NS_GLM_CODING_PLAN } from '../providers/glm-coding-plan/locales.ts'
import { NS_KIMI_CODE } from '../providers/kimi-code/locales.ts'
import { NS_MINIMAX_CODE } from '../providers/minimax-code/locales.ts'
import { NS_OLLAMA } from '../providers/ollama/locales.ts'
import { NS_ANTIGRAVITY_ACP } from '../providers/antigravity-acp/locales.ts'
import { NS_OPENDESIGN } from '../providers/opendesign/locales.ts'
import { NS_DISPATCH_LEDGER } from '../features/dispatch-ledger/locales.ts'
import { NS_PROGRESS_UPDATES } from '../features/progress-updates/locales.ts'
import { NS_QODER } from '../providers/qoder/locales.ts'
import { NS_STEP_CODE } from '../providers/step-code/locales.ts'
import { NS_WORKBUDDY } from '../providers/workbuddy/locales.ts'
import { NS_QIANWEN } from '../providers/qianwen-token-plan/locales.ts'
import { NS_RELAYONE } from '../providers/relayone/locales.ts'
import { NS_CLAUDE_API } from '../providers/claude-api/locales.ts'
import { NS_CHATGPT_API } from '../providers/chatgpt-api/locales.ts'
import { NS_AWS_QUICK } from '../providers/aws-quick/locales.ts'
import { NS_COMPACT_AFTER_TURN } from '../features/compact-after-turn/locales.ts'
import { NS_SESSION_QUOTA } from '../features/session-quota/locales.ts'
import { NS } from '../providers/codex-chatgpt/locales.ts'
import { NS_MODEL_CHECKLIST } from '../common/model-checklist-labels.ts'
import { NS_OPENCODE_GO } from '../providers/opencode-go/locales.ts'
import { NS_SUB2API } from '../providers/sub2api/locales.ts'
import { NS_CODEARTS } from '../providers/codearts/locales.ts'
import { NS_COPILOT } from '../providers/copilot/locales.ts'
import { NS_ARK } from '../providers/volcengine-ark/locales.ts'
import { NS_QIANFAN } from '../providers/qianfan-token-plan/locales.ts'
import { NS_LONGCAT } from '../providers/longcat/locales.ts'
import { NS_GROK } from '../providers/grok/locales.ts'
import { NS_XIAOMI_MIMO } from '../providers/xiaomi-mimo/locales.ts'
import { NS_TOKENHUB } from '../providers/tencent-tokenhub/locales.ts'
import { NS_ATP } from '../providers/alibaba-token-plan/locales.ts'
import { NS_ZEN } from '../providers/opencode-zen/locales.ts'
import { NS_VERCEL_TOKEN_PASS } from '../providers/vercel-token-pass/locales.ts'
import { NS_COMPOSIO } from '../providers/composio/locales.ts'
import { NS_DOUBAO_WORK } from '../providers/doubao-work/locales.ts'
import { NS_ADVISOR } from '../features/advisor/locales.ts'
import { dictionary as claude } from './claude.ts'
import { dictionary as clinePass } from './cline-pass.ts'
import { dictionary as commandCode } from './command-code.ts'
import { dictionary as glmCodingPlan } from './glm-coding-plan.ts'
import { dictionary as hub } from './hub.ts'
import { dictionary as kimiCode } from './kimi-code.ts'
import { dictionary as minimaxCode } from './minimax-code.ts'
import { dictionary as ollama } from './ollama.ts'
import { dictionary as antigravityAcp } from './antigravity-acp.ts'
import { dictionary as openDesign } from './opendesign.ts'
import { dictionary as dispatchLedger } from './dispatch-ledger.ts'
import { dictionary as progressUpdates } from './progress-updates.ts'
import { dictionary as qoder } from './qoder.ts'
import { dictionary as stepCode } from './step-code.ts'
import { dictionary as workbuddy } from './workbuddy.ts'
import { dictionary as qianwen } from './qianwen-token-plan.ts'
import { dictionary as relayOne } from './relayone.ts'
import { dictionary as claudeApi } from './claude-api.ts'
import { dictionary as chatgptApi } from './chatgpt-api.ts'
import { dictionary as awsQuick } from './aws-quick.ts'
import { dictionary as compactAfterTurn } from './compact-after-turn.ts'
import { dictionary as sessionQuota } from './session-quota.ts'
import { dictionary as modelChecklist } from './model-checklist.ts'
import { dictionary as openCodeGo } from './opencode-go.ts'
import { dictionary as sub2Api } from './sub2api.ts'
import { dictionary as codearts } from './codearts.ts'
import { dictionary as copilot } from './copilot.ts'
import { dictionary as volcengineArk } from './volcengine-ark.ts'
import { dictionary as advisor } from './advisor.ts'
import { dictionary as qianfan } from './qianfan-token-plan.ts'
import { dictionary as longcat } from './longcat.ts'
import { dictionary as grok } from './grok.ts'
import { dictionary as xiaomiMimo } from './xiaomi-mimo.ts'
import { dictionary as tencentTokenHub } from './tencent-tokenhub.ts'
import { dictionary as alibabaTokenPlan } from './alibaba-token-plan.ts'
import { dictionary as openCodeZen } from './opencode-zen.ts'
import { dictionary as vercelTokenPass } from './vercel-token-pass.ts'
import { dictionary as composio } from './composio.ts'
import { dictionary as doubaoWork } from './doubao-work.ts'

export const RU_LOCALE = 'ru'

export function installRussianLocale(ctx: ClientContext): void {
  // `addLanguage` belongs to the language-pack contract; without it the pack cannot offer Russian, so skip rather than fail the whole client plugin.
  if (typeof ctx.locale?.addLanguage !== 'function') return

  ctx.effect(
    () => {
      try {
        return ctx.locale.addLanguage({ id: RU_LOCALE, label: 'Русский', fallback: 'en' })
      } catch {
        // Another pack may already have registered Russian; keep going so these dictionaries still attach.
        return () => {}
      }
    },
    'dsh-chatgpt-subscription: ru language',
  )

  // Namespace to dictionary, in hub card order so a gap is easy to spot.
  const dictionaries: Array<readonly [string, Record<string, string>]> = [
    [NS, hub],
    [NS_CLAUDE, claude],
    [NS_COMMAND_CODE, commandCode],
    [NS_KIMI_CODE, kimiCode],
    [NS_MINIMAX_CODE, minimaxCode],
    [NS_GLM_CODING_PLAN, glmCodingPlan],
    [NS_OLLAMA, ollama],
    [NS_STEP_CODE, stepCode],
    [NS_CLINE_PASS, clinePass],
    [NS_QODER, qoder],
    [NS_OPENDESIGN, openDesign],
    [NS_PROGRESS_UPDATES, progressUpdates],
    // Append new lines: shipped registration order never moves.
    [NS_WORKBUDDY, workbuddy],
    [NS_DISPATCH_LEDGER, dispatchLedger],
    [NS_ANTIGRAVITY_ACP, antigravityAcp],
    [NS_QIANWEN, qianwen],
    [NS_RELAYONE, relayOne],
    [NS_CLAUDE_API, claudeApi],
    [NS_CHATGPT_API, chatgptApi],
    [NS_AWS_QUICK, awsQuick],
    [NS_COMPACT_AFTER_TURN, compactAfterTurn],
    [NS_SESSION_QUOTA, sessionQuota],
    [NS_MODEL_CHECKLIST, modelChecklist],
    [NS_OPENCODE_GO, openCodeGo],
    [NS_COPILOT, copilot],
    [NS_ARK, volcengineArk],
    [NS_ADVISOR, advisor],
    [NS_QIANFAN, qianfan],
    [NS_LONGCAT, longcat],
    [NS_XIAOMI_MIMO, xiaomiMimo],
    [NS_TOKENHUB, tencentTokenHub],
    [NS_ATP, alibabaTokenPlan],
    [NS_ZEN, openCodeZen],
    [NS_GROK, grok],
    [NS_SUB2API, sub2Api],
    [NS_CODEARTS, codearts],
    [NS_VERCEL_TOKEN_PASS, vercelTokenPass],
    [NS_COMPOSIO, composio],
    [NS_DOUBAO_WORK, doubaoWork],
  ]

  for (const [ns, dictionary] of dictionaries) {
    ctx.effect(
      () => {
        try {
          return ctx.locale.register(ns, RU_LOCALE, dictionary)
        } catch {
          // Another pack may already have contributed this namespace.
          return () => {}
        }
      },
      `dsh-chatgpt-subscription: ru dictionary ${ns}`,
    )
  }
}
