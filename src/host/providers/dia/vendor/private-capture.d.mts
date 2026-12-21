/*!
 * Type declarations for the vendored magpie-dia src/private-capture.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
/** 递归挑出关心的数值/布尔字段（字符串值一律不记）。 */
export function pickInteresting(node: any, trail?: string, depth?: number, out?: {}): {};
/** 记一条。没有关心的字段也要留字段名脚印，但不写值。 */
export function capturePrivateEvent(event: any, payload: any): {};
