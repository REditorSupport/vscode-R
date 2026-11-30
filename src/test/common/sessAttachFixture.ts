import * as assert from 'assert';
import type { Socket } from 'net';
import { SESS_PROTOCOL_VERSION, acknowledgeSessAttach, isSessRequestId } from '../../sessProtocol';

export function acknowledgeFixtureAttach(
    socket: Socket,
    message: { method?: unknown; id?: unknown; params?: unknown },
): void {
    if (message.method !== 'attach') {
        return;
    }
    assert.strictEqual(
        (message.params as { protocol_version?: unknown }).protocol_version,
        SESS_PROTOCOL_VERSION,
    );
    assert.ok(isSessRequestId(message.id));
    socket.write(acknowledgeSessAttach(message.id));
}
