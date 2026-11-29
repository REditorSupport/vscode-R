import type { WebR } from 'webr';
import {
    isArchiveDigest,
    isPackageName,
    packageDigest,
    type WebRSessionPackage,
} from './packageContext';

/**
 * This helper runs synchronously inside R's Wasm worker. Inspect the effective
 * library order, including packages installed as read-only WORKERFS images.
 * Keep installed code and its data together; never traverse a link outside a package.
 */
export const packageImageBootstrap = String.raw`(() => {
    const fs = globalThis.Module.FS;
    const encoder = new TextEncoder();
    let descriptions = new Map();
    let bundled;
    const packageName = /^[A-Za-z][A-Za-z0-9.]*$/;
    function fileStamp(path) {
        const stat = fs.stat(path);
        return [stat.ino, stat.size, stat.mtime.getTime(), stat.ctime.getTime()].join(':');
    }
    function packageStamp(path, name) {
        const root = fs.stat(path);
        const fields = [root.ino, fileStamp(path + '/DESCRIPTION'), fileStamp(path + '/Meta/package.rds')];
        if (bundled && bundled.get(path) !== root.ino) {
            fields.push(fileStamp(path));
            // Detect in-place rebuilds of the same version, even when DESCRIPTION is preserved.
            for (const relative of ['NAMESPACE', 'Meta/nsInfo.rds', 'R/' + name + '.rdx',
                'R/' + name + '.rdb', 'help/' + name + '.rdx', 'help/' + name + '.rdb', 'libs/' + name + '.so']) {
                try { fields.push(fileStamp(path + '/' + relative)); } catch { fields.push(''); }
            }
        }
        return fields.join(':');
    }
    globalThis.Module.vscodeRPackageList = (paths, attached) => {
        const found = new Map();
        const next = new Map();
        for (const lib of paths) {
            for (const name of fs.readdir(lib)) {
                if (!packageName.test(name) || found.has(name)) continue;
                const path = lib.replace(/\/$/, '') + '/' + name;
                let signature;
                try {
                    signature = packageStamp(path, name);
                } catch {
                    continue; // Lock directories and other incomplete installations.
                }
                let info = descriptions.get(path);
                if (info?.stamp !== signature) {
                    const dcf = fs.readFile(path + '/DESCRIPTION', {encoding: 'utf8'});
                    if (dcf.match(/^Package:[ \t]*(.+)$/m)?.[1].trim() !== name) continue;
                    const version = dcf.match(/^Version:[ \t]*(.+)$/m)?.[1].trim();
                    if (!version) continue;
                    // Reading can materialize lazy files in the bundled distribution.
                    fs.readFile(path + '/Meta/package.rds');
                    info = {name, version, path, stamp: packageStamp(path, name)};
                }
                found.set(name, info); // First match in .libPaths() wins.
                next.set(path, info);
            }
        }
        if (!bundled) bundled = new Map([...next.keys()].map(path => [path, fs.stat(path).ino]));
        descriptions = next;
        const packages = [...found.values()].sort((a,b) => a.name < b.name ? -1 : 1);
        return JSON.stringify({packages, attached});
    };
    globalThis.Module.vscodeRWritePackageImage = (root, target) => {
        const rootNode = fs.lookupPath(root, {follow: true}).node;
        const base = fs.getPath(rootNode);
        const entries = [];
        // WORKERFS constructs children before Emscripten assigns the mount to
        // its root. A child's own .mount can be absent. Walk resolved inode
        // parents: foreign submounts end at their own self-parented root.
        function belongsToPackage(node) {
            while (node !== rootNode && node.parent !== node) node = node.parent;
            return node === rootNode;
        }
        // Duplicate an internal linked file under its visible relative name. A link
        // outside this package would copy data the user did not install as part of it.
        const directories = [{absolute: base, prefix: '', parents: new Set([base])}];
        while (directories.length) {
            const {absolute, prefix, parents} = directories.pop();
            for (const name of fs.readdir(absolute)) {
                if (name === '.' || name === '..') continue;
                const relative = prefix + name;
                const node = fs.lookupPath(absolute + '/' + name, {follow: true}).node;
                const path = fs.getPath(node);
                if (!belongsToPackage(node)) {
                    throw Error('Cannot share a link or mount outside the installed R package: ' + relative);
                }
                if (fs.isDir(node.mode)) {
                    if (parents.has(path)) throw Error('Cyclic package directory: ' + relative);
                    directories.push({absolute: path, prefix: relative + '/', parents: new Set([...parents, path])});
                } else if (fs.isFile(node.mode)) {
                    entries.push({relative, path, size: fs.stat(path).size});
                } else {
                    throw Error('Cannot share a special file in an R package: ' + relative);
                }
            }
        }
        entries.sort((a,b) => a.relative < b.relative ? -1 : 1);
        const header = encoder.encode(JSON.stringify(entries.map(e => [e.relative, e.size])));
        const bytes = new Uint8Array(4 + header.length + entries.reduce((n,e) => n + e.size, 0));
        new DataView(bytes.buffer).setUint32(0, header.length, true);
        bytes.set(header, 4);
        let offset = 4 + header.length;
        for (const {relative, path, size} of entries) {
            const data = fs.readFile(path);
            if (data.length !== size) throw Error('R package changed while being shared: ' + relative);
            bytes.set(data, offset);
            offset += size;
        }
        fs.writeFile(target, bytes, {canOwn: true});
        return null;
    };
    return null;
})()`;

export interface PackageLocation extends WebRSessionPackage {
    path: string;
    stamp: string;
}

export async function readExecutionLibrary(
    runtime: WebR,
): Promise<{ packages: PackageLocation[]; attached: string[] }> {
    const result =
        await runtime.evalRString(`webr::eval_js(paste0("globalThis.Module.vscodeRPackageList(",
        jsonlite::toJSON(base::.libPaths()), ",", jsonlite::toJSON(base::.packages()), ")"))`);
    return JSON.parse(result) as { packages: PackageLocation[]; attached: string[] };
}

/** The image excludes mtimes and compression headers. It contains sorted relative
 * names, exact lengths, and every regular file byte in the installed directory. */
async function readCanonicalPackage(
    runtime: WebR,
    path: string,
    target: string,
): Promise<Uint8Array<ArrayBuffer>> {
    const script = `globalThis.Module.vscodeRWritePackageImage(${JSON.stringify(path)},${JSON.stringify(target)})`;
    try {
        await runtime.evalRVoid('webr::eval_js(script)', { env: { script } });
        return new Uint8Array(await runtime.FS.readFile(target));
    } finally {
        await runtime.FS.unlink(target).catch(() => undefined);
    }
}

export async function capturePackageImage(
    runtime: WebR,
    pkg: PackageLocation,
): Promise<Uint8Array<ArrayBuffer>> {
    const bytes = await readCanonicalPackage(
        runtime,
        pkg.path,
        '/tmp/vscode-r-interactive/package-image',
    );
    return new Uint8Array(
        await new Response(
            new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip')),
        ).arrayBuffer(),
    );
}

/** Compare the private loaded namespace to a session image without loading its code. */
export async function privatePackageDigest(runtime: WebR, name: string): Promise<string> {
    const path = await runtime.evalRString('getNamespaceInfo(asNamespace(name), "path")', {
        env: { name },
    });
    const bytes = await readCanonicalPackage(runtime, path, '/tmp/vscode-r-private-package-image');
    return packageDigest(bytes, globalThis.crypto);
}

/** Verify the transport digest before decompressing any session data. */
async function decodePackageImage(
    bytes: Uint8Array<ArrayBuffer>,
    archive: string,
): Promise<Uint8Array<ArrayBuffer>> {
    if (!isArchiveDigest(archive) || (await packageDigest(bytes, globalThis.crypto)) !== archive) {
        throw new Error('Invalid webR session package image.');
    }
    return new Uint8Array(
        await new Response(
            new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
        ).arrayBuffer(),
    );
}

export async function sessionPackageDigest(
    bytes: Uint8Array<ArrayBuffer>,
    archive: string,
): Promise<string> {
    return packageDigest(await decodePackageImage(bytes, archive), globalThis.crypto);
}

/** Mount a checked, read-only copy of the exact package directory that R installed. */
export async function mountPackageImage(
    runtime: WebR,
    pkg: WebRSessionPackage,
    bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
    if (!isPackageName(pkg.name) || !pkg.archive) {
        throw new Error('Invalid webR session package image.');
    }
    const raw = await decodePackageImage(bytes, pkg.archive);
    const length = new DataView(raw.buffer).getUint32(0, true);
    const startOfData = 4 + length;
    if (startOfData > raw.length) {
        throw new Error('Truncated webR package index.');
    }
    const entries: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(raw.subarray(4, startOfData)),
    );
    if (!Array.isArray(entries)) {
        throw new Error('Invalid webR package index.');
    }
    const files = [];
    const seen = new Set<string>();
    let offset = 0;
    for (const entry of entries as unknown[]) {
        if (!Array.isArray(entry) || entry.length !== 2) {
            throw new Error('Invalid webR package entry.');
        }
        const [file, size] = entry as unknown[];
        if (
            typeof file !== 'string' ||
            file.includes('\\') ||
            file.includes('\0') ||
            file
                .split('/')
                .some((part) => !part || part === '.' || part === '..' || part === '__proto__') ||
            typeof size !== 'number' ||
            !Number.isSafeInteger(size) ||
            size < 0 ||
            offset + size > raw.length - startOfData ||
            seen.has(file)
        ) {
            throw new Error('Invalid path or range in webR package image.');
        }
        seen.add(file);
        files.push({ filename: '/' + file, start: offset, end: offset + size });
        offset += size;
    }
    if (
        offset !== raw.length - startOfData ||
        !seen.has('DESCRIPTION') ||
        !seen.has('Meta/package.rds')
    ) {
        throw new Error('Incomplete webR session package image.');
    }
    const path = '/session-library/' + pkg.name;
    await runtime.FS.mkdir(path);
    try {
        await runtime.FS.mount(
            'WORKERFS',
            { packages: [{ metadata: { files }, blob: raw.subarray(startOfData) }] },
            path,
        );
    } catch (error) {
        await runtime.FS.rmdir(path);
        throw error;
    }
}
