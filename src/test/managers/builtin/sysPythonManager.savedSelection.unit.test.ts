// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import { LogOutputChannel, Uri } from 'vscode';
import { EnvironmentChangeKind, DidChangeEnvironmentEventArgs, PythonEnvironment, PythonEnvironmentApi, PythonProject } from '../../../api';
import * as windowApis from '../../../common/window.apis';
import * as persistentState from '../../../common/persistentState';
import * as sysCache from '../../../managers/builtin/cache';
import * as pythonInstaller from '../../../managers/builtin/pythonInstaller';
import { SysPythonManager } from '../../../managers/builtin/sysPythonManager';
import * as sysUtils from '../../../managers/builtin/utils';
import { NativePythonFinder } from '../../../managers/common/nativePythonFinder';
import { SYSTEM_MANAGER_ID } from '../../../common/constants';

// Captured before setup() stubs them, so tests can delegate back to the real storage functions.
const realGetSystemEnvSelectionForWorkspace = sysCache.getSystemEnvSelectionForWorkspace;
const realGetSystemEnvForWorkspace = sysCache.getSystemEnvForWorkspace;

suite('SysPythonManager saved selections', () => {
    const projectUri = Uri.file(path.resolve('project'));
    const interpreter = path.resolve('uv', 'python', 'cpython-3.13.15-windows-x86_64-none', 'python.exe');
    // A saved path that is an alias of the discovered interpreter, like uv's ~/.local/bin launcher.
    const launcher = path.resolve('home', '.local', 'bin', 'python.exe');

    function makeEnv(executable: string, version = '3.13.15'): PythonEnvironment {
        return {
            envId: { id: `system:${executable}`, managerId: SYSTEM_MANAGER_ID },
            name: 'Python 3.13.15 (uv)',
            displayName: 'Python 3.13.15 (uv)',
            displayPath: executable,
            version,
            environmentPath: Uri.file(executable),
            sysPrefix: path.dirname(executable),
            execInfo: { run: { executable } },
        };
    }

    function createManager(): SysPythonManager {
        const project = { uri: projectUri } as PythonProject;
        const api = {
            getPythonProject: () => project,
            getPythonProjects: () => [project],
        } as unknown as PythonEnvironmentApi;
        const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
        return new SysPythonManager({} as NativePythonFinder, api, log);
    }

    setup(() => {
        sinon.stub(windowApis, 'withProgress').callsFake(async (_options, task) => task({} as never, {} as never));
        sinon.stub(sysUtils, 'refreshPythons').resolves([makeEnv(interpreter)]);
        sinon.stub(sysCache, 'getSystemEnvForGlobal').resolves(launcher);
        sinon.stub(sysCache, 'getSystemEnvForWorkspace').resolves(launcher);
        sinon.stub(sysCache, 'getSystemEnvSelectionForWorkspace').resolves({ path: launcher, explicit: true });
        // The saved launcher resolves to the interpreter that discovery already listed.
        sinon.stub(sysUtils, 'resolveSystemPythonEnvironmentPath').callsFake(async () => makeEnv(interpreter));
    });

    teardown(() => {
        sinon.restore();
    });

    test('does not duplicate an interpreter when a saved path resolves to a discovered one', async () => {
        const manager = createManager();
        await manager.initialize();

        const envs = await manager.getEnvironments('all');
        assert.strictEqual(envs.length, 1);
        assert.strictEqual(await manager.get(undefined), envs[0]);
        assert.strictEqual(await manager.get(projectUri), envs[0]);
    });

    test('ignores a saved automatic pick and falls back to the global interpreter', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older, newer]);
        (sysCache.getSystemEnvForGlobal as sinon.SinonStub).resolves(undefined);
        (sysCache.getSystemEnvForWorkspace as sinon.SinonStub).resolves(older.environmentPath.fsPath);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).resolves({
            path: older.environmentPath.fsPath,
            explicit: false,
        });
        const deleteWorkspaceIfUnchanged = sinon
            .stub(sysCache, 'setSystemEnvForWorkspaceIfUnchanged')
            .resolves(true);
        const manager = createManager();
        await manager.initialize();

        assert.strictEqual(await manager.get(undefined), newer);
        assert.strictEqual(await manager.get(projectUri), newer);
        // The stale automatic entry is dropped, so the fast startup path does not resurrect it.
        sinon.assert.calledWith(
            deleteWorkspaceIfUnchanged,
            projectUri.fsPath,
            { path: older.environmentPath.fsPath, explicit: false },
            undefined,
        );
    });

    test('fires a selection-change event when a saved automatic pick gives way to the global interpreter', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older, newer]);
        (sysCache.getSystemEnvForGlobal as sinon.SinonStub).resolves(undefined);
        (sysCache.getSystemEnvForWorkspace as sinon.SinonStub).resolves(older.environmentPath.fsPath);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).resolves({
            path: older.environmentPath.fsPath,
            explicit: false,
        });
        sinon.stub(sysCache, 'setSystemEnvForWorkspaceIfUnchanged').resolves(true);
        const manager = createManager();
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));
        await manager.initialize();

        assert.strictEqual(events.length, 2);
        const projectEvent = events.find((e) => e.uri?.fsPath === projectUri.fsPath);
        assert.strictEqual(projectEvent?.old?.envId.id, older.envId.id);
        assert.strictEqual(projectEvent?.new?.envId.id, newer.envId.id);
        const globalEvent = events.find((e) => e.uri === undefined);
        assert.strictEqual(globalEvent?.old, undefined);
        assert.strictEqual(globalEvent?.new?.envId.id, newer.envId.id);
    });

    test('fires a selection-change event when discovery changes the global interpreter', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        const newest = makeEnv(path.resolve('python314', 'python.exe'), '3.14.8');
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older]);
        (sysCache.getSystemEnvForGlobal as sinon.SinonStub).resolves(undefined);
        const manager = createManager();
        await manager.initialize();
        assert.strictEqual(await manager.get(undefined), older);

        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older, newer, newest]);
        await manager.refresh(undefined);

        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].uri, undefined);
        assert.strictEqual(events[0].old?.envId.id, older.envId.id);
        assert.strictEqual(events[0].new?.envId.id, newest.envId.id);
        assert.strictEqual(await manager.get(undefined), newest);

        await manager.refresh(undefined);
        assert.strictEqual(events.length, 1, 'an unchanged global selection fires no event');
    });

    test('does not rewrite a saved explicit pick when re-saving it as automatic', async () => {
        const manager = createManager();
        await manager.initialize();
        const [listed] = await manager.getEnvironments('all');
        const setWorkspace = sinon.stub(sysCache, 'setSystemEnvForWorkspace').resolves();

        // Startup re-saves the recovered pick, recorded under its launcher path, as automatic.
        await manager.set(projectUri, listed, undefined, { explicit: false });

        sinon.assert.notCalled(setWorkspace);
        assert.strictEqual(await manager.get(projectUri), listed);
    });

    test('does not let a refresh delete an explicit selection saved while persistence was reading', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older, newer]);
        (sysCache.getSystemEnvForGlobal as sinon.SinonStub).resolves(undefined);
        // Run the real storage functions against an in-memory persistent state.
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        (sysCache.getSystemEnvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvForWorkspace(fsPath),
        );
        const stored: { [key: string]: unknown } = {};
        let getCount = 0;
        let pauseOnGet: number | undefined;
        let pausedReachedResolve!: () => void;
        const pausedReached = new Promise<void>((resolve) => {
            pausedReachedResolve = resolve;
        });
        let releasePaused!: () => void;
        const pausedGate = new Promise<void>((resolve) => {
            releasePaused = resolve;
        });
        const mockState = {
            get: sinon.stub().callsFake(async () => {
                getCount++;
                if (pauseOnGet !== undefined && getCount === pauseOnGet) {
                    pauseOnGet = undefined;
                    pausedReachedResolve();
                    await pausedGate;
                }
                return stored;
            }),
            set: sinon.stub().callsFake(async (_key: string, value: { [key: string]: unknown }) => {
                if (value !== stored) {
                    Object.keys(stored).forEach((k) => delete stored[k]);
                    Object.assign(stored, value);
                }
            }),
            clear: sinon.stub().resolves(),
        };
        sinon
            .stub(persistentState, 'getWorkspacePersistentState')
            .resolves(mockState as unknown as persistentState.PersistentState);

        // Seed the automatic pick, as a previous automatic selection would have.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);
        const manager = createManager();
        await manager.initialize();
        assert.strictEqual(await manager.get(projectUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the refresh.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);

        // The refresh reads the saved automatic pick, then pauses inside the deletion's storage read.
        pauseOnGet = getCount + 2;
        const refreshing = manager.refresh(undefined);
        await pausedReached;

        // The user explicitly selects the older interpreter while persistence is paused.
        await manager.set(projectUri, older, undefined, { explicit: true });
        releasePaused();
        await refreshing;

        assert.strictEqual(await manager.get(projectUri), older);
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
    });

    test('does not let alias resolution overwrite an explicit selection made while it was pending', async () => {
        const manager = createManager();
        await manager.initialize();
        const [listed] = await manager.getEnvironments('all');
        const newer = makeEnv(path.resolve('python314', 'python.exe'), '3.14.8');
        sinon.stub(sysCache, 'setSystemEnvForWorkspace').resolves();
        const resolve = sysUtils.resolveSystemPythonEnvironmentPath as sinon.SinonStub;
        // The refresh resolves the global environment first, then the project one.
        let resolveCount = 0;
        let releaseResolve!: () => void;
        const resolveGate = new Promise<void>((resolvePromise) => {
            releaseResolve = resolvePromise;
        });
        let resolveReachedResolve!: () => void;
        const resolveReached = new Promise<void>((resolvePromise) => {
            resolveReachedResolve = resolvePromise;
        });
        resolve.callsFake(async () => {
            resolveCount++;
            if (resolveCount === 2) {
                resolveReachedResolve();
                await resolveGate;
            }
            return listed;
        });

        const refreshing = manager.refresh(undefined);
        await resolveReached;

        // The user explicitly selects a newer interpreter while resolution is pending.
        await manager.set(projectUri, newer, undefined, { explicit: true });
        releaseResolve();
        await refreshing;

        assert.strictEqual(await manager.get(projectUri), newer);
    });

    test('startup re-saving a recovered explicit pick does not downgrade it to automatic', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older, newer]);
        (sysCache.getSystemEnvForGlobal as sinon.SinonStub).resolves(undefined);
        // Run the real storage functions against an in-memory persistent state.
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        (sysCache.getSystemEnvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvForWorkspace(fsPath),
        );
        const stored: { [key: string]: unknown } = {};
        const mockState = {
            get: sinon.stub().callsFake(async () => stored),
            set: sinon.stub().callsFake(async (_key: string, value: { [key: string]: unknown }) => {
                if (value !== stored) {
                    Object.keys(stored).forEach((k) => delete stored[k]);
                    Object.assign(stored, value);
                }
            }),
            clear: sinon.stub().resolves(),
        };
        sinon
            .stub(persistentState, 'getWorkspacePersistentState')
            .resolves(mockState as unknown as persistentState.PersistentState);

        // Seed the explicit user choice, as a previous explicit selection would have.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath);
        const manager = createManager();
        await manager.initialize();

        assert.strictEqual(await manager.get(projectUri), older);

        // Startup re-saves the recovered pick as automatic.
        await manager.set(projectUri, older, undefined, { explicit: false });

        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
        assert.strictEqual(await manager.get(projectUri), older);
    });

    test('keeps a saved explicit pick over the global interpreter', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older, newer]);
        (sysCache.getSystemEnvForGlobal as sinon.SinonStub).resolves(undefined);
        (sysCache.getSystemEnvForWorkspace as sinon.SinonStub).resolves(older.environmentPath.fsPath);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).resolves({
            path: older.environmentPath.fsPath,
            explicit: true,
        });
        const manager = createManager();
        await manager.initialize();

        assert.strictEqual(await manager.get(undefined), newer);
        assert.strictEqual(await manager.get(projectUri), older);
    });

    test('installing an already-installed version reuses the listed interpreter', async () => {
        sinon.stub(pythonInstaller, 'selectAndInstallPython').resolves(interpreter);
        sinon.stub(sysCache, 'setSystemEnvForGlobal').resolves();
        const manager = createManager();
        await manager.initialize();
        const [listed] = await manager.getEnvironments('all');
        const added: unknown[] = [];
        manager.onDidChangeEnvironments((e) => added.push(...e.filter((c) => c.kind === EnvironmentChangeKind.add)));

        const created = await manager.create('global', undefined);

        assert.strictEqual(created, listed);
        assert.strictEqual((await manager.getEnvironments('all')).length, 1);
        assert.strictEqual(added.length, 0);
    });

    test('create returns undefined when quickCreate is requested without prompting for version selection', async () => {
        const selectAndInstallStub = sinon.stub(pythonInstaller, 'selectAndInstallPython');
        const manager = createManager();

        const created = await manager.create('global', { quickCreate: true });

        assert.strictEqual(created, undefined);
        assert.strictEqual(selectAndInstallStub.called, false);
    });
});
