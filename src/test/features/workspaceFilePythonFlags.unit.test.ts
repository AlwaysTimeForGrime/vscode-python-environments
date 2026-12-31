import * as assert from 'assert';
import * as path from 'path';
import {
    normalizeFolderFsPath,
    parseWorkspaceFolderPythonFlags,
    stripJsonc,
} from '../../features/workspaceFilePythonFlags';

suite('workspaceFilePythonFlags', () => {
    test('stripJsonc removes comments and trailing commas while preserving strings', () => {
        const raw = `{
            // leading comment
            "url": "https://example.com//not-a-comment",
            "note": "keep /* block */ and \\"escaped\\",", /* block comment */
            "arr": [1, 2, ],
            "trailing": true,
        }`;
        const parsed = JSON.parse(stripJsonc(raw)) as Record<string, unknown>;
        assert.strictEqual(parsed.url, 'https://example.com//not-a-comment');
        assert.strictEqual(parsed.note, 'keep /* block */ and "escaped",');
        assert.deepStrictEqual(parsed.arr, [1, 2]);
        assert.strictEqual(parsed.trailing, true);
    });

    test('stripJsonc throws on unterminated block comment', () => {
        assert.throws(() => stripJsonc('{ "folders": [] /* oops'), SyntaxError);
    });

    test('parseWorkspaceFolderPythonFlags resolves relative paths and preserves tri-state booleans', () => {
        const raw = `{
            // mixed workspace
            "folders": [
                { "path": "bench", "name": "bench", "isPython": true, },
                { "path": "./reflex", "isPython": true },
                { "path": "../shared-py", "isPython": true },
                { "path": "scripts" },
                { "path": "reflex-web", "isPython": false },
                { "path": "invalid-str", "isPython": "true" },
                { "path": "invalid-num", "isPython": 1 },
                { "path": "invalid-null", "isPython": null },
            ],
        }`;

        const flags = parseWorkspaceFolderPythonFlags(raw, 'C:\\Projects\\Cerberus', { isWindows: true });
        assert.strictEqual(flags.get(normalizeFolderFsPath('c:\\projects\\cerberus\\bench', true)), true);
        assert.strictEqual(flags.get(normalizeFolderFsPath('C:\\Projects\\Cerberus\\reflex\\', true)), true);
        assert.strictEqual(flags.get(normalizeFolderFsPath('C:\\Projects\\shared-py', true)), true);
        assert.strictEqual(flags.get(normalizeFolderFsPath('C:\\Projects\\Cerberus\\reflex-web', true)), false);
        assert.strictEqual(flags.has(normalizeFolderFsPath('C:\\Projects\\Cerberus\\scripts', true)), false);
        assert.strictEqual(flags.has(normalizeFolderFsPath('C:\\Projects\\Cerberus\\invalid-str', true)), false);
        assert.strictEqual(flags.has(normalizeFolderFsPath('C:\\Projects\\Cerberus\\invalid-num', true)), false);
        assert.strictEqual(flags.has(normalizeFolderFsPath('C:\\Projects\\Cerberus\\invalid-null', true)), false);
        assert.strictEqual(flags.size, 4);
    });

    test('parseWorkspaceFolderPythonFlags preserves POSIX case sensitivity', () => {
        const raw = JSON.stringify({
            folders: [
                { path: 'App', isPython: true },
                { path: 'app', isPython: false },
            ],
        });
        const flags = parseWorkspaceFolderPythonFlags(raw, '/home/dev/repo', { isWindows: false });
        assert.strictEqual(flags.get(path.posix.join('/home/dev/repo', 'App')), true);
        assert.strictEqual(flags.get(path.posix.join('/home/dev/repo', 'app')), false);
    });

    test('parseWorkspaceFolderPythonFlags returns empty map when folders is missing or invalid type', () => {
        assert.strictEqual(parseWorkspaceFolderPythonFlags('{}', '/repo', { isWindows: false }).size, 0);
        assert.strictEqual(parseWorkspaceFolderPythonFlags('{"folders": "nope"}', '/repo', { isWindows: false }).size, 0);
        assert.strictEqual(parseWorkspaceFolderPythonFlags('[]', '/repo', { isWindows: false }).size, 0);
    });

    test('parseWorkspaceFolderPythonFlags throws on malformed JSONC', () => {
        assert.throws(() => parseWorkspaceFolderPythonFlags('{ "folders": [ { "path": "bench",', '/repo'));
    });
});
