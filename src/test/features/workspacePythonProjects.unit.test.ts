/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import { Disposable, EventEmitter, FileType, RelativePattern, Uri, WorkspaceFolder } from 'vscode';
import * as logging from '../../common/logging';
import * as workspaceApis from '../../common/workspace.apis';
import * as workspaceFs from '../../common/workspace.fs.apis';
import {
    MARKER_GLOB,
    EXCLUDE,
} from '../../features/views/workspacePythonContext';
import {
    WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS,
    WorkspacePythonProjectTracker,
} from '../../features/workspacePythonProjects';

function flush(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function folder(uriPath: string, name = path.basename(uriPath), index = 0): WorkspaceFolder {
    return { uri: Uri.file(uriPath), name, index };
}

suite('Workspace Python project tracker', () => {
    let clock: sinon.SinonFakeTimers;
    let findFilesStub: sinon.SinonStub;
    let openDocsStub: sinon.SinonStub;
    let foldersStub: sinon.SinonStub;
    let workspaceFileStub: sinon.SinonStub;
    let readFileStub: sinon.SinonStub;
    let statStub: sinon.SinonStub;
    let foldersChangeEmitter: EventEmitter<any>;
    let openDocEmitter: EventEmitter<any>;
    let saveDocEmitter: EventEmitter<any>;
    let watcherCallbacks: {
        create?: (uri: Uri) => void;
        change?: (uri: Uri) => void;
        delete?: (uri: Uri) => void;
    };
    let wsWatcherCallbacks: {
        create?: (uri: Uri) => void;
        change?: (uri: Uri) => void;
        delete?: (uri: Uri) => void;
    };
    let pyFolder: WorkspaceFolder;
    let jsFolder: WorkspaceFolder;
    let wsFileUri: Uri;
    let disposables: Disposable[];

    setup(() => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        pyFolder = folder(path.join('C:', 'repo', 'guardian'), 'guardian', 0);
        jsFolder = folder(path.join('C:', 'repo', 'reflex-web'), 'reflex-web', 1);
        wsFileUri = Uri.file(path.join('C:', 'repo', 'cerberus.code-workspace'));
        foldersChangeEmitter = new EventEmitter<any>();
        openDocEmitter = new EventEmitter<any>();
        saveDocEmitter = new EventEmitter<any>();
        watcherCallbacks = {};
        wsWatcherCallbacks = {};
        disposables = [];

        foldersStub = sinon.stub(workspaceApis, 'getWorkspaceFolders').returns([pyFolder, jsFolder]);
        workspaceFileStub = sinon.stub(workspaceApis, 'getWorkspaceFile').returns(undefined);
        readFileStub = sinon.stub(workspaceFs, 'readFile').resolves(Buffer.from('{}', 'utf-8'));
        sinon.stub(workspaceApis, 'getWorkspaceFolder').callsFake((uri: Uri) => {
            if (uri.fsPath.startsWith(pyFolder.uri.fsPath)) {
                return pyFolder;
            }
            if (uri.fsPath.startsWith(jsFolder.uri.fsPath)) {
                return jsFolder;
            }
            return undefined;
        });
        findFilesStub = sinon.stub(workspaceApis, 'findFiles').callsFake((include: any) => {
            assert.ok(include instanceof RelativePattern);
            return Promise.resolve(
                include.baseUri.fsPath === pyFolder.uri.fsPath
                    ? [Uri.file(path.join(pyFolder.uri.fsPath, 'main.py'))]
                    : [],
            );
        });
        openDocsStub = sinon.stub(workspaceApis, 'getOpenTextDocuments').returns([]);
        sinon.stub(workspaceApis, 'onDidChangeWorkspaceFolders').callsFake((listener: any) =>
            foldersChangeEmitter.event(listener),
        );
        sinon.stub(workspaceApis, 'onDidOpenTextDocument').callsFake((listener: any) => openDocEmitter.event(listener));
        sinon.stub(workspaceApis, 'onDidSaveTextDocument').callsFake((listener: any) => saveDocEmitter.event(listener));
        sinon.stub(workspaceApis, 'createFileSystemWatcher').callsFake((pattern: any) => {
            const target = pattern instanceof RelativePattern ? wsWatcherCallbacks : watcherCallbacks;
            return {
                dispose: sinon.stub(),
                onDidCreate: (cb: (uri: Uri) => void) => {
                    target.create = cb;
                    return { dispose: sinon.stub() };
                },
                onDidChange: (cb: (uri: Uri) => void) => {
                    target.change = cb;
                    return { dispose: sinon.stub() };
                },
                onDidDelete: (cb: (uri: Uri) => void) => {
                    target.delete = cb;
                    return { dispose: sinon.stub() };
                },
            } as any;
        });
        statStub = sinon.stub(workspaceFs, 'stat').resolves({
            type: FileType.File,
            ctime: 0,
            mtime: 0,
            size: 0,
        });
        sinon.stub(logging, 'traceError');
    });

    teardown(() => {
        disposables.forEach((d) => d.dispose());
        clock.restore();
        sinon.restore();
    });

    test('detects Python markers per workspace folder, not workspace-wide', async () => {
        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);

        await tracker.ready;

        assert.strictEqual(tracker.qualifies(pyFolder), true);
        assert.strictEqual(tracker.qualifies(jsFolder), false);
        assert.strictEqual(findFilesStub.callCount, 2);
        for (const call of findFilesStub.getCalls()) {
            const [include, exclude, maxResults, token] = call.args;
            assert.ok(include instanceof RelativePattern);
            assert.strictEqual(include.pattern, MARKER_GLOB);
            assert.ok(exclude instanceof RelativePattern);
            assert.strictEqual(exclude.pattern, EXCLUDE);
            assert.strictEqual(maxResults, 1);
            assert.ok(token);
        }
    });

    test('marks a folder when a Python document is opened inside it', async () => {
        findFilesStub.resolves([]);
        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;
        assert.strictEqual(tracker.qualifies(jsFolder), false);

        const events: WorkspaceFolder[] = [];
        tracker.onDidChange((folders) => events.push(...folders));
        openDocEmitter.fire({ languageId: 'python', uri: Uri.file(path.join(jsFolder.uri.fsPath, 'src', 'new.py')) });
        await flush();

        assert.strictEqual(tracker.qualifies(jsFolder), true);
        assert.ok(events.includes(jsFolder));
    });

    test('marks a folder when a marker file is created inside it', async () => {
        findFilesStub.resolves([]);
        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;

        watcherCallbacks.create?.(Uri.file(path.join(jsFolder.uri.fsPath, 'script.py')));
        await flush();

        assert.strictEqual(statStub.calledOnce, true);
        assert.strictEqual(tracker.qualifies(jsFolder), true);
    });

    test('ignores marker-named directories and excluded paths', async () => {
        findFilesStub.resolves([]);
        statStub.resolves({ type: FileType.Directory, ctime: 0, mtime: 0, size: 0 });
        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;

        watcherCallbacks.create?.(Uri.file(path.join(jsFolder.uri.fsPath, 'tools.py')));
        watcherCallbacks.create?.(Uri.file(path.join(jsFolder.uri.fsPath, 'node_modules', 'dep.py')));
        await flush();

        assert.strictEqual(tracker.qualifies(jsFolder), false);
    });

    test('rescans a folder when a marker is deleted and clears it when no markers remain', async () => {
        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;
        assert.strictEqual(tracker.qualifies(pyFolder), true);

        const events: WorkspaceFolder[] = [];
        tracker.onDidChange((folders) => events.push(...folders));
        findFilesStub.resolves([]);
        watcherCallbacks.delete?.(Uri.file(path.join(pyFolder.uri.fsPath, 'main.py')));
        await clock.tickAsync(WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS);
        await flush();

        assert.strictEqual(tracker.qualifies(pyFolder), false);
        assert.ok(events.includes(pyFolder));
    });

    test('resolves with no Python folders when workspace scan fails', async () => {
        findFilesStub.rejects(new Error('search failed'));
        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);

        await tracker.ready;

        assert.strictEqual(tracker.qualifies(pyFolder), false);
        assert.strictEqual(tracker.qualifies(jsFolder), false);
        assert.strictEqual((logging.traceError as sinon.SinonStub).called, true);
    });

    test('re-evaluates folders when workspace folders change', async () => {
        findFilesStub.resolves([]);
        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;
        assert.strictEqual(tracker.qualifies(pyFolder), false);

        const newFolder = folder(path.join('C:', 'repo', 'new'), 'new', 2);
        (foldersStub as sinon.SinonStub).returns([pyFolder, jsFolder, newFolder]);
        findFilesStub.callsFake((include: any) =>
            Promise.resolve(
                include.baseUri.fsPath === newFolder.uri.fsPath
                    ? [Uri.file(path.join(newFolder.uri.fsPath, 'pyproject.toml'))]
                    : [],
            ),
        );
        foldersChangeEmitter.fire({ added: [newFolder], removed: [] });
        await clock.tickAsync(WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS);
        await flush();

        assert.strictEqual(tracker.qualifies(newFolder), true);
        assert.strictEqual(openDocsStub.called, true);
    });

    test('explicit isPython: true qualifies folder without markers and skips findFiles', async () => {
        workspaceFileStub.returns(wsFileUri);
        readFileStub.resolves(
            Buffer.from(
                JSON.stringify({
                    folders: [{ path: 'reflex-web', isPython: true }],
                }),
                'utf-8',
            ),
        );
        findFilesStub.resolves([]);

        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;

        assert.strictEqual(tracker.qualifies(jsFolder), true);
        assert.deepStrictEqual(tracker.getClassification(jsFolder), {
            folderUri: jsFolder.uri,
            folderName: jsFolder.name,
            isPython: true,
            source: 'explicit',
        });
        // findFiles should only run for the omitted folder (guardian), not explicit reflex-web.
        assert.strictEqual(findFilesStub.callCount, 1);
        assert.strictEqual(findFilesStub.firstCall.args[0].baseUri.fsPath, pyFolder.uri.fsPath);
        assert.strictEqual(tracker.getClassification(pyFolder).source, 'none');

        // Marker delete must not clear an explicit true folder.
        watcherCallbacks.delete?.(Uri.file(path.join(jsFolder.uri.fsPath, 'main.py')));
        await clock.tickAsync(WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS);
        await flush();
        assert.strictEqual(tracker.qualifies(jsFolder), true);
        assert.strictEqual(tracker.getClassification(jsFolder).source, 'explicit');
    });

    test('explicit isPython: false vetoes markers, open python docs, and created files', async () => {
        workspaceFileStub.returns(wsFileUri);
        readFileStub.resolves(
            Buffer.from(
                JSON.stringify({
                    folders: [{ path: 'guardian', isPython: false }],
                }),
                'utf-8',
            ),
        );

        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;

        assert.strictEqual(tracker.qualifies(pyFolder), false);
        assert.deepStrictEqual(tracker.getClassification(pyFolder), {
            folderUri: pyFolder.uri,
            folderName: pyFolder.name,
            isPython: false,
            source: 'explicit',
        });

        openDocEmitter.fire({ languageId: 'python', uri: Uri.file(path.join(pyFolder.uri.fsPath, 'app.py')) });
        watcherCallbacks.create?.(Uri.file(path.join(pyFolder.uri.fsPath, 'new.py')));
        await flush();

        assert.strictEqual(tracker.qualifies(pyFolder), false);
        assert.strictEqual(tracker.getClassification(pyFolder).source, 'explicit');
        assert.strictEqual(statStub.called, false);
    });

    test('fires onDidChange when a detected Python folder becomes explicit isPython: true', async () => {
        workspaceFileStub.returns(wsFileUri);
        readFileStub.resolves(
            Buffer.from(
                JSON.stringify({
                    folders: [{ path: 'guardian' }, { path: 'reflex-web' }],
                }),
                'utf-8',
            ),
        );

        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;
        assert.deepStrictEqual(tracker.getClassification(pyFolder), {
            folderUri: pyFolder.uri,
            folderName: pyFolder.name,
            isPython: true,
            source: 'detected',
        });

        const changed: WorkspaceFolder[] = [];
        tracker.onDidChange((folders) => changed.push(...folders));
        readFileStub.resolves(
            Buffer.from(
                `{
                    // promote guardian to explicit
                    "folders": [
                        { "path": "guardian", "isPython": true, },
                        { "path": "reflex-web", "isPython": false }
                    ]
                }`,
                'utf-8',
            ),
        );

        saveDocEmitter.fire({ uri: wsFileUri });
        await flush();
        await flush();

        assert.deepStrictEqual(tracker.getClassification(pyFolder), {
            folderUri: pyFolder.uri,
            folderName: pyFolder.name,
            isPython: true,
            source: 'explicit',
        });
        assert.deepStrictEqual(tracker.getClassification(jsFolder), {
            folderUri: jsFolder.uri,
            folderName: jsFolder.name,
            isPython: false,
            source: 'explicit',
        });
        assert.ok(changed.includes(pyFolder));
        assert.ok(changed.includes(jsFolder));
    });

    test('retains last valid explicit flags when workspace file is malformed mid-edit', async () => {
        workspaceFileStub.returns(wsFileUri);
        readFileStub.resolves(
            Buffer.from(
                JSON.stringify({
                    folders: [
                        { path: 'guardian', isPython: false },
                        { path: 'reflex-web', isPython: true },
                    ],
                }),
                'utf-8',
            ),
        );

        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;
        assert.strictEqual(tracker.qualifies(pyFolder), false);
        assert.strictEqual(tracker.qualifies(jsFolder), true);

        readFileStub.resolves(Buffer.from('{ "folders": [ { "path": "guardian",', 'utf-8'));
        wsWatcherCallbacks.change?.(wsFileUri);
        await clock.tickAsync(WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS);
        await flush();

        assert.strictEqual((logging.traceError as sinon.SinonStub).called, true);
        assert.strictEqual(tracker.qualifies(pyFolder), false);
        assert.strictEqual(tracker.getClassification(pyFolder).source, 'explicit');
        assert.strictEqual(tracker.qualifies(jsFolder), true);
        assert.strictEqual(tracker.getClassification(jsFolder).source, 'explicit');
    });

    test('clears explicit flags and falls back to marker detection when workspace file is deleted', async () => {
        workspaceFileStub.returns(wsFileUri);
        readFileStub.resolves(
            Buffer.from(
                JSON.stringify({
                    folders: [{ path: 'guardian', isPython: false }],
                }),
                'utf-8',
            ),
        );

        const tracker = new WorkspacePythonProjectTracker();
        disposables.push(tracker);
        await tracker.ready;
        assert.strictEqual(tracker.qualifies(pyFolder), false);

        const notFound = Object.assign(new Error('missing'), { code: 'ENOENT' });
        readFileStub.rejects(notFound);
        wsWatcherCallbacks.delete?.(wsFileUri);
        await clock.tickAsync(WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS);
        await flush();

        assert.strictEqual(tracker.qualifies(pyFolder), true);
        assert.strictEqual(tracker.getClassification(pyFolder).source, 'detected');
    });
});
