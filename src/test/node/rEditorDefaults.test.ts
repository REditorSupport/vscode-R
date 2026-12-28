import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

suite('R editor configuration defaults', () => {
    test('defaults new R files to 2-space indentation without disabling detection', () => {
        const manifest = JSON.parse(
            fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'),
        ) as {
            contributes: {
                configurationDefaults: Record<string, Record<string, unknown>>;
            };
        };
        const rDefaults = manifest.contributes.configurationDefaults['[r]'];

        assert.ok(rDefaults, 'Expected [r] entry in contributes.configurationDefaults');
        assert.strictEqual(rDefaults['editor.tabSize'], 2);
        assert.strictEqual(rDefaults['editor.detectIndentation'], undefined);
        assert.strictEqual(typeof rDefaults['editor.wordSeparators'], 'string');
    });
});
