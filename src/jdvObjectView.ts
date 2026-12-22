'use strict';

// Object views of jdv, such as the source of a function, shown as read-only
// documents. An object view is a snapshot: its `view/open` carries everything
// to display, so R can release it as soon as it arrives, and the document does
// not follow the variable it was opened from.

import * as vscode from 'vscode';
import {
    JdvObjectDescriptor,
    objectViewFileName,
    objectViewLanguage,
    objectViewText,
} from './jdvAdapter';
import { extensionContext } from './extension';

export const OBJECT_VIEW_SCHEME = 'vscode-r-object';

/** Content of the open object view documents, by URI. */
const contents = new Map<string, string>();
let registered = false;
let nextId = 1;

function ensureProvider(): void {
    if (registered) {
        return;
    }
    registered = true;
    extensionContext.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(OBJECT_VIEW_SCHEME, {
            provideTextDocumentContent: (uri) => contents.get(uri.toString()),
        }),
        vscode.workspace.onDidCloseTextDocument((document) => {
            // Changing the language of a document also reports a close, but leaves it open.
            if (document.uri.scheme === OBJECT_VIEW_SCHEME && document.isClosed) {
                contents.delete(document.uri.toString());
            }
        }),
    );
}

/** Show an object view in a read-only editor. */
export async function showObjectView(
    descriptor: JdvObjectDescriptor,
    title: string,
    viewColumn: vscode.ViewColumn,
): Promise<void> {
    ensureProvider();
    const shown = objectViewText(descriptor);
    // A host-issued id keeps documents of the same title apart.
    const uri = vscode.Uri.from({
        scheme: OBJECT_VIEW_SCHEME,
        path: `/${nextId++}/${objectViewFileName(title, shown)}`,
    });
    const key = uri.toString();
    contents.set(key, shown.text);
    try {
        let document = await vscode.workspace.openTextDocument(uri);
        // A title such as `Dockerfile` or `.env` can match a file name pattern of
        // another language, which takes precedence over the extension.
        const language = objectViewLanguage(shown);
        if (document.languageId !== language) {
            document = await vscode.languages.setTextDocumentLanguage(document, language);
        }
        await vscode.window.showTextDocument(document, {
            viewColumn,
            preview: false,
            preserveFocus: true,
        });
    } catch (error) {
        contents.delete(key);
        throw error;
    }
}
