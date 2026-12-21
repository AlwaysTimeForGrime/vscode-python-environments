// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import * as sinon from 'sinon';
import { ConfigurationTarget, Uri, WorkspaceConfiguration, WorkspaceFolder } from 'vscode';
import * as persistentState from '../../common/persistentState';
import * as windowApis from '../../common/window.apis';
import * as workspaceApis from '../../common/workspace.apis';
import {
    grantDiscoveryConsent,
    isDiscoveryConsented,
    promptForDiscoveryConsentIfNeeded,
} from '../../features/discoveryConsent';
import * as helpers from '../../helpers';

suite('Discovery Consent', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    suite('isDiscoveryConsented', () => {
        test('returns true only when the setting resolves to true', () => {
            const stub = sandbox.stub(helpers, 'getUserConfiguredSetting');
            stub.returns(true);
            assert.strictEqual(isDiscoveryConsented(), true);
            stub.returns(false);
            assert.strictEqual(isDiscoveryConsented(), false);
            stub.returns(undefined);
            assert.strictEqual(isDiscoveryConsented(), false);
        });

        test('passes the scope through to setting resolution', () => {
            const stub = sandbox.stub(helpers, 'getUserConfiguredSetting').returns(true);
            const scope = Uri.file('/test/workspace');
            isDiscoveryConsented(scope);
            assert.ok(stub.calledWith('python-envs', 'discovery.enabled', scope));
        });

        test('fails closed when setting resolution throws', () => {
            sandbox.stub(helpers, 'getUserConfiguredSetting').throws(new Error('no config'));
            assert.strictEqual(isDiscoveryConsented(), false);
        });
    });

    suite('grantDiscoveryConsent', () => {
        function mockConfig(inspectResult: unknown) {
            return {
                inspect: sandbox.stub().returns(inspectResult),
                update: sandbox.stub().resolves(),
            } as unknown as WorkspaceConfiguration;
        }

        test('writes true at global scope when no explicit value exists', async () => {
            const config = mockConfig({});
            sandbox.stub(workspaceApis, 'getConfiguration').returns(config);

            await grantDiscoveryConsent();

            assert.ok(
                (config.update as sinon.SinonStub).calledWith('discovery.enabled', true, ConfigurationTarget.Global),
            );
        });

        test('does nothing when consent is already granted', async () => {
            const config = mockConfig({ globalValue: true });
            sandbox.stub(workspaceApis, 'getConfiguration').returns(config);

            await grantDiscoveryConsent();

            assert.ok((config.update as sinon.SinonStub).notCalled);
        });

        test('does not overwrite a global revocation when scope is provided', async () => {
            const config = mockConfig({ globalValue: false });
            sandbox.stub(workspaceApis, 'getConfiguration').returns(config);
            sandbox
                .stub(workspaceApis, 'getWorkspaceFolders')
                .returns([{ uri: Uri.file('/test/workspace'), name: 'test', index: 0 } as WorkspaceFolder]);

            await grantDiscoveryConsent(Uri.file('/test/workspace'));

            assert.ok(
                (config.update as sinon.SinonStub).calledWith('discovery.enabled', true, ConfigurationTarget.Workspace),
            );
        });

        test('uses workspace-folder target in multi-root workspaces', async () => {
            const config = mockConfig({ globalValue: false });
            sandbox.stub(workspaceApis, 'getConfiguration').returns(config);
            sandbox
                .stub(workspaceApis, 'getWorkspaceFolders')
                .returns([
                    { uri: Uri.file('/a'), name: 'a', index: 0 } as WorkspaceFolder,
                    { uri: Uri.file('/b'), name: 'b', index: 1 } as WorkspaceFolder,
                ]);

            await grantDiscoveryConsent(Uri.file('/a'));

            assert.ok(
                (config.update as sinon.SinonStub).calledWith(
                    'discovery.enabled',
                    true,
                    ConfigurationTarget.WorkspaceFolder,
                ),
            );
        });
    });

    suite('promptForDiscoveryConsentIfNeeded', () => {
        function mockState(getResult: unknown) {
            return {
                get: sandbox.stub().resolves(getResult),
                set: sandbox.stub().resolves(),
                clear: sandbox.stub().resolves(),
            };
        }

        test('does not prompt when already shown', async () => {
            const state = mockState(true);
            sandbox.stub(persistentState, 'getGlobalPersistentState').resolves(state as never);
            const showStub = sandbox.stub(windowApis, 'showInformationMessage');

            await promptForDiscoveryConsentIfNeeded();

            assert.ok(showStub.notCalled);
        });

        test('does not prompt when consent already granted', async () => {
            const state = mockState(false);
            sandbox.stub(persistentState, 'getGlobalPersistentState').resolves(state as never);
            sandbox.stub(helpers, 'getUserConfiguredSetting').returns(true);
            const showStub = sandbox.stub(windowApis, 'showInformationMessage');

            await promptForDiscoveryConsentIfNeeded();

            assert.ok(showStub.notCalled);
        });

        test('accepting the prompt grants consent and marks shown', async () => {
            const state = mockState(false);
            sandbox.stub(persistentState, 'getGlobalPersistentState').resolves(state as never);
            sandbox.stub(helpers, 'getUserConfiguredSetting').returns(undefined);
            sandbox.stub(windowApis, 'showInformationMessage').resolves('Allow');
            const config = {
                inspect: sandbox.stub().returns({}),
                update: sandbox.stub().resolves(),
            } as unknown as WorkspaceConfiguration;
            sandbox.stub(workspaceApis, 'getConfiguration').returns(config);

            await promptForDiscoveryConsentIfNeeded();

            assert.ok(state.set.calledWith('discoveryConsentPromptShown', true));
            assert.ok(
                (config.update as sinon.SinonStub).calledWith('discovery.enabled', true, ConfigurationTarget.Global),
            );
        });

        test('dismissing the prompt records no consent', async () => {
            const state = mockState(false);
            sandbox.stub(persistentState, 'getGlobalPersistentState').resolves(state as never);
            sandbox.stub(helpers, 'getUserConfiguredSetting').returns(undefined);
            sandbox.stub(windowApis, 'showInformationMessage').resolves(undefined);
            const config = {
                inspect: sandbox.stub().returns({}),
                update: sandbox.stub().resolves(),
            } as unknown as WorkspaceConfiguration;
            sandbox.stub(workspaceApis, 'getConfiguration').returns(config);

            await promptForDiscoveryConsentIfNeeded();

            assert.ok(state.set.calledWith('discoveryConsentPromptShown', true));
            assert.ok((config.update as sinon.SinonStub).notCalled);
        });
    });
});
