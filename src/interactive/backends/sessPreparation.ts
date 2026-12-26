import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createInterface } from 'readline';
import { createHash } from 'crypto';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import { prepareStorage } from '../storage';

const run = promisify(execFile);

const STARTUP_OPTIONS_TIMEOUT_MS = 30000;

/**
 * Save the repository options that R sets at startup to `file`, for the --vanilla installer.
 * R runs in `directory`, which has no .Rprofile or .Renviron, so it does not discover those of a
 * project: the runtime is shared between projects, and the working directory of an adopted session
 * need not be trusted. Startup files named by environment variables follow the usual rules of R.
 */
async function saveStartupOptions(
    rPath: string,
    directory: string,
    file: string,
): Promise<boolean> {
    // utils sets the defaults of these options when it loads, and R_DEFAULT_PACKAGES can keep it
    // from loading at startup.
    const code =
        "base::loadNamespace('utils');base::saveRDS(base::options('repos','HTTPUserAgent'),base::Sys.getenv('VSCODE_R_SESS_OPTIONS'))";
    // Ignore the output: startup files can print anything, and an open pipe
    // could outlive the timeout.
    const completed = await new Promise<boolean>((resolve) => {
        const child = spawn(rPath, ['--slave', '--no-save', '--no-restore', '-e', code], {
            cwd: directory,
            env: { ...process.env, VSCODE_R_SESS_OPTIONS: file },
            stdio: 'ignore',
            timeout: STARTUP_OPTIONS_TIMEOUT_MS,
            killSignal: 'SIGKILL',
        });
        child.on('error', () => resolve(false));
        child.on('exit', (exitCode) => resolve(exitCode === 0));
    });
    return completed && fs.existsSync(file);
}

/**
 * Repository URLs can contain credentials, which R prints when it downloads a package. R also
 * truncates long warnings, and its output can end within a line, so hide a host that is not
 * followed by a path as well: it can be the start of credentials whose "@" was cut off.
 */
function hideUrlCredentials(text: string): string {
    return text.replace(/:\/\/(?:[^\s/]*@|[^\s/]+(?=\s|$))/g, (match) =>
        match.endsWith('@') ? '://***@' : '://***',
    );
}

export async function installSessRuntime(
    extensionPath: string,
    root: string,
    rPath: string,
    log: (text: string) => void,
): Promise<{ library: string; resources: string }> {
    prepareStorage(root);
    const hash = createHash('sha256');
    const bundledSess = 'dist/resources/sess';
    const sources = [
        `${bundledSess}/DESCRIPTION`,
        `${bundledSess}/NAMESPACE`,
        'R/interactive-worker.R',
        'R/interactive-metrics.R',
        'R/install_sess.R',
        'R/sess-package-install.R',
        'R/sess_source.R',
    ];
    for (const directory of [`${bundledSess}/R`]) {
        for (const name of fs.readdirSync(path.join(extensionPath, directory)).sort()) {
            if (/\.(R|c|h)$/.test(name)) {
                sources.push(`${directory}/${name}`);
            }
        }
    }
    for (const file of sources) {
        hash.update(file).update(fs.readFileSync(path.join(extensionPath, file)));
    }
    const version = await run(rPath, [
        '--vanilla',
        '--slave',
        '-e',
        'cat(R.version$platform, R.version$major, R.version$minor)',
    ]);
    hash.update(version.stdout);
    const runtime = path.join(root, 'runtimes', hash.digest('hex').slice(0, 20));
    const library = path.join(runtime, 'library');
    const resources = path.join(runtime, 'R');
    if (fs.existsSync(path.join(runtime, 'ready'))) {
        return { library, resources };
    }
    const lock = `${runtime}.lock`;
    // Keep lock ownership rules in sync with R/attach_sess.R: mkdir claims atomically,
    // only the owner releases in finally, and timeout never clears a stale lock.
    // Scope: TS lock spans resource staging through ready; the R lock spans consent, package setup, and load.
    // Both ready markers mean setup succeeded: TS ready follows install, while R .ready stores the expected
    // source revision after namespace load. R followers do not prompt again after contention.
    const deadline = Date.now() + 120000;
    for (;;) {
        try {
            fs.mkdirSync(lock, { mode: 0o700 });
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
            if (fs.existsSync(path.join(runtime, 'ready'))) {
                return { library, resources };
            }
            if (Date.now() >= deadline) {
                throw new Error(
                    `Runtime installation is locked. If its installer has exited, remove ${lock} and retry.`,
                );
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
    }
    try {
        fs.mkdirSync(library, { recursive: true, mode: 0o700 });
        fs.mkdirSync(resources, { recursive: true, mode: 0o700 });
        const packagePath = path.join(runtime, 'sess');
        fs.cpSync(path.join(extensionPath, bundledSess), packagePath, {
            recursive: true,
            filter: (source) => !/\.(o|so|dll)$/.test(source),
        });
        for (const file of [
            'interactive-worker.R',
            'interactive-metrics.R',
            'install_sess.R',
            'sess-package-install.R',
            'sess_source.R',
        ]) {
            fs.copyFileSync(path.join(extensionPath, 'R', file), path.join(resources, file));
        }
        // --vanilla keeps startup files from changing the libraries and other settings of the
        // installer. Only the repository options are passed to it.
        const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-r-sess-'));
        try {
            const optionsFile = path.join(temporary, 'options.rds');
            const saved = await saveStartupOptions(rPath, temporary, optionsFile);
            if (!saved) {
                log(
                    'Could not read the repositories set in the R startup files. Continuing without the startup options.\n',
                );
            }
            await new Promise<void>((resolve, reject) => {
                const child = spawn(
                    rPath,
                    ['--vanilla', '--slave', `--file=${path.join(resources, 'install_sess.R')}`],
                    {
                        stdio: ['ignore', 'pipe', 'pipe'],
                        env: {
                            ...process.env,
                            VSCODE_R_SESS_PKG_PATH: packagePath,
                            VSCODE_R_SESS_LIBRARY: library,
                            VSCODE_R_SESS_INTERACTIVE: '1',
                            VSCODE_R_SESS_OPTIONS: saved ? optionsFile : '',
                        },
                    },
                );
                for (const input of [child.stdout, child.stderr]) {
                    // Whole lines, so that a URL is never split.
                    createInterface({ input }).on('line', (line) =>
                        log(`${hideUrlCredentials(line)}\n`),
                    );
                }
                child.on('error', reject);
                child.on('close', (code) =>
                    code === 0
                        ? resolve()
                        : reject(
                              new Error(
                                  'Could not install the private sess runtime from the bundled package. See R Interactive output for details.',
                              ),
                          ),
                );
            });
        } finally {
            try {
                fs.rmSync(temporary, { recursive: true, force: true });
            } catch {
                // On Windows, R can still hold its working directory after a timeout.
            }
        }
        fs.writeFileSync(path.join(runtime, 'ready'), version.stdout, { mode: 0o600 });
        return { library, resources };
    } finally {
        fs.rmSync(lock, { recursive: true, force: true });
    }
}
