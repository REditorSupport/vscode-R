'use strict';

import { homedir } from 'os';
import { existsSync, PathLike, readFile as readFileCallback } from 'node:fs';
import { promisify } from 'node:util';
import * as fs from 'fs';
import winreg = require('winreg');
import * as path from 'path';
import * as vscode from 'vscode';
import * as cp from 'child_process';
import { extensionContext } from './extension';
import { randomBytes } from 'crypto';
import { StringDecoder } from 'string_decoder';
import {
    createRPathResolverDependencies,
    type ExecutableResolution,
    findExecutableOnPath,
    formatRPath,
    resolveBackgroundR,
    resolveConsoleR,
    resolveSystemR,
    rConsolePathSetting,
    rExecutablePathSetting,
    selectWorkspaceFolder,
    substitutePathVariables,
} from './rPathResolver';

export function config(resource?: vscode.Uri): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('r', resource);
}

export function substituteVariables(str: string, resource?: vscode.Uri): string {
    if (!str.includes('${')) {
        return str;
    }

    const activeFilePath = vscode.window.activeTextEditor?.document.uri.fsPath;
    return substitutePathVariables(str, {
        userHome: homedir(),
        workspaceFolder: getCurrentWorkspaceFolder(resource)?.uri.fsPath,
        fileWorkspaceFolder: getActiveFileWorkspaceFolder()?.uri.fsPath,
        fileDirname: activeFilePath ? path.dirname(activeFilePath) : undefined,
    });
}

function getRfromEnvPath(platform: string, executableName: string = 'R') {
    return (
        findExecutableOnPath(
            executableName,
            platform as NodeJS.Platform,
            process.env.PATH,
            fs.existsSync,
        ) ?? ''
    );
}

export async function getRpathFromSystem(): Promise<string> {
    const rpath = await resolveSystemR({
        platform: process.platform,
        findExecutable: (name) => getRfromEnvPath(process.platform, name) || undefined,
        getWindowsInstallPath: async () => {
            try {
                const key = new winreg({
                    hive: winreg.HKLM,
                    key: '\\Software\\R-Core\\R',
                });
                const item: winreg.RegistryItem = await new Promise((c, e) =>
                    key.get('InstallPath', (err, result) => (err === null ? c(result) : e(err))),
                );
                return item.value;
            } catch {
                return undefined;
            }
        },
    });
    return rpath ?? '';
}

export function getRPathConfigEntry(term: boolean = false): string {
    const trunc = term ? 'rterm' : 'rpath';
    const platform =
        process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
    return `${trunc}.${platform}`;
}

let pendingMissingRMessage: Promise<void> | undefined;

export async function getRpath(
    quote = false,
    resource?: vscode.Uri,
    warnIfMissing = true,
): Promise<string | undefined> {
    const resolution = await resolveRPath(resource, warnIfMissing);
    return formatRPath(resolution, quote, process.platform);
}

/** Keep the winning setting so callers can distinguish a broken path from failed discovery. */
export async function resolveRPath(
    resource?: vscode.Uri,
    warnIfMissing = true,
): Promise<ExecutableResolution> {
    const resolution = await resolveBackgroundR(
        getRPathResolverDependencies(resource),
        getRPathConfigEntry(),
    );

    if (!resolution.path && warnIfMissing && !pendingMissingRMessage) {
        const clearPending = () => {
            pendingMissingRMessage = undefined;
        };
        pendingMissingRMessage = Promise.resolve(
            vscode.window.showErrorMessage(
                `Cannot find R to use for help, package installation etc. Change setting r.${rExecutablePathSetting} to an R executable.`,
            ),
        ).then(clearPending, clearPending);
    }

    return resolution;
}

export async function getRterm(resource?: vscode.Uri): Promise<string | undefined> {
    const configEntry = getRPathConfigEntry(true);
    const resolution = await resolveConsoleR(getRPathResolverDependencies(resource), configEntry);
    const rpath = resolution.path;

    if (rpath) {
        return rpath;
    }

    if (resolution.setting) {
        void vscode.window.showErrorMessage(
            `Cannot find the R console executable configured by r.${resolution.setting}. Check the r.${resolution.setting} setting.`,
        );
    } else {
        void vscode.window.showErrorMessage(
            `Cannot find an R console executable. Configure r.${rConsolePathSetting}, r.${getRPathConfigEntry(true)}, or r.${rExecutablePathSetting}.`,
        );
    }
    return undefined;
}

function getRPathResolverDependencies(resource?: vscode.Uri) {
    return createRPathResolverDependencies({
        resource,
        getConfiguration: config,
        substituteVariables,
        findExecutable: (name) => getRfromEnvPath(process.platform, name) || undefined,
        pathExists: fs.existsSync,
        getSystemR: getRpathFromSystem,
    });
}

export function ToRStringLiteral(s: string, quote: string): string {
    if (s === undefined) {
        return 'NULL';
    }

    const escapes: Record<string, string> = {
        '\\': '\\\\',
        '\n': '\\n',
        '\r': '\\r',
        '\t': '\\t',
        '\b': '\\b',
        '\x07': '\\a',
        '\f': '\\f',
        '\v': '\\v',
    };
    const escaped = Array.from(s, (character) => {
        if (character === '"' || character === "'" || character === quote) {
            return !quote || character === quote ? `\\${character}` : character;
        }
        return escapes[character] ?? character;
    }).join('');
    return quote + escaped + quote;
}

export async function delay(ms: number): Promise<unknown> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function checkForSpecialCharacters(text: string): boolean {
    return !/[~`!#$%^&*+=\-[\]\\';,/{}|\\":<>?\s]/g.test(text);
}

export function checkIfFileExists(filePath: string): boolean {
    return existsSync(filePath);
}

function getActiveFileWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
    const currentDocument = vscode.window.activeTextEditor;
    if (currentDocument !== undefined) {
        return vscode.workspace.getWorkspaceFolder(currentDocument.document.uri);
    }
}

export function getCurrentWorkspaceFolder(
    resource?: vscode.Uri,
): vscode.WorkspaceFolder | undefined {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    const resourceWorkspaceFolder = resource
        ? vscode.workspace.getWorkspaceFolder(resource)
        : undefined;
    const activeFileWorkspaceFolder =
        !resourceWorkspaceFolder && workspaceFolders && workspaceFolders.length > 1
            ? getActiveFileWorkspaceFolder()
            : undefined;
    return selectWorkspaceFolder(
        workspaceFolders,
        activeFileWorkspaceFolder,
        resourceWorkspaceFolder,
    );
}

const readFile = promisify(readFileCallback);

export function readContent(file: PathLike | number): Promise<Buffer> | undefined;
export function readContent(
    file: PathLike | number,
    encoding: BufferEncoding,
): Promise<string> | undefined;
export function readContent(
    file: PathLike | number,
    encoding?: BufferEncoding,
): Promise<string | Buffer> | undefined {
    return encoding === undefined ? readFile(file) : readFile(file, encoding);
}

export async function saveDocument(document: vscode.TextDocument): Promise<boolean> {
    if (document.isUntitled) {
        void vscode.window.showErrorMessage(
            'Document is unsaved. Please save and retry running R command.',
        );

        return false;
    }

    const isSaved: boolean = document.isDirty ? await document.save() : true;
    if (!isSaved) {
        void vscode.window.showErrorMessage('Cannot run R command: document could not be saved.');
    }

    return isSaved;
}

// shows a quick pick asking the user for confirmation
// returns true if the user confirms, false if they cancel or dismiss the quickpick
export async function getConfirmation(
    prompt: string,
    confirmation?: string,
    detail?: string,
): Promise<boolean> {
    confirmation ||= 'Yes';
    const items: vscode.QuickPickItem[] = [
        {
            label: confirmation,
            detail: detail,
        },
        {
            label: 'Cancel',
        },
    ];
    const answer = await vscode.window.showQuickPick(items, {
        placeHolder: prompt,
    });
    return answer === items[0];
}

// executes a given command as shell task
// is more transparent than background processes without littering the integrated terminals
// is not intended for actual user interaction
export async function executeAsTask(
    name: string,
    process: string,
    args?: string[],
    asProcess?: true,
    cwd?: string,
): Promise<void>;
export async function executeAsTask(
    name: string,
    command: string,
    args?: string[],
    asProcess?: false,
    cwd?: string,
): Promise<void>;
export async function executeAsTask(
    name: string,
    cmdOrProcess: string,
    args?: string[],
    asProcess: boolean = false,
    cwd?: string,
): Promise<void> {
    let taskDefinition: vscode.TaskDefinition;
    let taskExecution: vscode.ShellExecution | vscode.ProcessExecution;
    if (asProcess) {
        taskDefinition = { type: 'process' };
        taskExecution = new vscode.ProcessExecution(cmdOrProcess, args ?? [], { cwd });
    } else {
        taskDefinition = { type: 'shell' };
        const quotedArgs =
            args &&
            args.map<vscode.ShellQuotedString>((arg) => {
                return { value: arg, quoting: vscode.ShellQuoting.Weak };
            });
        taskExecution = quotedArgs
            ? new vscode.ShellExecution(cmdOrProcess, quotedArgs, { cwd })
            : new vscode.ShellExecution(cmdOrProcess, { cwd });
    }
    const task = new vscode.Task(
        taskDefinition,
        vscode.TaskScope.Global,
        name,
        'R',
        taskExecution,
        [],
    );
    const taskExecutionRunning = await vscode.tasks.executeTask(task);

    const taskDonePromise = new Promise<void>((resolve) => {
        const subscription = vscode.tasks.onDidEndTask((e) => {
            if (e.execution === taskExecutionRunning) {
                subscription.dispose();
                resolve();
            }
        });
    });

    return await taskDonePromise;
}

// executes a callback and shows a 'busy' progress bar during the execution
// synchronous callbacks are converted to async to properly render the progress bar
// default location is in the help pages tree view
export async function doWithProgress<T>(
    cb: (
        token?: vscode.CancellationToken,
        progress?: vscode.Progress<{ message?: string; increment?: number }>,
    ) => T | Promise<T>,
    location: string | vscode.ProgressLocation = vscode.ProgressLocation.Window,
    title?: string,
    cancellable?: boolean,
): Promise<T> {
    const location2 = typeof location === 'string' ? { viewId: location } : location;
    const options: vscode.ProgressOptions = {
        location: location2,
        cancellable: cancellable ?? false,
        title: title,
    };
    return await vscode.window.withProgress(options, async (progress, token) => {
        return await new Promise<T>((resolve, reject) =>
            setTimeout(() => {
                try {
                    resolve(cb(token, progress));
                } catch (error) {
                    reject(error);
                }
            }),
        );
    });
}

// get the URL of a CRAN website
// argument path is optional and should be relative to the cran root
// currently the CRAN root url is hardcoded, this could be replaced by reading
// the url from config, R, or both
export async function getCranUrl(path: string = '', cwd?: string | URL): Promise<string> {
    const defaultCranUrl = 'https://cran.r-project.org/';
    // get cran URL from R. Returns empty string if option is not set.
    const baseUrl = await executeRCommand("cat(getOption('repos')['CRAN'])", cwd);
    let url: string;
    try {
        url = new URL(path, baseUrl).toString();
    } catch {
        url = new URL(path, defaultCranUrl).toString();
    }
    return url;
}

export async function getRVersion(cwd?: string | URL): Promise<string | undefined> {
    return await executeRCommand('cat(as.character(getRversion()))', cwd);
}

export async function getRPackageVersion(
    name: string,
    cwd?: string | URL,
): Promise<string | undefined> {
    const result = await executeRCommand(
        `cat(if (requireNamespace('${name}', quietly = TRUE)) as.character(utils::packageVersion('${name}')) else '')`,
        cwd,
    );
    return result || undefined;
}

export function readSessSourceRevision(description: string | undefined): string | undefined {
    const revision = description?.match(
        /^Config\/vscode-R\/source-revision:[ \t]*(\S+)[ \t]*\r?$/m,
    )?.[1];
    return revision && /^git-tree:(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)
        ? revision
        : undefined;
}

export function getRLibPaths(): string | undefined {
    return config()
        .get<string[]>('libPaths')
        ?.map((value) => substituteVariables(value))
        .join('\n');
}

// executes an R command returns its output to stdout
// uses a regex to filter out output generated e.g. by code in .Rprofile
// returns the provided fallback when the command failes
//
// WARNING: Cannot handle double quotes in the R command! (e.g. `print("hello world")`)
// Single quotes are ok.
//
export async function executeRCommand(
    rCommand: string,
    cwd?: string | URL,
    fallback?: string | ((e: Error) => string),
): Promise<string | undefined> {
    const resource = resourceFromCwd(cwd);
    const rPath = await getRpath(false, resource);
    if (!rPath) {
        return undefined;
    }

    const options: cp.CommonOptions = {
        cwd: cwd,
    };

    const lim = '---vsc---';
    const args = [
        '--silent',
        '--no-echo',
        '--no-save',
        '--no-restore',
        '-e',
        `cat('${lim}')`,
        '-e',
        rCommand,
        '-e',
        `cat('${lim}')`,
    ];

    let ret: string | undefined = undefined;

    try {
        const result = await spawnAsync(rPath, args, options);
        if (result.status !== 0) {
            throw result.error || new Error(result.stderr);
        }
        const re = new RegExp(`${lim}(.*)${lim}`, 'ms');
        const match = re.exec(result.stdout);
        if (!match || match.length !== 2) {
            throw new Error('Could not parse R output.');
        }
        ret = match[1];
    } catch (e) {
        if (fallback) {
            ret = typeof fallback === 'function' ? fallback(catchAsError(e)) : fallback;
        } else {
            console.warn(e);
        }
    }

    return ret;
}

function resourceFromCwd(cwd?: string | URL | vscode.Uri): vscode.Uri | undefined {
    if (!cwd) {
        return undefined;
    }
    if (cwd instanceof vscode.Uri) {
        return cwd;
    }
    return typeof cwd === 'string' ? vscode.Uri.file(cwd) : vscode.Uri.parse(cwd.toString());
}

// This class is a wrapper around Map<string, any> that implements vscode.Memento
// Can be used in place of vscode.ExtensionContext.globalState or .workspaceState when no caching is desired
export class DummyMemento implements vscode.Memento {
    items = new Map<string, any>();
    public get<T>(key: string, defaultValue?: T): T | undefined {
        if (this.items.has(key)) {
            return <T>this.items.get(key);
        } else {
            return defaultValue;
        }
    }
    // oxlint-disable-next-line typescript/require-await
    public async update(key: string, value: any): Promise<void> {
        if (value === undefined) {
            this.items.delete(key);
        } else {
            this.items.set(key, value);
        }
    }

    public keys(): readonly string[] {
        return [...this.items.keys()];
    }
}

export async function setContext(key: string, value: any): Promise<void> {
    await vscode.commands.executeCommand('setContext', key, value);
}

// Helper function used to convert raw text files to html
export function escapeHtml(source: string): string {
    const entityMap = new Map<string, string>(
        Object.entries({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
            '/': '&#x2F;',
        }),
    );
    return String(source).replace(/[&<>"'/]/g, (s: string) => entityMap.get(s) || '');
}

// creates a directory if it doesn't exist,
// returns the input string
export function getDir(dirPath: string): string {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath);
    }
    return dirPath;
}

export class UriIcon {
    dark: vscode.Uri;
    light: vscode.Uri;
    constructor(id: string) {
        const extIconPath = extensionContext.asAbsolutePath('images/icons');
        this.dark = vscode.Uri.file(path.join(extIconPath, 'dark', id + '.svg'));
        this.light = vscode.Uri.file(path.join(extIconPath, 'light', id + '.svg'));
    }
}

export type DisposableProcess = cp.ChildProcessWithoutNullStreams & vscode.Disposable;
export function spawn(
    command: string,
    args?: ReadonlyArray<string>,
    options?: cp.CommonOptions,
    onDisposed?: () => unknown,
): DisposableProcess {
    const child = spawnDisposable(command, args, options, onDisposed);
    extensionContext.subscriptions.push(child);
    return child;
}

/** Spawn a child whose caller owns its disposal. */
export function spawnDisposable(
    command: string,
    args?: ReadonlyArray<string>,
    options?: cp.CommonOptions,
    onDisposed?: () => unknown,
): DisposableProcess {
    const proc = cp.spawn(command, args, options);
    console.log(proc.pid ? `Process ${proc.pid} spawned` : 'Process failed to spawn');
    let running = true;
    const exitHandler = () => {
        running = false;
        console.log(`Process ${proc.pid || ''} exited`);
    };
    proc.on('exit', exitHandler);
    proc.on('error', exitHandler);
    const dispose = () => {
        if (running) {
            console.log(`Process ${proc.pid || ''} terminating`);
            if (process.platform === 'win32') {
                if (proc.pid !== undefined) {
                    cp.spawnSync('taskkill', ['/pid', proc.pid.toString(), '/f', '/t']);
                }
            } else {
                proc.kill('SIGKILL');
            }
        }
        if (onDisposed) {
            onDisposed();
        }
    };
    return Object.assign(proc, { dispose });
}

export async function spawnAsync(
    command: string,
    args?: ReadonlyArray<string>,
    options?: cp.CommonOptions,
    onDisposed?: () => unknown,
): Promise<cp.SpawnSyncReturns<string>> {
    return new Promise((resolve) => {
        const result: cp.SpawnSyncReturns<string> = {
            error: undefined,
            pid: -1,
            output: [],
            stdout: '',
            stderr: '',
            status: null,
            signal: null,
        };

        try {
            const childProcess = spawn(command, args, options, onDisposed);
            if (childProcess.pid !== undefined) {
                result.pid = childProcess.pid;
            }
            const stdoutDecoder = new StringDecoder('utf8');
            const stderrDecoder = new StringDecoder('utf8');
            childProcess.stdout?.on('data', (chunk: Buffer) => {
                result.stdout += stdoutDecoder.write(chunk);
            });
            childProcess.stderr?.on('data', (chunk: Buffer) => {
                result.stderr += stderrDecoder.write(chunk);
            });
            childProcess.on('error', (err: Error) => {
                result.error = err;
            });
            // close also fires for spawn errors and waits for both output pipes.
            childProcess.on('close', (code, signal) => {
                result.stdout += stdoutDecoder.end();
                result.stderr += stderrDecoder.end();
                result.status = code;
                result.signal = signal;
                resolve(result);
            });
        } catch (e) {
            result.error = e instanceof Error ? e : undefined;
            resolve(result);
        }
    });
}

/**
 * Check if an R package is available or not
 *
 * @param name the R package name to ask user to install
 * @returns a boolean Promise
 */
export async function promptToInstallRPackage(
    name: string,
    section: string,
    cwd: string | URL,
    installMsg?: string,
    postInstallMsg?: string,
): Promise<void> {
    const resource = resourceFromCwd(cwd);
    const _config = config();
    const prompt = _config.get<boolean>(section);
    if (!prompt) {
        return;
    }
    if (installMsg === undefined) {
        installMsg = `R package {${name}} is not installed. Do you want to install it?`;
    }
    await vscode.window
        .showErrorMessage(installMsg, 'Yes', 'No', 'Never ask again')
        .then(async function (select) {
            if (select === 'Yes') {
                const repo = await getCranUrl('', cwd);
                const rPath = await getRpath(false, resource);
                if (!rPath) {
                    void vscode.window.showErrorMessage('R path not set', 'OK');
                    return;
                }
                const args = [
                    '--silent',
                    '--no-echo',
                    '--no-save',
                    '--no-restore',
                    '-e',
                    `local({
                        lib <- .libPaths()[1L]
                        probe <- file.path(lib, paste0('_test_dir_', Sys.getpid()))
                        unlink(probe, recursive=TRUE)
                        if (dir.create(probe, showWarnings=FALSE)) {
                            unlink(probe, recursive=TRUE)
                        } else {
                            lib <- strsplit(Sys.getenv('R_LIBS_USER'), .Platform$path.sep, fixed=TRUE)[[1L]][1L]
                            if (is.na(lib) || !nzchar(lib) || lib == 'NULL') {
                                stop('No user R library is configured.')
                            }
                            dir.create(lib, recursive=TRUE, showWarnings=FALSE)
                        }
                        install.packages(${ToRStringLiteral(name, "'")}, lib=lib, repos=${ToRStringLiteral(repo, "'")})
                    })`,
                ];
                void executeAsTask('Install Package', rPath, args, true);
                if (postInstallMsg) {
                    void vscode.window.showInformationMessage(postInstallMsg, 'OK');
                }
            } else if (select === 'Never ask again') {
                void _config.update(section, false);
            }
        });
}

/**
 * Create temporary directory. Will avoid name clashes. Caller must delete directory after use.
 *
 * @param root Parent folder.
 * @param hidden If set to true, directory will be prefixed with a '.' (ignored on windows).
 * @returns Path to the temporary directory.
 */
export function createTempDir(root: string, hidden?: boolean): string {
    const hidePrefix = !hidden || process.platform === 'win32' ? '' : '.';
    let tempDir: string;
    while (
        fs.existsSync(
            (tempDir = path.join(root, `${hidePrefix}___temp_${randomBytes(8).toString('hex')}`)),
        )
    ) {
        /* Name clash */
    }
    fs.mkdirSync(tempDir);
    return tempDir;
}

/**
 * Utility function for converting 'unknown' types to errors.
 *
 * Usage:
 *
 * ```ts
 * try { ... }
 * catch (e) {
 *  const err: Error = catchAsError(e);
 * }
 * ```
 * @param err
 * @param fallbackMessage
 * @returns
 */
export function catchAsError(err: unknown, fallbackMessage?: string): Error {
    return err instanceof Error ? err : Error(fallbackMessage ?? 'Unknown error');
}

const VIEW_COLUMN_KEYS = Object.keys(vscode.ViewColumn).filter((x) => isNaN(parseInt(x)));

export function asViewColumn(
    s: string | undefined | vscode.ViewColumn,
): vscode.ViewColumn | undefined;
export function asViewColumn(
    s: string | undefined | vscode.ViewColumn,
    fallback: vscode.ViewColumn,
): vscode.ViewColumn;
export function asViewColumn(
    s: string | undefined | vscode.ViewColumn,
    fallback?: vscode.ViewColumn,
): vscode.ViewColumn | undefined {
    if (!s) {
        return fallback;
    }
    if (typeof s !== 'string') {
        // s is already ViewColumn:
        return s;
    }
    if (VIEW_COLUMN_KEYS.includes(s)) {
        return vscode.ViewColumn[s as keyof typeof vscode.ViewColumn];
    }
    return fallback;
}

export function makeWebviewCommandUriString(command: string, ...args: any[]): string {
    const argString = encodeURIComponent(JSON.stringify(args));
    return `command:${command}?${argString}`;
}

// Tries to read a file, returns undefined if an error occurs (e.g. the file does not exist)
export function readFileSyncSafe(
    path: fs.PathOrFileDescriptor,
    encoding: BufferEncoding = 'utf-8',
): string | undefined {
    try {
        return fs.readFileSync(path, { encoding: encoding });
    } catch {
        return undefined;
    }
}

// Tries to read a dir, returns undefined if an error occurs (e.g. the dir does not exist)
export function readdirSyncSafe(path: fs.PathLike, encoding: BufferEncoding = 'utf-8') {
    try {
        return fs.readdirSync(path, { encoding: encoding });
    } catch {
        return undefined;
    }
}

export function statSyncSafe(path: fs.PathLike): fs.Stats | undefined {
    try {
        return fs.statSync(path, { throwIfNoEntry: false });
    } catch {
        return undefined;
    }
}

export function isDirSafe(path: fs.PathLike): boolean {
    return !!statSyncSafe(path)?.isDirectory();
}

export function isFileSafe(path: fs.PathLike): boolean {
    return !!statSyncSafe(path)?.isFile();
}

// Keeps only the unique entries in an array, optionally with a custom comparison function
export function uniqueEntries<T>(
    array: T[],
    isIdentical: (x: T, y: T) => boolean = (x, y) => x === y,
) {
    function uniqueFunction(v: T, index: number, array: T[]): boolean {
        return array.findIndex((v2) => isIdentical(v2, v)) === index;
    }
    return array.filter(uniqueFunction);
}
