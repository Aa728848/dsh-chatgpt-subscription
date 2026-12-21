/*!
 * Type declarations for the vendored magpie-dia src/auth.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
export function chromeUserAgent(version?: string): string;
export function accountHeaders({ token, deviceHeader }?: {
    token?: string;
    deviceHeader?: string;
}): {
    "Content-Type": string;
    "User-Agent": string;
    "X-Client-Version": string;
    "Sec-Fetch-Site": string;
    "Sec-Fetch-Mode": string;
    "Sec-Fetch-Dest": string;
    Priority: string;
};
export function parseCredentials(data: any, fallbackEmail?: string): {
    access: string;
    refresh: string;
    expires: number;
    email: string;
    userId: string;
};
/** 从 SSO 跳转地址里挖出这条流的 state（它在 continue 参数的下一层）。 */
export function stateFromRedirect(redirectUrl: any): string;
/** 用户粘回来的东西可能是整条回调 URL、`code=...&state=...`，也可能只有 code。 */
export function parseCallbackInput(raw: any, fallbackState?: string): {
    code: string;
    state: string;
};
export function createAccountClient({ transport, device }: {
    transport: any;
    device: any;
}): {
    /** 第一步：问这个邮箱该走哪个 SSO。 */
    beginSso(email: any, { signal }?: {}): Promise<{
        email: string;
        protocol: string;
        redirectUrl: string;
        state: string;
        kinds: any;
    }>;
    /** 第二步：用回调里的 code 换 token。 */
    completeSso({ email, code, state }: {
        email: any;
        code: any;
        state: any;
    }, { signal }?: {}): Promise<{
        access: string;
        refresh: string;
        expires: number;
        email: string;
        userId: string;
    }>;
    refresh(refreshToken: any, { email, signal }?: {
        email?: string;
        signal?: AbortSignal;
    }): Promise<{
        refresh: string;
        access: string;
        expires: number;
        email: string;
        userId: string;
    }>;
    attributes(token: any, { signal }?: {}): Promise<any>;
};
export namespace ACCOUNT_PATHS {
    let method: string;
    let initialAuth: string;
    let refreshToken: string;
    let logout: string;
    let attributes: string;
}
