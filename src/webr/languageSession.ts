import { WebR } from 'webr';
import { Message } from 'vscode-jsonrpc';
import { downloadWebRAsset, type LoadWebRAsset } from './assets';
import { LanguageDocuments } from './languageDocuments';
import {
    mountPackageImage,
    packageImageBootstrap,
    privatePackageDigest,
    sessionPackageDigest,
} from './packageImage';
import type { WebRPackageContext, WebRPackageSource, WebRSessionPackage } from './packageContext';
import packages from './packages.json';
import serverModules from './serverModules.json';

const toolPackages = packages.map((asset) => asset.name);

export interface WebRLanguageSession {
    dispatch(message: Message): Promise<Message[]>;
    refreshPackageContext(): Promise<void>;
    close(): void;
}

interface LanguageSessionOptions {
    baseUrl: string;
    signal?: AbortSignal;
    loadAsset?: LoadWebRAsset;
    packageSource?: WebRPackageSource;
}

async function sendToWorker(runtime: WebR, message: Message): Promise<Message[]> {
    const json = await runtime.evalRString(
        'as.character(jsonlite::toJSON(dispatch_lsp(packet), auto_unbox = FALSE))',
        { env: { packet: JSON.stringify(message) } },
    );
    return (JSON.parse(json) as string[]).map((reply) => JSON.parse(reply) as Message);
}

/** Run code analysis independently, sharing only an immutable view of the owning console's packages. */
export async function createWebRLanguageSession(
    options: LanguageSessionOptions,
): Promise<WebRLanguageSession> {
    const { signal, loadAsset = downloadWebRAsset, packageSource } = options;
    signal?.throwIfAborted();
    const lifetime = new AbortController();
    const owned = new Set<WebR>();
    const documents = new LanguageDocuments();
    // A user package with another build of a pinned namespace cannot be loaded
    // alongside it. Its name remains visible, with metadata marked unavailable.
    const reserved = new Set(toolPackages);
    const privateDigests = new Map<string, string | null>();
    // Keep at most one comparison per reserved name, including across worker
    // replacement. The verified compressed digest identifies the session image.
    const comparisons = new Map<string, { archive: string; matches: boolean }>();
    const digestWorkers = new WeakSet<WebR>();

    async function unavailablePackages(
        runtime: WebR,
        context: WebRPackageContext,
    ): Promise<string[]> {
        const missing: string[] = [];
        for (const pkg of context.packages) {
            if (pkg.unavailable) {
                missing.push(pkg.name);
                continue;
            }
            if (!pkg.archive || !reserved.has(pkg.name) || !packageSource) {
                continue;
            }
            let result = comparisons.get(pkg.name);
            if (result?.archive !== pkg.archive) {
                let expected = privateDigests.get(pkg.name);
                if (expected === undefined) {
                    if (!digestWorkers.has(runtime)) {
                        await runtime.evalRVoid('webr::eval_js(script)', {
                            env: { script: packageImageBootstrap },
                        });
                        digestWorkers.add(runtime);
                    }
                    // The distribution can contain lazy data or unsupported links.
                    // If its canonical image is unavailable, only this namespace is hidden.
                    expected = await privatePackageDigest(runtime, pkg.name).catch(() => null);
                    lifetime.signal.throwIfAborted();
                    privateDigests.set(pkg.name, expected);
                }
                const matches =
                    expected !== null &&
                    (await sessionPackageDigest(
                        await packageSource.readArchive(pkg.archive),
                        pkg.archive,
                    )) === expected;
                result = { archive: pkg.archive, matches };
                comparisons.set(pkg.name, result);
            }
            if (!result.matches) {
                missing.push(pkg.name);
            }
        }
        return missing;
    }

    let queue = Promise.resolve();
    let shutdown = false;
    function release(runtime: WebR) {
        if (owned.delete(runtime)) {
            runtime.close();
        }
    }
    function close() {
        lifetime.abort();
        documents.clear();
        for (const runtime of owned) {
            release(runtime);
        }
    }

    async function unmount(runtime: WebR, paths: string[]) {
        for (const path of paths) {
            await runtime.FS.unmount(path);
            await runtime.FS.rmdir(path);
        }
    }

    async function mount(runtime: WebR, entries: WebRSessionPackage[]): Promise<string[]> {
        const added: string[] = [];
        try {
            for (const pkg of entries) {
                if (!pkg.archive || !packageSource || pkg.unavailable || reserved.has(pkg.name)) {
                    continue;
                }
                lifetime.signal.throwIfAborted();
                await mountPackageImage(runtime, pkg, await packageSource.readArchive(pkg.archive));
                added.push('/session-library/' + pkg.name);
            }
        } catch (error) {
            await unmount(runtime, added);
            throw error;
        }
        return added;
    }

    async function setContext(runtime: WebR, context: WebRPackageContext | undefined) {
        if (!packageSource) {
            return;
        }
        if (context) {
            const unavailable = await unavailablePackages(runtime, context);
            await runtime.evalRVoid(
                'assign("session_context", lapply(jsonlite::fromJSON(context), as.character), envir=.GlobalEnv)',
                {
                    env: {
                        context: JSON.stringify({
                            installed: context.packages.map((pkg) => pkg.name),
                            attached: context.attached,
                            unavailable,
                            revision: context.libraryId + ':' + context.revision,
                        }),
                    },
                },
            );
        } else {
            await runtime.evalRVoid(
                'session_context <- list(installed=.packages(all.available=TRUE, lib.loc=.Library), attached=.packages())',
            );
        }
    }

    async function startWorker(context: WebRPackageContext | undefined): Promise<WebR> {
        lifetime.signal.throwIfAborted();
        const runtime = new WebR({ baseUrl: options.baseUrl, interactive: false });
        owned.add(runtime);
        try {
            await runtime.init();
            await runtime.FS.mkdir('/language-library');
            // Bound peak memory while preparing language tooling. Each package is checksum verified.
            for (let first = 0; first < packages.length; first += 4) {
                const batch = await Promise.all(
                    packages
                        .slice(first, first + 4)
                        .map((asset) => loadAsset(asset, lifetime.signal)),
                );
                for (const bytes of batch) {
                    await runtime.FS.writeFile('/tmp/pkg.tgz', bytes);
                    await runtime.evalRVoid(
                        'utils::untar("/tmp/pkg.tgz", exdir="/language-library", tar="internal")',
                    );
                }
            }
            await runtime.FS.unlink('/tmp/pkg.tgz');
            await runtime.evalRVoid(
                '.libPaths(c("/language-library", .libPaths())); loadNamespace("collections")',
            );
            if (packageSource) {
                // Additional dependencies such as jsonlite and withr can first be
                // used after initialization. Resolve them all against our pinned
                // library while the user's package images are still invisible.
                await runtime.evalRVoid(
                    'invisible(lapply(names, loadNamespace, lib.loc="/language-library"))',
                    { env: { names: toolPackages } },
                );
                const loaded = await runtime.evalRString(
                    'paste(loadedNamespaces(), collapse="\\n")',
                );
                for (const name of loaded.split('\n')) {
                    reserved.add(name);
                }
            }
            await runtime.FS.mkdir('/session-library');
            await mount(runtime, context?.packages ?? []);
            await runtime.evalRVoid('.libPaths(c("/session-library", .libPaths()))');
            // Prefer an integrated, compatible published API. The current pinned Wasm binary
            // predates it, so development builds pair its providers with verified upstream modules.
            const exported = await runtime.evalRBoolean(
                '"run_embedded" %in% getNamespaceExports(loadNamespace("languageserver", lib.loc="/language-library"))' +
                    ' && "package_context" %in% names(formals(languageserver::run_embedded))',
            );
            if (exported) {
                await runtime.evalRVoid('server_api <- asNamespace("languageserver")');
            } else {
                await runtime.evalRVoid(
                    'server_api <- new.env(parent=asNamespace("languageserver"))',
                );
                for (const asset of serverModules) {
                    await runtime.FS.writeFile(
                        '/tmp/server.R',
                        await loadAsset(asset, lifetime.signal),
                    );
                    await runtime.evalRVoid('sys.source("/tmp/server.R", envir=server_api)');
                }
            }
            await setContext(runtime, context);
            const argumentsR = packageSource ? 'package_context=function() session_context' : '';
            await runtime.evalRVoid('dispatch_lsp <- server_api$run_embedded(' + argumentsR + ')');
            lifetime.signal.throwIfAborted();
            return runtime;
        } catch (error) {
            release(runtime);
            throw error;
        }
    }

    signal?.addEventListener('abort', close, { once: true });
    let applied = packageSource?.current();
    let runtime: WebR;
    try {
        try {
            runtime = await startWorker(applied);
        } catch (error) {
            const latest = packageSource?.current();
            if (
                lifetime.signal.aborted ||
                (latest?.libraryId === applied?.libraryId && latest?.revision === applied?.revision)
            ) {
                throw error;
            }
            applied = latest;
            runtime = await startWorker(applied);
        }
    } catch (error) {
        close();
        throw error;
    } finally {
        signal?.removeEventListener('abort', close);
    }

    async function applyContext(next: WebRPackageContext | undefined): Promise<void> {
        if (applied?.libraryId === next?.libraryId && applied?.revision === next?.revision) {
            return;
        }
        const old = new Map(applied?.packages.map((p) => [p.name, p.archive]));
        const current = new Map(next?.packages.map((p) => [p.name, p.archive]));
        const additions =
            next?.packages.filter(
                (p) => p.archive && !p.unavailable && !reserved.has(p.name) && !old.has(p.name),
            ) ?? [];
        // R caches loaded namespace DLLs. Replacing/removing their files underneath a
        // live worker can leave stale functions. Start the replacement before retiring it.
        const replaced =
            applied &&
            (applied.libraryId !== next?.libraryId ||
                applied.packages.some(
                    (p) => !current.has(p.name) || current.get(p.name) !== p.archive,
                ));
        const loadedAddition =
            additions.length &&
            (await runtime.evalRBoolean(
                'any(unlist(names, use.names=FALSE) %in% loadedNamespaces())',
                { env: { names: additions.map((p) => p.name) } },
            ));
        if (replaced || loadedAddition) {
            const replacement = await startWorker(next);
            try {
                await documents.replay((message) => sendToWorker(replacement, message));
            } catch (error) {
                release(replacement);
                throw error;
            }
            release(runtime);
            runtime = replacement;
        } else {
            const added = await mount(runtime, additions);
            try {
                await setContext(runtime, next);
            } catch (error) {
                await unmount(runtime, added);
                throw error;
            }
        }
        applied = next;
    }
    async function synchronize(): Promise<void> {
        lifetime.signal.throwIfAborted();
        if (!packageSource || shutdown) {
            return;
        }
        const requested = packageSource.current();
        try {
            await applyContext(requested);
        } catch (error) {
            // A restart or removal can retire an image while the worker is mounting
            // a previous catalogue. The old worker remains usable until a swap succeeds.
            lifetime.signal.throwIfAborted();
            const latest = packageSource.current();
            if (
                latest?.libraryId === requested?.libraryId &&
                latest?.revision === requested?.revision
            ) {
                throw error;
            }
            await applyContext(latest);
        }
    }

    function serialized<T>(operation: () => Promise<T>): Promise<T> {
        const result = queue.then(operation);
        queue = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }
    return {
        dispatch(message) {
            return serialized(async () => {
                lifetime.signal.throwIfAborted();
                const method = 'method' in message ? message.method : undefined;
                if (method === 'shutdown' || method === 'exit') {
                    shutdown = true;
                }
                if (method === '$/webR/packageContextChanged') {
                    await synchronize();
                    return [];
                }
                // Ingest edits into the current worker before any potentially slow library
                // update. The next request sees the new catalogue and the latest document.
                if (Message.isRequest(message)) {
                    await synchronize();
                }
                const result = await sendToWorker(runtime, message);
                if (packageSource) {
                    documents.record(message);
                }
                return result;
            });
        },
        refreshPackageContext: () => serialized(synchronize),
        close,
    };
}
