// One card per line: the account half reads local pool objects, the quota half reads that line's own status route, and the two are merged here.
import type { AccountAuthStatus, AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'

export const WIDGET_BOARD_PROVIDER = 'dsh-chatgpt-subscription'

export function widgetFullName(id: string): string {
  return WIDGET_BOARD_PROVIDER + ':' + id
}

export const LINE_CARD_DATA_SOURCE_ID = 'line-card'
export const LINE_REFRESH_CAPABILITY_ID = 'line-refresh'
export const LINE_ACCOUNT_SWITCH_CAPABILITY_ID = 'line-account-switch'
export const LINE_ACCOUNT_STRATEGY_CAPABILITY_ID = 'line-account-strategy'

export interface LineCardWindow {
  label: string
  usedPercent: number
  windowMinutes: number | null
  resetsAt: number | null
}

export interface LineCardCredits {
  unlimited: boolean
  balance: string | null
}

export interface LineCardResetCredits {
  available: number
  expiresAt: number | null
}

export interface LineCardQuota {
  windows: LineCardWindow[]
  credits: LineCardCredits | null
  resetCredits: LineCardResetCredits | null
  fetchedAt: number | null
  refreshing: boolean
  error: string | null
}

export interface LineCardAccount {
  id: string
  label: string
  email: string | null
  primary: boolean
  plan: string | null
  cooldownUntil: number | null
  authStatus: AccountAuthStatus | null
  usedPercent: number | null
  resetsAt: number | null
  windows?: LineCardWindow[]
}

export interface LineCardData {
  line: string
  label: string
  signedIn: boolean
  installed: boolean
  planLabel: string | null
  accountLabel: string | null
  accounts: LineCardAccount[]
  activeAccountId: string | null
  strategy: AccountRotationStrategy
  quota: LineCardQuota | null
  error: string | null
}

const LINE_CARD_WINDOW_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['label', 'usedPercent', 'windowMinutes', 'resetsAt'],
  properties: {
    label: { type: 'string' },
    usedPercent: { type: 'number', minimum: 0, maximum: 100 },
    windowMinutes: { type: ['number', 'null'] },
    resetsAt: { type: ['number', 'null'] },
  },
}

const LINE_CARD_WINDOWS_SCHEMA: Record<string, unknown> = {
  type: 'array',
  items: LINE_CARD_WINDOW_SCHEMA,
}

export const LINE_CARD_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'line', 'label', 'signedIn', 'installed', 'planLabel', 'accountLabel',
    'accounts', 'activeAccountId', 'strategy', 'quota', 'error',
  ],
  properties: {
    line: { type: 'string', minLength: 1 },
    label: { type: 'string' },
    signedIn: { type: 'boolean' },
    installed: { type: 'boolean' },
    planLabel: { type: ['string', 'null'] },
    accountLabel: { type: ['string', 'null'] },
    accounts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id', 'label', 'email', 'primary', 'plan',
          'cooldownUntil', 'authStatus', 'usedPercent', 'resetsAt',
        ],
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          email: { type: ['string', 'null'] },
          primary: { type: 'boolean' },
          plan: { type: ['string', 'null'] },
          cooldownUntil: { type: ['number', 'null'] },
          authStatus: { enum: ['ok', 'expired', 'invalid', null] },
          usedPercent: { type: ['number', 'null'], minimum: 0, maximum: 100 },
          resetsAt: { type: ['number', 'null'] },
          // Optional, and NOT in this item's `required`: a line with no
          // per-account hook omits it entirely, so requiring it would reject the
          // nine lines that never opted in.
          windows: LINE_CARD_WINDOWS_SCHEMA,
        },
      },
    },
    activeAccountId: { type: ['string', 'null'] },
    strategy: { enum: ['sequential', 'round-robin', 'sticky'] },
    quota: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['windows', 'credits', 'resetCredits', 'fetchedAt', 'refreshing', 'error'],
          properties: {
            windows: LINE_CARD_WINDOWS_SCHEMA,
            credits: {
              anyOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['unlimited', 'balance'],
                  properties: {
                    unlimited: { type: 'boolean' },
                    balance: { type: ['string', 'null'] },
                  },
                },
                { type: 'null' },
              ],
            },
            resetCredits: {
              anyOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['available', 'expiresAt'],
                  properties: {
                    available: { type: 'integer', minimum: 0 },
                    expiresAt: { type: ['number', 'null'] },
                  },
                },
                { type: 'null' },
              ],
            },
            fetchedAt: { type: ['number', 'null'] },
            refreshing: { type: 'boolean' },
            error: { type: ['string', 'null'] },
          },
        },
        { type: 'null' },
      ],
    },
    error: { type: ['string', 'null'] },
  },
}

const LINE_ARGUMENT_PROPERTIES: Record<string, unknown> = {
  line: { type: 'string', minLength: 1 },
}

export const LINE_REFRESH_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['line'],
  properties: LINE_ARGUMENT_PROPERTIES,
}

export const LINE_ACCOUNT_SWITCH_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['line', 'accountId'],
  properties: {
    ...LINE_ARGUMENT_PROPERTIES,
    accountId: { type: 'string', minLength: 1 },
  },
}

export const LINE_ACCOUNT_STRATEGY_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['line', 'strategy'],
  properties: {
    ...LINE_ARGUMENT_PROPERTIES,
    strategy: { enum: ['sequential', 'round-robin', 'sticky'] },
  },
}
