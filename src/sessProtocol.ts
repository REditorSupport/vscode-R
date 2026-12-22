export const SESS_PROTOCOL_VERSION = 3;

/**
 * Shown when a Workspace View request over the sess socket stops waiting. R
 * keeps the request queued, so the item can still open once R is idle.
 */
export const WORKSPACE_VIEW_LATE_MESSAGE =
    'R did not respond. The item may open when R finishes its current work.';

export function isSessRequestId(id: unknown): id is string | number {
    return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export type SessAttachJdv =
    | { address: string; view_kinds?: readonly string[] }
    | { unavailable: { code: 'listener_failed'; message: string } }
    | null;

export function acknowledgeSessAttach(id: string | number, jdv: SessAttachJdv = null): string {
    return JSON.stringify({ jsonrpc: '2.0', id, result: { jdv } }) + '\n';
}

export function rejectSessAttach(id: unknown, message: string): string {
    return (
        JSON.stringify({
            jsonrpc: '2.0',
            id: isSessRequestId(id) ? id : null,
            error: { code: -32602, message },
        }) + '\n'
    );
}
