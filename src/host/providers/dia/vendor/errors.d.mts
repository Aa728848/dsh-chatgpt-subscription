/*!
 * Type declarations for the vendored magpie-dia src/errors.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
export function describe(err: any): {
    code: string;
    message: string;
    status: number;
};
/** Anthropic 的错误信封；magpie 会把 message 原样显示给用户。 */
export function anthropicError(err: any, fallbackStatus?: number): {
    status: number;
    body: {
        type: string;
        error: {
            type: string;
            message: string;
            code: string;
        };
    };
};
/**
 * 470 其实是两类，不能混为一谈（两份反推实现的分歧就在这）：
 *   `suspicious_activity` → 账号被封：换号或申诉，重试一万次也没用
 *   `counterabuse`        → 传输层判定：等一会儿、换回真浏览器还有救
 * 混成一类会让「号已经封了」的用户一直看到「稍等十分钟」。
 */
export function classify470(text: any): "counterabuse" | "banned";
export function isCounterAbuse(status: any, text: any): boolean;
export function isCloudflareBlock(status: any, text: any): boolean;
export namespace CODES {
    let NETWORK: string;
    let BLOCKED: string;
    let COUNTERABUSE: string;
    let BANNED: string;
    let UNAUTHORIZED: string;
    let RATE_LIMITED: string;
    let QUOTA: string;
    let UPSTREAM: string;
    let WATCHTOWER: string;
    let TIMEOUT: string;
    let CHROMIUM: string;
    let BAD_REQUEST: string;
}
export class DiaError extends Error {
    /**
     * reason 是给内部判断用的细分原因，不面向用户：
     * 例如 `no-launch` 表示「本次调用只允许复用浏览器，而当时没有可复用的」——
     * 这既不是通道故障，也不是风控信号，上层据此换通道而不记失败。
     */
    constructor(message: any, { code, status, body, signIn, reason }?: {
        code?: string;
        status?: number;
        body?: any;
        signIn?: string;
        reason?: string;
    });
    code: string;
    status: number;
    body: any;
    signIn: string;
    reason: string;
}
