import * as assert from 'assert';
import * as sinon from 'sinon';
import { EventEmitter, Uri } from 'vscode';
import {
    EnvironmentManager,
    PackageManagementOptions,
    PythonEnvironment,
    PythonEnvironmentInfo,
    PythonProject,
} from '../api';
import { EnvironmentCapability, PackageCapability } from '../capabilities';
import { VENV_MANAGER_ID } from '../common/constants';
import * as logging from '../common/logging';
import { EventNames } from '../common/telemetry/constants';
import * as telemetry from '../common/telemetry/sender';
import { createDeferred } from '../common/utils/deferred';
import { PythonEnvironmentApiImpl } from '../extensionApi';
import * as managerReady from '../features/common/managerReady';
import * as discoveryConsent from '../features/discoveryConsent';
import type { PythonProjectManager } from '../features/projectManager';
import type { WorkspacePythonProjectFilter } from '../features/workspacePythonProjects';
import * as workspaceApis from '../common/workspace.apis';
import { InternalEnvironmentManager, InternalPackageManager } from '../managers/common/registeredManagers';
import { createMockPythonEnvironment } from './mocks/pythonEnvironment';

suite('PythonEnvironmentApiImpl - onDidChangePythonProjects', () => {
    test('fires event with correct added and removed projects', () => {
        const onDidChangeProjectsEmitter = new EventEmitter<void>();
        let currentProjects: PythonProject[] = [];
        const mockProjectManager = {
            getProjects: () => currentProjects,
            onDidChangeProjects: onDidChangeProjectsEmitter.event,
        } as unknown as PythonProjectManager;

        type ApiArgs = ConstructorParameters<typeof PythonEnvironmentApiImpl>;
        const mockEnvManagers = {
            onDidChangeActiveEnvironment: new EventEmitter().event,
            onDidChangePackageProviderPackages: new EventEmitter().event,
        } as unknown as ApiArgs[0];
        const mockProjectCreators = {} as unknown as ApiArgs[2];
        const mockTerminalManager = {} as unknown as ApiArgs[3];
        const mockEnvVarManager = {
            onDidChangeEnvironmentVariables: new EventEmitter().event,
        } as unknown as ApiArgs[4];
        const environmentManagerRegistration = createDeferred<void>();

        const api = new PythonEnvironmentApiImpl(
            mockEnvManagers,
            mockProjectManager,
            mockProjectCreators,
            mockTerminalManager,
            mockEnvVarManager,
            [],
            environmentManagerRegistration.promise,
        );
        assert.strictEqual(api.__pythonTools.version, 1);
        assert.strictEqual(api.__environmentManagerRegistration, environmentManagerRegistration.promise);
        assert.strictEqual(typeof api.getEnvironment, 'function');

        let firedEventPayload: unknown = null;
        api.onDidChangePythonProjects((event: unknown) => {
            firedEventPayload = event;
        });

        const newProject = { uri: Uri.joinPath(Uri.file(process.cwd()), 'fake', 'path') } as unknown as PythonProject;
        currentProjects = [newProject];
        onDidChangeProjectsEmitter.fire();

        assert.ok(firedEventPayload, 'Event should have fired');
        assert.strictEqual((firedEventPayload as { added: PythonProject[] }).added.length, 1);
        assert.strictEqual(
            (firedEventPayload as { added: PythonProject[] }).added[0].uri.fsPath,
            newProject.uri.fsPath,
        );
        assert.strictEqual((firedEventPayload as { removed: PythonProject[] }).removed.length, 0);

        firedEventPayload = null;
        currentProjects = [];
        onDidChangeProjectsEmitter.fire();

        assert.ok(firedEventPayload, 'Event should have fired');
        assert.strictEqual((firedEventPayload as { added: PythonProject[] }).added.length, 0);
        assert.strictEqual((firedEventPayload as { removed: PythonProject[] }).removed.length, 1);
        assert.strictEqual(
            (firedEventPayload as { removed: PythonProject[] }).removed[0].uri.fsPath,
            newProject.uri.fsPath,
        );
        assert.strictEqual(api.getFolderClassifications().length, 0);
        assert.strictEqual(api.getFolderClassification(newProject.uri), undefined);
    });

    test('exposes per-folder Python classifications and change events', () => {
        const folderA = { uri: Uri.file('/workspace/bench'), name: 'bench', index: 0 };
        const folderB = { uri: Uri.file('/workspace/reflex-web'), name: 'reflex-web', index: 1 };
        const getWorkspaceFolderStub = sinon.stub(workspaceApis, 'getWorkspaceFolder').callsFake((uri: Uri) => {
            if (uri.fsPath.startsWith(folderA.uri.fsPath)) {
                return folderA;
            }
            if (uri.fsPath.startsWith(folderB.uri.fsPath)) {
                return folderB;
            }
            return undefined;
        });

        try {
            const onDidChangeFilter = new EventEmitter<readonly typeof folderA[]>();
            let classifications = [
                { folderUri: folderA.uri, folderName: 'bench', isPython: true, source: 'detected' as const },
                { folderUri: folderB.uri, folderName: 'reflex-web', isPython: false, source: 'explicit' as const },
            ];
            const filter: WorkspacePythonProjectFilter = {
                onDidChange: onDidChangeFilter.event,
                qualifies: (f) =>
                    classifications.find((c) => c.folderUri.toString() === f.uri.toString())?.isPython === true,
                getClassification: (f) => classifications.find((c) => c.folderUri.toString() === f.uri.toString())!,
                getClassifications: () => classifications,
            };

            type ApiArgs = ConstructorParameters<typeof PythonEnvironmentApiImpl>;
            const api = new PythonEnvironmentApiImpl(
                {
                    onDidChangeActiveEnvironment: new EventEmitter().event,
                    onDidChangePackageProviderPackages: new EventEmitter().event,
                } as unknown as ApiArgs[0],
                {
                    getProjects: () => [],
                    onDidChangeProjects: new EventEmitter().event,
                } as unknown as PythonProjectManager,
                {} as unknown as ApiArgs[2],
                {} as unknown as ApiArgs[3],
                {
                    onDidChangeEnvironmentVariables: new EventEmitter().event,
                } as unknown as ApiArgs[4],
                [],
                Promise.resolve(),
                Promise.resolve(),
                filter,
            );

            assert.deepStrictEqual(api.getFolderClassifications(), classifications);
            assert.deepStrictEqual(
                api.getFolderClassification(Uri.file('/workspace/bench/src/app.py')),
                classifications[0],
            );
            assert.strictEqual(api.getFolderClassification(Uri.file('/outside/file.py')), undefined);

            const events: unknown[] = [];
            api.onDidChangeFolderClassifications((next) => events.push(next));
            classifications = [
                { folderUri: folderA.uri, folderName: 'bench', isPython: true, source: 'explicit' as const },
                { folderUri: folderB.uri, folderName: 'reflex-web', isPython: false, source: 'explicit' as const },
            ];
            onDidChangeFilter.fire([folderA]);

            assert.strictEqual(events.length, 1);
            assert.deepStrictEqual(events[0], classifications);
        } finally {
            getWorkspaceFolderStub.restore();
        }
    });
});

suite('PythonEnvironmentApiImpl - getEnvironment waits for selection', () => {
    let clock: sinon.SinonFakeTimers;

    setup(() => {
        clock = sinon.useFakeTimers();
        sinon.stub(managerReady, 'waitForEnvManager').resolves();
    });

    teardown(() => {
        sinon.restore();
    });

    function createEnv(): PythonEnvironment {
        return {
            envId: { id: 'selected', managerId: VENV_MANAGER_ID },
            name: 'selected',
            displayName: 'selected',
            displayPath: '/env/selected',
            version: '3.11.0',
            environmentPath: Uri.file('/env/selected'),
            execInfo: { run: { executable: '/env/selected/python', args: [] } },
            sysPrefix: '/env/selected',
        };
    }

    function createBaseArgs(getEnvironment: sinon.SinonStub): unknown[] {
        type ApiArgs = ConstructorParameters<typeof PythonEnvironmentApiImpl>;
        const mockProjectManager = {
            getProjects: () => [],
            onDidChangeProjects: new EventEmitter<void>().event,
        } as unknown as PythonProjectManager;
        const mockEnvManagers = {
            onDidChangeActiveEnvironment: new EventEmitter().event,
            onDidChangePackageProviderPackages: new EventEmitter().event,
            getEnvironment,
            getLastKnownEnvironment: sinon.stub().returns(undefined),
            getEnvironmentManager: sinon.stub().returns({
                id: VENV_MANAGER_ID,
                getCapability: sinon.stub().resolves({ supported: true }),
                getVersion: sinon.stub().resolves(undefined),
            }),
        } as unknown as ApiArgs[0];
        return [
            mockEnvManagers,
            mockProjectManager,
            {} as unknown as ApiArgs[2],
            {} as unknown as ApiArgs[3],
            { onDidChangeEnvironmentVariables: new EventEmitter().event } as unknown as ApiArgs[4],
            [],
            Promise.resolve(),
        ];
    }

    test('waits for pending environment resolution instead of serving last-known', async () => {
        const scope = Uri.file('/workspace/script.py');
        const selected = createEnv();
        let resolveEnvironment: ((value: PythonEnvironment | undefined) => void) | undefined;
        const getEnvironment = sinon.stub().returns(
            new Promise<PythonEnvironment | undefined>((resolve) => {
                resolveEnvironment = resolve;
            }),
        );
        const args = createBaseArgs(getEnvironment);
        (args[0] as { getLastKnownEnvironment: sinon.SinonStub }).getLastKnownEnvironment = sinon
            .stub()
            .returns(createEnv());
        const ApiCtor = PythonEnvironmentApiImpl as unknown as new (
            ...ctorArgs: unknown[]
        ) => PythonEnvironmentApiImpl;
        const api = new ApiCtor(...args);

        const pending = api.getEnvironment(scope);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await clock.tickAsync(5_000);
        assert.strictEqual(settled, false, 'getEnvironment must wait for environment resolution');
        resolveEnvironment?.(selected);

        assert.strictEqual(await pending, selected);
    });

    test('waits for initial environment selection readiness before querying envManagers', async () => {
        const scope = Uri.file('/workspace/script.py');
        const selected = createEnv();
        const getEnvironment = sinon.stub().resolves(selected);
        const args = createBaseArgs(getEnvironment);
        const initialSelection = createDeferred<void>();
        args.push(initialSelection.promise);
        const ApiCtor = PythonEnvironmentApiImpl as unknown as new (
            ...ctorArgs: unknown[]
        ) => PythonEnvironmentApiImpl;
        const api = new ApiCtor(...args);

        const pending = api.getEnvironment(scope);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await clock.tickAsync(5_000);
        assert.strictEqual(settled, false, 'getEnvironment must wait for initial selection');
        assert.strictEqual(getEnvironment.called, false, 'envManagers must not be queried before selection');

        initialSelection.resolve();
        assert.strictEqual(await pending, selected);
        assert.strictEqual(getEnvironment.calledOnce, true);
    });
});

suite('PythonEnvironmentApiImpl - package resolution', () => {
    let waitForEnvManagerId: sinon.SinonStub;

    setup(() => {
        waitForEnvManagerId = sinon.stub(managerReady, 'waitForEnvManagerId').resolves();
    });

    teardown(() => {
        sinon.restore();
    });

    function createApi(manager: InternalPackageManager | undefined): {
        api: PythonEnvironmentApiImpl;
        getPackageManager: sinon.SinonStub;
    } {
        type ApiArgs = ConstructorParameters<typeof PythonEnvironmentApiImpl>;
        const getPackageManager = sinon.stub().returns(manager);
        const envManagers = {
            onDidChangeActiveEnvironment: new EventEmitter().event,
            onDidChangePackageProviderPackages: new EventEmitter().event,
            getPackageManager,
        } as unknown as ApiArgs[0];
        const projectManager = {
            getProjects: () => [],
            onDidChangeProjects: new EventEmitter<void>().event,
        } as unknown as ApiArgs[1];
        return {
            api: new PythonEnvironmentApiImpl(
                envManagers,
                projectManager,
                {} as ApiArgs[2],
                {} as ApiArgs[3],
                { onDidChangeEnvironmentVariables: new EventEmitter().event } as unknown as ApiArgs[4],
            ),
            getPackageManager,
        };
    }

    const environment = {
        envId: { id: 'environment', managerId: 'environment-manager' },
    } as PythonEnvironment;

    function expectNoPackageManagerError(error: unknown): true {
        assert.ok(error instanceof Error, 'Expected an Error');
        assert.strictEqual(error.name, 'Error');
        assert.strictEqual(error.message, 'No package manager found');
        return true;
    }

    test('rejects mutations and refreshes when no package manager resolves', async () => {
        const { api } = createApi(undefined);

        await assert.rejects(api.managePackages(environment, { install: ['example'] }), expectNoPackageManagerError);
        await assert.rejects(api.refreshPackages(environment), expectNoPackageManagerError);
    });

    test('returns undefined for reads when no package manager resolves', async () => {
        const { api } = createApi(undefined);

        assert.strictEqual(await api.getPackages(environment), undefined);
    });

    test('delegates to the resolved manager', async () => {
        const manage = sinon.stub().resolves();
        const manager = {
            manage,
            getCapability: sinon.stub().resolves({ supported: true }),
            getVersion: sinon.stub().resolves(undefined),
        } as unknown as InternalPackageManager;
        const { api, getPackageManager } = createApi(manager);

        await api.managePackages(environment, { install: ['example'] });

        assert.ok(getPackageManager.calledWithExactly(environment));
        assert.ok(manage.calledOnceWithExactly(environment, { install: ['example'] }));
        assert.ok(waitForEnvManagerId.calledOnceWithExactly(['environment-manager']));
    });
});

suite('PythonEnvironmentApiImpl - operational capability mapping', () => {
    const scope = Uri.file(process.cwd());
    const project: PythonProject = { name: 'project', uri: scope };
    const environment = createMockPythonEnvironment({ envPath: process.cwd(), managerId: 'test:environment' });
    let api: PythonEnvironmentApiImpl;
    let environmentManager: InternalEnvironmentManager;
    let packageManager: InternalPackageManager;
    let environmentProbe: sinon.SinonStub;
    let packageProbe: sinon.SinonStub;
    let getEnvironmentManager: sinon.SinonStub;
    let getPackageManager: sinon.SinonStub;
    let getSelected: sinon.SinonStub;
    let setSelected: sinon.SinonStub;
    let sendTelemetry: sinon.SinonStub;
    let disposables: { dispose(): void }[];

    setup(() => {
        sendTelemetry = sinon.stub(telemetry, 'sendTelemetryEvent');
        sinon.stub(discoveryConsent, 'isDiscoveryConsented').returns(true);
        sinon.stub(managerReady, 'waitForEnvManager').resolves();
        sinon.stub(managerReady, 'waitForEnvManagerId').resolves();
        sinon.stub(managerReady, 'waitForAllEnvManagers').resolves();
        const provider: EnvironmentManager = {
            name: 'environment',
            preferredPackageManagerId: 'test:packages',
            create: sinon.stub().resolves(environment),
            remove: sinon.stub().resolves(),
            refresh: sinon.stub().resolves(),
            getEnvironments: sinon.stub().resolves([environment]),
            get: sinon.stub().resolves(environment),
            set: sinon.stub().resolves(),
            resolve: sinon.stub().resolves(environment),
        };
        environmentManager = new InternalEnvironmentManager('test:environment', provider);
        packageManager = new InternalPackageManager(
            'test:packages',
            {
                name: 'packages',
                manage: sinon.stub().resolves(),
                refresh: sinon.stub().resolves(),
                getPackages: sinon.stub().resolves([]),
                getPackageAvailableVersions: sinon.stub().resolves([]),
            },
            project,
        );
        environmentProbe = sinon.stub(environmentManager, 'getCapability').resolves({ supported: true });
        packageProbe = sinon.stub(packageManager, 'getCapability').resolves({ supported: true });
        getEnvironmentManager = sinon.stub().returns(environmentManager);
        getPackageManager = sinon.stub().returns(packageManager);
        getSelected = sinon.stub().resolves(environment);
        setSelected = sinon.stub().resolves();
        const projectChanges = new EventEmitter<void>();
        const selectionChanges = new EventEmitter();
        const packageChanges = new EventEmitter();
        const variableChanges = new EventEmitter();
        disposables = [projectChanges, selectionChanges, packageChanges, variableChanges];
        type ApiArgs = ConstructorParameters<typeof PythonEnvironmentApiImpl>;
        api = new PythonEnvironmentApiImpl(
            {
                managers: [environmentManager],
                getEnvironmentManager,
                getPackageManager,
                getEnvironment: getSelected,
                setEnvironment: setSelected,
                onDidChangeActiveEnvironment: selectionChanges.event,
                onDidChangePackageProviderPackages: packageChanges.event,
            } as unknown as ApiArgs[0],
            {
                getProjects: () => [project],
                onDidChangeProjects: projectChanges.event,
            } as unknown as ApiArgs[1],
            {} as ApiArgs[2],
            {} as ApiArgs[3],
            { onDidChangeEnvironmentVariables: variableChanges.event } as unknown as ApiArgs[4],
            disposables,
        );
    });

    teardown(() => {
        disposables.forEach((disposable) => disposable.dispose());
        sinon.restore();
    });

    test('maps environment operations to their capabilities before delegation', async () => {
        const cases = [
            {
                run: () => api.createEnvironment(scope, undefined),
                capability: EnvironmentCapability.Create,
                context: { scope },
                operation: 'create' as const,
            },
            {
                run: () => api.removeEnvironment(environment),
                capability: EnvironmentCapability.Remove,
                context: { environment },
                operation: 'remove' as const,
            },
            {
                run: () => api.refreshEnvironments(undefined),
                capability: EnvironmentCapability.List,
                context: { scope: undefined },
                operation: 'refresh' as const,
            },
            {
                run: () => api.getEnvironments('all'),
                capability: EnvironmentCapability.List,
                context: { scope: 'all' },
                operation: 'getEnvironments' as const,
            },
            {
                run: () => api.setEnvironment([scope], environment),
                capability: EnvironmentCapability.SetSelected,
                context: { scope: [scope], environment },
                operation: undefined,
            },
            {
                run: () => api.getEnvironment(scope),
                capability: EnvironmentCapability.GetSelected,
                context: { scope },
                operation: undefined,
            },
            {
                run: () => api.resolveEnvironment(scope),
                capability: EnvironmentCapability.Resolve,
                context: undefined,
                operation: 'resolve' as const,
            },
        ];
        for (const { run, capability, context, operation } of cases) {
            environmentProbe.resetHistory();
            const delegate = operation
                ? sinon.spy(environmentManager, operation)
                : capability === EnvironmentCapability.SetSelected
                  ? setSelected
                  : getSelected;
            await run();
            assert.ok(environmentProbe.calledOnceWithExactly(capability, context), capability);
            assert.ok(environmentProbe.calledBefore(delegate), capability);
            if (operation) {
                delegate.restore();
            }
        }
        assert.ok(getEnvironmentManager.calledWithExactly(environment));
        await new Promise<void>(setImmediate);
        assert.deepStrictEqual(
            sendTelemetry
                .withArgs(EventNames.MANAGER_CAPABILITY_QUERY)
                .getCalls()
                .map((call) => call.args[2]),
            cases.map(({ capability }) => ({
                managerId: environmentManager.id,
                managerKind: 'environment',
                managerVersion: 'unknown',
                capability,
                outcome: 'supported',
                isLegacy: false,
            })),
        );
    });

    test('refreshEnvironments is a no-op when discovery consent is not granted', async () => {
        (discoveryConsent.isDiscoveryConsented as sinon.SinonStub).returns(false);
        const refreshSpy = sinon.spy(environmentManager, 'refresh');

        await api.refreshEnvironments(undefined);

        assert.ok(refreshSpy.notCalled);
    });

    test('maps package reads and requested mutations on the existing project-bound manager', async () => {
        await api.refreshPackages(environment);
        await api.getPackages(environment);
        await api.getPackageAvailableVersions(environment, 'example');
        assert.deepStrictEqual(
            packageProbe.getCalls().map((call) => call.args),
            [
                [PackageCapability.List, { environment, project }],
                [PackageCapability.List, { environment, project }],
                [PackageCapability.FetchAvailableVersions, { environment, project }],
            ],
        );

        const cases: [PackageManagementOptions, string[]][] = [
            [{ install: ['example'] }, [PackageCapability.Install]],
            [{ install: ['example'], upgrade: true }, [PackageCapability.Upgrade]],
            [{ uninstall: ['example'] }, [PackageCapability.Uninstall]],
            [{ install: ['one'], uninstall: ['two'] }, [PackageCapability.Install, PackageCapability.Uninstall]],
            [
                { install: ['one'], uninstall: ['two'], upgrade: true },
                [PackageCapability.Upgrade, PackageCapability.Uninstall],
            ],
            [{ install: [] }, [PackageCapability.Install, PackageCapability.Uninstall]],
            [
                { install: [], upgrade: true },
                [PackageCapability.Upgrade, PackageCapability.Uninstall, PackageCapability.Install],
            ],
        ];
        const manage = sinon.spy(packageManager, 'manage');
        for (const [options, capabilities] of cases) {
            packageProbe.resetHistory();
            manage.resetHistory();
            await api.managePackages(environment, options);
            assert.deepStrictEqual(
                packageProbe.getCalls().map((call) => call.args),
                capabilities.map((capability) => [capability, { environment, project }]),
            );
            assert.ok(packageProbe.calledBefore(manage));
            assert.ok(manage.calledOnceWithExactly(environment, options));
        }
        assert.ok(getPackageManager.calledWithExactly(environment));
        assert.ok(getPackageManager.calledWithExactly(project.uri));
        await new Promise<void>(setImmediate);
        assert.ok(
            sendTelemetry.calledWithExactly(
                EventNames.MANAGER_CAPABILITY_QUERY,
                undefined,
                sinon.match({
                    managerId: packageManager.id,
                    managerKind: 'package',
                    capability: PackageCapability.Install,
                }),
            ),
        );
    });

    test('capability probes cannot gate, delay, or replace operation results and errors', async () => {
        const trace = sinon.stub(logging, 'traceError');
        const pending = createDeferred<never>();
        environmentProbe.returns(pending.promise);
        packageProbe.resolves({ supported: false, reason: 'Not supported' });
        assert.strictEqual(await api.getEnvironment(scope), environment);
        assert.deepStrictEqual(await api.getPackages(environment), []);

        const probeFailure = new Error('Probe failed');
        environmentProbe.throws(probeFailure);
        packageProbe.rejects(probeFailure);
        assert.strictEqual(await api.getEnvironment(scope), environment);
        assert.deepStrictEqual(await api.getPackages(environment), []);
        assert.ok(trace.calledWith(sinon.match.string, probeFailure));

        const operationFailure = new Error('Operation failed');
        getSelected.rejects(operationFailure);
        await assert.rejects(api.getEnvironment(scope), (error) => error === operationFailure);
    });
});

suite('PythonEnvironmentApiImpl - createPythonEnvironmentItem', () => {
    const manager = { name: 'test-manager' } as unknown as EnvironmentManager;

    function makeApi(): PythonEnvironmentApiImpl {
        type ApiArgs = ConstructorParameters<typeof PythonEnvironmentApiImpl>;
        const internal = {
            id: 'test-manager-id',
            equals: (m: unknown) => m === manager,
        };
        const mockEnvManagers = {
            managers: [internal],
            onDidChangeActiveEnvironment: new EventEmitter().event,
            onDidChangePackageProviderPackages: new EventEmitter().event,
        } as unknown as ApiArgs[0];
        const mockProjectManager = {
            getProjects: () => [],
            onDidChangeProjects: new EventEmitter().event,
        } as unknown as ApiArgs[1];
        return new PythonEnvironmentApiImpl(
            mockEnvManagers,
            mockProjectManager,
            {} as unknown as ApiArgs[2],
            {} as unknown as ApiArgs[3],
            { onDidChangeEnvironmentVariables: new EventEmitter().event } as unknown as ApiArgs[4],
            [],
        );
    }

    function makeInfo(executable: string, args?: string[]): PythonEnvironmentInfo {
        return {
            name: 'test-env',
            displayName: 'test-env',
            displayPath: '/envs/test',
            version: '3.12.0',
            environmentPath: Uri.file('/envs/test'),
            sysPrefix: '/envs/test',
            execInfo: { run: { executable, args } },
        };
    }

    test('produces the same envId.id for identical interpreter identity', () => {
        const api = makeApi();
        const first = api.createPythonEnvironmentItem(makeInfo('/usr/bin/python3'), manager);
        const second = api.createPythonEnvironmentItem(makeInfo('/usr/bin/python3'), manager);
        assert.strictEqual(first.envId.id, second.envId.id);
    });

    test('produces different envId.id for different executables', () => {
        const api = makeApi();
        const first = api.createPythonEnvironmentItem(makeInfo('/usr/bin/python3'), manager);
        const second = api.createPythonEnvironmentItem(makeInfo('/usr/bin/python3.12'), manager);
        assert.notStrictEqual(first.envId.id, second.envId.id);
    });

    test('produces different envId.id for different run args', () => {
        const api = makeApi();
        const first = api.createPythonEnvironmentItem(makeInfo('/usr/bin/python3', ['-I']), manager);
        const second = api.createPythonEnvironmentItem(makeInfo('/usr/bin/python3', ['-E']), manager);
        assert.notStrictEqual(first.envId.id, second.envId.id);
    });
});
