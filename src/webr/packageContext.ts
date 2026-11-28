export interface WebRSessionPackage {
    name: string;
    version: string;
    /** Digest of the immutable installed package image. Omitted for bundled R packages. */
    archive?: string;
    /** Present on the search path, but its bytes could not be shared. */
    unavailable?: true;
}

export interface WebRPackageContext {
    libraryId: string;
    revision: number;
    packages: WebRSessionPackage[];
    /** First match wins, as in R's search(). */
    attached: string[];
}

export interface WebRPackageSource {
    current(): WebRPackageContext | undefined;
    readArchive(digest: string): Promise<Uint8Array<ArrayBuffer>>;
}

export type WebRPackageContextEvent = {
    type: 'packageContext';
    context: WebRPackageContext;
    archives: Map<string, Uint8Array<ArrayBuffer>>;
};

export function isPackageName(name: unknown): name is string {
    return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9.]*$/.test(name);
}

export function isArchiveDigest(digest: unknown): digest is string {
    return typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest);
}

export async function packageDigest(
    bytes: Uint8Array<ArrayBuffer>,
    crypto: Pick<Crypto, 'subtle'>,
): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
