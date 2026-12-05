import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

/**
 * `decline` is the user's refusal. `cancel` ends a request that was never
 * decided, for example because the service stopped, so it is not remembered.
 */
export type ConsentResponse = 'approve' | 'decline' | 'cancel';

export type PublishConsentResponse = (
    id: string,
    content: string,
    response: ConsentResponse,
) => Promise<ConsentResponse>;

export interface FileConsentServiceOptions<Request> {
    directory: string;
    requestName: RegExp;
    maxBytes: number;
    isEnabled: () => boolean;
    parseRequest: (id: string, content: string) => Request;
    /**
     * `respond` resolves to the response actually published, which can differ from the one given.
     * `abandoned` aborts once R removes the request while it is being decided.
     */
    processRequest: (
        request: Request,
        respond: (response: ConsentResponse) => Promise<ConsentResponse>,
        abandoned: AbortSignal,
    ) => Promise<void>;
    /** An external authority owns all responses, including cancellation. */
    publishResponse?: PublishConsentResponse;
    intervalMs?: number;
    /**
     * Written when a request ends without a decision. Readers that only
     * understand approve and decline keep the default, `decline`.
     */
    undecided?: 'decline' | 'cancel';
}

/** Polls a private request directory and publishes a single-use decision. */
export class FileConsentService<Request> {
    private timer: NodeJS.Timeout | undefined;
    private stopped = true;
    private readonly pending = new Map<string, Promise<void>>();
    private readonly abandons = new Map<string, AbortController>();
    private readonly seen = new Set<string>();
    private readonly contents = new Map<string, string>();
    private readonly responses = new Map<string, Promise<ConsentResponse>>();
    private readonly activeWrites = new Set<Promise<void>>();

    constructor(private readonly options: FileConsentServiceOptions<Request>) {}

    private get undecided(): ConsentResponse {
        return this.options.undecided ?? 'decline';
    }

    async start(): Promise<void> {
        if (!this.stopped) {
            return;
        }
        await fs.mkdir(this.options.directory, { recursive: true, mode: 0o700 });
        await this.setOwnerOnlyPermissions(this.options.directory, 0o700);
        this.stopped = false;
        this.timer = setInterval(() => void this.scan(), this.options.intervalMs ?? 200);
        this.timer.unref?.();
        await this.scan();
    }

    async stop(): Promise<void> {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        if (!this.options.publishResponse) {
            await Promise.all(
                [...this.pending.keys()].map((id) => this.respond(id, this.undecided)),
            );
        }
        await Promise.all(this.activeWrites);
        this.seen.clear();
    }

    private async scan(): Promise<void> {
        if (this.stopped) {
            return;
        }
        let names: string[];
        try {
            names = await fs.readdir(this.options.directory);
        } catch {
            return;
        }
        if (this.stopped) {
            return;
        }
        const present = new Set(
            names
                .filter((name) => this.options.requestName.test(name))
                .map((name) => name.slice(0, -'.request'.length)),
        );
        // R removes a request it stopped waiting for. Its decision is
        // abandoned before new requests are processed, so a retry in this
        // scan is not held back by the stale one.
        // Scans can overlap, so a listing taken before a request was written
        // is checked against the request itself.
        for (const [id, abandon] of this.abandons) {
            if (
                !present.has(id) &&
                !fsSync.existsSync(path.join(this.options.directory, `${id}.request`))
            ) {
                abandon.abort();
            }
        }
        for (const id of this.seen) {
            if (!present.has(id) && !this.pending.has(id)) {
                this.seen.delete(id);
                this.responses.delete(id);
            }
        }
        for (const name of names) {
            if (!this.options.requestName.test(name)) {
                continue;
            }
            const id = name.slice(0, -'.request'.length);
            if (this.pending.has(id) || this.seen.has(id)) {
                continue;
            }
            this.seen.add(id);
            const abandon = new AbortController();
            this.abandons.set(id, abandon);
            const work = this.processFile(id, abandon.signal)
                .catch(() => undefined)
                .finally(() => {
                    this.pending.delete(id);
                    this.abandons.delete(id);
                    this.contents.delete(id);
                });
            this.pending.set(id, work);
        }
    }

    private async processFile(id: string, abandoned: AbortSignal): Promise<void> {
        const requestPath = path.join(this.options.directory, `${id}.request`);
        const publish = this.options.publishResponse;
        let content: string;
        try {
            content = await this.readBoundedRequest(requestPath);
        } catch {
            if (!this.stopped && !publish) {
                await this.respond(id, this.undecided);
            }
            return;
        }
        if (abandoned.aborted) {
            return;
        }
        if (publish) {
            // A decision from an earlier lease can still be awaiting R.
            if (
                this.stopped ||
                !this.options.isEnabled() ||
                fsSync.existsSync(path.join(this.options.directory, `${id}.response`))
            ) {
                return;
            }
            const request = this.options.parseRequest(id, content);
            await this.options.processRequest(
                request,
                (response) =>
                    !this.stopped && this.options.isEnabled()
                        ? publish(id, content, response)
                        : Promise.resolve(this.undecided),
                abandoned,
            );
            return;
        }
        this.contents.set(id, content);
        if (this.stopped) {
            await this.respond(id, this.undecided);
            return;
        }
        let request: Request;
        try {
            request = this.options.parseRequest(id, content);
        } catch {
            await this.respond(id, this.undecided);
            return;
        }
        if (!this.options.isEnabled()) {
            await this.respond(id, this.undecided);
            return;
        }
        try {
            await this.options.processRequest(
                request,
                (response) => this.respond(id, response),
                abandoned,
            );
        } catch {
            await this.respond(id, this.undecided);
        }
    }

    private async readBoundedRequest(filePath: string): Promise<string> {
        const handle = await fs.open(filePath, 'r');
        try {
            const buffer = Buffer.alloc(this.options.maxBytes + 1);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            if (bytesRead > this.options.maxBytes) {
                throw new Error('Consent request exceeds its size limit.');
            }
            return buffer.toString('utf8', 0, bytesRead);
        } finally {
            await handle.close();
        }
    }

    /** Publishes the first response for a request and resolves to what was published. */
    private respond(id: string, response: ConsentResponse): Promise<ConsentResponse> {
        const existing = this.responses.get(id);
        if (existing) {
            return existing;
        }
        const write = this.publishResponse(id, response, this.contents.get(id));
        this.responses.set(id, write);
        const tracked = write.then(() => undefined);
        this.activeWrites.add(tracked);
        void tracked.finally(() => this.activeWrites.delete(tracked));
        return write;
    }

    private async publishResponse(
        id: string,
        response: ConsentResponse,
        expectedContent: string | undefined,
    ): Promise<ConsentResponse> {
        const finalPath = path.join(this.options.directory, `${id}.response`);
        const temporaryPath = path.join(
            this.options.directory,
            `${id}.${crypto.randomBytes(8).toString('hex')}.tmp`,
        );
        try {
            await fs.writeFile(temporaryPath, `${response}\n`, {
                encoding: 'utf8',
                mode: 0o600,
                flag: 'wx',
            });
            await this.setOwnerOnlyPermissions(temporaryPath, 0o600);
            const requestPath = path.join(this.options.directory, `${id}.request`);
            // A decision is published only while this service may still answer,
            // and only for the request the user saw: R remembers a decline, so
            // one from a service that has lost control must not replace the
            // answer of the one that took over.
            const publish =
                response === this.undecided ||
                (!this.stopped &&
                    this.options.isEnabled() &&
                    (expectedContent === undefined ||
                        requestFileMatches(requestPath, expectedContent)));
            if (!publish) {
                response = this.undecided;
                await fs.writeFile(temporaryPath, `${response}\n`, {
                    encoding: 'utf8',
                    mode: 0o600,
                });
                await this.setOwnerOnlyPermissions(temporaryPath, 0o600);
            }
            if (!fsSync.existsSync(requestPath)) {
                // R stopped waiting and removed the request: nobody reads an
                // answer now, and a decision the user made for it must not be
                // kept as if R had received it.
                await fs.rm(temporaryPath, { force: true });
                return this.undecided;
            }
            fsSync.renameSync(temporaryPath, finalPath);
            // R can read the answer from here on; the file already had these permissions.
            await this.setOwnerOnlyPermissions(finalPath, 0o600).catch(() => undefined);
            return response;
        } catch {
            await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
            // Nothing was published; R gives up when its wait ends.
            return this.undecided;
        }
    }

    private async setOwnerOnlyPermissions(filePath: string, mode: number): Promise<void> {
        if (process.platform !== 'win32') {
            await fs.chmod(filePath, mode);
        }
    }
}

/**
 * Whether a request file still holds exactly `expected`. It reads one byte
 * more than expected, so a replaced or extended request does not match, and
 * never reads the rest of a file grown past that.
 */
export function requestFileMatches(filePath: string, expected: string): boolean {
    const bytes = Buffer.from(expected, 'utf8');
    const current = Buffer.alloc(bytes.length + 1);
    let fd: number;
    try {
        fd = fsSync.openSync(filePath, 'r');
    } catch {
        return false;
    }
    try {
        const length = fsSync.readSync(fd, current, 0, current.length, 0);
        return current.subarray(0, length).equals(bytes);
    } catch {
        return false;
    } finally {
        fsSync.closeSync(fd);
    }
}
