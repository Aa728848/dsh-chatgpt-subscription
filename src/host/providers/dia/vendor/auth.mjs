/*!
 * Vendored from magpie-dia commit 326302454d200151783b81197190334bd65f01e5 (src/auth.mjs).
 * Copyright (c) 2026 Zey0829 and contributors. Licensed under the MIT License.
 * See LICENSE in this directory. Modified only for filesystem cleanup policy.
 */
/**
 * 账号域：Atlassian 身份系统（account.diabrowser.engineering）。
 *
 * 登录两步：
 *   1. POST /signin/method  { email }        → 拿到 SSO 跳转地址与该流的 state
 *   2. POST /signin/initialAuth { email, code, state, deviceId, deviceSignature }
 *      → accessToken / refreshToken
 * 续期：POST /signin/refreshToken 必须带 deviceId + deviceSignature，
 * 只发 refreshToken 会被 400 invalid_request（第三方逆向文档记录；本项目自身没有抓包）。
 */
import {
  AUTH_ORIGIN,
  CLIENT_VERSION,
  CHROME_VERSION,
} from "./constants.mjs"
import { DiaError, CODES, classify470, isCloudflareBlock, isCounterAbuse } from "./errors.mjs"
import { classifyUpstreamError } from "./status.mjs"

export const ACCOUNT_PATHS = {
  method: "/signin/method",
  initialAuth: "/signin/initialAuth",
  refreshToken: "/signin/refreshToken",
  logout: "/signin/logout",
  attributes: "/account/attributes",
}

export function chromeUserAgent(version = CHROME_VERSION) {
  return (
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
    `Chrome/${version}.0.0.0 Safari/537.36`
  )
}

export function accountHeaders({ token = "", deviceHeader = "" } = {}) {
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": chromeUserAgent(),
    "X-Client-Version": CLIENT_VERSION,
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Dest": "empty",
    Priority: "u=4, i",
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (deviceHeader) headers["X-Dia-Device-Id"] = deviceHeader
  return headers
}

function unwrap(data) {
  // 上游把凭据包在 result / credentials / data 里，层数不固定 —— 一层层剥到底，
  // 但只在真的剥动了的时候继续，避免死循环。
  let node = data
  for (let depth = 0; depth < 4; depth++) {
    if (!node || typeof node !== "object") break
    let moved = false
    for (const key of ["credentials", "result", "data"]) {
      if (node[key] && typeof node[key] === "object") {
        node = node[key]
        moved = true
        break
      }
    }
    if (!moved) break
  }
  return node && typeof node === "object" ? node : {}
}

export function parseCredentials(data, fallbackEmail = "") {
  const node = unwrap(data)
  const access = String(node.accessToken || node.access_token || node.token || "")
  const refresh = String(node.refreshToken || node.refresh_token || "")
  const expiresIn = Number(node.expiresIn || node.expires_in || 0)
  // Dia 的 initialAuth 并不总是回 expiresIn。原来缺省就写 0，
  // 而 magpie 的规矩是「expires 为 0 的账号永不续期」——于是 token 一到期就直接 401，
  // 谁都没想到去续。缺省时按 45 分钟估，保证 refresh 一定会被触发。
  const ASSUMED_TTL_SECONDS = 45 * 60
  if (!access) {
    throw new DiaError("登录成功但没有拿到 accessToken。", { code: CODES.UNAUTHORIZED, body: data })
  }
  return {
    access,
    refresh,
    expires: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : ASSUMED_TTL_SECONDS) * 1000,
    email: String(node.email || fallbackEmail || ""),
    userId: String(node.userID || node.userId || node.user_id || ""),
  }
}

/** 从 SSO 跳转地址里挖出这条流的 state（它在 continue 参数的下一层）。 */
export function stateFromRedirect(redirectUrl) {
  try {
    const outer = new URL(redirectUrl)
    const direct = outer.searchParams.get("state")
    if (direct) return direct
    const cont = outer.searchParams.get("continue") || ""
    if (!cont) return ""
    return new URL(cont).searchParams.get("state") || ""
  } catch {
    return ""
  }
}

/** 用户粘回来的东西可能是整条回调 URL、`code=...&state=...`，也可能只有 code。 */
export function parseCallbackInput(raw, fallbackState = "") {
  const text = String(raw || "").trim()
  if (!text) return { code: "", state: fallbackState }
  if (text.includes("://") || text.includes("code=")) {
    try {
      const url = text.includes("://") ? text : `https://callback.invalid/?${text.replace(/^\?/, "")}`
      const parsed = new URL(url)
      const code = parsed.searchParams.get("code") || parsed.searchParams.get("oidc_code") || ""
      const state = parsed.searchParams.get("state") || fallbackState
      if (code) return { code: code.trim(), state: state.trim() }
    } catch {
      // 落到下面的分隔符解析
    }
  }
  if (text.includes("|")) {
    const [head, ...rest] = text.split("|")
    return { code: head.trim(), state: (rest.join("|") || fallbackState).trim() }
  }
  return { code: text, state: fallbackState }
}

export function createAccountClient({ transport, device }) {
  async function requestJson(method, pathName, { payload, params, token = "", signal } = {}) {
    let url = AUTH_ORIGIN + pathName
    if (params) url += `?${new URLSearchParams(params).toString()}`
    const headers = accountHeaders({ token, deviceHeader: device?.signedHeader?.() || "" })
    const res = await transport.fetch(url, {
      method,
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal,
    })
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
    if (!res.ok) {
      if (res.status === 470) {
        const banned = classify470(text) === "banned"
        throw new DiaError(
          banned
            ? "账号域回了 470（账号级可疑活动）。若只是传输层问题，稍后再试；否则换账号。"
            : "账号域把这个请求判成非官方客户端（HTTP 470 counterabuse）。请确认通道走的是真浏览器。",
          { code: banned ? CODES.BANNED : CODES.COUNTERABUSE, status: res.status, body: text.slice(0, 400) },
        )
      }
      if (isCloudflareBlock(res.status, text)) {
        throw new DiaError(
          "被 Cloudflare 拦在门外（HTTP 403）。换出口、或让请求走真浏览器通道再试。",
          { code: CODES.BLOCKED, status: res.status, body: text.slice(0, 400) },
        )
      }
      const semantic = classifyUpstreamError(res.status, text)
      if (semantic) throw new DiaError(semantic.message, { code: semantic.code, status: semantic.status, body: text.slice(0, 400) })
      const message = data ? String(data.message || data.error?.message || JSON.stringify(data)) : text.slice(0, 300)
      throw new DiaError(`账号域 HTTP ${res.status}：${message.slice(0, 300)}`, {
        code: res.status === 401 ? CODES.UNAUTHORIZED : CODES.UPSTREAM,
        status: res.status,
        body: data || text.slice(0, 400),
      })
    }
    if (!data || typeof data !== "object") {
      throw new DiaError("账号域回了非 JSON。", { code: CODES.UPSTREAM, status: res.status })
    }
    return data
  }

  return {
    /** 第一步：问这个邮箱该走哪个 SSO。 */
    async beginSso(email, { signal } = {}) {
      const normalized = String(email || "").trim()
      if (!normalized.includes("@")) {
        throw new DiaError("需要一个 Dia 账号邮箱。", { code: CODES.BAD_REQUEST, status: 400 })
      }
      const data = await requestJson("POST", ACCOUNT_PATHS.method, {
        payload: { email: normalized },
        params: { embed_flow: "true", rebrand: "true" },
        signal,
      })
      const result = data.result && typeof data.result === "object" ? data.result : data
      const methods = Array.isArray(result.methods) ? result.methods : []
      for (const method of methods) {
        const redirectUrl = method?.sso?.redirectUrl
        if (typeof redirectUrl === "string" && redirectUrl) {
          return {
            email: normalized,
            protocol: String(method.protocol || ""),
            redirectUrl,
            state: stateFromRedirect(redirectUrl),
            /// 账号域说这个邮箱走密码 / 验证码，而非 SSO 时，界面要能提示
            kinds: methods.map((m) => String(m.protocol || m.type || "")).filter(Boolean),
          }
        }
      }
      throw new DiaError(
        "这个邮箱没有返回 SSO 跳转地址：账号可能未开通 Dia，或该域名走的是企业 SSO，需要在官方客户端里登。",
        { code: CODES.UNAUTHORIZED, body: result },
      )
    },

    /** 第二步：用回调里的 code 换 token。 */
    async completeSso({ email, code, state }, { signal } = {}) {
      const payload = {
        code: String(code || "").trim(),
        state: String(state || "").trim(),
        email: String(email || "").trim(),
        ...device.deviceFields(),
      }
      if (!payload.code) throw new DiaError("回调里没有 code。", { code: CODES.BAD_REQUEST, status: 400 })
      const data = await requestJson("POST", ACCOUNT_PATHS.initialAuth, {
        payload,
        params: { embed_flow: "true" },
        signal,
      })
      return parseCredentials(data, payload.email)
    },

    async refresh(refreshToken, { email = "", signal } = {}) {
      const token = String(refreshToken || "").trim()
      if (!token) throw new DiaError("没有 refresh token 可续。", { code: CODES.UNAUTHORIZED })
      const data = await requestJson("POST", ACCOUNT_PATHS.refreshToken, {
        payload: { refreshToken: token, ...device.deviceFields() },
        signal,
      })
      const creds = parseCredentials(data, email)
      return { ...creds, refresh: creds.refresh || token }
    },

    async attributes(token, { signal } = {}) {
      return requestJson("GET", ACCOUNT_PATHS.attributes, { token, signal })
    },
  }
}
