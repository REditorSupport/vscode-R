import {
    type FileEntry,
    Uint8ArrayReader,
    Uint8ArrayWriter,
    ZipReader,
    ZipWriter,
} from '@zip.js/zip.js/index-native.js';

/** Paths are relative to the project root. A null value represents a directory. */
export type ProjectTree = Map<string, Uint8Array | null>;
export const PROJECT_ARCHIVE_LIMIT = 160 * 1024 * 1024;
export const PROJECT_DATA_LIMIT = 128 * 1024 * 1024;
export const PROJECT_FILE_LIMIT = 64 * 1024 * 1024;
export const PROJECT_ENTRY_LIMIT = 10_000;
const manifestLimit = 64 * 1024;
const encoder = new TextEncoder();
// File names must round-trip on Windows and through a UTF-8 ZIP directory.
// oxlint-disable-next-line no-control-regex
const invalidCharacters = /[<>:"\\|?*\u0000-\u001f\u007f\ud800-\udfff]/u;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;

export function validateProjectPath(path: string): void {
    if (path.length > 4096 || encoder.encode(path).length > 4096) {
        throw new Error('The webR project path exceeds 4096 UTF-8 bytes.');
    }
    for (const part of path.split('/')) {
        if (
            !part ||
            part.endsWith('.') ||
            part.endsWith(' ') ||
            invalidCharacters.test(part) ||
            deviceName.test(part) ||
            encoder.encode(part).length > 255
        ) {
            throw new Error(`Invalid webR project path: ${JSON.stringify(path)}.`);
        }
    }
}

/** Some ZIP writers omit parent directories. Record them and detect file/directory
 * and spelling collisions before a case-insensitive host materializes the tree. */
class ProjectPaths<T> {
    readonly entries = new Map<string, T | null>();
    private readonly spellings = new Set<string>();

    add(path: string, value: T | null): void {
        validateProjectPath(path);
        // Once an exact directory is known, all its ancestors were checked when
        // we added it. Siblings in a deep tree need not retrace the whole path.
        let name = path;
        let entry = value;
        while (true) {
            if (entry === null && this.entries.get(name) === null) {
                return;
            }
            const spelling = name.normalize('NFC').toUpperCase();
            if (this.spellings.has(spelling)) {
                throw new Error(`Conflicting webR project path: ${name}.`);
            }
            if (this.entries.size >= PROJECT_ENTRY_LIMIT) {
                throw new Error('The webR project exceeds 10,000 files and directories.');
            }
            this.spellings.add(spelling);
            this.entries.set(name, entry);
            const slash = name.lastIndexOf('/');
            if (slash < 0) {
                return;
            }
            name = name.slice(0, slash);
            entry = null;
        }
    }
}

function includeFile(total: number, size: number): number {
    if (!Number.isSafeInteger(size) || size < 0 || size > PROJECT_FILE_LIMIT) {
        throw new Error('A webR project file exceeds 64 MiB or has an invalid size.');
    }
    if (total + size > PROJECT_DATA_LIMIT) {
        throw new Error('The webR project exceeds 128 MiB of uncompressed files.');
    }
    return total + size;
}

export async function decodeProject(bytes: Uint8Array): Promise<ProjectTree> {
    if (bytes.length > PROJECT_ARCHIVE_LIMIT) {
        throw new Error('The webR project archive exceeds 160 MiB.');
    }
    const reader = new ZipReader(new Uint8ArrayReader(bytes), {
        useWebWorkers: false,
        strictness: 'strict',
        checkSignature: true,
    });
    try {
        let manifest: FileEntry | undefined;
        const paths = new ProjectPaths<FileEntry>();
        let total = 0;
        let members = 0;
        for await (const entry of reader.getEntriesGenerator()) {
            // Bound ZIP records too, including duplicate directory entries that
            // would otherwise collapse to a single path in the project tree.
            if (++members > PROJECT_ENTRY_LIMIT + 2) {
                throw new Error('The webR project contains too many ZIP entries.');
            }
            const type = (entry.externalFileAttributes >>> 16) & 0o170000;
            if (
                entry.encrypted ||
                entry.symlink ||
                (type !== 0 && type !== (entry.directory ? 0o040000 : 0o100000)) ||
                (entry.directory && entry.uncompressedSize !== 0) ||
                (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)
            ) {
                throw new Error(`Unsupported webR project ZIP entry: ${entry.filename}.`);
            }
            if (entry.filename === 'manifest.json' && !entry.directory) {
                if (entry.uncompressedSize > manifestLimit) {
                    throw new Error('The webR project manifest exceeds 64 KiB.');
                }
                manifest = entry;
                continue;
            }
            if (entry.directory && entry.filename === 'files/') {
                continue;
            }
            if (!entry.filename.startsWith('files/')) {
                throw new Error(`Unexpected webR project ZIP entry: ${entry.filename}.`);
            }
            const path = entry.filename.slice('files/'.length);
            if (entry.directory) {
                paths.add(path.replace(/\/$/, ''), null);
            } else {
                total = includeFile(total, entry.uncompressedSize);
                paths.add(path, entry);
            }
        }
        if (!manifest) {
            throw new Error('Missing webR project manifest.json.');
        }
        const metadata: unknown = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(
                await manifest.getData(new Uint8ArrayWriter()),
            ),
        );
        if (
            !metadata ||
            typeof metadata !== 'object' ||
            !('format' in metadata) ||
            metadata.format !== 1
        ) {
            throw new Error('Unsupported webR project format. Expected format 1.');
        }
        // Extract sequentially after checking declared sizes and the entire path tree.
        // zip.js checks the number of bytes produced by the decompressor and the CRC.
        const tree: ProjectTree = new Map();
        for (const [path, entry] of paths.entries) {
            tree.set(path, entry ? await entry.getData(new Uint8ArrayWriter()) : null);
        }
        return tree;
    } finally {
        await reader.close();
    }
}

/** Validate a proposed filesystem mutation before changing the live checkout.
 * The returned map includes inferred directories and shares the original byte arrays. */
export function validateProjectTree(tree: ProjectTree): ProjectTree {
    const paths = new ProjectPaths<Uint8Array>();
    let total = 0;
    for (const [path, bytes] of tree) {
        total = includeFile(total, bytes?.length ?? 0);
        paths.add(path, bytes);
    }
    return paths.entries;
}

export async function encodeProject(tree: ProjectTree): Promise<Uint8Array<ArrayBuffer>> {
    const entries = validateProjectTree(tree);
    // ProjectTree carries no filesystem timestamps. Keep the bytes stable across
    // unchanged saves, independent of entry insertion order or local time zone.
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
        useWebWorkers: false,
        extendedTimestamp: false,
        lastModDate: new Date(1980, 0, 1),
        zip64: false,
    });
    await writer.add('manifest.json', new Uint8ArrayReader(encoder.encode('{"format":1}\n')), {
        level: 0,
    });
    await writer.add('files/', undefined, { directory: true });
    for (const path of [...entries.keys()].sort()) {
        const data = entries.get(path);
        if (data) {
            await writer.add('files/' + path, new Uint8ArrayReader(data), {
                level: data.length < 256 ? 0 : 6,
            });
        } else {
            await writer.add('files/' + path + '/', undefined, { directory: true });
        }
    }
    const archive = await writer.close();
    if (archive.length > PROJECT_ARCHIVE_LIMIT) {
        throw new Error('The webR project archive exceeds 160 MiB.');
    }
    return archive;
}
