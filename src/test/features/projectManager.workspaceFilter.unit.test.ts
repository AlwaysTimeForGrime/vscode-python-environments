/* eslint-disable @typescript-eslint/no-explicit-any */
import * as assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import { Disposable, EventEmitter, Uri, WorkspaceFolder } from 'vscode';
import * as workspaceApis from '../../common/workspace.apis';
import { PythonProjectManagerImpl } from '../../features/projectManager';
import type { WorkspacePythonProjectFilter } from '../../features/workspacePythonProjects';
import { MockWorkspaceConfiguration } from '../mocks/mockWorkspaceConfig';
import { DEFAULT_PACKAGE_MANAGER_ID, VENV_MANAGER_ID } from '../../common/constants';

function makeFolder(uriPath: string, name: string, index: number): WorkspaceFolder {
    return { uri: Uri.file(uriPath), name, index };
}

suite('Project Manager workspace Python filter', () => {
    let disposables: Disposable[];
    let clock: sinon.SinonFakeTimers;
    let folderChanges: EventEmitter<readonly WorkspaceFolder[]>;
    let pyFolder: WorkspaceFolder;
    let jsFolder: WorkspaceFolder;
    let pythonSet: Set<string>;

    setup(() => {
        disposables = [];
        clock = sinon.useFakeTimers();
        pyFolder = makeFolder(path.join('C:', 'repo', 'guardian'), 'guardian', 0);
        jsFolder = makeFolder(path.join('C:', 'repo', 'reflex-web'), 'reflex-web', 1);
        pythonSet = new Set([pyFolder.uri.toString()]);
        folderChanges = new EventEmitter<readonly WorkspaceFolder[]>();

        sinon.stub(workspaceApis, 'getWorkspaceFolders').returns([pyFolder, jsFolder]);
        sinon.stub(workspaceApis, 'onDidChangeWorkspaceFolders').returns({ dispose: () => undefined } as any);
        sinon.stub(workspaceApis, 'onDidChangeConfiguration').returns({ dispose: () => undefined } as any);
        sinon.stub(workspaceApis, 'onDidDeleteFiles').returns({ dispose: () => undefined } as any);
        sinon.stub(workspaceApis, 'onDidRenameFiles').returns({ dispose: () => undefined } as any);

        const mockConfig = new MockWorkspaceConfiguration();
        (mockConfig as any).get = <T>(key: string, defaultValue?: T): T | undefined => {
            if (key === 'pythonProjects') {
                return [] as unknown as T;
            }
            if (key === 'defaultEnvManager') {
                return VENV_MANAGER_ID as T;
            }
            if (key === 'defaultPackageManager') {
                return DEFAULT_PACKAGE_MANAGER_ID as T;
            }
            return defaultValue;
        };
        mockConfig.update = () => Promise.resolve();
        sinon.stub(workspaceApis, 'getConfiguration').returns(mockConfig);
    });

    teardown(() => {
        clock.restore();
        sinon.restore();
        disposables.forEach((d) => d.dispose());
    });

    function makeFilter(): WorkspacePythonProjectFilter {
        return {
            onDidChange: folderChanges.event,
            qualifies: (folder: WorkspaceFolder) => pythonSet.has(folder.uri.toString()),
        };
    }

    test('loads only workspace folders that qualify as Python projects', () => {
        const pm = new PythonProjectManagerImpl(makeFilter());
        disposables.push(pm);
        pm.initialize();

        assert.deepStrictEqual(
            pm.getProjects().map((p) => p.uri.fsPath),
            [pyFolder.uri.fsPath],
        );
    });

    test('adds and removes workspace root projects when the Python filter changes', async () => {
        const pm = new PythonProjectManagerImpl(makeFilter());
        disposables.push(pm);
        pm.initialize();
        assert.strictEqual(pm.getProjects().length, 1);

        pythonSet = new Set([pyFolder.uri.toString(), jsFolder.uri.toString()]);
        folderChanges.fire([jsFolder]);
        await clock.tickAsync(150);
        assert.deepStrictEqual(
            pm.getProjects().map((p) => p.uri.fsPath).sort(),
            [pyFolder.uri.fsPath, jsFolder.uri.fsPath].sort(),
        );

        pythonSet = new Set();
        folderChanges.fire([pyFolder, jsFolder]);
        await clock.tickAsync(150);
        assert.strictEqual(pm.getProjects().length, 0);
    });

    test('still honors explicit pythonProjects entries under non-Python folder', () => {
        const mockConfig = new MockWorkspaceConfiguration();
        (mockConfig as any).get = <T>(key: string, defaultValue?: T): T | undefined => {
            if (key === 'pythonProjects') {
                return [{ path: 'tools/script.py' }] as unknown as T;
            }
            return defaultValue;
        };
        mockConfig.update = () => Promise.resolve();
        (workspaceApis.getConfiguration as sinon.SinonStub).returns(mockConfig);
        pythonSet = new Set();

        const pm = new PythonProjectManagerImpl(makeFilter());
        disposables.push(pm);
        pm.initialize();

        const projects = pm.getProjects();
        assert.ok(
            projects.some(
                (p) =>
                    p.uri.fsPath ===
                    path.join(pyFolder.uri.fsPath, 'tools', 'script.py'),
            ),
        );
    });
});
