import {
    TextDocument,
    type TextDocumentContentChangeEvent,
} from 'vscode-languageserver-textdocument';
import { Message, type NotificationMessage, type RequestMessage } from 'vscode-jsonrpc';

/** Only the current open buffers and initialization settings survive analysis worker replacement. */
export class LanguageDocuments {
    private initialize?: RequestMessage;
    private initialized?: NotificationMessage;
    private configuration?: NotificationMessage;
    private readonly documents = new Map<string, TextDocument>();

    clear(): void {
        this.initialize = this.initialized = this.configuration = undefined;
        this.documents.clear();
    }

    record(message: Message): void {
        if (Message.isRequest(message) && message.method === 'initialize') {
            this.initialize = message;
            return;
        }
        if (!Message.isNotification(message)) {
            return;
        }
        if (message.method === 'initialized') {
            this.initialized = message;
            return;
        }
        if (message.method === 'workspace/didChangeConfiguration') {
            this.configuration = message;
            return;
        }
        const params = message.params as
            | {
                  textDocument?: { uri: string; languageId: string; version: number; text: string };
                  contentChanges?: TextDocumentContentChangeEvent[];
                  text?: string;
              }
            | undefined;
        const item = params?.textDocument;
        if (!item) {
            return;
        }
        const doc = this.documents.get(item.uri);
        switch (message.method) {
            case 'textDocument/didOpen':
                this.documents.set(
                    item.uri,
                    TextDocument.create(item.uri, item.languageId, item.version, item.text),
                );
                break;
            case 'textDocument/didChange':
                if (doc && item.version > doc.version && params?.contentChanges) {
                    TextDocument.update(doc, params.contentChanges, item.version);
                }
                break;
            case 'textDocument/didSave':
                if (doc && typeof params?.text === 'string') {
                    TextDocument.update(doc, [{ text: params.text }], doc.version);
                }
                break;
            case 'textDocument/didClose':
                this.documents.delete(item.uri);
                break;
        }
    }

    async replay(dispatch: (message: Message) => Promise<Message[]>): Promise<void> {
        for (const message of [this.initialize, this.initialized, this.configuration]) {
            if (message) {
                await dispatch(message);
            }
        }
        for (const doc of this.documents.values()) {
            const open: NotificationMessage = {
                jsonrpc: '2.0',
                method: 'textDocument/didOpen',
                params: {
                    textDocument: {
                        uri: doc.uri,
                        languageId: doc.languageId,
                        version: doc.version,
                        text: doc.getText(),
                    },
                },
            };
            await dispatch(open);
        }
    }
}
