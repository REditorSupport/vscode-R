// This handler runs synchronously in the R worker. Emscripten resolves every
// operation against the primary memory filesystem before reading or changing it.
export const fileSystemBootstrap = String.raw`(() => {
    const module = globalThis.Module;
    if (module.vscodeRFileRequest) return null;
    const fs = module.FS;
    const memory = fs.root.mount.type;
    const maximumFile = 16 * 1024 * 1024;
    const chunk = 256 * 1024;
    const protectedRoots = new Set([
        'dev',
        'proc',
        'sys',
        'etc',
        'usr',
        'var',
        'bin',
        'sbin',
        'lib',
        'lib64',
        'root',
        'opt',
        'run',
        'boot',
        'language-library',
    ]);
    const decoder = new TextDecoder();
    let transfer;
    let serial = 0;
    const fail = (code, message) => {
        throw Object.assign(new Error(message), { fileCode: code });
    };
    const missing = (e) => e.errno === 44;
    function parts(path) {
        if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096)
            fail('NoPermissions', 'Use an absolute webR filesystem path.');
        const items = path === '/' ? [] : path.slice(1).split('/');
        if (
            items.length > 128 ||
            items.some(
                (s) => !s || s === '.' || s === '..' || s.length > 255 || /[\\\x00-\x1f]/.test(s),
            )
        )
            fail('NoPermissions', 'Invalid webR filesystem path.');
        if (
            protectedRoots.has(items[0]) ||
            (items[0] === 'home' && items[1] && items[1] !== 'web_user') ||
            items.some((s) => s.startsWith('.vscode-r-files-')) ||
            (items[0] === 'tmp' &&
                items.some((s) => s.startsWith('vscode-r-') || s.startsWith('vscode-view-')))
        )
            fail('NoPermissions', 'This webR runtime path is private.');
        return items;
    }
    function checked(node) {
        if (
            node.mounted ||
            node.mount.type !== memory ||
            (!fs.isDir(node.mode) && !fs.isFile(node.mode))
        )
            fail(
                'NoPermissions',
                'Mounted filesystems, links and special files cannot be accessed here.',
            );
        return node;
    }
    function lookup(path, optional = false) {
        const items = parts(path);
        let node = checked(fs.root);
        for (let i = 0; i < items.length; i++) {
            if (!fs.isDir(node.mode))
                fail('FileNotADirectory', 'A path component is not a directory.');
            try {
                node = checked(fs.lookupNode(node, items[i]));
            } catch (e) {
                if (optional && i === items.length - 1 && missing(e)) return;
                throw e;
            }
        }
        return node;
    }
    function mutable(path) {
        const items = parts(path);
        if (
            !items.length ||
            path === '/home' ||
            path === '/home/web_user' ||
            path === '/tmp' ||
            path === '/workspace'
        )
            fail('NoPermissions', 'The webR filesystem root cannot be replaced or removed.');
    }
    // Emscripten keeps cwd as a path string. Moving an ancestor would leave
    // R resolving subsequent relative paths against the old, missing directory.
    function protectWorkingDirectory(path) {
        const cwd = fs.cwd();
        if (cwd === path || cwd.startsWith(path + '/')) {
            fail(
                'NoPermissions',
                'Change the R working directory before moving or deleting its directory tree.',
            );
        }
    }
    function metadata(path, node) {
        const s = node.node_ops.getattr(node);
        const directory = fs.isDir(node.mode);
        if (!directory && !fs.isFile(node.mode))
            fail('NoPermissions', 'Only regular files can be opened.');
        // Timestamps alone can repeat on rapid R writes. Include all accessible
        // file bytes in the version used by conditional saves.
        let a = 2166136261,
            b = 5381;
        if (!directory && s.size <= maximumFile) {
            const bytes = fs.readFile(path);
            for (const byte of bytes) {
                a = Math.imul(a ^ byte, 16777619);
                b = Math.imul(b, 33) ^ byte;
            }
        }
        const mtime = +s.mtime,
            ctime = +s.ctime;
        return {
            type: directory ? 'directory' : 'file',
            size: s.size,
            ctime,
            mtime,
            version: [node.id, s.mode, s.size, mtime, ctime, a >>> 0, b >>> 0].join(':'),
            readonly: path === '/' || path === '/home' || (s.mode & 0o222) === 0,
        };
    }
    const to64 = (bytes) => {
        let text = '';
        for (let i = 0; i < bytes.length; i += 16384)
            text += String.fromCharCode(...bytes.subarray(i, i + 16384));
        return btoa(text);
    };
    const asBytes = (text) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
    const join = (path, name) => (path === '/' ? '' : path) + '/' + name;
    function walk(path, nodes) {
        if (nodes.length >= 10000)
            fail('Unavailable', 'Directory operation exceeds 10,000 entries.');
        const node = lookup(path);
        nodes.push([path, node]);
        if (fs.isDir(node.mode))
            for (const name of fs.readdir(path)) {
                if (name !== '.' && name !== '..') walk(join(path, name), nodes);
            }
    }
    function perform(q) {
        let node;
        switch (q.action) {
            case 'stat':
                return metadata(q.path, lookup(q.path));
            case 'readDirectory': {
                node = lookup(q.path);
                if (!fs.isDir(node.mode)) fail('FileNotADirectory', 'Expected a directory.');
                const result = [];
                for (const name of fs.readdir(q.path)) {
                    if (name === '.' || name === '..') continue;
                    try {
                        const child = lookup(join(q.path, name));
                        result.push([name, fs.isDir(child.mode) ? 'directory' : 'file']);
                    } catch (e) {
                        if (e.fileCode !== 'NoPermissions') throw e;
                    }
                    if (result.length > 10000)
                        fail('Unavailable', 'Directory listing exceeds 10,000 entries.');
                }
                return result;
            }
            case 'read': {
                node = lookup(q.path);
                if (fs.isDir(node.mode)) fail('FileIsADirectory', 'Expected a regular file.');
                const info = metadata(q.path, node);
                if (info.size > maximumFile)
                    fail('Unavailable', 'webR files are limited to 16 MiB.');
                transfer = { bytes: fs.readFile(q.path), id: ++serial, kind: 'read' };
                return { size: info.size, version: info.version, id: transfer.id };
            }
            case 'readChunk':
                if (transfer?.id !== q.id || transfer.kind !== 'read')
                    fail('Unavailable', 'File read expired.');
                return to64(transfer.bytes.subarray(q.offset, q.offset + chunk));
            case 'begin': {
                mutable(q.path);
                lookup(q.path, true);
                if (!Number.isSafeInteger(q.size) || q.size < 0 || q.size > maximumFile)
                    fail('Unavailable', 'webR files are limited to 16 MiB.');
                transfer = {
                    bytes: new Uint8Array(q.size),
                    id: ++serial,
                    kind: 'write',
                    offset: 0,
                    path: q.path,
                    options: q.options,
                };
                return transfer.id;
            }
            case 'append': {
                if (transfer?.id !== q.id || transfer.kind !== 'write')
                    fail('Unavailable', 'File upload expired.');
                const bytes = asBytes(q.data);
                if (
                    bytes.length > chunk ||
                    q.offset !== transfer.offset ||
                    q.offset + bytes.length > transfer.bytes.length
                )
                    fail('Unavailable', 'Invalid file upload chunk.');
                transfer.bytes.set(bytes, q.offset);
                transfer.offset += bytes.length;
                return null;
            }
            case 'commit': {
                if (
                    transfer?.id !== q.id ||
                    transfer.kind !== 'write' ||
                    transfer.offset !== transfer.bytes.length
                )
                    fail('Unavailable', 'Incomplete webR file upload.');
                const { path, bytes, options } = transfer;
                node = lookup(path, true);
                if (node && fs.isDir(node.mode)) fail('FileIsADirectory', 'Expected a file.');
                if (
                    options.expected !== undefined &&
                    (!node || options.expected !== metadata(path, node).version)
                )
                    fail(
                        'FileModifiedSince',
                        'The webR file changed. Reopen it or compare the current contents.',
                    );
                if (node && !options.overwrite) fail('FileExists', 'The file already exists.');
                if (!node && !options.create) fail('FileNotFound', 'The file does not exist.');
                if (node && (node.mode & 0o222) === 0)
                    fail('NoPermissions', 'The file is read-only.');
                const temporary =
                    path.slice(0, path.lastIndexOf('/') + 1) +
                    '.vscode-r-files-' +
                    (globalThis.crypto?.randomUUID?.() ?? ++serial + '-' + Date.now());
                // O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW. webR 0.6.1's Emscripten runtime
                // does not implement the Node-style 'wx' string mode.
                const fd = fs.open(temporary, 1 | 64 | 128 | 131072);
                try {
                    try {
                        if (fs.write(fd, bytes, 0, bytes.length) !== bytes.length)
                            fail('Unavailable', 'Could not write the complete webR file.');
                    } finally {
                        fs.close(fd);
                    }
                    fs.chmod(temporary, node ? node.mode & 0o777 : 0o666);
                    fs.rename(temporary, path);
                } finally {
                    try {
                        fs.unlink(temporary);
                    } catch (e) {
                        if (!missing(e)) throw e;
                    }
                }
                transfer = undefined;
                return metadata(path, lookup(path)).version;
            }
            case 'release':
                if (transfer?.id === q.id) transfer = undefined;
                return null;
            case 'createDirectory':
                node = lookup(q.path, true);
                if (node) fail('FileExists', 'The path already exists.');
                fs.mkdir(q.path);
                return null;
            case 'delete': {
                mutable(q.path);
                node = lookup(q.path);
                if (fs.isDir(node.mode)) protectWorkingDirectory(q.path);
                if (fs.isDir(node.mode) && q.recursive) {
                    const nodes = [];
                    walk(q.path, nodes);
                    // Check every parent's deletion permissions before removing children.
                    for (const [, child] of nodes) {
                        const error = fs.mayDelete(child.parent, child.name, fs.isDir(child.mode));
                        if (error) throw new fs.ErrnoError(error);
                    }
                    for (const [path, child] of nodes.reverse())
                        fs.isDir(child.mode) ? fs.rmdir(path) : fs.unlink(path);
                } else if (fs.isDir(node.mode)) fs.rmdir(q.path);
                else fs.unlink(q.path);
                return null;
            }
            case 'rename': {
                mutable(q.path);
                mutable(q.to);
                node = lookup(q.path);
                const destination = lookup(q.to, true);
                if (q.path === q.to) return null;
                if (q.to.startsWith(q.path + '/'))
                    fail('NoPermissions', 'A directory cannot be moved inside itself.');
                if (destination && !q.overwrite) fail('FileExists', 'The target already exists.');
                if (destination && fs.isDir(destination.mode)) protectWorkingDirectory(q.to);
                // A moved tree must not move mountpoints, special nodes or reserved scratch.
                if (fs.isDir(node.mode)) {
                    protectWorkingDirectory(q.path);
                    walk(q.path, []);
                }
                fs.rename(q.path, q.to);
                return null;
            }
        }
        fail('Unavailable', 'Unknown webR file operation.');
    }
    function absolute(cwd, path) {
        if (typeof path !== 'string' || !path || typeof cwd !== 'string' || !cwd.startsWith('/'))
            fail('NoPermissions', 'Invalid R editor path.');
        const fields = (path.startsWith('/') ? path : cwd + '/' + path).split('/');
        const normalized = [];
        for (const field of fields) {
            if (field === '..') normalized.pop();
            else if (field && field !== '.') normalized.push(field);
        }
        const result = '/' + normalized.join('/');
        parts(result);
        return result;
    }
    let project;
    // The desktop backend calls this once, immediately after mounting its trusted
    // project. A later NODEFS mount at the same virtual name cannot replace it.
    module.vscodeRPinFileProject = () => {
        if (project) return null;
        const mount = fs.lookupNode(fs.root, 'project').mounted;
        if (!mount || mount.type !== fs.filesystems.NODEFS)
            throw Error('Expected the native project mount.');
        const builtin = (name) =>
            globalThis.process.getBuiltinModule?.(name) ??
            globalThis.process.mainModule.require(name);
        const host = builtin('node:fs'),
            paths = builtin('node:path');
        project = { mount, host, paths, root: host.realpathSync(mount.opts.root) };
        return null;
    };
    function isProject(path) {
        if (!project || (path !== '/project' && !path.startsWith('/project/'))) return false;
        const mount = fs.lookupNode(fs.root, 'project').mounted;
        if (mount !== project.mount || mount.type !== fs.filesystems.NODEFS)
            fail('NoPermissions', 'The native project mount has changed.');
        return true;
    }
    function projectFile(path) {
        const { mount, host, paths, root } = project;
        if (host.realpathSync(mount.opts.root) !== root)
            fail('NoPermissions', 'The native project directory has changed.');
        let node = mount.root,
            native = root,
            stat;
        for (const name of parts(path).slice(1)) {
            node = fs.lookupNode(node, name);
            native = paths.join(native, name);
            stat = host.lstatSync(native);
            if (
                node.mounted ||
                node.mount !== mount ||
                stat.isSymbolicLink() ||
                (!stat.isDirectory() && !stat.isFile())
            )
                fail(
                    'NoPermissions',
                    'The pager requires a regular file inside the native project.',
                );
        }
        const relative = paths.relative(root, host.realpathSync(native));
        if (
            !stat?.isFile() ||
            !relative ||
            relative === '..' ||
            relative.startsWith('..' + paths.sep) ||
            paths.isAbsolute(relative)
        )
            fail('NoPermissions', 'The pager requires a regular file inside the native project.');
        return { native, stat };
    }
    function projectPage(path) {
        const { host } = project;
        const file = projectFile(path);
        const fd = host.openSync(
            file.native,
            host.constants.O_RDONLY | (host.constants.O_NOFOLLOW ?? 0),
        );
        try {
            const opened = host.fstatSync(fd);
            if (
                !opened.isFile() ||
                opened.size > 1024 * 1024 ||
                opened.dev !== file.stat.dev ||
                opened.ino !== file.stat.ino
            )
                fail('Unavailable', 'The native project file changed or exceeds 1 MiB.');
            const bytes = new Uint8Array(opened.size + 1);
            let size = 0;
            while (size < bytes.length) {
                const count = host.readSync(fd, bytes, size, bytes.length - size, null);
                if (!count) break;
                size += count;
            }
            if (size !== opened.size)
                fail('Unavailable', 'The native project file changed while reading.');
            return {
                bytes: bytes.subarray(0, size),
                remove() {
                    const current = projectFile(path);
                    if (
                        current.stat.dev !== opened.dev ||
                        current.stat.ino !== opened.ino ||
                        current.stat.size !== opened.size ||
                        current.stat.mtimeMs !== opened.mtimeMs
                    )
                        fail('Unavailable', 'The native project file changed before removal.');
                    host.unlinkSync(current.native);
                },
            };
        } finally {
            host.closeSync(fd);
        }
    }
    module.vscodeRFileHook = (encoded) => {
        const q = JSON.parse(decoder.decode(asBytes(encoded)));
        let path = absolute(q.cwd, q.path);
        if (q.action === 'pager') {
            let bytes, remove;
            if (isProject(path)) {
                const page = projectPage(path);
                bytes = page.bytes;
                remove = page.remove;
            } else {
                const original = lookup(path);
                if (
                    !fs.isFile(original.mode) ||
                    original.node_ops.getattr(original).size > 1024 * 1024
                )
                    fail('Unavailable', 'The webR pager accepts regular text files up to 1 MiB.');
                bytes = fs.readFile(path);
                remove = () => fs.unlink(path);
            }
            const text = decoder.decode(bytes).replace(/[^\n]\x08/g, '');
            const title =
                String(q.title || 'R help')
                    .replace(/[^A-Za-z0-9_-]+/g, '-')
                    .slice(0, 64)
                    .replace(/^-+|-+$/g, '') || 'R-help';
            lookup('/tmp');
            const output = '/tmp/' + title + '-' + ++serial + '-' + Date.now() + '.txt';
            // Exclusive creation avoids following or replacing an existing name.
            fs.writeFile(output, new TextEncoder().encode(text), { flags: 1 | 64 | 128 | 131072 });
            fs.chmod(output, 0o444);
            if (q.remove === true) remove();
            path = output;
        } else if (q.action === 'editor') {
            // A desktop /project path is opened by the owning native workspace,
            // which performs its own containment check. Every other path is MEMFS.
            if (!isProject(path)) {
                const node = lookup(path, true);
                if (node && !fs.isFile(node.mode))
                    fail('FileIsADirectory', 'Expected a regular file.');
            }
        } else {
            fail('Unavailable', 'Unknown webR editor operation.');
        }
        module.webr.channel.write({
            type: 'vscode-r-open-file',
            data: { path, create: q.action === 'editor' },
        });
        return null;
    };
    module.vscodeRFileRequest = (encoded) => {
        try {
            return JSON.stringify({ value: perform(JSON.parse(decoder.decode(asBytes(encoded)))) });
        } catch (e) {
            const fileError = {
                44: ['FileNotFound', 'The webR file does not exist.'],
                20: ['FileExists', 'The webR path already exists.'],
                54: ['FileNotADirectory', 'Expected a webR directory.'],
                31: ['FileIsADirectory', 'Expected a regular webR file.'],
                2: ['NoPermissions', 'Permission denied by webR.'],
                63: ['NoPermissions', 'Permission denied by webR.'],
                55: ['NoPermissions', 'The webR directory is not empty.'],
            }[e.errno] ?? [
                'Unavailable',
                'webR filesystem operation failed (' + (e.errno ?? 'unknown') + ').',
            ];
            return JSON.stringify({
                error: e.fileCode ?? fileError[0],
                message: e.fileCode ? e.message : fileError[1],
            });
        }
    };
    return null;
})()`;
