import * as assert from 'node:assert/strict';
import type { Message } from 'vscode-jsonrpc';
import { LanguageDocuments } from '../../webr/languageDocuments';

suite('webR package context document replay', () => {
    test('restores only open buffers with their latest versions and UTF-16 changes', async () => {
        const state = new LanguageDocuments();
        const open = (uri: string, text: string) => ({
            jsonrpc: '2.0',
            method: 'textDocument/didOpen',
            params: { textDocument: { uri, text, languageId: 'r', version: 1 } },
        });
        const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { rootUri: null } };
        const ready = { jsonrpc: '2.0', method: 'initialized', params: {} };
        const config = {
            jsonrpc: '2.0',
            method: 'workspace/didChangeConfiguration',
            params: { settings: { diagnostics: false } },
        };
        const uri = 'untitled:unsaved';
        const change = (version: number, text: string) => ({
            jsonrpc: '2.0',
            method: 'textDocument/didChange',
            params: {
                textDocument: { uri, version },
                contentChanges: [
                    {
                        range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } },
                        text,
                    },
                ],
            },
        });
        for (const message of [
            init,
            ready,
            config,
            open(uri, '😀x\r\ny'),
            open('untitled:closed', 'discarded'),
            change(3, 'edited'),
            change(2, 'stale'),
            {
                jsonrpc: '2.0',
                method: 'textDocument/didClose',
                params: { textDocument: { uri: 'untitled:closed' } },
            },
        ]) {
            state.record(message);
        }
        const sent: Message[] = [];
        await state.replay((message) => {
            sent.push(message);
            return Promise.resolve([]);
        });
        const expected = open(uri, '😀edited\r\ny');
        expected.params.textDocument.version = 3;
        assert.deepEqual(sent, [init, ready, config, expected]);
    });
    test('restores the current workspace folders after a package worker replacement', async () => {
        const state = new LanguageDocuments();
        const a = { name: 'old', uri: 'file:///old' };
        const b = { name: 'new', uri: 'file:///new' };
        state.record({
            jsonrpc: '2.0',
            id: 3,
            method: 'initialize',
            params: { rootUri: a.uri, capabilities: {} },
        } as Message);
        const change = (added: (typeof a)[], removed: (typeof a)[]) =>
            state.record({
                jsonrpc: '2.0',
                method: 'workspace/didChangeWorkspaceFolders',
                params: { event: { added, removed } },
            } as Message);
        const read = async () => {
            const sent: Message[] = [];
            await state.replay((message) => {
                sent.push(message);
                return Promise.resolve([]);
            });
            return (
                sent[0] as Message & {
                    params: { rootUri: string | null; workspaceFolders: (typeof a)[] };
                }
            ).params;
        };
        change([b], [a]);
        assert.deepEqual(await read(), { rootUri: b.uri, workspaceFolders: [b], capabilities: {} });
        change([], [b]);
        assert.deepEqual(await read(), { rootUri: null, workspaceFolders: [], capabilities: {} });
    });
});
