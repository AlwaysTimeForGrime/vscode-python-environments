# Refactoring Into A Stateless Architecture

## Manifesto (Labor Party Like)

- [ ] Respect user's selection when explicit, for the following, python interpreter selection scenarios:
  - [ ] If a folder is added to a workspace, and the user has selected an interpreter for that folder, with a filepath to the interpreter, then that interpreter should be used.
  - [ ] Do not assume that a folder, added to a workspace, has an interpreter selected.
  - [ ] Do not assume that a folder, added to a workspace, needs an interpreter.
  - [ ] Do not assume that a folder, added to a workspace, should have an interpreter selected.
  - [x] Do not, without consent, change the user's selection.
  - [x] Do not, without consent, search for an interpreter.
  - [x] Installation does not constitute consent.
  - [x] Consent is constituted by the user's explicit selection of an interpreter, or by the user's explicit agreement of a prompt.
  - [x] Do not infer intent from the user.
  - [ ] Do not second-guess the user.
  - [x] Fail visibily, and fast.
  - [x] Precedence rules as follows, with user consent confirmed, explicit selection > implicit selection > default.
  - [ ] Precedence rules for scope as follows, whichever is closest to the interpreter selected, wins. For example, in ascending order of precedence: A global vscode settings file, a workspace settings file, a folder settings file.
  - [x] Implicit selection means resolving an interpreter from an already-authorized source, not searching for alternatives.
  - [x] Do not confuse implicit selection with searching for alternatives.
  - [x] Do not confuse discovery, with selection.
  - [x] Discovery should be opt-in, not opt-out.
  - [x] Discovery should be transparent, not hidden.
  - [ ] Selection should be explicit, not implicit.
  - [x] Selection should be cheap to update for consumers of the extension.
  - [ ] Selection is defined as which interpreter is currently active for a given scope.
  - [x] If a given scope has no selection, then the parent scope's selection should be used.
  - [x] If a given scope has invalid selection, then the parent scope's selection should be used.
  - [x] If no scope has a valid selection, that is undefined behavior.
  - [ ] Discovery is defined as the enumeration of all valid CPython interpreters on a given system. Interpreters of other implementations are not considered mandatory to report.
  - [ ] Discovery is to be done via the Python extension's built-in discovery mechanisms, or PET.
  - [ ] Discovery should be done in a way that is transparent to the user.
  - [ ] Discovery should be done in a way that is fast and efficient.
  - [ ] Discovery should prefer blocking the main thread to caching prior results.
  - [ ] Resolution is the process of determining which interpreter to use for a given scope.
  - [ ] Resolution should be done in a way that is transparent to the user.
  - [ ] Resolution should be done in a way that is fast and efficient.
  - [ ] Resolution should prefer blocking the main thread to caching prior results.
  - [ ] Resolution is not Selection.
  - [ ] If the above articles can not be met, we have failed the user.
  - [ ] Any configuration that results in undefined behavior, is the user's responsibility to fix.
  - [x] Any configuration that results in undefined behavior, is our responsibility to report to the user.
  - [x] Consumers are notified of a selection change only when the effective interpreter for that scope actually changes (executable + environment-relevant inputs). Identity churn is not a change.
  - [x] Consent is non-transferable to other profiles, other vscode editions, or other users.
  - [x] Consent prompt is only given to the user after install, and only once.
  - [x] Consent is revocable via any settings scope, following same order of precedence as selection for interpreter.
  - [ ] TODO: manager-level enumeration (getEnvironments/refresh, PET discovery) is not consent-gated — only selection-triggering discovery (priority-chain auto-discovery, refreshEnvironments) is. Decide whether strict opt-in requires gating manager init.
  - [x] The user's choice is respected and honored, even if they are terrible choices. We do not nanny the user.

## Context

## Files of Interest

- c:\Projects\vscode-python-environments/src/features/envManagers.ts
  - [ ] selection cache, refreshEnvironment, isSameEnvironment, _explicitSelections the coherence core
- c:\Projects\vscode-python-environments/src/features/interpreterSelection.ts
  - [ ] the priority chain (resolvePriorityChainCore)  
- c:\Projects\vscode-python-environments/src/managers/common/fastPath.ts
  - [ ] the sqlite fast path / divergent-answer mechanism
- c:\Projects\vscode-python-environments/src/managers/builtin/cache.ts + sysPythonManager.ts
  - [ ] the Memento layer and get() fast/slow split
- c:\Projects\vscode-python-environments/src/extensionApi.ts:117-175
  - [ ] how manager events get funneled into refreshEnvironment

## Known Consumers

- [ ] ms-python.python
  - the deepest consumer by far: wraps **getEnvironment, resolveEnvironment, refreshEnvironments**, all three run APIs, **getPythonProject**, re-fires **onDidChangeEnvironment** through its own emitter (api.internal.ts:135-137), and calls the **python-envs.clearCache** command directly (:207-212). It also feature-detects the private **__pythonTools** API via version === 1 + method sniffing (:99-112) — that's their versioning pattern for unstable surface.
- [ ] Pylance
  - closed-source but confirmed: the GET_ENVIRONMENT_TIMEOUT_MS comment names "Pylance's workspace/configuration handler" as the design driver.
- [ ] pyrefly
  - **getEnvironment** + **onDidChangeEnvironment** only.
- [ ] Jupyter/other extensions
  - plausible via the public API; can't enumerate.

## Compatibility Mechanisms

api.ts:8: "Do not introduce any breaking changes to this API" — flat rule, no semver gate
Capability queries (getEnvironmentManagerCapability, getPackageManagerCapability) — the sanctioned way to add features: new capabilities old consumers ignore
__pythonTools — private surface, explicitly versioned (version: 1), free to change independently
Additive convention — new methods/events/optional fields are safe

## Flexibility Map

### Free (invisible to consumers)

Everything inside **envManagers.ts**, **fastPath.ts**, **cache.ts**, manager internals — provided **getEnvironment**'s answers and event timing semantics stay equivalent
Performance work that doesn't change outputs
New API surface (additive), new capability enum values

### Gray zone (observable but probably safe)

Event dedup/frequency changes — this is the trap. Consumers treat events as hints, so suppressing no-change events is probably fine for **pyrefly** — but look at **extensionApi.ts**:163-169: the **notifyIfUnchanged** republish exists specifically "so consumers retry a failed lookup." Some consumer depends on unchanged-env events as a retry signal. Blanket suppression upstream could break that path. Any event-semantics fix must preserve republish-when-needed.
**envId** derivation — risky: **PackageId** embeds **environmentId** (**design.md**:105), so **envId** is part of package identity. Changing its derivation could break package-manager consumers' assumptions even if paths stay same.

### Frozen (breaking, don't touch)

**PythonEnvironmentApi** method signatures, event payload shapes (**DidChangeEnvironmentEventArgs** {uri, old, new})
**getEnvironment** selection semantics — what it returns per scope is the contract
**python-envs.*** settings keys, manager IDs (**ms-python.python:venv** etc. — they're in users' settings files)
Timing characteristics consumers may implicitly depend on (the 1s timeout contract)

## Practicalities

Your flexibility is large for internals, small for semantics. You could rewrite fastPath.ts's mechanism entirely, restructure envManagers' caches, add generation-stamping, all invisible, as long as getEnvironment returns equivalent envs and onDidChangeEnvironment keeps firing often enough that consumers' retry/refresh paths still work. The event contract is the narrow waist: everything else is yours to fix.

Which suggests the upstreamable fix shape: keep the events, fix the identity. Make isSameEnvironment (or the events themselves) compare the executable path consumers actually use, while preserving the notifyIfUnchanged republish path. That threads the needle: less churn for path-consumers, no broken retry semantics.

## Personal Comments
