import { Range, window, type Uri } from 'vscode';
import { getWordOrSelection, surroundSelection } from './selection';

/** Source commands shared by terminal, desktop Interactive and browser execution. */
export function createEditorRunCommands(submit: (code: string, source: Uri) => Promise<unknown>) {
    const selected = async (makeCode: (text: string) => string | Promise<string | undefined>) => {
        const editor = window.activeTextEditor;
        const text = getWordOrSelection(editor);
        if (editor && text) {
            const code = await makeCode(text);
            if (code !== undefined) {
                await submit(code, editor.document.uri);
            }
        }
    };
    const call = (...functions: string[]) => selected((text) => surroundSelection(text, functions));
    const runExtent = async (fromBeginning: boolean) => {
        const editor = window.activeTextEditor;
        if (!editor) {
            return;
        }
        const { document, selection } = editor;
        const first = fromBeginning ? 0 : selection.start.line;
        const last = fromBeginning ? selection.end.line : document.lineCount - 1;
        const range = new Range(
            document.lineAt(first).range.start,
            document.lineAt(last).range.end,
        );
        await submit(document.getText(range), document.uri);
    };
    return {
        'r.nrow': () => call('nrow'),
        'r.length': () => call('length'),
        'r.head': () => call('head'),
        'r.thead': () => call('t', 'head'),
        'r.names': () => call('names'),
        'r.view': () => call('View'),
        'r.runCommandWithSelectionOrWord': (template?: string) =>
            selected(async (text) => {
                const expression =
                    template ??
                    (await window.showInputBox({
                        title: 'Run R Command With Selection or Word',
                        prompt: 'Use $$ for the selected R expression.',
                    }));
                return expression?.replace(/\$\$/g, () => text);
            }),
        'r.runFromBeginningToLine': () => runExtent(true),
        'r.runFromLineToEnd': () => runExtent(false),
    };
}
