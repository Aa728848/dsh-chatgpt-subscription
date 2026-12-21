/*!
 * Type declarations for the vendored magpie-dia src/idle.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
/**
 * 空闲收工：浏览器只在真正用得上时活着。
 *
 * 起因（2026-12-09 实测）：插件每次读额度都会拉起一台 headless Edge，
 * 11 个进程、约 520MB，而且读完不关，一直挂到下次重启。
 * 光改成「读额度不开浏览器」还不够 —— 只要聊过一次，那台浏览器照样永远活着。
 *
 * 做法：enter/leave 包住每一次请求，计数归零后等 idleMs 再动手；
 * 这期间又来请求就取消计时。计时器 unref，不拖住宿主退出。
 */
export function createIdleCloser({ idleMs, onIdle, setTimer, clearTimer, }?: {
    idleMs?: number;
    onIdle?: () => void;
    setTimer?: typeof setTimeout;
    clearTimer?: typeof clearTimeout;
}): {
    readonly inflight: number;
    readonly armed: boolean;
    enter(): void;
    leave(): void;
    /** 关掉计时器，但不动 inflight（关浏览器时用）。 */
    dispose(): void;
};
