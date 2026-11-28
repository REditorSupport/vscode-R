import type { WebR } from 'webr';
import { fileSystemBootstrap } from './fileSystemWorker';

export const WEBR_FILE_LIMIT = 16 * 1024 * 1024;
export const WEBR_FILE_CHUNK = 256 * 1024;
export type WebRFileType = 'file' | 'directory';
export interface WebRFileStat {
    type: WebRFileType;
    size: number;
    ctime: number;
    mtime: number;
    version: string;
    readonly?: boolean;
}
export interface WebRFileWriteOptions {
    create: boolean;
    overwrite: boolean;
    expected?: string;
}
export interface WebRFileAccess {
    stat(path: string): Promise<WebRFileStat>;
    readDirectory(path: string): Promise<[string, WebRFileType][]>;
    readFile(path: string): Promise<{ bytes: Uint8Array; version: string }>;
    writeFile(
        path: string,
        bytes: Uint8Array,
        options: WebRFileWriteOptions,
        beforeCommit?: () => void,
    ): Promise<string>;
    createDirectory(path: string): Promise<void>;
    delete(path: string, options: { recursive: boolean }): Promise<void>;
    rename(from: string, to: string, options: { overwrite: boolean }): Promise<void>;
}
export type WebRFileErrorCode =
    | 'FileNotFound'
    | 'FileExists'
    | 'FileNotADirectory'
    | 'FileIsADirectory'
    | 'NoPermissions'
    | 'Unavailable'
    | 'FileModifiedSince';
export class WebRFileError extends Error {
    constructor(
        readonly code: WebRFileErrorCode,
        message: string,
    ) {
        super(`WebRFileError[${code}]: ${message}`);
        this.name = 'WebRFileError';
    }
}

function base64(bytes: Uint8Array): string {
    let text = '';
    for (let i = 0; i < bytes.length; i += 16384) {
        text += String.fromCharCode(...bytes.subarray(i, i + 16384));
    }
    return btoa(text);
}

type RunFileOperation = <T>(operation: () => Promise<T>) => Promise<T>;

/** All paths and file contents cross the R boundary as data. The fixed bridge
 * runs its checks and each filesystem mutation synchronously in the worker.
 */
export function createWebRFileAccess(
    runtime: WebR,
    run: RunFileOperation = (operation) => operation(),
): WebRFileAccess {
    let initialized = false;
    let tail = Promise.resolve();
    const encoder = new TextEncoder();
    function schedule<T>(operation: () => Promise<T>): Promise<T> {
        const result = tail.then(() =>
            run(async () => {
                if (!initialized) {
                    await runtime.evalRVoid('webr::eval_js(script)', {
                        env: { script: fileSystemBootstrap },
                    });
                    initialized = true;
                }
                return operation();
            }),
        );
        tail = result.then(
            () => {},
            () => {},
        );
        return result;
    }
    async function call<T>(request: Record<string, unknown>): Promise<T> {
        const encoded = base64(encoder.encode(JSON.stringify(request)));
        const expression = 'globalThis.Module.vscodeRFileRequest("' + encoded + '")';
        const response = await runtime.evalRString('webr::eval_js(script)', {
            env: { script: expression },
        });
        const result = JSON.parse(response) as
            | { value: T }
            | { error: WebRFileErrorCode; message: string };
        if ('error' in result) {
            throw new WebRFileError(result.error, result.message);
        }
        return result.value;
    }
    return {
        stat: (path) => schedule(() => call({ action: 'stat', path })),
        readDirectory: (path) => schedule(() => call({ action: 'readDirectory', path })),
        readFile: (path) =>
            schedule(async () => {
                const { id, size, version } = await call<{
                    id: number;
                    size: number;
                    version: string;
                }>({ action: 'read', path });
                try {
                    const bytes = new Uint8Array(size);
                    for (let offset = 0; offset < size; offset += WEBR_FILE_CHUNK) {
                        const chunk = await call<string>({ action: 'readChunk', id, offset });
                        const raw = atob(chunk);
                        if (raw.length !== Math.min(WEBR_FILE_CHUNK, size - offset)) {
                            throw new WebRFileError('Unavailable', 'Incomplete webR file read.');
                        }
                        for (let n = 0; n < raw.length; n++) {
                            bytes[offset + n] = raw.charCodeAt(n);
                        }
                    }
                    return { bytes, version };
                } finally {
                    await call({ action: 'release', id }).catch(() => {});
                }
            }),
        writeFile: (path, bytes, options, beforeCommit) =>
            schedule(async () => {
                if (bytes.byteLength > WEBR_FILE_LIMIT) {
                    throw new WebRFileError('Unavailable', 'webR files are limited to 16 MiB.');
                }
                const id = await call<number>({
                    action: 'begin',
                    path,
                    options,
                    size: bytes.byteLength,
                });
                try {
                    for (let offset = 0; offset < bytes.length; offset += WEBR_FILE_CHUNK) {
                        await call({
                            action: 'append',
                            id,
                            offset,
                            data: base64(bytes.subarray(offset, offset + WEBR_FILE_CHUNK)),
                        });
                    }
                    beforeCommit?.();
                    return await call<string>({ action: 'commit', id });
                } finally {
                    await call({ action: 'release', id }).catch(() => {});
                }
            }),
        createDirectory: (path) => schedule(() => call({ action: 'createDirectory', path })),
        delete: (path, options) =>
            schedule(() => call({ action: 'delete', path, recursive: options.recursive })),
        rename: (path, to, options) =>
            schedule(() => call({ action: 'rename', path, to, overwrite: options.overwrite })),
    };
}
