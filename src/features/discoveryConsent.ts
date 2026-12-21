// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { ConfigurationTarget, l10n, Uri } from 'vscode';
import { traceError, traceInfo, traceWarn } from '../common/logging';
import { getGlobalPersistentState } from '../common/persistentState';
import { showInformationMessage } from '../common/window.apis';
import { getConfiguration, getWorkspaceFolders } from '../common/workspace.apis';
import { getUserConfiguredSetting } from '../helpers';

/**
 * Consent for interpreter/environment discovery is derived state: the
 * `python-envs.discovery.enabled` setting IS the record. The setting declares
 * no default, so an absent value means "no consent yet" — the extension stores
 * no consent opinion of its own. The only persisted state is whether the
 * post-install prompt has already been shown (chrome state, not domain state).
 */
const DISCOVERY_ENABLED_KEY = 'discovery.enabled';
const DISCOVERY_PROMPT_SHOWN_KEY = 'discoveryConsentPromptShown';

/**
 * Whether discovery consent has been granted for the given scope.
 *
 * Consent is the nearest explicitly-configured value of
 * `python-envs.discovery.enabled` (workspace folder > workspace > global),
 * resolved via {@link getUserConfiguredSetting} which ignores package.json
 * defaults. `true` grants consent; `false` or absent denies it. Because
 * folder/workspace values take precedence, a scope can revoke consent that was
 * granted more broadly.
 */
export function isDiscoveryConsented(scope?: Uri): boolean {
    try {
        const value = getUserConfiguredSetting<boolean>('python-envs', DISCOVERY_ENABLED_KEY, scope);
        traceInfo(`[discoveryConsent] discovery.enabled=${value} for scope ${scope?.fsPath ?? 'none'}`);
        return value === true;
    } catch {
        // Fail closed: if the setting cannot be read, treat consent as absent.
        return false;
    }
}

/**
 * Record discovery consent by writing `python-envs.discovery.enabled: true`.
 *
 * Writes at global (user) scope by default so consent covers every workspace.
 * If the user explicitly revoked consent at global scope (`false`), a scoped
 * grant writes at workspace/workspace-folder scope instead of silently
 * overwriting their revocation — the narrower value still wins for that
 * context under normal settings precedence.
 *
 * @param scope - The scope the consent gesture applied to, if any.
 */
export async function grantDiscoveryConsent(scope?: Uri): Promise<void> {
    try {
        const config = getConfiguration('python-envs', scope);
        const inspect = config.inspect<boolean>(DISCOVERY_ENABLED_KEY);
        const effective = inspect?.workspaceFolderValue ?? inspect?.workspaceValue ?? inspect?.globalValue;
        if (effective === true) {
            return;
        }

        let target = ConfigurationTarget.Global;
        if (inspect?.globalValue === false && scope) {
            target =
                (getWorkspaceFolders()?.length ?? 0) > 1
                    ? ConfigurationTarget.WorkspaceFolder
                    : ConfigurationTarget.Workspace;
        }
        await config.update(DISCOVERY_ENABLED_KEY, true, target);
        traceInfo(`[discoveryConsent] Granted discovery consent at scope target ${target}`);
    } catch (err) {
        traceError(`[discoveryConsent] Failed to grant discovery consent: ${err}`);
    }
}

/**
 * Show the one-time post-install discovery consent prompt.
 *
 * Fires at most once per install: the "already asked" flag lives in global
 * state, while the consent decision itself is only ever recorded in settings.
 * Accepting writes `discovery.enabled: true` at user scope; declining or
 * dismissing records nothing — discovery stays off until the user selects an
 * interpreter (which constitutes consent) or sets the setting themselves.
 */
export async function promptForDiscoveryConsentIfNeeded(): Promise<void> {
    try {
        const state = await getGlobalPersistentState();
        if (await state.get<boolean>(DISCOVERY_PROMPT_SHOWN_KEY)) {
            return;
        }
        if (isDiscoveryConsented()) {
            return;
        }
        // Mark as shown before prompting so the prompt fires exactly once even
        // if the notification itself fails.
        await state.set(DISCOVERY_PROMPT_SHOWN_KEY, true);

        const allow = l10n.t('Allow');
        const selection = await showInformationMessage(
            l10n.t(
                'Allow Python Envs to discover Python interpreters and environments on this system? You can change this anytime in settings.',
            ),
            allow,
        );
        if (selection === allow) {
            await grantDiscoveryConsent();
        } else {
            traceInfo('[discoveryConsent] Discovery consent prompt dismissed; discovery remains disabled');
        }
    } catch (err) {
        traceWarn(`[discoveryConsent] Failed to prompt for discovery consent: ${err}`);
    }
}
