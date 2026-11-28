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
    private revision = 0;

    constructor(
        private readonly runtime: WebR,
        private readonly crypto: Pick<Crypto, 'randomUUID' | 'subtle'>,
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
        if (signature === this.previous) {
            return;
        }
        const next = new Map<string, { identity: string; archive?: string }>();
        const archives = new Map<string, Uint8Array<ArrayBuffer>>();
        const visible: WebRSessionPackage[] = [];
        for (const pkg of packages) {
            const identity = this.identity(pkg);
            let archive: string | undefined;
            if (this.bundled.get(pkg.name) !== identity) {
                const old = this.published.get(pkg.name);
                if (old?.identity === identity) {
                    archive = old.archive;
                } else {
                    const bytes = await capturePackageImage(this.runtime, pkg);
                    archive = await packageDigest(bytes, this.crypto);
                    archives.set(archive, bytes);
                }
            }
            visible.push(
                archive
                    ? { name: pkg.name, version: pkg.version, archive }
                    : { name: pkg.name, version: pkg.version },
            );
            next.set(pkg.name, { identity, archive });
        }
        this.published = next;
        this.previous = signature;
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
