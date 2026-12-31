import * as path from 'path';
import {
    CancellationTokenSource,
    Disposable,
    Event,
    EventEmitter,
    FileType,
    RelativePattern,
    Uri,
    WorkspaceFolder,
} from 'vscode';
import { traceError } from '../common/logging';
import { createSimpleDebounce } from '../common/utils/debounce';
import { isFileNotFoundError } from '../common/utils/filesystem';
import {
    createFileSystemWatcher,
    findFiles,
    getOpenTextDocuments,
    getWorkspaceFile,
    getWorkspaceFolder,
    getWorkspaceFolders,
    onDidChangeWorkspaceFolders,
    onDidOpenTextDocument,
    onDidSaveTextDocument,
} from '../common/workspace.apis';
import { readFile, stat } from '../common/workspace.fs.apis';
import type { FolderPythonClassification, FolderPythonClassificationSource } from '../types';
import { EXCLUDE, MARKER_GLOB } from './views/workspacePythonContext';
import { normalizeFolderFsPath, parseWorkspaceFolderPythonFlags } from './workspaceFilePythonFlags';

export const WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS = 500;
const EXCLUDE_RE = /[\\/](node_modules|\.git|site-packages)[\\/]/;

interface FolderState {
    readonly isPython: boolean;
    readonly source: FolderPythonClassificationSource;
}

/**
 * Tracks, per workspace folder, whether that folder is a Python project using
 * explicit `folders[].isPython` overrides from `.code-workspace` when present
 * and marker-file detection otherwise.
 */
export interface WorkspacePythonProjectFilter {
    readonly onDidChange: Event<readonly WorkspaceFolder[]>;
    qualifies(folder: WorkspaceFolder): boolean;
    getClassification?(folder: WorkspaceFolder): FolderPythonClassification;
    getClassifications?(): readonly FolderPythonClassification[];
}

function statesEqual(a: FolderState | undefined, b: FolderState): boolean {
    return a !== undefined && a.isPython === b.isPython && a.source === b.source;
}

function toClassification(folder: WorkspaceFolder, state: FolderState): FolderPythonClassification {
    return {
        folderUri: folder.uri,
        folderName: folder.name,
        isPython: state.isPython,
        source: state.source,
    };
}

export class WorkspacePythonProjectTracker implements WorkspacePythonProjectFilter, Disposable {
    private readonly _onDidChange = new EventEmitter<readonly WorkspaceFolder[]>();
    public readonly onDidChange = this._onDidChange.event;
    private readonly states = new Map<string, FolderState>();
    private explicitFlags = new Map<string, boolean>();
    private readonly disposables: Disposable[] = [];
    private readonly debouncedRefresh = createSimpleDebounce(WORKSPACE_FOLDER_RESCAN_DEBOUNCE_MS, () => {
        void this.refresh();
    });
    private disposed = false;
    private refreshGeneration = 0;
    private workspaceFileWatcher: Disposable | undefined;
    private watchedWorkspaceFileKey: string | undefined;
    public readonly ready: Promise<void>;

    constructor() {
        this.syncWorkspaceFileWatcher();
        this.ready = this.refresh();
        this.disposables.push(
            this._onDidChange,
            new Disposable(() => {
                this.disposed = true;
                this.states.clear();
                this.explicitFlags.clear();
                this.workspaceFileWatcher?.dispose();
                this.workspaceFileWatcher = undefined;
                this.debouncedRefresh.dispose();
            }),
            onDidChangeWorkspaceFolders(() => {
                this.syncWorkspaceFileWatcher();
                this.scheduleRefresh();
            }),
            onDidSaveTextDocument((doc) => {
                const wsFile = getWorkspaceFile();
                if (
                    wsFile &&
                    normalizeFolderFsPath(doc.uri.fsPath) === normalizeFolderFsPath(wsFile.fsPath)
                ) {
                    void this.refresh();
                }
            }),
            onDidOpenTextDocument((doc) => {
                if (doc.languageId !== 'python') {
                    return;
                }
                const folder = getWorkspaceFolder(doc.uri);
                if (!folder || this.getExplicitFlag(folder) !== undefined) {
                    return;
                }
                this.setFolderState(folder, { isPython: true, source: 'detected' });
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
        return this.states.get(folder.uri.toString())?.isPython === true;
    }

    getClassification(folder: WorkspaceFolder): FolderPythonClassification {
        const state = this.states.get(folder.uri.toString()) ?? { isPython: false, source: 'none' };
        return toClassification(folder, state);
    }

    getClassifications(): readonly FolderPythonClassification[] {
        const folders = getWorkspaceFolders() ?? [];
        return folders.map((folder) => this.getClassification(folder));
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.disposables.forEach((d) => d.dispose());
    }

    private getExplicitFlag(folder: WorkspaceFolder): boolean | undefined {
        return this.explicitFlags.get(normalizeFolderFsPath(folder.uri.fsPath));
    }

    private syncWorkspaceFileWatcher(): void {
        const wsFile = getWorkspaceFile();
        const key = wsFile ? normalizeFolderFsPath(wsFile.fsPath) : undefined;
        if (key === this.watchedWorkspaceFileKey) {
            return;
        }
        this.workspaceFileWatcher?.dispose();
        this.workspaceFileWatcher = undefined;
        this.watchedWorkspaceFileKey = key;
        if (!wsFile) {
            return;
        }
        const dirPath = path.dirname(wsFile.fsPath);
        const baseName = path.basename(wsFile.fsPath);
        const watcher = createFileSystemWatcher(new RelativePattern(dirPath, baseName), false, false, false);
        const disposables: Disposable[] = [
            watcher,
            watcher.onDidCreate(() => this.scheduleRefresh()),
            watcher.onDidChange(() => this.scheduleRefresh()),
            watcher.onDidDelete(() => this.scheduleRefresh()),
        ];
        this.workspaceFileWatcher = Disposable.from(...disposables);
    }

    private async loadExplicitFlags(): Promise<void> {
        const wsFile = getWorkspaceFile();
        if (!wsFile) {
            this.explicitFlags = new Map();
            return;
        }
        try {
            const bytes = await readFile(wsFile);
            const rawText = Buffer.from(bytes).toString('utf-8');
            this.explicitFlags = parseWorkspaceFolderPythonFlags(rawText, path.dirname(wsFile.fsPath));
        } catch (ex) {
            if (isFileNotFoundError(ex)) {
                this.explicitFlags = new Map();
                return;
            }
            // Keep the last valid explicit flags if the workspace file is malformed mid-edit.
            traceError('Failed to parse explicit isPython flags from workspace file', ex);
        }
    }

    private scheduleRefresh(): void {
        if (!this.disposed) {
            this.debouncedRefresh.trigger();
        }
    }

    private setFolderState(folder: WorkspaceFolder, next: FolderState): void {
        if (this.disposed) {
            return;
        }
        const key = folder.uri.toString();
        if (statesEqual(this.states.get(key), next)) {
            return;
        }
        this.states.set(key, next);
        this._onDidChange.fire([folder]);
    }

    private async refresh(): Promise<void> {
        if (this.disposed) {
            return;
        }
        const generation = ++this.refreshGeneration;
        await this.loadExplicitFlags();
        if (this.disposed || generation !== this.refreshGeneration) {
            return;
        }

        const folders = getWorkspaceFolders() ?? [];
        const results = await Promise.all(
            folders.map(async (folder): Promise<{ folder: WorkspaceFolder; state: FolderState }> => {
                const explicit = this.getExplicitFlag(folder);
                if (explicit !== undefined) {
                    return { folder, state: { isPython: explicit, source: 'explicit' } };
                }
                const hasPython = await this.folderHasPython(folder);
                return {
                    folder,
                    state: hasPython ? { isPython: true, source: 'detected' } : { isPython: false, source: 'none' },
                };
            }),
        );
        if (this.disposed || generation !== this.refreshGeneration) {
            return;
        }

        const nextKeys = new Set(results.map(({ folder }) => folder.uri.toString()));
        const removedKeys = [...this.states.keys()].filter((key) => !nextKeys.has(key));
        for (const key of removedKeys) {
            this.states.delete(key);
        }

        const changedFolders: WorkspaceFolder[] = [];
        for (const { folder, state } of results) {
            const key = folder.uri.toString();
            if (!statesEqual(this.states.get(key), state)) {
                changedFolders.push(folder);
            }
            this.states.set(key, state);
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
        if (!folder || this.getExplicitFlag(folder) !== undefined) {
            return;
        }
        stat(uri).then(
            (fileStat) => {
                if ((fileStat.type & FileType.File) === FileType.File && this.getExplicitFlag(folder) === undefined) {
                    this.setFolderState(folder, { isPython: true, source: 'detected' });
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
        if (folder && this.getExplicitFlag(folder) === undefined && this.qualifies(folder)) {
            this.scheduleRefresh();
        }
    }
}
