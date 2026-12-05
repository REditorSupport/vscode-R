export const SESS_PROTOCOL_VERSION = 3;

export function isSessRequestId(id: unknown): id is string | number {
    return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export type SessAttachJdv =
    | { address: string }
    | { unavailable: { code: 'listener_failed'; message: string } }
    | null;

/**
 * Managed tool settings of the host that accepted the attachment. A terminal
 * that reconnects after a window reload uses them instead of those it started
 * with, whose consent service may be gone.
 */
export interface SessAttachTools {
    consent_directory: string | null;
}

export function acknowledgeSessAttach(
    id: string | number,
    jdv: SessAttachJdv = null,
    tools?: SessAttachTools,
): string {
    return JSON.stringify({ jsonrpc: '2.0', id, result: { jdv, ...(tools && { tools }) } }) + '\n';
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
