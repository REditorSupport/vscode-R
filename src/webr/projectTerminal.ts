import * as vscode from 'vscode';

export const WEBR_PROJECT_TERMINAL_PROFILE = 'r.webr-project-terminal';
export const WEBR_PROJECT_TERMINAL_COMMAND = 'r.webR.projectTerminal';

export interface WebRProjectTerminalTarget {
    name: string;
    /** Resolve an absolute POSIX path within the captured project/session. */
    resource(path: string): vscode.Uri;
}

const home = '/home/web_user';
const help =
    [
        'webR filesystem commands',
        '  pwd                     Print the current directory',
        '  cd [DIR]                Change directory (~ is your webR home)',
        '  ls [-al] [PATH]         List files (-a includes dotfiles, -l shows sizes)',
        '  cat FILE...             Print UTF-8 text',
        '  echo [TEXT...]          Print text',
        '  touch FILE              Create an empty file if it is missing',
        '  mkdir [-p] DIR          Create a directory',
        '  cp SOURCE DEST          Copy a file',
        '  mv SOURCE DEST          Rename or move within the same filesystem',
        '  rm [-r] PATH            Remove a file or directory tree',
        '  rmdir DIR               Remove an empty directory',
        '  clear, help, exit',
        'Quote spaces with single or double quotes. Use > to write output or >> to append.',
        'Use R Interactive to evaluate R code. This terminal runs the commands listed above.',
    ].join('\n') + '\n';

type Redirect = { path: string; append: boolean };

/** Parse the supported syntax without invoking a shell or evaluating the input as R code. */
function parse(line: string): { args: string[]; redirect?: Redirect } {
    const args: string[] = [];
    let word = '',
        started = false,
        quote = '',
        redirectAt = -1,
        append = false;
    const finish = () => {
        if (started) {
            args.push(word);
        }
        word = '';
        started = false;
    };
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote && ch === quote) {
            quote = '';
        } else if (ch === '\\' && quote !== "'") {
            if (i + 1 === line.length) {
                throw new Error('Incomplete escape at end of command.');
            }
            started = true;
            if (quote && !['"', '\\'].includes(line[i + 1])) {
                word += ch;
            } else {
                word += line[++i];
            }
        } else if (quote) {
            word += ch;
        } else if (ch === '"' || ch === "'") {
            started = true;
            quote = ch;
        } else if (/\s/.test(ch)) {
            finish();
        } else if (ch === '>') {
            finish();
            if (redirectAt !== -1) {
                throw new Error('Use one output redirection at the end of the command.');
            }
            redirectAt = args.length;
            append = line[i + 1] === '>';
            if (append) {
                i++;
            }
        } else if ('|;&<`'.includes(ch) || (ch === '$' && line[i + 1] === '(')) {
            throw new Error(
                'Pipes, command chaining and shell substitution are unavailable. Type help for supported commands.',
            );
        } else {
            word +=
                !started && ch === '~' && (!line[i + 1] || /[\s/]/.test(line[i + 1])) ? home : ch;
            started = true;
        }
    }
    if (quote) {
        throw new Error('Unclosed quote.');
    }
    finish();
    if (redirectAt === -1) {
        return { args };
    }
    if (!redirectAt || args.length !== redirectAt + 1 || !args[redirectAt]) {
        throw new Error('Expected a command followed by > FILE or >> FILE.');
    }
    return { args: args.slice(0, redirectAt), redirect: { path: args[redirectAt], append } };
}

function absolute(cwd: string, name: string): string {
    if (!name) {
        throw new Error('Expected a path.');
    }
    const parts = (name.startsWith('/') ? name : cwd + '/' + name).split('/');
    const result: string[] = [];
    for (const part of parts) {
        if (part === '..') {
            result.pop();
        } else if (part && part !== '.') {
            result.push(part);
        }
    }
    return '/' + result.join('/');
}

async function stat(uri: vscode.Uri): Promise<vscode.FileStat | undefined> {
    try {
        return await vscode.workspace.fs.stat(uri);
    } catch (error) {
        if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
            return;
        }
        throw error;
    }
}

/** Keep control bytes in R files and filenames from becoming terminal instructions. */
function display(text: string): string {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(
            // oxlint-disable-next-line no-control-regex
            /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
            (ch) => '\\x' + ch.charCodeAt(0).toString(16).padStart(2, '0'),
        )
        .replace(/\n/g, '\r\n');
}

class ProjectTerminal implements vscode.Pseudoterminal {
    private readonly written = new vscode.EventEmitter<string>();
    private readonly ended = new vscode.EventEmitter<number>();
    readonly onDidWrite = this.written.event;
    readonly onDidClose = this.ended.event;
    private cwd = '/project';
    private line: string[] = [];
    private cursor = 0;
    private readonly history: string[] = [];
    private historyIndex = 0;
    private draft = '';
    private closed = false;
    private queue = Promise.resolve();

    constructor(private readonly target: WebRProjectTerminalTarget) {}

    private get prompt(): string {
        return 'webR:' + display(this.cwd) + '$ ';
    }

    open(): void {
        this.written.fire('webR project filesystem. Type help for commands.\r\n' + this.prompt);
    }
    close(): void {
        this.closed = true;
        this.written.dispose();
        this.ended.dispose();
    }
    handleInput(input: string): void {
        this.queue = this.queue
            .then(() => this.input(input))
            .catch((error: unknown) => {
                if (!this.closed) {
                    this.written.fire(display(String(error)) + '\r\n' + this.prompt);
                }
            });
    }
    private redraw(): void {
        const before = this.line.slice(0, this.cursor).join(''),
            after = this.line.slice(this.cursor).join('');
        // Save/restore the cursor around the suffix so wide and combining characters
        // do not require guessing their terminal cell width.
        this.written.fire('\r\x1b[2K' + this.prompt + before + '\x1b7' + after + '\x1b8');
    }
    private recall(direction: number): void {
        if (this.historyIndex === this.history.length) {
            this.draft = this.line.join('');
        }
        this.historyIndex = Math.max(
            0,
            Math.min(this.history.length, this.historyIndex + direction),
        );
        this.line = Array.from(this.history[this.historyIndex] ?? this.draft);
        this.cursor = this.line.length;
        this.redraw();
    }
    private async input(data: string): Promise<void> {
        // xterm sends arrows as CSI sequences and may send a complete pasted line
        // in one event. Serialize admissions so pasted commands see the preceding cwd.
        // oxlint-disable-next-line no-control-regex
        const keys = data.match(/\x1b\[[0-9;]*[A-Za-z~]|\r\n|[\s\S]/gu) ?? [];
        for (const key of keys) {
            if (this.closed) {
                return;
            }
            switch (key) {
                case '\r':
                case '\n':
                case '\r\n': {
                    const command = this.line.join('');
                    this.written.fire('\r\n');
                    this.line = [];
                    this.cursor = 0;
                    this.draft = '';
                    if (command.trim()) {
                        if (this.history.at(-1) !== command) {
                            this.history.push(command);
                        }
                        if (this.history.length > 100) {
                            this.history.shift();
                        }
                        await this.execute(command);
                    }
                    this.historyIndex = this.history.length;
                    if (!this.closed) {
                        this.written.fire(this.prompt);
                    }
                    break;
                }
                case '\x03':
                    this.line = [];
                    this.cursor = 0;
                    this.historyIndex = this.history.length;
                    this.written.fire('^C\r\n' + this.prompt);
                    break;
                case '\x04':
                    if (!this.line.length) {
                        this.exit();
                    }
                    break;
                case '\x0c':
                    this.written.fire('\x1b[2J\x1b[H');
                    this.redraw();
                    break;
                case '\x1b[A':
                    this.recall(-1);
                    break;
                case '\x1b[B':
                    this.recall(1);
                    break;
                case '\x1b[D':
                    this.cursor = Math.max(0, this.cursor - 1);
                    this.redraw();
                    break;
                case '\x1b[C':
                    this.cursor = Math.min(this.line.length, this.cursor + 1);
                    this.redraw();
                    break;
                case '\x01':
                case '\x1b[H':
                    this.cursor = 0;
                    this.redraw();
                    break;
                case '\x05':
                case '\x1b[F':
                    this.cursor = this.line.length;
                    this.redraw();
                    break;
                case '\b':
                case '\x7f':
                    if (this.cursor) {
                        this.line.splice(--this.cursor, 1);
                        this.redraw();
                    }
                    break;
                case '\x1b[3~':
                    this.line.splice(this.cursor, 1);
                    this.redraw();
                    break;
                case '\t':
                    this.line.splice(this.cursor++, 0, ' ');
                    this.redraw();
                    break;
                default:
                    if (
                        key.length &&
                        key.codePointAt(0)! >= 32 &&
                        !key.startsWith('\x1b') &&
                        !(key.charCodeAt(0) >= 127 && key.charCodeAt(0) <= 159)
                    ) {
                        const atEnd = this.cursor === this.line.length;
                        this.line.splice(this.cursor++, 0, key);
                        if (atEnd) {
                            this.written.fire(key);
                        } else {
                            this.redraw();
                        }
                    }
            }
        }
    }
    private exit(): void {
        this.ended.fire(0);
        this.close();
    }
    private uri(path: string): vscode.Uri {
        return this.target.resource(absolute(this.cwd, path));
    }

    /** The VS Code file service can create parents implicitly; these commands require one. */
    private async requireParent(path: string): Promise<void> {
        const parent = absolute(path, '..');
        if (
            !(
                (await vscode.workspace.fs.stat(this.target.resource(parent))).type &
                vscode.FileType.Directory
            )
        ) {
            throw new Error('Not a directory: ' + parent);
        }
    }
    private async execute(line: string): Promise<void> {
        try {
            const { args, redirect } = parse(line);
            if (!args.length) {
                return;
            }
            const path = redirect && absolute(this.cwd, redirect.path);
            if (path) {
                await this.requireParent(path);
                if (
                    ((await stat(this.target.resource(path)))?.type ?? 0) &
                    vscode.FileType.Directory
                ) {
                    throw new Error('Cannot redirect output to a directory: ' + path);
                }
                if (this.closed) {
                    return;
                }
            }
            const result = await this.command(args[0], args.slice(1));
            if (redirect && path && !this.closed) {
                const destination = this.target.resource(path);
                let bytes: Uint8Array = new TextEncoder().encode(result);
                if (redirect.append && (await stat(destination))) {
                    const previous = await vscode.workspace.fs.readFile(destination);
                    const combined = new Uint8Array(previous.length + bytes.length);
                    combined.set(previous);
                    combined.set(bytes, previous.length);
                    bytes = combined;
                }
                if (!this.closed) {
                    await vscode.workspace.fs.writeFile(destination, bytes);
                }
            } else if (result && !this.closed) {
                this.written.fire(display(result) + (result.endsWith('\n') ? '' : '\r\n'));
            }
        } catch (error) {
            if (!this.closed) {
                this.written.fire(
                    display(error instanceof Error ? error.message : String(error)) + '\r\n',
                );
            }
        }
    }
    private async command(name: string, args: string[]): Promise<string> {
        const files = vscode.workspace.fs;
        const usage = (condition: boolean, syntax: string) => {
            if (!condition) {
                throw new Error('Usage: ' + syntax);
            }
        };
        switch (name) {
            case 'help':
                usage(!args.length, 'help');
                return help;
            case 'pwd':
                usage(!args.length, 'pwd');
                return this.cwd + '\n';
            case 'echo':
                return args.join(' ') + '\n';
            case 'clear':
                usage(!args.length, 'clear');
                this.written.fire('\x1b[2J\x1b[H');
                return '';
            case 'exit':
                usage(!args.length, 'exit');
                this.exit();
                return '';
            case 'cd': {
                usage(args.length <= 1, 'cd [DIR]');
                const dir = absolute(this.cwd, args[0] ?? home);
                const entry = await files.stat(this.target.resource(dir));
                if (!(entry.type & vscode.FileType.Directory)) {
                    throw new Error('Not a directory: ' + dir);
                }
                this.cwd = dir;
                return '';
            }
            case 'ls': {
                let flags = '';
                while (args[0]?.startsWith('-')) {
                    const option = args.shift()!;
                    if (option === '--') {
                        break;
                    }
                    usage(/^-[al]+$/.test(option), 'ls [-al] [PATH]');
                    flags += option;
                }
                usage(args.length <= 1, 'ls [-al] [PATH]');
                const path = absolute(this.cwd, args[0] ?? '.');
                const uri = this.target.resource(path);
                const info = await files.stat(uri);
                const directory = !!(info.type & vscode.FileType.Directory);
                const entries: [string, vscode.FileType][] = directory
                    ? await files.readDirectory(uri)
                    : [[path.split('/').pop()!, info.type]];
                // The session file provider hides host mounts. The terminal routes
                // /project through the owning, durable workspace provider.
                if (path === '/' && !entries.some(([entry]) => entry === 'project')) {
                    entries.push(['project', vscode.FileType.Directory]);
                }
                const rows = [];
                for (const [entry, type] of entries.sort(([a], [b]) => a.localeCompare(b))) {
                    if (this.closed) {
                        return '';
                    }
                    if (directory && entry.startsWith('.') && !flags.includes('a')) {
                        continue;
                    }
                    const details = flags.includes('l')
                        ? directory
                            ? await files.stat(this.target.resource(absolute(path, entry)))
                            : info
                        : undefined;
                    rows.push(
                        (details ? String(details.size).padStart(8) + ' ' : '') +
                            entry +
                            (type & vscode.FileType.Directory ? '/' : ''),
                    );
                }
                return rows.length ? rows.join('\n') + '\n' : '';
            }
            case 'cat': {
                usage(!!args.length, 'cat FILE...');
                const texts = [];
                for (const file of args) {
                    if (this.closed) {
                        return '';
                    }
                    const bytes = await files.readFile(this.uri(file));
                    try {
                        texts.push(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
                    } catch {
                        throw new Error('Cannot print a binary file: ' + file);
                    }
                }
                return texts.join('');
            }
            case 'touch': {
                usage(args.length === 1, 'touch FILE');
                const path = absolute(this.cwd, args[0]),
                    uri = this.target.resource(path),
                    existing = await stat(uri);
                if (!existing) {
                    await this.requireParent(path);
                    await files.writeFile(uri, new Uint8Array());
                } else if (existing.type & vscode.FileType.Directory) {
                    throw new Error('Expected a file: ' + args[0]);
                }
                return '';
            }
            case 'mkdir': {
                const parents = args[0] === '-p';
                if (parents) {
                    args.shift();
                }
                usage(args.length === 1, 'mkdir [-p] DIR');
                const dir = absolute(this.cwd, args[0]),
                    uri = this.target.resource(dir);
                if (parents) {
                    let current = '/';
                    for (const part of dir.split('/').filter(Boolean)) {
                        current = absolute(current, part);
                        const location = this.target.resource(current);
                        const existing = await stat(location);
                        if (!existing) {
                            await files.createDirectory(location);
                        } else if (!(existing.type & vscode.FileType.Directory)) {
                            throw new Error('Not a directory: ' + current);
                        }
                    }
                } else {
                    if (await stat(uri)) {
                        throw new Error('Already exists: ' + dir);
                    }
                    await this.requireParent(dir);
                    await files.createDirectory(uri);
                }
                return '';
            }
            case 'cp':
            case 'mv': {
                usage(args.length === 2, name + ' SOURCE DEST');
                const source = absolute(this.cwd, args[0]),
                    src = this.target.resource(source);
                if (source === '/' || (name === 'mv' && source === '/project')) {
                    throw new Error('Cannot move or copy a filesystem root.');
                }
                const sourceIsDir = !!((await files.stat(src)).type & vscode.FileType.Directory);
                if (name === 'cp' && sourceIsDir) {
                    throw new Error('cp requires a source file.');
                }
                let dest = absolute(this.cwd, args[1]),
                    dst = this.target.resource(dest);
                let existing = await stat(dst);
                if (existing && existing.type & vscode.FileType.Directory) {
                    dest = absolute(dest, source.split('/').pop()!);
                    dst = this.target.resource(dest);
                    existing = await stat(dst);
                }
                if (source === dest || dest.startsWith(source + '/')) {
                    throw new Error('Destination is the source or lies inside it.');
                }
                if (existing && !!(existing.type & vscode.FileType.Directory) !== sourceIsDir) {
                    throw new Error(
                        'Cannot replace a file with a directory or a directory with a file.',
                    );
                }
                await this.requireParent(dest);
                if (name === 'mv') {
                    if (this.cwd === source || this.cwd.startsWith(source + '/')) {
                        throw new Error('Change directories before moving the current directory.');
                    }
                    if (
                        source.startsWith('/project/') !== dest.startsWith('/project/') ||
                        src.scheme !== dst.scheme ||
                        src.authority !== dst.authority
                    ) {
                        throw new Error(
                            'Use cp then rm to move files between mounted filesystems.',
                        );
                    }
                    if (existing && sourceIsDir && (await files.readDirectory(dst)).length) {
                        throw new Error('Directory is not empty: ' + dest);
                    }
                    await files.rename(src, dst, { overwrite: true });
                } else {
                    const bytes = await files.readFile(src);
                    if (!this.closed) {
                        await files.writeFile(dst, bytes);
                    }
                }
                return '';
            }
            case 'rm':
            case 'rmdir': {
                const recursive = name === 'rm' && args[0] === '-r';
                if (recursive) {
                    args.shift();
                }
                usage(args.length === 1, name + (name === 'rm' ? ' [-r] PATH' : ' DIR'));
                const path = absolute(this.cwd, args[0]),
                    uri = this.target.resource(path);
                if (path === '/' || path === '/project') {
                    throw new Error('Cannot remove a filesystem root.');
                }
                if (this.cwd === path || this.cwd.startsWith(path + '/')) {
                    throw new Error('Change directories before removing the current directory.');
                }
                const dir = !!((await files.stat(uri)).type & vscode.FileType.Directory);
                if (dir && name === 'rm' && !recursive) {
                    throw new Error(
                        'Use rmdir for an empty directory or rm -r for a directory tree.',
                    );
                }
                if (!dir && name === 'rmdir') {
                    throw new Error('Not a directory: ' + path);
                }
                await files.delete(uri, { recursive, useTrash: false });
                return '';
            }
            default:
                throw new Error(
                    'Unknown webR filesystem command: ' +
                        name +
                        '. Type help for supported commands.',
                );
        }
    }
}

export function registerWebRProjectTerminal(
    resolve: () => Promise<WebRProjectTerminalTarget | undefined>,
): vscode.Disposable {
    const options = async (): Promise<vscode.ExtensionTerminalOptions> => {
        const target = await resolve();
        if (!target) {
            throw new Error('Open a .webrproj workspace to use its webR project terminal.');
        }
        return {
            name: 'webR: ' + target.name,
            pty: new ProjectTerminal(target),
            isTransient: true,
        };
    };
    return vscode.Disposable.from(
        vscode.window.registerTerminalProfileProvider(WEBR_PROJECT_TERMINAL_PROFILE, {
            provideTerminalProfile: async (token) => {
                if (token.isCancellationRequested) {
                    return;
                }
                const profile = await options();
                if (token.isCancellationRequested) {
                    profile.pty.close();
                    return;
                }
                return new vscode.TerminalProfile(profile);
            },
        }),
        vscode.commands.registerCommand(WEBR_PROJECT_TERMINAL_COMMAND, async () => {
            const term = vscode.window.createTerminal(await options());
            term.show();
        }),
    );
}
