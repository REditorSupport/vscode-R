import { config } from './util';

export function sessionEditorEnabled(): boolean {
    const settings = config();
    return (
        settings.get<boolean>('session.watchGlobalEnvironment', true) &&
        settings.get<boolean>('session.editorFeatures', true)
    );
}
