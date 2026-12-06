import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { promisify } from 'util';
import { canPromptForStartupJdv, confirmStartupJdv } from '../toolConsentAdapter';
import { TOOL_MINIMUM_VERSIONS } from '../toolVersions';
import type { ToolPackagePlan } from '../toolConsent';
import { localEndpoint, listenLocal } from './transport';
import type { AgentConfig } from './protocol';
import { launchAgent } from './launcher';

const run = promisify(execFile);
const PLAN_TIMEOUT = 30_000;
const CONSENT_TIMEOUT = 180_000;
const INSTALL_TIMEOUT = 300_000;
export const STARTUP_WITH_JDV_TIMEOUT = PLAN_TIMEOUT + CONSENT_TIMEOUT + INSTALL_TIMEOUT + 90_000;

interface JdvEnvironment {
    pid: number;
    rHome: string;
    libraries: string[];
    repos: string[];
    packageType: string;
    runtime: string;
}

/** Offer preparation only to the agent launched by this explicit operation. */
export async function launchWithStartupJdv(
    config: AgentConfig,
    agent: string,
    node: Parameters<typeof launchAgent>[2],
    context: vscode.ExtensionContext,
    log: (text: string) => void,
) {
    delete config.jdvStartup;
    let directory: string;
    try {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-jdv-'));
    } catch (error) {
        log(`Could not start optional jdv preparation: ${String(error)}`);
        return launchAgent(config, agent, node, log);
    }
    const endpoint = localEndpoint(directory, 'startup');
    const token = randomUUID();
    const libraryHelper = context.asAbsolutePath('R/tool-library.R');
    const toolRoot = context.globalStorageUri.fsPath;
    const minimumVersion = TOOL_MINIMUM_VERSIONS.jdv;
    const controller = new AbortController();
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
            const chunks: Buffer[] = [];
            let bytes = 0;
            for await (const chunk of request as AsyncIterable<Buffer>) {
                bytes += chunk.length;
                if (bytes > 65536) {
                    throw new Error('R startup environment is too large');
                }
                chunks.push(chunk);
            }
            if (controller.signal.aborted || !canPromptForStartupJdv(context.globalState)) {
                return;
            }
            const runtime = JSON.parse(Buffer.concat(chunks).toString()) as JdvEnvironment;
            const r = path.join(
                runtime.rHome,
                'bin',
                process.platform === 'win32' ? 'Rscript.exe' : 'Rscript',
            );
            const worker = context.asAbsolutePath('R/install-startup-jdv.R');
            const options = JSON.stringify({
                ...runtime,
                minimumVersion,
                toolRoot,
                libraryHelper,
                planFile: path.join(directory, 'plan.rds'),
            });
            const { stdout } = await run(
                r,
                ['--vanilla', worker, options, 'plan', config.library ?? ''],
                {
                    cwd: config.directory,
                    signal: controller.signal,
                    timeout: PLAN_TIMEOUT,
                },
            );
            const plan = JSON.parse(stdout) as Omit<
                ToolPackagePlan,
                'name' | 'minimumVersion'
            > | null;
            if (!plan) {
                return;
            }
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
                        packages: [{ ...plan, name: 'jdv', minimumVersion }],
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
                    'Optional jdv installation was skipped. The existing data viewer remains available.',
                );
                return;
            }
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Installing jdv for R' },
                async () => {
                    await run(r, ['--vanilla', worker, options, 'install', config.library ?? ''], {
                        cwd: config.directory,
                        // Once approved, let the installer finish even if the
                        // session exits. Killing it on disconnect can strand the
                        // shared library lock.
                        timeout: INSTALL_TIMEOUT,
                        killSignal: process.platform === 'win32' ? 'SIGTERM' : 'SIGINT',
                        env: { ...process.env, _R_INSTALL_PACKAGES_ELAPSED_TIMEOUT_: '240s' },
                    });
                },
            );
        })()
            .catch((error: unknown) => log(`Could not prepare optional jdv: ${String(error)}`))
            .finally(() => {
                response.end();
                close();
            });
    });
    const close = () => {
        clearTimeout(idle);
        server.close(() => fs.rmSync(directory, { recursive: true, force: true }));
    };
    const idle = setTimeout(close, 90_000);
    idle.unref();
    try {
        await listenLocal(server, endpoint);
    } catch (error) {
        close();
        log(`Could not start optional jdv preparation: ${String(error)}`);
        return launchAgent(config, agent, node, log);
    }
    config.jdvStartup = { endpoint, token, libraryHelper, toolRoot, minimumVersion };
    try {
        return await launchAgent(config, agent, node, log);
    } catch (error) {
        controller.abort();
        close();
        throw error;
    }
}
