import type { WebR } from 'webr';
import {
    packageDigest,
    type WebRPackageContextEvent,
    type WebRSessionPackage,
} from './packageContext';
import {
    capturePackageImage,
    packageImageBootstrap,
    readExecutionLibrary,
    type PackageLocation,
} from './packageImage';

/** Publish at a settled console boundary so editor requests never have to interrupt R. */
export class WebRPackageCapture {
    private readonly libraryId: string;
    private readonly bundled = new Map<string, string>();
    private published = new Map<string, { identity: string; archive?: string }>();
    private previous?: string;
    private catalogue?: string;
    private failures = new Map<string, string>();
    private retryAt = 0;
    private revision = 0;

    constructor(
        private readonly runtime: WebR,
        private readonly crypto: Pick<Crypto, 'randomUUID' | 'subtle'>,
        private readonly warn?: (message: string) => void,
    ) {
        this.libraryId = crypto.randomUUID();
    }

    async start(): Promise<WebRPackageContextEvent | undefined> {
        await this.runtime.evalRVoid('webr::eval_js(script)', {
            env: { script: packageImageBootstrap },
        });
        const state = await readExecutionLibrary(this.runtime);
        for (const pkg of state.packages) {
            this.bundled.set(pkg.name, this.identity(pkg));
        }
        return this.capture(state);
    }

    private identity(pkg: PackageLocation): string {
        return JSON.stringify([pkg.path, pkg.version, pkg.stamp]);
    }

    async capture(
        state?: Awaited<ReturnType<typeof readExecutionLibrary>>,
    ): Promise<WebRPackageContextEvent | undefined> {
        const { packages, attached } = state ?? (await readExecutionLibrary(this.runtime));
        const signature = JSON.stringify([packages, attached]);
        if (signature === this.previous && (!this.failures.size || Date.now() < this.retryAt)) {
            return;
        }
        const next = new Map<string, { identity: string; archive?: string }>();
        const archives = new Map<string, Uint8Array<ArrayBuffer>>();
        const visible: WebRSessionPackage[] = [];
        const failures = new Map<string, string>();
        for (const pkg of packages) {
            const identity = this.identity(pkg);
            const entry: WebRSessionPackage = { name: pkg.name, version: pkg.version };
            if (this.bundled.get(pkg.name) !== identity) {
                const old = this.published.get(pkg.name);
                if (old?.identity === identity && old.archive) {
                    entry.archive = old.archive;
                } else {
                    try {
                        const bytes = await capturePackageImage(this.runtime, pkg);
                        entry.archive = await packageDigest(bytes, this.crypto);
                        archives.set(entry.archive, bytes);
                    } catch (error) {
                        // A nonportable package must not conceal unrelated installs or removals.
                        entry.unavailable = true;
                        const message = String(error);
                        failures.set(pkg.name, message);
                        if (this.failures.get(pkg.name) !== message) {
                            this.warn?.(
                                `Cannot share the files of ${pkg.name} with the language server: ${message}`,
                            );
                        }
                    }
                }
            }
            visible.push(entry);
            next.set(pkg.name, { identity, archive: entry.archive });
        }
        this.published = next;
        this.previous = signature;
        this.failures = failures;
        this.retryAt = Date.now() + 5000;
        const catalogue = JSON.stringify([visible, attached]);
        if (catalogue === this.catalogue) {
            return;
        }
        this.catalogue = catalogue;
        return {
            type: 'packageContext',
            context: {
                libraryId: this.libraryId,
                revision: ++this.revision,
                packages: visible,
                attached,
            },
            archives,
        };
    }
}
