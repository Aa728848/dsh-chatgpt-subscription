/*!
 * Type declarations for the vendored magpie-dia src/log.mjs module.
 * Upstream commit 326302454d200151783b81197190334bd65f01e5; MIT License.
 * Copyright (c) 2026 Zey0829 and contributors. See LICENSE in this directory.
 */
export function scrub(fields: any): {};
export namespace log {
    function info(event: any, fields: any): void;
    function warn(event: any, fields: any): void;
    function error(event: any, fields: any): void;
    const debug: boolean;
}
