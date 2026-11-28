import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    isArchiveDigest,
    isPackageName,
    type WebRPackageContext,
    type WebRPackageSource,
} from '../webr/packageContext';
import { atomicJson } from './journal';
import { identifier } from './protocol';

function directory(storage: string, generation: string): string {
    return path.join(storage, identifier(generation), 'webr-packages');
}

function verifiedContext(value: unknown): WebRPackageContext {
    const context = value as Partial<WebRPackageContext> | null;
    if (
        !context ||
        typeof context.libraryId !== 'string' ||
        !context.libraryId ||
        !Number.isSafeInteger(context.revision) ||
        (context.revision as number) < 0 ||
        !Array.isArray(context.attached) ||
        !context.attached.every(isPackageName) ||
        !Array.isArray(context.packages) ||
        !context.packages.every(
            (pkg) =>
                pkg &&
                isPackageName(pkg.name) &&
                typeof pkg.version === 'string' &&
                (pkg.archive === undefined || isArchiveDigest(pkg.archive)) &&
                (pkg.unavailable === undefined ||
                    (pkg.unavailable === true && pkg.archive === undefined)),
        )
    ) {
        throw new Error('Invalid webR session package context.');
    }
    return context as WebRPackageContext;
}

function sha256(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function archives(context: WebRPackageContext): Set<string> {
    return new Set(context.packages.flatMap((pkg) => (pkg.archive ? [pkg.archive] : [])));
}

/** Single writer inside the session agent. Publish metadata only after all its bytes are durable. */
export class DesktopWebRPackageStore {
    private readonly root: string;
    private readonly written = new Set<string>();
    private readonly pending = new Map<string, Uint8Array<ArrayBuffer>>();
    private committed?: WebRPackageContext;
    private latest?: WebRPackageContext;

    constructor(storage: string, generation: string) {
        this.root = directory(storage, generation);
    }

    stage(context: WebRPackageContext, delta: Map<string, Uint8Array<ArrayBuffer>>): void {
        verifiedContext(context);
        if (
            this.committed &&
            (this.committed.libraryId !== context.libraryId ||
                this.committed.revision > context.revision)
        ) {
            throw new Error('Obsolete webR session package context.');
        }
        if (this.committed?.revision === context.revision) {
            return;
        }
        const required = archives(context);
        for (const key of this.pending.keys()) {
            if (!required.has(key)) {
                this.pending.delete(key);
            }
        }
        for (const [key, bytes] of delta) {
            if (required.has(key) && !this.written.has(key)) {
                this.pending.set(key, bytes);
            }
        }
        this.latest = context;
    }

    /** Retry an interrupted disk write at the next idle boundary, even if packages did not change. */
    async publish(): Promise<number | undefined> {
        const context = this.latest;
        if (!context) {
            return;
        }
        const required = archives(context);
        await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
        for (const digest of required) {
            if (this.written.has(digest)) {
                continue;
            }
            const bytes = this.pending.get(digest);
            if (!bytes || sha256(bytes) !== digest) {
                throw new Error('Missing or invalid webR session package archive.');
            }
            const temporary = path.join(this.root, randomUUID() + '.partial');
            try {
                const file = await fs.promises.open(temporary, 'wx', 0o600);
                try {
                    await file.writeFile(bytes);
                    await file.sync();
                } finally {
                    await file.close();
                }
                await fs.promises.rename(temporary, path.join(this.root, digest + '.gz'));
            } finally {
                await fs.promises.rm(temporary, { force: true });
            }
            this.written.add(digest);
            this.pending.delete(digest);
        }
        atomicJson(path.join(this.root, 'context.json'), context);
        this.committed = context;
        if (this.latest === context) {
            this.latest = undefined;
        }
        return context.revision;
    }
}

function readContext(file: string): unknown {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        if (!fs.fstatSync(fd).isFile()) {
            throw new Error('Invalid webR session package metadata.');
        }
        return JSON.parse(fs.readFileSync(fd, 'utf8')) as unknown;
    } catch (error) {
        // A malformed file's contents may appear in the default JSON parser error.
        if (error instanceof SyntaxError) {
            throw new Error('Invalid webR session package metadata.');
        }
        throw error;
    } finally {
        fs.closeSync(fd);
    }
}

/** Read-only package source for one authenticated agent generation. No archive bytes cross its control socket. */
export class DesktopWebRPackageSource implements WebRPackageSource {
    private readonly root: string;
    private advertised?: number;
    private context?: WebRPackageContext;
    private allowed = new Set<string>();

    constructor(
        private readonly storage: string,
        private readonly generation: string,
        private readonly latestRevision?: () => number | undefined,
    ) {
        this.root = directory(storage, generation);
    }

    /** Pin membership to the snapshot last requested by this particular language worker. */
    forWorker(): WebRPackageSource {
        return new DesktopWebRPackageSource(this.storage, this.generation, () => this.advertised);
    }

    update(revision: number | undefined): void {
        if (
            revision !== undefined &&
            Number.isSafeInteger(revision) &&
            revision >= 0 &&
            (this.advertised === undefined || revision > this.advertised)
        ) {
            this.advertised = revision;
        }
    }

    current(): WebRPackageContext | undefined {
        if (this.latestRevision) {
            this.update(this.latestRevision());
        }
        if (this.advertised === undefined) {
            return undefined;
        }
        if (!this.context || this.context.revision < this.advertised) {
            const context = verifiedContext(readContext(path.join(this.root, 'context.json')));
            if (
                context.revision < this.advertised ||
                (this.context && this.context.libraryId !== context.libraryId)
            ) {
                throw new Error('The webR session package context changed.');
            }
            this.context = context;
            this.allowed = archives(context);
        }
        return this.context;
    }

    async readArchive(digest: string): Promise<Uint8Array<ArrayBuffer>> {
        if (!isArchiveDigest(digest) || !this.allowed.has(digest)) {
            throw new Error('Unknown webR session package archive.');
        }
        const file = await fs.promises.open(
            path.join(this.root, digest + '.gz'),
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
        );
        try {
            if (!(await file.stat()).isFile()) {
                throw new Error('Invalid webR session package archive.');
            }
            const bytes = await file.readFile();
            if (sha256(bytes) !== digest) {
                throw new Error('Invalid checksum for a webR session package.');
            }
            return bytes.buffer instanceof ArrayBuffer
                ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Uint8Array.from(bytes);
        } finally {
            await file.close();
        }
    }
}
