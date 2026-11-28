import * as assert from 'node:assert/strict';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import type { WebRFileAccess } from '../../webr/filesystem';
import { sessionFileOwner, sessionFileUri, WebRSessionFiles } from '../../webr/sessionFiles';

suite('webR session filesystem provider', () => {
    test('identifies each generation and rejects traversal including backslashes', () => {
        const uri = sessionFileUri('a', 'g1', '/tmp/50% #data.R');
        assert.deepEqual(sessionFileOwner(vscode.Uri.parse(uri.toString())), {
            id: 'a',
            generation: 'g1',
            path: '/tmp/50% #data.R',
        });
        assert.throws(() => sessionFileUri('a', 'g1', '/tmp/../project/a.R'));
        assert.throws(() => sessionFileUri('a', 'g1', '/tmp/..\\secret'));
        assert.equal(sessionFileOwner(uri.with({ query: 'unexpected' })), undefined);
    });

    test('keeps a dirty editor’s read revision on reconnect and refuses writes into a replacement generation', async () => {
        const stubs = sinon.createSandbox();
        stubs
            .stub(vscode.workspace, 'registerFileSystemProvider')
            .returns(new vscode.Disposable(() => {}));
        const uri = sessionFileUri('one', 'first', '/tmp/edit.R');
        const document = { uri, isDirty: true } as vscode.TextDocument;
        stubs.stub(vscode.workspace, 'textDocuments').get(() => [document]);
        const files = new WebRSessionFiles();
        let revision = '1';
        const write = stubs
            .stub()
            .callsFake((_path: string, _bytes: Uint8Array, opts: { expected?: string }) => {
                if (opts.expected !== revision) {
                    return Promise.reject(new Error('WebRFileError[FileModifiedSince]: different'));
                }
                return Promise.resolve(++counter + '');
            });
        let counter = 0;
        const access = {
            readFile: () => Promise.resolve({ bytes: new Uint8Array([42]), version: revision }),
            stat: () =>
                Promise.resolve({ type: 'file', size: 1, mtime: 0, ctime: 0, version: revision }),
            writeFile: write,
        } as unknown as WebRFileAccess;
        const bind = (generation: string) =>
            files.add({
                id: 'one',
                generation,
                label: 'test',
                initialDirectory: '/',
                files: () => Promise.resolve(access),
            });
        try {
            const first = bind('first');
            assert.deepEqual(await files.readFile(uri), new Uint8Array([42]));
            first.dispose();
            revision = '2';
            const same = bind('first');
            await assert.rejects(
                files.writeFile(uri, new Uint8Array([7]), { create: true, overwrite: true }),
                /changed in webR/,
            );
            same.dispose();
            bind('second');
            await assert.rejects(
                files.writeFile(uri, new Uint8Array([8]), { create: true, overwrite: true }),
                /not connected/,
            );
            sinon.assert.calledOnce(write);
        } finally {
            files.dispose();
            stubs.restore();
        }
    });
});
