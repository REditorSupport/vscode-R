import type { AgentSettings, Submission } from './protocol';

export type BackendOwnership = 'managed' | 'adopted';
export type BackendCapabilities = Record<string, boolean>;
export interface RuntimeMetadata {
    rPid?: number;
    rVersion?: string;
    runtimeSessionId?: string;
    rPath?: string;
    libraryPaths?: string[];
}
export const INSPECTION_METHODS = [
    'workspace',
    'workspace_children',
    'workspace_view',
    'listview_navigate',
    'listview_view',
    'hover',
    'completion',
    'dataview_init',
    'dataview_page',
    'dataview_dispose',
] as const;
/** Inspection methods that are not published to arf and always use the sess socket. */
export const SOCKET_INSPECTION_METHODS = [
    'jdv_handle_request',
    'jdv_handle_close',
    'jdv_open_viewer',
] as const;
export type InspectionMethod =
    | (typeof INSPECTION_METHODS)[number]
    | (typeof SOCKET_INSPECTION_METHODS)[number];
/** Inspections that can open a jdv viewer at R's current route. */
export const VIEWER_OPENING_METHODS: ReadonlySet<InspectionMethod> = new Set([
    'workspace_view',
    'listview_view',
    'listview_navigate',
    'jdv_open_viewer',
]);
/**
 * Whether this inspection can open a viewer. A list view request from a window
 * without control carries `open_view: false`, and R refuses to open one then.
 */
export function opensViewer(method: InspectionMethod, params: Record<string, unknown>): boolean {
    if (method === 'listview_view' || method === 'listview_navigate') {
        // Only these carry open_view, and R honors it only for them.
        return params.open_view !== false;
    }
    return VIEWER_OPENING_METHODS.has(method);
}
export interface InspectionRequest {
    method: InspectionMethod;
    params: Record<string, unknown>;
    /**
     * Milliseconds. Over arf this is the execution deadline: R interrupts the
     * request when it passes. A request waits at most as long again to start.
     */
    timeout?: number;
    /**
     * Epoch milliseconds by which the request must have started. Set by the
     * first layer that makes the request wait, so later waits count towards it.
     */
    startBy?: number;
    /** Whether a viewer open that waited may still run, checked before it is sent. */
    current?: () => boolean;
}
export interface InputReply {
    value: string;
}
export interface ClientReply {
    result?: unknown;
    error?: string;
}
export interface ResizePlotRequest {
    device: string;
    plot: number;
    width: number;
    height: number;
}

/** Decoded application events; no provider sockets, wire packets or RPC identifiers. */
export type BackendEvent = (
    | { type: 'ready'; metadata: RuntimeMetadata; capabilities: BackendCapabilities }
    | { type: 'metadata'; metadata: RuntimeMetadata }
    | { type: 'started' }
    | { type: 'finished'; state: 'success' | 'error' | 'interrupted' }
    | { type: 'stream'; text: string; channel: string; external?: boolean }
    | { type: 'condition' | 'input' | 'display'; data: Record<string, unknown> }
    | { type: 'workspaceChanged' }
    | { type: 'notification' | 'viewer'; method: string; params: Record<string, unknown> }
    | { type: 'clientRequest'; id: string; method: string; params: unknown }
    | { type: 'clientRequestExpired'; id: string }
    | { type: 'external'; code: string; success: boolean }
    | { type: 'warning' | 'error' | 'truncated'; message: string }
    | { type: 'provider'; data: Record<string, unknown> }
    | { type: 'unavailable'; message: string }
    | { type: 'exit'; code?: number | null; signal?: string | null }
) & { executionId?: string };

export interface DispatchOptions {
    signal?: AbortSignal;
}

export interface SessionBackend {
    readonly ownership: BackendOwnership;
    readonly capabilities: BackendCapabilities;
    onEvent(listener: (event: BackendEvent) => void): () => void;
    start(): Promise<void>;
    /**
     * Acknowledges transport only. Started/finished events establish evaluation
     * outcome. `signal` cancels the dispatch until the code is written, which
     * then rejects with {@link DispatchNotSentError}; it has no effect after.
     */
    dispatch(submission: Submission, options?: DispatchOptions): Promise<void>;
    setJdvRoute?(revision: number, address?: string): void;
    inspect(request: InspectionRequest): Promise<unknown>;
    replyInput(reply: InputReply): Promise<void>;
    replyClientRequest(id: string, reply: ClientReply): Promise<void>;
    interrupt(): Promise<void>;
    /**
     * Explicit user Stop. Resolves after confirmed exit. An adopted runtime is
     * only asked to end and its process is never terminated; a runtime that
     * declines throws {@link StopRefusedError}.
     */
    stop(options?: { force?: boolean }): Promise<void>;
    resizePlot?(request: ResizePlotRequest): Promise<void>;
    /** Bounded, idempotent cleanup. Must not kill an adopted runtime. */
    dispose(): Promise<void>;
}

export type BackendFactory = (settings: AgentSettings) => SessionBackend;

/** Stop was declined before it had any effect, so the session keeps running. */
export class StopRefusedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'StopRefusedError';
    }
}

/** A dispatch failed before the code was sent, so R has not received it. */
export class DispatchNotSentError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DispatchNotSentError';
    }
}

export function socketInspectionMethod(method: InspectionMethod): boolean {
    return (SOCKET_INSPECTION_METHODS as readonly string[]).includes(method);
}

export function inspectionMethod(value: unknown): InspectionMethod {
    // The value is checked as given, so the method that is authorized is the one that runs.
    if (
        typeof value !== 'string' ||
        (!(INSPECTION_METHODS as readonly string[]).includes(value) &&
            !(SOCKET_INSPECTION_METHODS as readonly string[]).includes(value))
    ) {
        throw new Error('Unsupported inspection method');
    }
    return value as InspectionMethod;
}
