import { CancellationTokenSource, Disposable, Event, EventEmitter, FileType, RelativePattern, Uri, WorkspaceFolder } from 'vscode';
import { traceError } from '../common/logging';
import { createSimpleDebounce } from '../common/utils/debounce';
import { isFileNotFoundError } from '../common/utils/filesystem';
import {
    createFileSystemWatcher,
    findFiles,
    getOpenTextDocuments,
    getWorkspaceFolder,
    getWorkspaceFolders,
    onDidChangeWorkspaceFolders,
    onDidOpenTextDocument,
} from '../common/workspace.apis';
import { stat } from '../common/workspace.fs.apis';
import { EXCLUDE, MARKER_GLOB } from './views/workspacePythonContext';

export const WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS = 500;
const EXCLUDE_RE = /[\\/](node_modules|\.git|site-packages)[\\/]/;

/**
 * Tracks, per workspace folder, whether that folder is a Python project based
 * on the same marker files used by the workspace-level Python context key.
 */
export interface WorkspacePythonProjectFilter {
    readonly onDidChange: Event<readonly WorkspaceFolder[]>;
    qualifies(folder: WorkspaceFolder): boolean;
}

export class WorkspacePythonProjectTracker implements WorkspacePythonProjectFilter, Disposable {
    private readonly _onDidChange = new EventEmitter<readonly WorkspaceFolder[]>();
    public readonly onDidChange = this._onDidChange.event;
    private readonly projects = new Map<string, boolean>();
    private readonly disposables: Disposable[] = [];
    private readonly debouncedRefresh = createSimpleDebounce(WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS, () => {
        void this.refresh();
    });
    private disposed = false;
    private refreshGeneration = 0;
    public readonly ready: Promise<void>;

    constructor() {
        this.ready = this.refresh();
        this.disposables.push(
            this._onDidChange,
            new Disposable(() => {
                this.disposed = true;
                this.projects.clear();
                this.debouncedRefresh.dispose();
            }),
            onDidChangeWorkspaceFolders(() => this.scheduleRefresh()),
            onDidOpenTextDocument((doc) => {
                if (doc.languageId !== 'python') {
                    return;
                }
                const folder = getWorkspaceFolder(doc.uri);
                if (folder) {
                    this.setFolderValue(folder, true);
                }
            }),
        );

        const watcher = createFileSystemWatcher(MARKER_GLOB, false, true, false);
        this.disposables.push(
            watcher,
            watcher.onDidCreate((uri) => this.handleMarkerCreated(uri)),
            watcher.onDidDelete((uri) => this.handleMarkerDeleted(uri)),
        );
    }

    qualifies(folder: WorkspaceFolder): boolean {
        return this.projects.get(folder.uri.toString()) === true;
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.disposables.forEach((d) => d.dispose());
    }

    private scheduleRefresh(): void {
        if (!this.disposed) {
            this.debouncedRefresh.trigger();
        }
    }

    private setFolderValue(folder: WorkspaceFolder, value: boolean): void {
        if (this.disposed) {
            return;
        }
        const key = folder.uri.toString();
        if ((this.projects.get(key) ?? false) === value) {
            return;
        }
        this.projects.set(key, value);
        this._onDidChange.fire([folder]);
    }

    private async refresh(): Promise<void> {
        if (this.disposed) {
            return;
        }
        const generation = ++this.refreshGeneration;
        const folders = getWorkspaceFolders() ?? [];
        const results = await Promise.all(
            folders.map(async (folder) => ({ folder, hasPython: await this.folderHasPython(folder) })),
        );
        if (this.disposed || generation !== this.refreshGeneration) {
            return;
        }

        const nextKeys = new Set(results.map(({ folder }) => folder.uri.toString()));
        const removedKeys = [...this.projects.keys()].filter((key) => !nextKeys.has(key));
        for (const key of removedKeys) {
            this.projects.delete(key);
        }

        const changedFolders: WorkspaceFolder[] = [];
        for (const { folder, hasPython } of results) {
            const key = folder.uri.toString();
            if ((this.projects.get(key) ?? false) !== hasPython) {
                changedFolders.push(folder);
            }
            this.projects.set(key, hasPython);
        }
        if (changedFolders.length > 0 || removedKeys.length > 0) {
            this._onDidChange.fire(changedFolders);
        }
    }

    private async folderHasPython(folder: WorkspaceFolder): Promise<boolean> {
        const tokenSource = new CancellationTokenSource();
        try {
            const found = await findFiles(
                new RelativePattern(folder, MARKER_GLOB),
                new RelativePattern(folder, EXCLUDE),
                1,
                tokenSource.token,
            );
            if (found.length > 0) {
                return true;
            }
        } catch (ex) {
            traceError('Failed to search workspace folder for Python markers', ex);
        } finally {
            tokenSource.dispose();
        }
        const key = folder.uri.toString();
        return getOpenTextDocuments().some(
            (doc) => doc.languageId === 'python' && getWorkspaceFolder(doc.uri)?.uri.toString() === key,
        );
    }

    private handleMarkerCreated(uri: Uri): void {
        if (this.disposed || EXCLUDE_RE.test(uri.fsPath)) {
            return;
        }
        const folder = getWorkspaceFolder(uri);
        if (!folder) {
            return;
        }
        stat(uri).then(
            (fileStat) => {
                if ((fileStat.type & FileType.File) === FileType.File) {
                    this.setFolderValue(folder, true);
                }
            },
            (ex) => {
                if (!isFileNotFoundError(ex)) {
                    traceError('Failed to inspect a created Python marker', ex);
                }
            },
        );
    }

    private handleMarkerDeleted(uri: Uri): void {
        if (this.disposed || EXCLUDE_RE.test(uri.fsPath)) {
            return;
        }
        const folder = getWorkspaceFolder(uri);
        if (folder && this.qualifies(folder)) {
            this.scheduleRefresh();
        }
    }
}
