import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import { Uri } from 'vscode';
import { acceptsDesktopProjectSource } from '../../interactive/projectHost';

suite('webR project host files', () => {
    test('accepts files on the extension host and isolates client files and other SSH authorities', () => {
        const file = Uri.file(path.join(os.homedir(), 'Analysis.webrproj'));
        const ours = file.with({ scheme: 'vscode-remote', authority: 'ssh-remote+ours' });
        const other = ours.with({ authority: 'ssh-remote+other' });
        assert.ok(acceptsDesktopProjectSource(file, undefined, []));
        // VS Code transforms incoming URIs for the remote extension host.
        assert.ok(acceptsDesktopProjectSource(file, 'ssh-remote', []));
        assert.ok(
            !acceptsDesktopProjectSource(file.with({ scheme: 'vscode-local' }), 'ssh-remote', []),
        );
        assert.ok(acceptsDesktopProjectSource(ours, 'ssh-remote', [ours]));
        assert.ok(!acceptsDesktopProjectSource(other, 'ssh-remote', [ours]));
        assert.ok(!acceptsDesktopProjectSource(ours, undefined, [ours]));
    });
});
