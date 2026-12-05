import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { ConsentResponse, FileConsentService, PublishConsentResponse } from './fileConsent';
import { isToolPackageName } from './toolVersions';

/**
 * `always` asks on every request; `once` asks at most once per host session for each package
 * and honors a remembered "Don't ask again".
 */
export type ToolConsentPolicy = 'always' | 'once';
export type ToolConsentChoice = 'install' | 'notNow' | 'dontAskAgain' | 'dismiss';

export interface ToolConsentSessionState {
    /** Packages whose `once` offer was decided in this extension host. */
    promptedPackages: Set<string>;
    /** Packages whose `once` offer the user declined in this extension host. */
    declinedPackages?: Set<string>;
    /** Packages whose `once` prompt is open in this extension host. */
    promptingPackages?: Set<string>;
}

export interface ToolPackagePlan {
    name: string;
    minimumVersion: string;
    version: string;
    repository: string;
    packageType: string;
    sourceBuild: boolean;
}

export interface ToolConsentRequest {
    id: string;
    runtime: string;
    policy: ToolConsentPolicy;
    packages: ToolPackagePlan[];
}

export interface ToolConsentServiceOptions {
    directory: string;
    isEnabled: () => boolean;
    isPromptEnabled: (packageName: string) => boolean;
    sessionState: ToolConsentSessionState;
    rememberPromptDismissal: (packageName: string) => Promise<void>;
    prompt: (request: ToolConsentRequest) => Promise<ToolConsentChoice>;
    intervalMs?: number;
    publishJdvAvailability?: boolean;
    publishResponse?: PublishConsentResponse;
}

const REQUEST_NAME = /^[A-Za-z0-9_-]{1,64}\.request$/;
const RUNTIME = /^[A-Za-z0-9_.-]+\|[0-9]+\.[0-9]+$/;
const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9.]*$/;
const PACKAGE_VERSION = /^[0-9]+(?:[.-][0-9]+)*$/;
const PACKAGE_TYPE = /^[A-Za-z0-9_.-]+$/;
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_PACKAGES = 16;

export function parseToolConsentRequest(id: string, content: string): ToolConsentRequest {
    if (Buffer.byteLength(content, 'utf8') > MAX_REQUEST_BYTES || !content.endsWith('\n')) {
        throw new Error('Invalid package consent request size or termination.');
    }
    const normalized = content.replace(/\r\n/g, '\n');
    if (normalized.includes('\r')) {
        throw new Error('Invalid package consent line ending.');
    }
    const lines = normalized.slice(0, -1).split('\n');
    if (lines.length < 5 || lines[0] !== 'vscode-r-package-consent-v1' || lines[1] !== id) {
        throw new Error('Malformed package consent request.');
    }
    const runtime = lines[2];
    const policy = lines[3];
    const count = Number(lines[4]);
    if (
        !RUNTIME.test(runtime) ||
        (policy !== 'always' && policy !== 'once') ||
        !/^(?:[1-9]|1[0-6])$/.test(lines[4]) ||
        count < 1 ||
        count > MAX_PACKAGES ||
        lines.length !== 5 + count * 6
    ) {
        throw new Error('Malformed package consent request header.');
    }
    const packages: ToolPackagePlan[] = [];
    for (let offset = 5; offset < lines.length; offset += 6) {
        const [name, minimumVersion, version, repository, packageType, sourceBuild] = lines.slice(
            offset,
            offset + 6,
        );
        if (
            !PACKAGE_NAME.test(name) ||
            !PACKAGE_VERSION.test(minimumVersion) ||
            !PACKAGE_VERSION.test(version) ||
            Buffer.byteLength(repository, 'utf8') > 2048 ||
            !repository ||
            // eslint-disable-next-line no-control-regex -- repository values must not contain control characters
            /[\u0000-\u001f\u007f]/.test(repository) ||
            !PACKAGE_TYPE.test(packageType) ||
            (sourceBuild !== 'yes' && sourceBuild !== 'no')
        ) {
            throw new Error('Malformed package consent request package entry.');
        }
        packages.push({
            name,
            minimumVersion,
            version,
            repository,
            packageType,
            sourceBuild: sourceBuild === 'yes',
        });
    }
    return { id, runtime, policy, packages };
}

interface ConsentHold {
    /** Once offers held while this request is decided. */
    names: Set<string>;
    /** Whether the answer is being published; a stop or R giving up no longer ends the request then. */
    publishing: boolean;
    /** Whether a stop, or R giving up on the request, ended it before it was answered. */
    stopped: boolean;
}

/** Bridges a fixed R package plan to a one-time VS Code decision. Use a directory dedicated to this service. */
export class ToolConsentService {
    private readonly bridge: FileConsentService<ToolConsentRequest>;
    private running = false;
    /** Requests this service is deciding, with the once offers they hold. */
    private readonly holds = new Set<ConsentHold>();
    private markerTimer?: NodeJS.Timeout;
    private readonly jdvMarker?: string;

    constructor(private readonly options: ToolConsentServiceOptions) {
        if (options.publishJdvAvailability) {
            this.jdvMarker = path.join(
                options.directory,
                `.jdv-consent-live-${randomBytes(12).toString('hex')}`,
            );
        }
        this.bridge = new FileConsentService({
            directory: options.directory,
            requestName: REQUEST_NAME,
            maxBytes: MAX_REQUEST_BYTES,
            intervalMs: options.intervalMs,
            isEnabled: options.isEnabled,
            parseRequest: parseToolConsentRequest,
            processRequest: (request, respond, abandoned) =>
                this.processRequest(request, respond, abandoned),
            undecided: 'cancel',
            publishResponse: options.publishResponse,
        });
    }

    async start(): Promise<void> {
        if (this.running) {
            return;
        }
        this.running = true;
        try {
            await this.bridge.start();
        } catch (error) {
            this.running = false;
            throw error;
        }
        if (this.running && this.jdvMarker) {
            this.refreshJdvMarker();
            this.markerTimer = setInterval(() => this.refreshJdvMarker(), 1000);
            this.markerTimer.unref();
        }
    }

    stop(): Promise<void> {
        this.running = false;
        // Stopping answers a request whose prompt is open with cancel, so it
        // gives up its once offer at once, and the user's later choice in that
        // prompt has no effect. A request already publishing its answer keeps
        // the offer until that answer is recorded.
        for (const hold of this.holds) {
            this.end(hold);
        }
        clearInterval(this.markerTimer);
        this.refreshJdvMarker();
        return this.bridge.stop();
    }

    private refreshJdvMarker(): void {
        if (!this.jdvMarker) {
            return;
        }
        try {
            if (this.running && this.options.isEnabled()) {
                writeFileSync(this.jdvMarker, '', { mode: 0o600 });
            } else {
                rmSync(this.jdvMarker, { force: true });
            }
        } catch {
            // If this directory cannot be updated, the last marker expires.
        }
    }

    /** Whether a request for these packages under this policy could currently be shown. */
    canPrompt(packageNames: readonly string[], policy: ToolConsentPolicy): boolean {
        if (!this.running || !this.options.isEnabled() || packageNames.length === 0) {
            return false;
        }
        return packageNames.every((name) => {
            if (!isToolPackageName(name)) {
                return false;
            }
            return (
                policy === 'always' ||
                (this.options.isPromptEnabled(name) &&
                    !this.options.sessionState.promptedPackages.has(name) &&
                    !this.prompting.has(name))
            );
        });
    }

    private get prompting(): Set<string> {
        return (this.options.sessionState.promptingPackages ??= new Set());
    }

    private get declined(): Set<string> {
        return (this.options.sessionState.declinedPackages ??= new Set());
    }

    /** Ends a request whose prompt is open: it gives up its once offer, and its later answer has no effect. */
    private end(hold: ConsentHold): void {
        if (!hold.publishing && this.holds.delete(hold)) {
            hold.stopped = true;
            this.release(hold);
        }
    }

    private release(hold: ConsentHold): void {
        for (const name of hold.names) {
            this.prompting.delete(name);
        }
    }

    private async processRequest(
        request: ToolConsentRequest,
        respond: (response: ConsentResponse) => Promise<ConsentResponse>,
        abandoned: AbortSignal,
    ): Promise<void> {
        const names = request.packages.map((item) => item.name);
        const once = request.policy === 'once';
        if (abandoned.aborted) {
            return;
        }
        if (!this.running || !this.options.isEnabled()) {
            await respond('cancel');
            return;
        }
        if (!this.canPrompt(names, request.policy)) {
            // Only a refusal by the user, or a package that is never offered, is
            // answered as one. A once prompt that is open, or an offer that was
            // approved, leaves this undecided.
            const refused = names.some(
                (name) =>
                    !isToolPackageName(name) ||
                    (once && (!this.options.isPromptEnabled(name) || this.declined.has(name))),
            );
            await respond(refused ? 'decline' : 'cancel');
            return;
        }
        // The once offer is held while its prompt is open, so another request
        // in this host does not show it again.
        const hold: ConsentHold = {
            names: new Set(once ? names : []),
            publishing: false,
            stopped: false,
        };
        for (const name of hold.names) {
            this.prompting.add(name);
        }
        this.holds.add(hold);
        // R gave up waiting, so another request may offer the package now. A
        // notification cannot be closed, so its eventual answer is ignored.
        const abandon = () => this.end(hold);
        abandoned.addEventListener('abort', abandon, { once: true });
        let published: ConsentResponse = 'cancel';
        try {
            const choice = await this.decide(request, hold);
            abandoned.removeEventListener('abort', abandon);
            if (abandoned.aborted) {
                return;
            }
            hold.publishing = !hold.stopped;
            published = await respond(choice.response);
            // Don't ask again is kept only once R has the refusal it goes with.
            if (once && choice.dontAskAgain && published === 'decline') {
                try {
                    for (const name of names) {
                        await this.options.rememberPromptDismissal(name);
                    }
                } catch {
                    // The user still declined this request.
                }
            }
        } finally {
            if (this.holds.delete(hold)) {
                this.release(hold);
            }
            // The offer is used up only by the decision that R received.
            if (published !== 'cancel') {
                for (const name of hold.names) {
                    this.options.sessionState.promptedPackages.add(name);
                    if (published === 'decline') {
                        this.declined.add(name);
                    }
                }
            }
        }
    }

    private async decide(
        request: ToolConsentRequest,
        hold: ConsentHold,
    ): Promise<{ response: ConsentResponse; dontAskAgain: boolean }> {
        let choice: ToolConsentChoice = 'dismiss';
        try {
            choice = await this.options.prompt(request);
        } catch {
            choice = 'dismiss';
        }
        // A request that a stop ended stays ended, even if the service runs again.
        if (hold.stopped || !this.running || !this.options.isEnabled() || choice === 'dismiss') {
            return { response: 'cancel', dontAskAgain: false };
        }
        return {
            response: choice === 'install' ? 'approve' : 'decline',
            dontAskAgain: choice === 'dontAskAgain',
        };
    }
}
