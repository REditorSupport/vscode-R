import type { WebR } from 'webr';
import {
    PROJECT_DATA_LIMIT,
    PROJECT_ENTRY_LIMIT,
    PROJECT_FILE_LIMIT,
    type ProjectTree,
    validateProjectPath,
} from '../webr/projectArchive';
import { BrowserProject, sameEntry } from './project';

export const projectDirectory = '/project';

// Consult physical MEMFS nodes: a link, mount or device must never turn a
// project save into a copy of some other part of the worker's filesystem.
const installInventory = `(() => {
    const module = globalThis.Module, fs = module.FS;
    const root = fs.lookupNode(fs.root, 'project');
    module.vscodeRProjectInventory = () => {
        if (fs.lookupNode(fs.root, 'project') !== root || root.mounted)
            throw Error('The mounted project directory was moved or replaced.');
        const result = [];
        let total = 0;
        function visit(directory, prefix) {
            for (const name of fs.readdir('/project' + prefix)) {
                if (name === '.' || name === '..') continue;
                const node = fs.lookupNode(directory, name), path = prefix + '/' + name;
                const dir = fs.isDir(node.mode);
                if (node.mounted || node.mount !== root.mount || (!dir && !fs.isFile(node.mode)))
                    throw Error('Only regular files and directories can be saved in a webR project: ' + path);
                const size = dir ? null : node.node_ops.getattr(node).size;
                total += size || 0;
                if (size > ${PROJECT_FILE_LIMIT} || total > ${PROJECT_DATA_LIMIT} || result.length >= ${PROJECT_ENTRY_LIMIT})
                    throw Error('The webR project exceeds the project archive limits.');
                result.push([path.slice(1),size]);
                if (dir) visit(node,path);
            }
        }
        visit(root,'');
        return JSON.stringify(result);
    };
    return null;
})()`;

type Snapshot = ReadonlyMap<string, Uint8Array | null>;

/** One mirror belongs to exactly one R worker. The project volume outlives it. */
export class ProjectMirror {
    private applied: Snapshot = new Map();
    private pending = false;

    constructor(private readonly project: BrowserProject) {}

    async initialize(runtime: WebR): Promise<void> {
        await runtime.FS.mkdir(projectDirectory);
        await runtime.evalRVoid('webr::eval_js(script)', { env: { script: installInventory } });
        await this.prepare(runtime);
    }

    async prepare(runtime: WebR): Promise<void> {
        const next = this.project.snapshot;
        // A failed save leaves the R copy available for correction or export.
        // Do not silently replace it with the archive's last saved version.
        if (this.pending || this.applied === next) {
            return;
        }
        const previous = this.applied;
        const removed = [...previous]
            .filter(
                ([path, old]) => !next.has(path) || (next.get(path) === null) !== (old === null),
            )
            .sort(([a], [b]) => b.length - a.length);
        if (removed.some(([, entry]) => entry === null)) {
            const cwd = await runtime.evalRString('base::getwd()');
            if (
                removed.some(
                    ([path, entry]) =>
                        entry === null &&
                        (cwd === projectDirectory + '/' + path ||
                            cwd.startsWith(projectDirectory + '/' + path + '/')),
                )
            ) {
                await runtime.evalRVoid('base::setwd("/project")');
            }
        }
        // Keep track of each successful operation. If a filesystem mutation
        // fails partway, the next cell retries the rest of this revision.
        const applied = new Map(previous);
        this.applied = applied;
        for (const [path, entry] of removed) {
            const target = projectDirectory + '/' + path;
            if (entry === null) {
                await runtime.FS.rmdir(target);
            } else {
                await runtime.FS.unlink(target);
            }
            applied.delete(path);
        }
        for (const [path, entry] of [...next].sort(([a], [b]) => a.length - b.length)) {
            if (sameEntry(applied.get(path), entry)) {
                continue;
            }
            const target = projectDirectory + '/' + path;
            if (entry === null) {
                await runtime.FS.mkdir(target);
            } else {
                await runtime.FS.writeFile(target, entry.slice());
            }
            applied.set(path, entry);
        }
        this.applied = next;
    }

    async settle(runtime: WebR): Promise<void> {
        this.pending = true;
        const files: ProjectTree = new Map();
        const raw = await runtime.evalRString(
            'webr::eval_js("globalThis.Module.vscodeRProjectInventory()")',
        );
        const entries = JSON.parse(raw) as [string, number | null][];
        for (const [path, size] of entries) {
            validateProjectPath(path);
            if (size === null) {
                files.set(path, null);
            } else {
                const bytes = await runtime.FS.readFile(projectDirectory + '/' + path);
                if (bytes.length !== size) {
                    throw Error('A project file changed during the save: ' + path);
                }
                const previous = this.applied.get(path);
                files.set(path, previous && sameEntry(previous, bytes) ? previous : bytes);
            }
        }
        await this.project.saveCell(this.applied, files);
        this.applied = files;
        this.pending = false;
    }
}
