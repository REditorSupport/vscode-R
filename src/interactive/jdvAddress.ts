export interface InteractiveJdvAddressOptions {
    sessionId: string;
    hostKey: string;
    canConnect(): boolean;
    isCurrent(): boolean;
    getAddress(sessionId: string, hostKey: string): Promise<string>;
    disposeHost(hostKey: string, expectedAddress: string): void | Promise<void>;
}

/** Acquire a session-scoped listener without returning an address to a stale client. */
export async function acquireInteractiveJdvAddress(
    options: InteractiveJdvAddressOptions,
): Promise<string> {
    if (!options.canConnect()) {
        throw new Error('Only the controlling Interactive client can connect the data viewer.');
    }
    const address = await options.getAddress(options.sessionId, options.hostKey);
    if (!options.canConnect() || !options.isCurrent()) {
        await options.disposeHost(options.hostKey, address);
        throw new Error('The Interactive session changed while opening its data viewer.');
    }
    return address;
}

/** Drop a listener when another client takes control of the same R process. */
export function disposeInteractiveJdvHostOnControlLoss(
    previouslyControlled: boolean,
    currentlyControlled: boolean,
    disposeHost: () => void,
): boolean {
    if (!previouslyControlled || currentlyControlled) {
        return false;
    }
    disposeHost();
    return true;
}

export interface InteractiveJdvHostClient {
    readonly control: boolean;
    readonly claimingControl: boolean;
    on(event: 'hint', listener: (method: string, params: Record<string, unknown>) => void): unknown;
    on(event: 'activity' | 'disconnect', listener: () => void): unknown;
}

/**
 * Tie a client's jdv host to the client rather than to its notebook view.
 * Connecting claims control before the notebook opens, and R can open a viewer
 * or lose control to another window in the meantime, so call this when the
 * client is created.
 */
export function watchInteractiveJdvHost(
    client: InteractiveJdvHostClient,
    handlers: {
        rowCount: (params: Record<string, unknown>) => void;
        viewFunction: (file: unknown) => void;
        disposeHost: () => void;
    },
): void {
    let hadControl = client.control;
    client.on('hint', (method, params) => {
        if (method === 'jdv/rowCount') {
            handlers.rowCount(params);
        } else if (method === 'view_function') {
            handlers.viewFunction(params.file);
        }
    });
    client.on('activity', () => {
        // A queued loss notice can precede a successful claim on this socket.
        if (!client.claimingControl) {
            disposeInteractiveJdvHostOnControlLoss(
                hadControl,
                client.control,
                handlers.disposeHost,
            );
            hadControl = client.control;
        }
    });
    client.on('disconnect', () => {
        handlers.disposeHost();
        hadControl = false;
    });
}
