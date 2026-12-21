/*!
 * Type declarations for the vendored magpie-dia src/bridge-stream.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
/** 决定「这段能不能立刻发出去」：从哪个位置开始必须留在缓冲里。 */
export function safeSplitPoint(buffer: any): any;
/** 从缓冲里抠出所有完整调用，返回剩下还得留着的尾巴。 */
export function drainToolCalls(buffer: any): {
    calls: {
        name: string;
        input: any;
    }[];
    rest: any;
    malformed: any;
    pending?: undefined;
} | {
    calls: {
        name: string;
        input: any;
    }[];
    rest: any;
    pending: any;
    malformed?: undefined;
};
/**
 * 事件进、SSE 出。用法：
 *   const rw = createBridgeRewriter()
 *   for (const frame of rewriter.push({event, json})) emit(frame)
 *   for (const frame of rewriter.finish()) emit(frame)
 */
export function createBridgeRewriter({ fallbackModel }?: {
    fallbackModel?: string;
}): {
    readonly toolCallCount: number;
    push({ event, json }: {
        event: any;
        json: any;
    }): any[];
    /** 流结束：把缓冲里剩下的发出去，补上收尾帧。 */
    finish(): string[];
    readonly started: boolean;
    readonly model: string;
    toolCalls: any[];
};
