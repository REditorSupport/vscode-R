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

    test('a restored dirty backup keeps its original compare revision across provider disposal and rereads', async () => {
        const stubs = sinon.createSandbox(),
            data = new Map<string, unknown>();
        const state = {
            keys: () => [...data.keys()],
            get: (key: string) => data.get(key),
            update: (key: string, value: unknown) => {
                data.set(key, value);
                return Promise.resolve();
            },
        } as vscode.Memento;
        stubs
            .stub(vscode.workspace, 'registerFileSystemProvider')
            .returns(new vscode.Disposable(() => {}));
        const uri = sessionFileUri('one', 'first', '/tmp/edit.R');
        let dirty = false,
            editorText = 'A',
            bytes = 'A',
            visible = true;
        const document = {
            uri,
            get isDirty() {
                return dirty;
            },
            getText: () => editorText,
        } as vscode.TextDocument;
        stubs.stub(vscode.workspace, 'textDocuments').get(() => (visible ? [document] : []));
        const write = stubs
            .stub()
            .callsFake((_path: string, content: Uint8Array, opts: { expected?: string }) => {
                if (opts.expected && opts.expected !== bytes) {
                    throw Error('WebRFileError[FileModifiedSince]: changed');
                }
                bytes = new TextDecoder().decode(content);
                return Promise.resolve(bytes);
            });
        const access = {
            readFile: () =>
                Promise.resolve({ bytes: new TextEncoder().encode(bytes), version: bytes }),
            stat: () =>
                Promise.resolve({ type: 'file', size: 1, mtime: 0, ctime: 0, version: bytes }),
            writeFile: write,
        } as unknown as WebRFileAccess;
        const provider = (memento?: vscode.Memento) => {
            const files = new WebRSessionFiles(memento);
            files.add({
                id: 'one',
                generation: 'first',
                label: 'test',
                initialDirectory: '/',
                files: () => Promise.resolve(access),
            });
            return files;
        };
        let files = provider(state);
        try {
            assert.equal(new TextDecoder().decode(await files.readFile(uri)), 'A');
            dirty = true;
            editorText = 'X';
            files.dispose();
            bytes = 'B';
            files = provider(state);
            // An unrelated fresh read sees B, including before VS Code exposes
            // its restored document. Neither read describes X's last saved base.
            visible = false;
            await files.readFile(uri);
            visible = true;
            assert.equal(new TextDecoder().decode(await files.readFile(uri)), 'B');
            await assert.rejects(
                files.writeFile(uri, new TextEncoder().encode('X'), {
                    create: true,
                    overwrite: true,
                }),
                /changed in webR/,
            );
            assert.equal(bytes, 'B');
            assert.equal((write.firstCall.args[2] as { expected: string }).expected, 'A');
            files.dispose();
            files = provider();
            visible = false;
            await files.readFile(uri);
            visible = true;
            await files.readFile(uri);
            await assert.rejects(
                files.writeFile(uri, new TextEncoder().encode('X'), {
                    create: true,
                    overwrite: true,
                }),
                /original editor revision is unavailable/,
            );
            assert.equal(bytes, 'B');
            sinon.assert.calledOnce(write);
        } finally {
            files.dispose();
            stubs.restore();
        }
    });

    test('keeps a dirty editor’s read revision on reconnect and refuses writes into a replacement generation', async () => {
        const stubs = sinon.createSandbox();
        stubs
            .stub(vscode.workspace, 'registerFileSystemProvider')
            .returns(new vscode.Disposable(() => {}));
        const uri = sessionFileUri('one', 'first', '/tmp/edit.R');
        let dirty = false;
        const document = {
            uri,
            get isDirty() {
                return dirty;
            },
            getText: () => '*',
        } as vscode.TextDocument;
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
            dirty = true;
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
