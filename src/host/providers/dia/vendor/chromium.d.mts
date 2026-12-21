/*!
 * Type declarations for the vendored magpie-dia src/chromium.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
export function findChromiumBinary(): any;
/** 只允许连回环地址上的 CDP，避免把带凭据的最后一跳交给别的机器的调试端口。 */
export function isLoopbackWebSocket(wsUrl: any): boolean;
/** 杀进程前核对命令行确实属于本插件的 profile，PID 被复用时不会误杀。 */
export function verifyOwnedProcess(pid: any, profileDir: any): boolean;
export function killProcessTree(pid: any): boolean;
export class ChromiumTransport {
    constructor({ stateDir, timeoutMs, executablePath, idleMs }?: {
        stateDir?: string;
        timeoutMs?: number;
        executablePath?: string;
        idleMs?: number;
    });
    stateDir: any;
    timeoutMs: number;
    binary: any;
    proc: import("child_process").ChildProcess;
    port: number;
    wsUrl: string;
    tabs: Map<any, any>;
    origin: string;
    profileDir: string;
    tempProfile: string;
    idle: {
        readonly inflight: number;
        readonly armed: boolean;
        enter(): void;
        leave(): void;
        dispose(): void;
    };
    get available(): boolean;
    launching: any;
    /**
     * fetch 的替身：签名与全局 fetch 一致，返回真正的 Response。
     * options.launch=false 表示「只复用、不新起」：没有活着的浏览器就抛 no-launch，
     * 由调用方换通道 —— 读一个百分比不值得开一台 520MB 的浏览器。
     */
    fetch(input: any, init?: {}, { launch }?: {
        launch?: boolean;
    }): Promise<Response>;
    /** 收工：关掉**自己起的**浏览器（连子进程一起）并抹掉端点记录。复用来的不杀。 */
    close(): void;
    #private;
}
export namespace _internal {
    export { isLoopbackWebSocket };
    export { verifyOwnedProcess };
}
