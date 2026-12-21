/*!
 * Type declarations for the vendored magpie-dia src/watchtower.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
/** 请求体的 AAD：label ‖ 00 00 ‖ context ‖ "POST" ‖ path ‖ 16×00 ‖ "body" */
export function buildRequestBodyAad(context: any, path: any): Buffer<ArrayBuffer>;
/** 响应事件的 AAD：label ‖ 00 01 ‖ context ‖ method ‖ path ‖ seq ‖ status ‖ "sse:"+event */
export function buildResponseEventAad(context: any, { path, seq, status, event }: {
    path: any;
    seq: any;
    status?: string;
    event: any;
}): Buffer<ArrayBuffer>;
export function newContext(seed?: any): Buffer<any>;
/** 头里的形状：v1:<base64url 无填充> */
export function contextHeader(context: any): string;
export function parseContextHeader(header: any): Buffer<ArrayBuffer> | null;
export function aeadSeal(key: any, nonce: any, plaintext: any, aad: any): Buffer<ArrayBuffer>;
export function aeadOpen(key: any, nonce: any, sealed: any, aad: any): Buffer<ArrayBuffer>;
/** 封一个请求体：返回完整 wire（含 12 字节 nonce 前缀）。 */
export function sealBody(plaintext: any, sessionKey: any, context: any, path: any): Buffer<ArrayBuffer>;
/** 开一条 SSE 事件的 data 值。 */
export function openEvent(dataText: any, sessionKey: any, context: any, { path, seq, status, event }: {
    path: any;
    seq: any;
    status?: string;
    event: any;
}): Buffer<ArrayBuffer>;
/**
 * 非 200 的加密错误体。
 *
 * 上游在错误时也会加密，但用的不是 SSE 分帧，而是一整块密文，AAD 里的事件名是 `"body"`。
 * seq 上游没有明说：两份反推实现都是按 [1, 0] 依次试 —— 试错成本很低（tag 不对立刻返回 null）。
 */
export function openErrorBody(wireText: any, sessionKey: any, context: any, { path, status }?: {
    path?: string;
    status?: string;
}): Buffer<ArrayBuffer> | null;
/** ECDH：客户端 P-256 私钥 → 公钥（未压缩 65 字节）。 */
export function generateClientKeyPair(): {
    publicKey: NonSharedBuffer;
    finish(serverPublicRaw: any): NonSharedBuffer;
};
export class WatchtowerError extends Error {
    constructor(message: any, code?: string);
    code: string;
}
export namespace _pureAead {
    export { pureSeal as seal };
    export { pureOpen as open };
}
declare function pureSeal(key: any, nonce: any, plaintext: any, aad: any): Buffer<ArrayBuffer>;
declare function pureOpen(key: any, nonce: any, sealed: any, aad: any): Buffer<ArrayBuffer>;
export {};
