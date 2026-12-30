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
    let statStub: sinon.SinonStub;
    let foldersChangeEmitter: EventEmitter<any>;
    let openDocEmitter: EventEmitter<any>;
    let watcherCallbacks: {
        create?: (uri: Uri) => void;
        delete?: (uri: Uri) => void;
    };
    let pyFolder: WorkspaceFolder;
    let jsFolder: WorkspaceFolder;
    let disposables: Disposable[];

    setup(() => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        pyFolder = folder(path.join('C:', 'repo', 'guardian'), 'guardian', 0);
        jsFolder = folder(path.join('C:', 'repo', 'reflex-web'), 'reflex-web', 1);
        foldersChangeEmitter = new EventEmitter<any>();
        openDocEmitter = new EventEmitter<any>();
        watcherCallbacks = {};
        disposables = [];

        foldersStub = sinon.stub(workspaceApis, 'getWorkspaceFolders').returns([pyFolder, jsFolder]);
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
        sinon.stub(workspaceApis, 'createFileSystemWatcher').returns({
            dispose: sinon.stub(),
            onDidCreate: (cb: (uri: Uri) => void) => {
                watcherCallbacks.create = cb;
                return { dispose: sinon.stub() };
            },
            onDidChange: sinon.stub(),
            onDidDelete: (cb: (uri: Uri) => void) => {
                watcherCallbacks.delete = cb;
                return { dispose: sinon.stub() };
            },
        } as any);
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
});
