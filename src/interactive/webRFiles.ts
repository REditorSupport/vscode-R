import { randomUUID } from 'node:crypto';
import {
    WEBR_FILE_CHUNK,
    WEBR_FILE_LIMIT,
    WebRFileError,
    type WebRFileAccess,
    type WebRFileErrorCode,
    type WebRFileStat,
    type WebRFileType,
    type WebRFileWriteOptions,
} from '../webr/filesystem';
import type { AgentClient } from './client';

export class AgentWebRFileAccess implements WebRFileAccess {
    constructor(private readonly client: AgentClient) {}

    private async request<T>(params: Record<string, unknown>): Promise<T> {
        try {
            return await this.client.request<T>('webRFiles', params);
        } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            const match =
                /WebRFileError\[(FileNotFound|FileExists|FileNotADirectory|FileIsADirectory|NoPermissions|Unavailable|FileModifiedSince)\]: (.*)/s.exec(
                    text,
                );
            throw new WebRFileError(
                (match?.[1] as WebRFileErrorCode) ?? 'Unavailable',
                match?.[2] ?? text,
            );
        }
    }

    stat(path: string): Promise<WebRFileStat> {
        return this.request({ action: 'stat', path });
    }
    readDirectory(path: string): Promise<[string, WebRFileType][]> {
        return this.request({ action: 'readDirectory', path });
    }
    async readFile(path: string): Promise<{ bytes: Uint8Array; version: string }> {
        const result = await this.request<{ data: string; version: string }>({
            action: 'readFile',
            path,
        });
        return { bytes: Buffer.from(result.data, 'base64'), version: result.version };
    }
    async writeFile(
        path: string,
        bytes: Uint8Array,
        options: WebRFileWriteOptions,
    ): Promise<string> {
        if (bytes.byteLength > WEBR_FILE_LIMIT) {
            throw new WebRFileError('Unavailable', 'webR files are limited to 16 MiB.');
        }
        const token = await this.request<string>({
            action: 'beginWrite',
            path,
            size: bytes.byteLength,
            ...options,
        });
        try {
            for (let offset = 0; offset < bytes.length; offset += WEBR_FILE_CHUNK) {
                const data = Buffer.from(
                    bytes.buffer,
                    bytes.byteOffset + offset,
                    Math.min(WEBR_FILE_CHUNK, bytes.length - offset),
                ).toString('base64');
                await this.request({ action: 'writeChunk', token, offset, data });
            }
            return await this.request({ action: 'commitWrite', token });
        } catch (error) {
            await this.request({ action: 'abortWrite', token }).catch(() => {});
            throw error;
        }
    }
    createDirectory(path: string): Promise<void> {
        return this.request({ action: 'createDirectory', path });
    }
    delete(path: string, options: { recursive: boolean }): Promise<void> {
        return this.request({ action: 'delete', path, ...options });
    }
    rename(path: string, to: string, options: { overwrite: boolean }): Promise<void> {
        return this.request({ action: 'rename', path, to, ...options });
    }
}

interface Upload {
    owner: object;
    path: string;
    options: WebRFileWriteOptions;
    bytes: Buffer;
    offset: number;
    timer: NodeJS.Timeout;
}

/** Upload buffers belong to one authenticated connection, and never alter a
 * worker file until commit. Large reads use the agent's existing message pages.
 */
export class WebRFileRequests {
    private readonly uploads = new Map<string, Upload>();
    private bytes = 0;

    private remove(token: string): void {
        const upload = this.uploads.get(token);
        if (upload) {
            this.uploads.delete(token);
            clearTimeout(upload.timer);
            this.bytes -= upload.bytes.length;
        }
    }
    disconnect(owner: object): void {
        for (const [token, upload] of this.uploads) {
            if (upload.owner === owner) {
                this.remove(token);
            }
        }
    }

    async handle(
        owner: object,
        files: WebRFileAccess,
        params: Record<string, unknown>,
        requireControl: () => void,
    ): Promise<unknown> {
        const path = typeof params.path === 'string' ? params.path : '';
        switch (params.action) {
            case 'stat':
                return files.stat(path);
            case 'readDirectory':
                return files.readDirectory(path);
            case 'readFile': {
                const { bytes, version } = await files.readFile(path);
                return {
                    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
                        'base64',
                    ),
                    version,
                };
            }
        }
        requireControl();
        switch (params.action) {
            case 'createDirectory':
                await files.createDirectory(path);
                return true;
            case 'delete':
                if (typeof params.recursive !== 'boolean') {
                    throw new WebRFileError('Unavailable', 'Invalid delete options.');
                }
                await files.delete(path, { recursive: params.recursive });
                return true;
            case 'rename':
                if (typeof params.to !== 'string' || typeof params.overwrite !== 'boolean') {
                    throw new WebRFileError('Unavailable', 'Invalid rename options.');
                }
                await files.rename(path, params.to, { overwrite: params.overwrite });
                return true;
            case 'beginWrite': {
                const { size, create, overwrite, expected } = params;
                if (
                    !path ||
                    typeof size !== 'number' ||
                    !Number.isSafeInteger(size) ||
                    size < 0 ||
                    size > WEBR_FILE_LIMIT ||
                    typeof create !== 'boolean' ||
                    typeof overwrite !== 'boolean' ||
                    (expected !== undefined &&
                        (typeof expected !== 'string' || expected.length > 512))
                ) {
                    throw new WebRFileError(
                        'Unavailable',
                        'Invalid webR upload or file exceeds 16 MiB.',
                    );
                }
                if (this.uploads.size >= 4 || this.bytes + size > 2 * WEBR_FILE_LIMIT) {
                    throw new WebRFileError('Unavailable', 'Too many webR uploads in progress.');
                }
                const token = randomUUID();
                const bytes = Buffer.alloc(size);
                const timer = setTimeout(() => this.remove(token), 30000);
                timer.unref();
                this.uploads.set(token, {
                    owner,
                    path,
                    bytes,
                    offset: 0,
                    options: { create, overwrite, expected },
                    timer,
                });
                this.bytes += size;
                return token;
            }
            case 'writeChunk':
            case 'commitWrite':
            case 'abortWrite': {
                const token = typeof params.token === 'string' ? params.token : '';
                const upload = this.uploads.get(token);
                if (!upload || upload.owner !== owner) {
                    throw new WebRFileError(
                        'Unavailable',
                        'The webR upload expired or belongs to another connection.',
                    );
                }
                if (params.action === 'abortWrite') {
                    this.remove(token);
                    return true;
                }
                if (params.action === 'writeChunk') {
                    const { data, offset } = params;
                    if (
                        offset !== upload.offset ||
                        typeof data !== 'string' ||
                        !data.length ||
                        data.length > Math.ceil(WEBR_FILE_CHUNK / 3) * 4
                    ) {
                        throw new WebRFileError('Unavailable', 'Invalid webR upload chunk.');
                    }
                    const bytes = Buffer.from(data, 'base64');
                    if (
                        bytes.length > WEBR_FILE_CHUNK ||
                        bytes.toString('base64') !== data ||
                        upload.offset + bytes.length > upload.bytes.length
                    ) {
                        throw new WebRFileError('Unavailable', 'Invalid webR upload chunk.');
                    }
                    bytes.copy(upload.bytes, upload.offset);
                    upload.offset += bytes.length;
                    upload.timer.refresh();
                    return upload.offset;
                }
                if (upload.offset !== upload.bytes.length) {
                    throw new WebRFileError('Unavailable', 'The webR upload is incomplete.');
                }
                this.remove(token);
                return files.writeFile(upload.path, upload.bytes, upload.options, requireControl);
            }
            default:
                throw new WebRFileError('Unavailable', 'Unknown webR file operation.');
        }
    }
}
