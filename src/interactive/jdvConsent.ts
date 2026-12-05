import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ConsentResponse } from '../fileConsent';
import { parseToolConsentRequest } from '../toolConsent';

export function jdvConsentDirectory(storage: string, generation: string): string {
    return path.join(storage, 'jdv-consent', generation);
}

/** Called synchronously by the agent so a lease change cannot interleave with publication. */
export function publishJdvConsentResponse(
    directory: string,
    { id, content, response }: Record<string, unknown>,
): ConsentResponse {
    if (
        typeof id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
        typeof content !== 'string' ||
        (response !== 'approve' && response !== 'decline' && response !== 'cancel')
    ) {
        return 'cancel';
    }
    const finalPath = path.join(directory, `${id}.response`);
    const temporary = path.join(directory, `${id}.${randomBytes(8).toString('hex')}.tmp`);
    try {
        const request = parseToolConsentRequest(id, content);
        if (request.packages.some(({ name }) => name !== 'jdv') || fs.existsSync(finalPath)) {
            return 'cancel';
        }
        fs.writeFileSync(temporary, `${response}\n`, { mode: 0o600, flag: 'wx' });
        const expected = Buffer.from(content, 'utf8');
        const current = Buffer.alloc(expected.length + 1);
        const fd = fs.openSync(path.join(directory, `${id}.request`), 'r');
        try {
            const length = fs.readSync(fd, current);
            if (!current.subarray(0, length).equals(expected)) {
                return 'cancel';
            }
        } finally {
            fs.closeSync(fd);
        }
        // R removes both files once it stops waiting. Checking its request and
        // publishing an answer cannot be atomic with that cleanup.
        fs.renameSync(temporary, finalPath);
        return response;
    } catch {
        return 'cancel';
    } finally {
        try {
            fs.rmSync(temporary, { force: true });
        } catch {
            // A cleanup failure does not change whether the response was published.
        }
    }
}
