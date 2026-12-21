/*!
 * Type declarations for the vendored magpie-dia src/client.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
export function chatHeaders({ token, deviceHeader, context, kms, messageId, sessionId }: {
    token: any;
    deviceHeader: any;
    context: any;
    kms: any;
    messageId: any;
    sessionId: any;
}): {
    "Content-Type": string;
    Authorization: string;
    "User-Agent": string;
    "X-Client-Version": string;
    "Anthropic-Version": string;
    "Anthropic-Beta": string;
    "x-bcny-message-id": any;
    "x-bcny-dlp-resource-reporting": string;
    "x-bcny-encryption-context": string;
    "x-server-data-encrypted": any;
    traceparent: string;
    "sec-fetch-site": string;
    "sec-fetch-mode": string;
    "sec-fetch-dest": string;
    priority: string;
};
/** magpie 的 Anthropic 请求体 → Dia 的请求体。 */
export function buildPayload(incoming: any, { model, deviceId, sessionId, accountUuid }: {
    model: any;
    deviceId: any;
    sessionId: any;
    accountUuid?: string;
}): {
    model: any;
    max_tokens: number;
    stream: boolean;
    messages: any;
    system: any;
    tools: any;
    tool_choice: any;
    temperature: any;
    stop_sequences: any;
    thinking: any;
    output_config: any;
    metadata: {
        user_id: string;
    };
    anthropic_version: string;
    feature: string;
    sub_feature: string;
    qos: string;
};
/**
 * 工具白名单过滤。上游对名单外的工具名整单 400，所以要么剔除、要么桥接。
 */
export function filterTools(tools: any, { enabled }?: {
    enabled?: boolean;
}): {
    kept: any;
    removed: any[];
} | {
    kept: any[];
    removed: any[];
};
export function bridgeSection(tools: any): string;
export function systemWithBridge(system: any, bridgeText: any): any;
/**
 * 修工具配对：Anthropic 要求每个 tool_use 后面必须跟同 id 的 tool_result。
 * 桥接模式会重写历史，客户端也可能只发了一半 —— 上游见到半截直接 400。
 * 做法（与两份反推实现同思路）：
 *   · 孤儿 tool_result（找不到对应 tool_use）→ 丢掉
 *   · 缺结果的 tool_use → 补一条「没有返回」的 tool_result，而不是删调用（删了模型会以为自己没调过）
 */
export function repairToolPairs(messages: any): any;
/** 估算 token：中文按 1 字≈1 token 太保守，统一用 chars/3.5（与 count_tokens 的估算一致）。 */
export function estimateTokens(messages: any): number;
/**
 * 裁历史：保留第一条（通常是系统性的开场）与最后两条，从中间最老的开始丢，
 * 直到估算 token 落进预算。丢的时候成对丢，别把 tool_use 和它的结果拆开。
 */
export function trimHistory(messages: any, maxTokens?: number): any;
/** 从模型正文里把 <client_tool_call> 抠出来。 */
export function extractToolCalls(text: any): {
    calls: {
        name: string;
        input: any;
    }[];
    text: string;
};
/**
 * 上游 SSE → 明文事件。
 * 每个 `data:` 是 base64(nonce‖sealed)，AAD 里带 seq / 状态码 / `sse:<事件名>`，
 * 所以顺序和事件名都不能错位 —— 解不开也要照样消耗一个 seq。
 */
export function createSseDecryptor({ sessionKey, context, path, status }: {
    sessionKey: any;
    context: any;
    path?: string;
    status?: string;
}): {
    readonly dropped: number;
    readonly passedThrough: number;
    readonly seq: number;
    push(chunk: any): {
        event: string;
        json: string;
    }[];
};
