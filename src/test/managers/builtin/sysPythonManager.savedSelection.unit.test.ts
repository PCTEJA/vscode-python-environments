// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import { LogOutputChannel, Uri } from 'vscode';
import { EnvironmentChangeKind, DidChangeEnvironmentEventArgs, PythonEnvironment, PythonEnvironmentApi, PythonProject } from '../../../api';
import * as windowApis from '../../../common/window.apis';
import { normalizePath } from '../../../common/utils/pathUtils';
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
const realSetSystemEnvForWorkspaceIfUnchanged = sysCache.setSystemEnvForWorkspaceIfUnchanged;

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

    function createManager(projectUris: Uri[] = [projectUri]): SysPythonManager {
        const projects = projectUris.map((uri) => ({ uri } as PythonProject));
        const api = {
            getPythonProject: (uri: Uri) => {
                const p = normalizePath(uri.fsPath);
                return projects.find((proj) => {
                    const root = normalizePath(proj.uri.fsPath);
                    return p === root || p.startsWith(`${root}/`);
                });
            },
            getPythonProjects: () => projects,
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

    test('does not displace a saved explicit pick in memory when re-saving a different environment as automatic', async () => {
        const manager = createManager();
        await manager.initialize();
        const [listed] = await manager.getEnvironments('all');
        const newer = makeEnv(path.resolve('python314', 'python.exe'), '3.14.8');
        const setWorkspace = sinon.stub(sysCache, 'setSystemEnvForWorkspace').resolves();

        // Startup re-saves a different environment as automatic.
        await manager.set(projectUri, newer, undefined, { explicit: false });

        sinon.assert.notCalled(setWorkspace);
        assert.strictEqual(await manager.get(projectUri), listed);
    });

    test('does not let an automatic set overwrite an explicit selection saved while its guard was reading', async () => {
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

        // Seed the automatic pick, as a previous automatic selection would have.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);
        const manager = createManager();
        await manager.initialize();
        assert.strictEqual(await manager.get(projectUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the set.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);

        // Pause the automatic set inside its guard read.
        let releaseGuard!: () => void;
        const guardGate = new Promise<void>((resolve) => {
            releaseGuard = resolve;
        });
        let guardReachedResolve!: () => void;
        const guardReached = new Promise<void>((resolve) => {
            guardReachedResolve = resolve;
        });
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake(async () => {
            guardReachedResolve();
            await guardGate;
            return { path: older.environmentPath.fsPath, explicit: false };
        });
        const setting = manager.set(projectUri, newer, undefined, { explicit: false });
        await guardReached;

        // The user explicitly selects the older interpreter while the guard is paused.
        await manager.set(projectUri, older, undefined, { explicit: true });
        releaseGuard();
        await setting;

        assert.strictEqual(await manager.get(projectUri), older);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
    });

    test('does not let an automatic set displace an explicit selection saved while its write was in flight', async () => {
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
        let pauseNextSet = false;
        let setPausedResolve!: () => void;
        const setPaused = new Promise<void>((resolve) => {
            setPausedResolve = resolve;
        });
        let releaseSet!: () => void;
        const setGate = new Promise<void>((resolve) => {
            releaseSet = resolve;
        });
        const mockState = {
            get: sinon.stub().callsFake(async () => stored),
            set: sinon.stub().callsFake(async (_key: string, value: { [key: string]: unknown }) => {
                if (pauseNextSet) {
                    pauseNextSet = false;
                    setPausedResolve();
                    await setGate;
                }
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

        // The stale automatic entry was dropped by initialization, so seed it again for the set.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);

        // Pause the automatic set inside its persistence write, after the check.
        pauseNextSet = true;
        const setting = manager.set(projectUri, newer, undefined, { explicit: false });
        await setPaused;

        // The user explicitly selects the older interpreter while the write is paused.
        // Its storage write queues behind the automatic write, so it is started but
        // not awaited here: awaiting it would wait for the paused write to finish.
        const explicitSetting = manager.set(projectUri, older, undefined, { explicit: true });
        releaseSet();
        await setting;
        await explicitSetting;

        assert.strictEqual(await manager.get(projectUri), older);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
    });

    test('does not let a refresh displace an explicit selection whose storage write is still queued', async () => {
        const otherUri = Uri.file(path.resolve('other'));
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        const other = makeEnv(path.resolve('python314', 'python.exe'), '3.14.8');
        (sysUtils.refreshPythons as sinon.SinonStub).resolves([older, newer, other]);
        (sysCache.getSystemEnvForGlobal as sinon.SinonStub).resolves(undefined);
        // Run the real storage functions against an in-memory persistent state.
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        (sysCache.getSystemEnvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvForWorkspace(fsPath),
        );
        const stored: { [key: string]: unknown } = {};
        let pauseNextSet = false;
        let setPausedResolve!: () => void;
        const setPaused = new Promise<void>((resolve) => {
            setPausedResolve = resolve;
        });
        let releaseSet!: () => void;
        const setGate = new Promise<void>((resolve) => {
            releaseSet = resolve;
        });
        const mockState = {
            get: sinon.stub().callsFake(async () => stored),
            set: sinon.stub().callsFake(async (_key: string, value: { [key: string]: unknown }) => {
                if (pauseNextSet) {
                    pauseNextSet = false;
                    setPausedResolve();
                    await setGate;
                }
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
        const manager = createManager([projectUri, otherUri]);
        await manager.initialize();
        assert.strictEqual(await manager.get(projectUri), other);

        // The stale automatic entry was dropped by initialization, so seed it again for the refresh.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);

        // The refresh deletes the stale automatic entry, which queues behind the paused
        // write; the gate tells the test the refresh has read the old automatic pick and
        // reached that deletion. With the fix the refresh instead skips the project and
        // completes without deleting anything, so the race resolves either way.
        let deleteCalledResolve!: () => void;
        const deleteCalled = new Promise<void>((resolve) => {
            deleteCalledResolve = resolve;
        });
        sinon.stub(sysCache, 'setSystemEnvForWorkspaceIfUnchanged').callsFake(async (...args: unknown[]) => {
            deleteCalledResolve();
            return realSetSystemEnvForWorkspaceIfUnchanged(
                ...(args as Parameters<typeof realSetSystemEnvForWorkspaceIfUnchanged>),
            );
        });

        // Pause another workspace's selection inside its persistence write: it holds
        // the storage queue, so the explicit selection below is started but its
        // write has not run yet, and storage still holds the automatic pick.
        pauseNextSet = true;
        const otherSetting = manager.set(otherUri, other, undefined, { explicit: true });
        await setPaused;

        // The explicit selection updates memory and bumps the revision, but its
        // write queues behind the paused one, so a refresh starting now snapshots
        // the bumped revision and reads the old automatic pick.
        const setting = manager.set(projectUri, older, undefined, { explicit: true });

        const refreshing = manager.refresh(undefined);
        await Promise.race([deleteCalled, refreshing]);
        releaseSet();
        await otherSetting;
        await setting;
        await refreshing;

        assert.strictEqual(await manager.get(projectUri), older);
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
    });

    test('does not let a stale post-write read displace an explicit selection saved while it was pending', async () => {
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

        // Seed the automatic pick, as a previous automatic selection would have.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);
        const manager = createManager();
        await manager.initialize();
        assert.strictEqual(await manager.get(projectUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the set.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);

        // Pause the automatic set inside its post-write read, then answer that read
        // with the value the write produced, as a snapshot taken before the user's
        // selection would: the stored pick looks unchanged, so only the selection
        // revision can tell the automatic set that it has been superseded.
        let releaseRead!: () => void;
        const readGate = new Promise<void>((resolve) => {
            releaseRead = resolve;
        });
        let readReachedResolve!: () => void;
        const readReached = new Promise<void>((resolve) => {
            readReachedResolve = resolve;
        });
        let readCalls = 0;
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake(async (fsPath: string) => {
            readCalls++;
            if (readCalls === 1) {
                return realGetSystemEnvSelectionForWorkspace(fsPath);
            }
            readReachedResolve();
            await readGate;
            return { path: newer.environmentPath.fsPath, explicit: false };
        });
        const setting = manager.set(projectUri, newer, undefined, { explicit: false });
        await readReached;

        // The user explicitly selects the older interpreter while the read is paused.
        await manager.set(projectUri, older, undefined, { explicit: true });
        releaseRead();
        await setting;

        assert.strictEqual(await manager.get(projectUri), older);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
    });

    test('does not let an automatic clear delete a saved explicit selection', async () => {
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

        // The user explicitly selects the older interpreter.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, true);
        const manager = createManager();
        await manager.initialize();
        assert.strictEqual(await manager.get(projectUri), older);

        // A stale automatic result finds no environment.
        await manager.set(projectUri, undefined, undefined, { explicit: false });

        assert.strictEqual(await manager.get(projectUri), older);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
    });

    test('lets an automatic clear delete a saved automatic selection', async () => {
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

        // A previous automatic selection saved the older interpreter.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);
        const manager = createManager();
        await manager.initialize();
        assert.strictEqual(await manager.get(projectUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the clear.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, older.environmentPath.fsPath, false);

        // A later automatic result finds no environment.
        await manager.set(projectUri, undefined, undefined, { explicit: false });

        assert.strictEqual(await manager.get(projectUri), newer);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.strictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), undefined);
    });

    test('does not let an automatic batch clear delete a saved explicit selection', async () => {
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

        const firstUri = Uri.file(path.resolve('project'));
        const secondUri = Uri.file(path.resolve('project-two'));
        const firstProject = { uri: firstUri } as PythonProject;
        const secondProject = { uri: secondUri } as PythonProject;
        const api = {
            getPythonProject: (uri: Uri) => {
                if (uri.fsPath === firstUri.fsPath) {
                    return firstProject;
                }
                if (uri.fsPath === secondUri.fsPath) {
                    return secondProject;
                }
                return undefined;
            },
            getPythonProjects: () => [firstProject, secondProject],
        } as unknown as PythonEnvironmentApi;
        const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
        const manager = new SysPythonManager({} as NativePythonFinder, api, log);

        // The first project has an explicit pick, the second an automatic one.
        await sysCache.setSystemEnvForWorkspace(firstUri.fsPath, older.environmentPath.fsPath, true);
        await sysCache.setSystemEnvForWorkspace(secondUri.fsPath, older.environmentPath.fsPath, false);
        await manager.initialize();
        assert.strictEqual(await manager.get(firstUri), older);
        assert.strictEqual(await manager.get(secondUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the clear.
        await sysCache.setSystemEnvForWorkspace(secondUri.fsPath, older.environmentPath.fsPath, false);
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        // A stale automatic result finds no environment for either project.
        await manager.set([firstUri, secondUri], undefined, undefined, { explicit: false });

        assert.strictEqual(await manager.get(firstUri), older);
        assert.strictEqual(await manager.get(secondUri), newer);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(firstUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
        assert.strictEqual(await sysCache.getSystemEnvSelectionForWorkspace(secondUri.fsPath), undefined);
        assert.strictEqual(
            events.filter((e) => e.uri?.fsPath === firstUri.fsPath).length,
            0,
        );
    });

    test('does not let an automatic batch set overwrite an explicit selection saved while its guard was reading', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        const newest = makeEnv(path.resolve('python314', 'python.exe'), '3.14.8');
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

        const firstUri = Uri.file(path.resolve('project'));
        const secondUri = Uri.file(path.resolve('project-two'));
        const firstProject = { uri: firstUri } as PythonProject;
        const secondProject = { uri: secondUri } as PythonProject;
        const api = {
            getPythonProject: (uri: Uri) => {
                if (uri.fsPath === firstUri.fsPath) {
                    return firstProject;
                }
                if (uri.fsPath === secondUri.fsPath) {
                    return secondProject;
                }
                return undefined;
            },
            getPythonProjects: () => [firstProject, secondProject],
        } as unknown as PythonEnvironmentApi;
        const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
        const manager = new SysPythonManager({} as NativePythonFinder, api, log);

        // Seed the automatic pick for the first project.
        await sysCache.setSystemEnvForWorkspace(firstUri.fsPath, older.environmentPath.fsPath, false);
        await manager.initialize();
        assert.strictEqual(await manager.get(firstUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the set.
        await sysCache.setSystemEnvForWorkspace(firstUri.fsPath, older.environmentPath.fsPath, false);
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        // Pause the automatic batch set inside its guard read for the first project.
        let releaseGuard!: () => void;
        const guardGate = new Promise<void>((resolve) => {
            releaseGuard = resolve;
        });
        let guardReachedResolve!: () => void;
        const guardReached = new Promise<void>((resolve) => {
            guardReachedResolve = resolve;
        });
        let guardCalls = 0;
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake(async (fsPath: string) => {
            guardCalls++;
            if (guardCalls === 1) {
                guardReachedResolve();
                await guardGate;
                return { path: older.environmentPath.fsPath, explicit: false };
            }
            return realGetSystemEnvSelectionForWorkspace(fsPath);
        });
        const setting = manager.set([firstUri, secondUri], newest, undefined, { explicit: false });
        await guardReached;

        // The user explicitly selects the older interpreter for the first project.
        await manager.set(firstUri, older, undefined, { explicit: true });
        releaseGuard();
        await setting;

        assert.strictEqual(await manager.get(firstUri), older);
        assert.strictEqual(await manager.get(secondUri), newest);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(firstUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(secondUri.fsPath), {
            path: newest.environmentPath.fsPath,
            explicit: false,
        });
        // Only the second project's selection changes.
        assert.deepStrictEqual(
            events.map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
            [{ uri: secondUri, old: undefined, new: newest }],
        );
    });

    test('does not let an automatic batch set displace an explicit selection saved while its write was in flight', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        const newest = makeEnv(path.resolve('python314', 'python.exe'), '3.14.8');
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
        let pauseNextSet = false;
        let setPausedResolve!: () => void;
        const setPaused = new Promise<void>((resolve) => {
            setPausedResolve = resolve;
        });
        let releaseSet!: () => void;
        const setGate = new Promise<void>((resolve) => {
            releaseSet = resolve;
        });
        const mockState = {
            get: sinon.stub().callsFake(async () => stored),
            set: sinon.stub().callsFake(async (_key: string, value: { [key: string]: unknown }) => {
                if (pauseNextSet) {
                    pauseNextSet = false;
                    setPausedResolve();
                    await setGate;
                }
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

        const firstUri = Uri.file(path.resolve('project'));
        const secondUri = Uri.file(path.resolve('project-two'));
        const firstProject = { uri: firstUri } as PythonProject;
        const secondProject = { uri: secondUri } as PythonProject;
        const api = {
            getPythonProject: (uri: Uri) => {
                if (uri.fsPath === firstUri.fsPath) {
                    return firstProject;
                }
                if (uri.fsPath === secondUri.fsPath) {
                    return secondProject;
                }
                return undefined;
            },
            getPythonProjects: () => [firstProject, secondProject],
        } as unknown as PythonEnvironmentApi;
        const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
        const manager = new SysPythonManager({} as NativePythonFinder, api, log);

        // Seed the automatic pick for the first project.
        await sysCache.setSystemEnvForWorkspace(firstUri.fsPath, older.environmentPath.fsPath, false);
        await manager.initialize();
        assert.strictEqual(await manager.get(firstUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the set.
        await sysCache.setSystemEnvForWorkspace(firstUri.fsPath, older.environmentPath.fsPath, false);
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        // Pause the automatic batch set inside its persistence write, after the check.
        pauseNextSet = true;
        const setting = manager.set([firstUri, secondUri], newest, undefined, { explicit: false });
        await setPaused;

        // The user explicitly selects the older interpreter for the first project.
        // Its storage write queues behind the automatic batch write, so it is started
        // but not awaited here: awaiting it would wait for the paused write to finish.
        const explicitSetting = manager.set(firstUri, older, undefined, { explicit: true });
        releaseSet();
        await setting;
        await explicitSetting;

        assert.strictEqual(await manager.get(firstUri), older);
        assert.strictEqual(await manager.get(secondUri), newest);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(firstUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(secondUri.fsPath), {
            path: newest.environmentPath.fsPath,
            explicit: false,
        });
        // Only the second project's selection changes.
        assert.deepStrictEqual(
            events.map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
            [{ uri: secondUri, old: undefined, new: newest }],
        );
    });

    test('does not let an automatic batch set displace an explicit selection saved while a later project was validating', async () => {
        const older = makeEnv(path.resolve('python312', 'python.exe'), '3.12.14');
        const newer = makeEnv(path.resolve('python313', 'python.exe'), '3.13.15');
        const newest = makeEnv(path.resolve('python314', 'python.exe'), '3.14.8');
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

        const firstUri = Uri.file(path.resolve('project'));
        const secondUri = Uri.file(path.resolve('project-two'));
        const firstProject = { uri: firstUri } as PythonProject;
        const secondProject = { uri: secondUri } as PythonProject;
        const api = {
            getPythonProject: (uri: Uri) => {
                if (uri.fsPath === firstUri.fsPath) {
                    return firstProject;
                }
                if (uri.fsPath === secondUri.fsPath) {
                    return secondProject;
                }
                return undefined;
            },
            getPythonProjects: () => [firstProject, secondProject],
        } as unknown as PythonEnvironmentApi;
        const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
        const manager = new SysPythonManager({} as NativePythonFinder, api, log);

        // Seed the automatic pick for the first project.
        await sysCache.setSystemEnvForWorkspace(firstUri.fsPath, older.environmentPath.fsPath, false);
        await manager.initialize();
        assert.strictEqual(await manager.get(firstUri), newer);

        // The stale automatic entry was dropped by initialization, so seed it again for the set.
        await sysCache.setSystemEnvForWorkspace(firstUri.fsPath, older.environmentPath.fsPath, false);
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        // Pause the automatic batch set inside the second project's post-write read.
        // The first project is already validated and updated by then, so its
        // selection-change event fires before the user's selection; what must hold is
        // the final state: the user's explicit selection stays the active one, and
        // only the second project's selection changes to the automatic pick.
        let releaseRead!: () => void;
        const readGate = new Promise<void>((resolve) => {
            releaseRead = resolve;
        });
        let readReachedResolve!: () => void;
        const readReached = new Promise<void>((resolve) => {
            readReachedResolve = resolve;
        });
        let readCalls = 0;
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake(async (fsPath: string) => {
            readCalls++;
            if (readCalls === 4) {
                readReachedResolve();
                await readGate;
            }
            return realGetSystemEnvSelectionForWorkspace(fsPath);
        });
        const setting = manager.set([firstUri, secondUri], newest, undefined, { explicit: false });
        await readReached;

        // The user explicitly selects the older interpreter for the first project.
        await manager.set(firstUri, older, undefined, { explicit: true });
        releaseRead();
        await setting;

        assert.strictEqual(await manager.get(firstUri), older);
        assert.strictEqual(await manager.get(secondUri), newest);
        (sysCache.getSystemEnvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
            realGetSystemEnvSelectionForWorkspace(fsPath),
        );
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(firstUri.fsPath), {
            path: older.environmentPath.fsPath,
            explicit: true,
        });
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(secondUri.fsPath), {
            path: newest.environmentPath.fsPath,
            explicit: false,
        });
        // The first project's automatic event fired before the user's selection, so the
        // event list is not asserted exactly here; the active selections above are the
        // final state, and only the second project's selection changed to the
        // automatic pick.
    });

    test('keeps a saved automatic pick that already points at the global interpreter', async () => {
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

        // Seed the automatic pick pointing at the interpreter discovery selects globally.
        await sysCache.setSystemEnvForWorkspace(projectUri.fsPath, newer.environmentPath.fsPath, false);
        const manager = createManager();
        await manager.initialize();

        assert.strictEqual(await manager.get(projectUri), newer);
        // The entry is kept, so the fast startup path can still use it.
        assert.deepStrictEqual(await sysCache.getSystemEnvSelectionForWorkspace(projectUri.fsPath), {
            path: newer.environmentPath.fsPath,
            explicit: false,
        });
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
        // Its storage write queues behind the deletion write, so it is started but
        // not awaited here: awaiting it would wait for the paused read to finish.
        const explicitSetting = manager.set(projectUri, older, undefined, { explicit: true });
        releasePaused();
        await refreshing;
        await explicitSetting;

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
