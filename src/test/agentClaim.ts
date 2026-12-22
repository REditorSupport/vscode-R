interface ClaimingClient {
    request<T>(method: string, params?: Record<string, unknown>): Promise<T>;
}

/** Send a raw claim as a current editor does, and report whether it was accepted. */
export async function claimControl(
    client: ClaimingClient,
    params: Record<string, unknown> = {},
): Promise<boolean> {
    const result = await client.request<{ accepted: boolean }>('claim', {
        ...params,
        leaseRevision: true,
    });
    return result.accepted;
}
