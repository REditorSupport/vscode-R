import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { execFile, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { promisify } from 'util';
import { canPromptForStartupJdv, confirmStartupJdv } from '../toolConsentAdapter';
import { TOOL_MINIMUM_VERSIONS } from '../toolVersions';
import { redactUrlCredentials, type ToolPackagePlan } from '../toolConsent';
import { localEndpoint, listenLocal } from './transport';
import { STARTUP_CHECK_APPROVAL_TIMEOUT, type AgentConfig } from './protocol';
import { launchAgent } from './launcher';

const run = promisify(execFile);
const PLAN_TIMEOUT = 30_000;
const CONSENT_TIMEOUT = 180_000;
const INSTALL_TIMEOUT = 300_000;
export const STARTUP_WITH_JDV_TIMEOUT =
    STARTUP_CHECK_APPROVAL_TIMEOUT + PLAN_TIMEOUT + CONSENT_TIMEOUT + INSTALL_TIMEOUT + 90_000;
const MAX_ENVIRONMENT_BYTES = 65536;

/** Read a UTF-8 file, failing without reading past `limit` bytes. */
export function readLimited(file: string, limit: number): string {
    const descriptor = fs.openSync(file, 'r');
    try {
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < buffer.length) {
            const read = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
            if (read === 0) {
                break;
            }
            length += read;
        }
        if (length > limit) {
            throw new Error(`${path.basename(file)} is larger than ${limit} bytes`);
        }
        return buffer.toString('utf8', 0, length);
    } finally {
        fs.closeSync(descriptor);
    }
}

/**
 * Run a process to completion without a buffer limit that could kill it: an
 * installer may hold the shared tool library lock. Only the end of stderr is
 * kept for the error message.
 */
function runToCompletion(
    command: string,
    args: string[],
    options: { cwd?: string; env: NodeJS.ProcessEnv },
): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        let truncated = false;
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
            stderr += chunk;
            if (stderr.length > 8192) {
                stderr = stderr.slice(-8192);
                truncated = true;
            }
        });
        child.once('error', reject);
        child.once('close', (code, signal) => {
            if (code === 0) {
                resolve();
            } else {
                // Drop a partial first line: a cut inside a URL would hide it from redaction.
                const tail = truncated
                    ? stderr.slice(stderr.indexOf('\n') + 1 || stderr.length)
                    : stderr;
                reject(new Error(`R exited with ${signal ?? `status ${code}`}: ${tail.trim()}`));
            }
        });
    });
}

/**
 * Reads `key=value` lines whose values R URL-encoded. Keys may repeat for
 * multi-valued items such as library paths. This avoids a JSON dependency in R.
 */
export function parseKeyValues(text: string): Map<string, string[]> {
    const values = new Map<string, string[]>();
    for (const line of text.split(/\r?\n/)) {
        if (!line) {
            continue;
        }
        const separator = line.indexOf('=');
        if (separator <= 0) {
            throw new Error('Malformed key=value output from R');
        }
        const key = line.slice(0, separator);
        const list = values.get(key) ?? [];
        list.push(decodeURIComponent(line.slice(separator + 1)));
        values.set(key, list);
    }
    return values;
}

function single(values: Map<string, string[]>, key: string): string {
    const value = values.get(key);
    if (value?.length !== 1) {
        throw new Error(`R reported ${value ? 'several values' : 'no value'} for ${key}`);
    }
    return value[0];
}

/** Offer preparation only to the agent launched by this explicit operation. */
export async function launchWithStartupJdv(
    config: AgentConfig,
    agent: string,
    node: Parameters<typeof launchAgent>[2],
    context: vscode.ExtensionContext,
    log: (text: string) => void,
) {
    if (config.provider === 'webr') {
        return launchAgent(config, agent, node, log);
    }
    const libraryHelper = context.asAbsolutePath('R/tool-library.R');
    const toolRoot = context.globalStorageUri.fsPath;
    const minimumVersion = TOOL_MINIMUM_VERSIONS.jdv;
    // Bootstrap loads a compatible jdv either way.
    const jdvStartup: NonNullable<AgentConfig['jdvStartup']> = {
        toolRoot,
        libraryHelper,
        minimumVersion,
    };
    config.jdvStartup = jdvStartup;
    // Without an offer, R runs no startup check, which arf may ask the user to approve.
    if (!canPromptForStartupJdv(context.globalState)) {
        return launchAgent(config, agent, node, log);
    }
    let directory: string;
    try {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-jdv-'));
    } catch (error) {
        log(`Could not start optional jdv preparation: ${String(error)}`);
        return launchAgent(config, agent, node, log);
    }
    const endpoint = localEndpoint(directory, 'startup');
    const token = randomUUID();
    const environmentFile = path.join(directory, 'environment.json');
    const controller = new AbortController();
    let installing: Promise<boolean> | undefined;
    let accepted = false;
    const server = http.createServer((request, response) => {
        if (accepted || request.method !== 'POST' || request.headers.authorization !== token) {
            response.writeHead(403).end();
            return;
        }
        accepted = true;
        clearTimeout(idle);
        response.once('close', () => controller.abort());
        void (async () => {
            request.resume();
            if (controller.signal.aborted || !canPromptForStartupJdv(context.globalState)) {
                return;
            }
            // R writes its environment here rather than printing it: repository
            // URLs can carry credentials, and an adopted session shows its output.
            const values = parseKeyValues(readLimited(environmentFile, MAX_ENVIRONMENT_BYTES));
            const runtime = {
                pid: Number(single(values, 'pid')),
                rHome: single(values, 'rHome'),
                runtime: single(values, 'runtime'),
            };
            const r = path.join(
                runtime.rHome,
                'bin',
                process.platform === 'win32' ? 'Rscript.exe' : 'Rscript',
            );
            const worker = context.asAbsolutePath('R/install-startup-jdv.R');
            // The worker reads the environment file itself, so repository URLs
            // stay out of the command line and of the errors that quote it.
            const workerArgs = (action: 'plan' | 'install') => [
                '--vanilla',
                worker,
                environmentFile,
                action,
                minimumVersion,
                toolRoot,
                libraryHelper,
                path.join(directory, 'plan.rds'),
            ];
            // The session's library order already includes any site library it
            // uses. A missing directory empties .Library.site, so that the worker
            // does not add a site library the session excluded. On any R version.
            //
            // TODO: The worker inherits the extension host's environment, not
            // the session's, so proxy and certificate variables set only by the
            // session's .Renviron or .Rprofile do not reach it. Pass the ones
            // that repository access needs, as part of reviewing every helper
            // R process that vscode-R starts.
            const workerEnv = {
                ...process.env,
                R_LIBS_SITE: path.join(directory, 'no-site-library'),
            };
            const { stdout } = await run(r, workerArgs('plan'), {
                cwd: config.directory,
                env: workerEnv,
                signal: controller.signal,
                timeout: PLAN_TIMEOUT,
            });
            if (!stdout.trim()) {
                return;
            }
            const planned = parseKeyValues(stdout);
            const plan: Omit<ToolPackagePlan, 'name' | 'minimumVersion'> = {
                version: single(planned, 'version'),
                repository: single(planned, 'repository'),
                packageType: single(planned, 'packageType'),
                sourceBuild: single(planned, 'sourceBuild') === 'TRUE',
            };
            const live = () => {
                if (!Number.isSafeInteger(runtime.pid) || runtime.pid <= 0) {
                    return false;
                }
                try {
                    process.kill(runtime.pid, 0);
                    return true;
                } catch {
                    return false;
                }
            };
            const consent = AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(CONSENT_TIMEOUT),
            ]);
            if (consent.aborted || !live()) {
                return;
            }
            const approved = await Promise.race([
                confirmStartupJdv(
                    {
                        id: 'startup',
                        runtime: runtime.runtime,
                        policy: 'once',
                        // The installer keeps the planned URL; the prompt hides credentials.
                        packages: [
                            {
                                ...plan,
                                name: 'jdv',
                                minimumVersion,
                            },
                        ],
                    },
                    context.globalState,
                    consent,
                    live,
                ),
                new Promise<boolean>((resolve) => {
                    consent.addEventListener('abort', () => resolve(false), { once: true });
                }),
            ]);
            if (!approved || consent.aborted || !live()) {
                log(
                    'Optional jdv installation was skipped. R Interactive will use printed output if jdv is unavailable.',
                );
                return;
            }
            // Once approved, the installer is never killed: it holds the shared
            // tool library lock, and R's elapsed-time limit ends a stalled build.
            // Startup waits for it only up to INSTALL_TIMEOUT.
            installing = runToCompletion(r, workerArgs('install'), {
                cwd: config.directory,
                env: { ...workerEnv, _R_INSTALL_PACKAGES_ELAPSED_TIMEOUT_: '240s' },
            }).then(
                () => true,
                (error: unknown) => {
                    log(`Could not install optional jdv: ${redactUrlCredentials(String(error))}`);
                    return false;
                },
            );
            const install = installing;
            void vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Installing jdv for R' },
                () => install,
            );
            let waited: NodeJS.Timeout | undefined;
            const finished = await Promise.race([
                install.then(() => true),
                new Promise<false>((resolve) => {
                    waited = setTimeout(() => resolve(false), INSTALL_TIMEOUT);
                }),
            ]);
            clearTimeout(waited);
            if (!finished) {
                log('jdv is still installing. R sessions started after it finishes can use it.');
            }
        })()
            .catch((error: unknown) =>
                log(`Could not prepare optional jdv: ${redactUrlCredentials(String(error))}`),
            )
            .finally(() => {
                response.end();
                void (installing ?? Promise.resolve()).finally(close);
            });
    });
    const close = () => {
        clearTimeout(idle);
        server.close(() => fs.rmSync(directory, { recursive: true, force: true }));
    };
    const idle = setTimeout(close, STARTUP_CHECK_APPROVAL_TIMEOUT + 90_000);
    idle.unref();
    try {
        await listenLocal(server, endpoint);
    } catch (error) {
        close();
        log(`Could not start optional jdv preparation: ${String(error)}`);
        return launchAgent(config, agent, node, log);
    }
    jdvStartup.offer = { endpoint, token, environmentFile };
    try {
        return await launchAgent(config, agent, node, log);
    } catch (error) {
        controller.abort();
        close();
        throw error;
    }
}
