// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import assert from 'assert';
import * as fse from 'fs-extra';
import * as path from 'path';
import * as sinon from 'sinon';
import { LogOutputChannel, Uri } from 'vscode';
import {
    DidChangeEnvironmentEventArgs,
    EnvironmentManager,
    PythonEnvironment,
    PythonEnvironmentApi,
    PythonProject,
} from '../../../api';
import { SYSTEM_MANAGER_ID, VENV_MANAGER_ID } from '../../../common/constants';
import * as persistentState from '../../../common/persistentState';
import { normalizePath } from '../../../common/utils/pathUtils';
import * as windowApis from '../../../common/window.apis';
import { BuiltInEnvironmentManager } from '../../../managers/builtin/builtInEnvironmentManager';
import { UvEnvironmentManager } from '../../../managers/builtin/uvEnvironmentManager';
import { VenvEnvironmentManager } from '../../../managers/builtin/venvEnvironmentManager';
import * as venvUtils from '../../../managers/builtin/venvUtils';
import { NativePythonFinder } from '../../../managers/common/nativePythonFinder';
import { createMockPythonEnvironment } from '../../mocks/pythonEnvironment';

// Captured before setup() stubs them, so tests can delegate back to the real storage functions.
const realGetVenvSelectionForWorkspace = venvUtils.getVenvSelectionForWorkspace;
const realGetVenvForWorkspace = venvUtils.getVenvForWorkspace;
const realGetPersistedVenvSelectionForWorkspace = venvUtils.getPersistedVenvSelectionForWorkspace;

suite('VenvManager auto-selection for a project', () => {
    const projectUri = Uri.file(path.resolve('workspace', 'project'));
    const bin = process.platform === 'win32' ? 'Scripts' : 'bin';

    function venvIn(...segments: string[]): string {
        return Uri.file(path.join(projectUri.fsPath, ...segments, '.venv')).fsPath;
    }

    function makeVenv(prefix: string, version: string, id = prefix): PythonEnvironment {
        return createMockPythonEnvironment({
            id,
            name: '.venv',
            envPath: path.join(prefix, bin, 'python'),
            sysPrefix: prefix,
            version,
            managerId: VENV_MANAGER_ID,
        });
    }

    function makeGlobal(prefix: string, version: string): PythonEnvironment {
        return createMockPythonEnvironment({
            id: prefix,
            name: 'python',
            envPath: path.join(prefix, 'python'),
            sysPrefix: prefix,
            version,
            managerId: SYSTEM_MANAGER_ID,
        });
    }

    async function createManager(
        getGlobals: sinon.SinonStub = sinon.stub().resolves([]),
        projectUris: Uri[] = [projectUri],
    ): Promise<BuiltInEnvironmentManager> {
        const projects = projectUris.map((uri) => ({ name: uri.fsPath, uri } as PythonProject));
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
        const baseManager = { getEnvironments: getGlobals } as unknown as EnvironmentManager;
        const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
        const manager = new BuiltInEnvironmentManager(
            {} as NativePythonFinder,
            api,
            baseManager,
            log,
            new VenvEnvironmentManager(),
            new UvEnvironmentManager(),
        );
        await manager.initialize();
        return manager;
    }

    setup(() => {
        sinon.stub(windowApis, 'withProgress').callsFake(async (_options, task) => task({} as never, {} as never));
        sinon.stub(venvUtils, 'getVenvForWorkspace').resolves(undefined);
        sinon.stub(venvUtils, 'getVenvSelectionForWorkspace').resolves(undefined);
        sinon.stub(venvUtils, 'getPersistedVenvSelectionForWorkspace').resolves(undefined);
        sinon.stub(venvUtils, 'getVenvForGlobal').resolves(undefined);
    });

    teardown(() => {
        sinon.restore();
    });

    test("prefers the project's own .venv over a newer one in a subfolder", async () => {
        const rootVenv = makeVenv(venvIn(), '3.12.14');
        const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
        sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv, rootVenv]);
        const manager = await createManager();

        assert.strictEqual((await manager.get(projectUri))?.envId.id, rootVenv.envId.id);
    });

    test('still selects a nested environment when the project root has none', async () => {
        const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
        sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);
        const manager = await createManager();

        assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
    });

    test('does not prefer a broken root environment over a working nested one', async () => {
        const brokenRoot = Object.assign(makeVenv(venvIn(), '3.12.14'), { error: 'Python executable not found' });
        const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
        sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([brokenRoot, toolsVenv]);
        const manager = await createManager();

        assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
    });

    test('still selects a broken root environment when it is the only one', async () => {
        const brokenRoot = Object.assign(makeVenv(venvIn(), '3.12.14'), { error: 'Python executable not found' });
        sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([brokenRoot]);
        const manager = await createManager();

        assert.strictEqual((await manager.get(projectUri))?.envId.id, brokenRoot.envId.id);
    });

    test('fires onDidChangeEnvironment when a refresh finds a venv created in the project', async () => {
        const rootVenv = makeVenv(venvIn(), '3.12.14');
        const find = sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([]);
        const manager = await createManager();
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        find.resolves([rootVenv]);
        await manager.refresh(undefined);

        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].uri?.fsPath, projectUri.fsPath);
        assert.strictEqual(events[0].new?.envId.id, rootVenv.envId.id);
        assert.strictEqual((await manager.get(projectUri))?.envId.id, rootVenv.envId.id);
    });

    test('reports the global fallback from before the refresh as the old environment', async () => {
        const oldGlobal = makeGlobal(path.resolve('python312'), '3.12.14');
        const newGlobal = makeGlobal(path.resolve('python313'), '3.13.15');
        const rootVenv = makeVenv(venvIn(), '3.12.14');
        const getGlobals = sinon.stub().resolves([oldGlobal]);
        const find = sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([]);
        const manager = await createManager(getGlobals);
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        getGlobals.resolves([oldGlobal, newGlobal]);
        find.resolves([rootVenv]);
        await manager.refresh(undefined);

        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].old?.envId.id, oldGlobal.envId.id);
        assert.strictEqual(events[0].new?.envId.id, rootVenv.envId.id);
    });

    test('does not fire onDidChangeEnvironment when a refresh finds the same venv again', async () => {
        const find = sinon
            .stub(venvUtils, 'findVirtualEnvironments')
            .resolves([makeVenv(venvIn(), '3.12.14', 'first')]);
        const manager = await createManager();
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        // Discovery creates a new item with a new id for the same interpreter.
        find.resolves([makeVenv(venvIn(), '3.12.14', 'second')]);
        await manager.refresh(undefined);

        assert.strictEqual(events.length, 0);
    });

    test('replaces a saved automatic pick with the project\'s own .venv when it appears', async () => {
        const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
        const rootVenv = makeVenv(venvIn(), '3.14.8');
        (venvUtils.getVenvForWorkspace as sinon.SinonStub).resolves(toolsVenv.environmentPath.fsPath);
        (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).resolves({
            path: toolsVenv.environmentPath.fsPath,
            explicit: false,
        });
        const find = sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);
        const setWorkspaceIfUnchanged = sinon.stub(venvUtils, 'setVenvForWorkspaceIfUnchanged').resolves(true);
        const manager = await createManager();
        const events: DidChangeEnvironmentEventArgs[] = [];
        manager.onDidChangeEnvironment((e) => events.push(e));

        assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

        find.resolves([toolsVenv, rootVenv]);
        await manager.refresh(undefined);

        assert.strictEqual((await manager.get(projectUri))?.envId.id, rootVenv.envId.id);
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].new?.envId.id, rootVenv.envId.id);
        // The replacement is persisted, so the fast startup path does not resurrect the old pick.
        sinon.assert.calledWith(
            setWorkspaceIfUnchanged,
            projectUri.fsPath,
            { path: toolsVenv.environmentPath.fsPath, explicit: false },
            rootVenv.environmentPath.fsPath,
            false,
        );
    });

    test('keeps a saved explicit pick when the project\'s own .venv appears', async () => {
        const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
        const rootVenv = makeVenv(venvIn(), '3.14.8');
        (venvUtils.getVenvForWorkspace as sinon.SinonStub).resolves(toolsVenv.environmentPath.fsPath);
        (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).resolves({
            path: toolsVenv.environmentPath.fsPath,
            explicit: true,
        });
        const find = sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);
        const manager = await createManager();

        assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

        find.resolves([toolsVenv, rootVenv]);
        await manager.refresh(undefined);

        assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
    });

    test('keeps a saved automatic pick when discovery finds no project venv', async () => {
        const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
        (venvUtils.getVenvForWorkspace as sinon.SinonStub).resolves(toolsVenv.environmentPath.fsPath);
        (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).resolves({
            path: toolsVenv.environmentPath.fsPath,
            explicit: false,
        });
        const find = sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([]);
        const resolve = sinon.stub(venvUtils, 'resolveVenvPythonEnvironmentPath').resolves(toolsVenv);
        const setWorkspace = sinon.stub(venvUtils, 'setVenvForWorkspace').resolves();
        const manager = await createManager();

        assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

        find.resolves([]);
        await manager.refresh(undefined);

        assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
        assert.strictEqual(resolve.callCount, 2, 'the saved environment is resolved from its path, not discovery');
        sinon.assert.notCalled(setWorkspace);
    });

    test('does not rewrite a saved explicit pick when re-saving it as automatic', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).resolves(toolsVenv.environmentPath.fsPath);
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).resolves({
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).resolves({
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);
            const setWorkspace = sinon.stub(venvUtils, 'setVenvForWorkspace').resolves();
            const manager = await createManager();

            // Startup re-saves the recovered pick as automatic.
            await manager.set(projectUri, toolsVenv, undefined, { explicit: false });

            sinon.assert.notCalled(setWorkspace);
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
        }
    });

    test('does not let an automatic set overwrite an explicit selection saved while its guard was reading', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            const otherVenv = makeVenv(venvIn('other'), '3.13.15');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            await fse.ensureFile(otherVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);

            // Seed the automatic pick, as a previous automatic selection would have.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath, false);
            const manager = await createManager();
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

            // Pause the automatic set inside its guard read.
            let releaseGuard!: () => void;
            const guardGate = new Promise<void>((resolve) => {
                releaseGuard = resolve;
            });
            let guardReachedResolve!: () => void;
            const guardReached = new Promise<void>((resolve) => {
                guardReachedResolve = resolve;
            });
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake(async () => {
                guardReachedResolve();
                await guardGate;
                return { path: toolsVenv.environmentPath.fsPath, explicit: false };
            });
            const setting = manager.set(projectUri, rootVenv, undefined, { explicit: false });
            await guardReached;

            // The user explicitly selects another environment while the guard is paused.
            await manager.set(projectUri, otherVenv, undefined, { explicit: true });
            releaseGuard();
            await setting;

            assert.strictEqual((await manager.get(projectUri))?.envId.id, otherVenv.envId.id);
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: otherVenv.environmentPath.fsPath,
                explicit: true,
            });
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not let an automatic set displace an explicit selection saved while its write was in flight', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            const otherVenv = makeVenv(venvIn('other'), '3.13.15');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            await fse.ensureFile(otherVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);

            // Seed the automatic pick, as a previous automatic selection would have.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath, false);
            const manager = await createManager();
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

            // Pause the automatic set inside its persistence write, after the check.
            pauseNextSet = true;
            const setting = manager.set(projectUri, rootVenv, undefined, { explicit: false });
            await setPaused;

            // The user explicitly selects another environment while the write is paused.
            // Its storage write queues behind the automatic write, so it is started but
            // not awaited here: awaiting it would wait for the paused write to finish.
            const explicitSetting = manager.set(projectUri, otherVenv, undefined, { explicit: true });
            releaseSet();
            await setting;
            await explicitSetting;

            assert.strictEqual((await manager.get(projectUri))?.envId.id, otherVenv.envId.id);
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: otherVenv.environmentPath.fsPath,
                explicit: true,
            });
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not let a refresh displace an explicit selection whose storage write is still queued', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const otherUri = Uri.file(path.resolve('workspace', 'other'));
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            const otherVenv = makeVenv(path.join(otherUri.fsPath, '.venv'), '3.13.15', 'other');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            await fse.ensureFile(rootVenv.environmentPath.fsPath);
            await fse.ensureFile(otherVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);

            // Seed the automatic pick, as a previous automatic selection would have.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath, false);
            const manager = await createManager(undefined, [projectUri, otherUri]);
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

            // Pause another workspace's selection inside its persistence write: it holds
            // the storage queue, so the explicit selection below is started but its
            // write has not run yet, and storage still holds the automatic pick.
            pauseNextSet = true;
            const otherSetting = manager.set(otherUri, otherVenv, undefined, { explicit: true });
            await setPaused;

            // The explicit selection updates memory and bumps the revision, but its
            // write queues behind the paused one, so a refresh starting now snapshots
            // the bumped revision and reads the old automatic pick.
            const setting = manager.set(projectUri, rootVenv, undefined, { explicit: true });

            await manager.refresh(undefined);
            releaseSet();
            await otherSetting;
            await setting;

            assert.strictEqual((await manager.get(projectUri))?.envId.id, rootVenv.envId.id);
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: rootVenv.environmentPath.fsPath,
                explicit: true,
            });
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not let a stale post-write read displace an explicit selection saved while it was pending', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            const otherVenv = makeVenv(venvIn('other'), '3.13.15');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            await fse.ensureFile(otherVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);

            // Seed the automatic pick, as a previous automatic selection would have.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath, false);
            const manager = await createManager();
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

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
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake(async (fsPath: string) => {
                readCalls++;
                if (readCalls === 1) {
                    return realGetPersistedVenvSelectionForWorkspace(fsPath);
                }
                readReachedResolve();
                await readGate;
                return { path: rootVenv.environmentPath.fsPath, explicit: false };
            });
            const setting = manager.set(projectUri, rootVenv, undefined, { explicit: false });
            await readReached;

            // The user explicitly selects another environment while the read is paused.
            await manager.set(projectUri, otherVenv, undefined, { explicit: true });
            releaseRead();
            await setting;

            assert.strictEqual((await manager.get(projectUri))?.envId.id, otherVenv.envId.id);
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: otherVenv.environmentPath.fsPath,
                explicit: true,
            });
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not let an automatic clear delete a saved explicit selection', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);

            // The user explicitly selects the tools venv.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath, true);
            const manager = await createManager();
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
            const events: DidChangeEnvironmentEventArgs[] = [];
            manager.onDidChangeEnvironment((e) => events.push(e));

            // A stale automatic result finds no environment.
            await manager.set(projectUri, undefined, undefined, { explicit: false });

            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
            assert.strictEqual(events.length, 0);
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('lets an automatic clear delete a saved automatic selection', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);

            // A previous automatic selection saved the tools venv.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath, false);
            const manager = await createManager();
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
            const events: DidChangeEnvironmentEventArgs[] = [];
            manager.onDidChangeEnvironment((e) => events.push(e));

            // A later automatic result finds no environment.
            await manager.set(projectUri, undefined, undefined, { explicit: false });

            assert.strictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), undefined);
            assert.deepStrictEqual(
                events.map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
                [{ uri: projectUri, old: toolsVenv, new: undefined }],
            );
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not let an automatic batch clear delete a saved explicit selection', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const firstUri = Uri.file(path.resolve('workspace', 'first'));
            const secondUri = Uri.file(path.resolve('workspace', 'second'));
            const pickedVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, 'other')).fsPath, '3.13.15');
            const newVenv = makeVenv(Uri.file(path.join(secondUri.fsPath, '.venv')).fsPath, '3.14.8');
            const firstProject = { name: 'first', uri: firstUri } as PythonProject;
            const secondProject = { name: 'second', uri: secondUri } as PythonProject;
            const api = {
                getPythonProject: (uri: Uri) => {
                    const p = normalizePath(uri.fsPath);
                    if (p === normalizePath(firstUri.fsPath) || p.startsWith(`${normalizePath(firstUri.fsPath)}/`)) {
                        return firstProject;
                    }
                    if (
                        p === normalizePath(secondUri.fsPath) ||
                        p.startsWith(`${normalizePath(secondUri.fsPath)}/`)
                    ) {
                        return secondProject;
                    }
                    return undefined;
                },
                getPythonProjects: () => [firstProject, secondProject],
            } as unknown as PythonEnvironmentApi;
            const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
            const manager = new BuiltInEnvironmentManager(
                {} as NativePythonFinder,
                api,
                { getEnvironments: sinon.stub().resolves([]) } as unknown as EnvironmentManager,
                log,
                new VenvEnvironmentManager(),
                new UvEnvironmentManager(),
            );
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(pickedVenv.environmentPath.fsPath);
            await fse.ensureFile(newVenv.environmentPath.fsPath);

            // The first project has an explicit pick, the second an automatic one.
            await manager.set(firstUri, pickedVenv, undefined, { explicit: true });
            await manager.set(secondUri, newVenv, undefined, { explicit: false });
            const events: DidChangeEnvironmentEventArgs[] = [];
            manager.onDidChangeEnvironment((e) => events.push(e));

            // A stale automatic result finds no environment for either project.
            await manager.set([firstUri, secondUri], undefined, undefined, { explicit: false });

            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(firstUri.fsPath), {
                path: pickedVenv.environmentPath.fsPath,
                explicit: true,
            });
            assert.strictEqual(await venvUtils.getVenvSelectionForWorkspace(secondUri.fsPath), undefined);
            assert.deepStrictEqual(
                events.map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
                [{ uri: secondUri, old: newVenv, new: undefined }],
            );
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not displace a saved explicit pick in memory when re-saving a different environment as automatic', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).resolves(toolsVenv.environmentPath.fsPath);
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).resolves({
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).resolves({
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);
            const setWorkspace = sinon.stub(venvUtils, 'setVenvForWorkspace').resolves();
            const manager = await createManager();
            const events: DidChangeEnvironmentEventArgs[] = [];
            manager.onDidChangeEnvironment((e) => events.push(e));

            // Startup re-saves a different environment as automatic.
            await manager.set(projectUri, rootVenv, undefined, { explicit: false });

            sinon.assert.notCalled(setWorkspace);
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
            assert.strictEqual(events.length, 0);
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
        }
    });

    test('does not let a discovery replacement overwrite an explicit selection saved while persistence was reading', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            const find = sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);

            // Seed the automatic pick, as a previous automatic selection would have.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath, false);
            const manager = await createManager();
            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

            // The refresh discovers the project's own .venv; pause its replacement write
            // inside the storage read, after the loop-top selection read.
            find.resolves([toolsVenv, rootVenv]);
            pauseOnGet = getCount + 2;
            const refreshing = manager.refresh(undefined);
            await pausedReached;

            // The user explicitly selects the nested environment while persistence is paused.
            // Its storage write queues behind the replacement write, so it is started but
            // not awaited here: awaiting it would wait for the paused read to finish.
            const explicitSetting = manager.set(projectUri, toolsVenv, undefined, { explicit: true });
            releasePaused();
            await refreshing;
            await explicitSetting;

            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('startup re-saving a recovered explicit pick does not let a later refresh replace it', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            await fse.ensureFile(rootVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv, rootVenv]);

            // Seed the explicit user choice, as a previous explicit selection would have.
            await venvUtils.setVenvForWorkspace(projectUri.fsPath, toolsVenv.environmentPath.fsPath);
            const manager = await createManager();

            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

            // Startup re-saves the recovered pick as automatic.
            await manager.set(projectUri, toolsVenv, undefined, { explicit: false });

            // A later refresh discovers the project's own .venv; the explicit pick must stay.
            await manager.refresh(undefined);

            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('persists an activated environment as explicit when nothing was saved yet', async () => {
        const toolsVenv = makeVenv(venvIn('tools'), '3.13.15');
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        process.env.VIRTUAL_ENV = venvIn('tools');
        try {
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(toolsVenv.environmentPath.fsPath);
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([toolsVenv]);
            sinon.stub(venvUtils, 'resolveVenvPythonEnvironmentPath').resolves(toolsVenv);
            const manager = await createManager();

            assert.strictEqual((await manager.get(projectUri))?.envId.id, toolsVenv.envId.id);

            // Startup re-saves the activated pick as automatic.
            await manager.set(projectUri, toolsVenv, undefined, { explicit: false });

            // The activated pick is persisted as explicit, so it survives deactivation.
            delete process.env.VIRTUAL_ENV;
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(projectUri.fsPath), {
                path: toolsVenv.environmentPath.fsPath,
                explicit: true,
            });
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            } else {
                delete process.env.VIRTUAL_ENV;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('writes activated and unsaved projects but skips projects with a saved explicit pick', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        try {
            const firstUri = Uri.file(path.resolve('workspace', 'first'));
            const secondUri = Uri.file(path.resolve('workspace', 'second'));
            const firstVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, '.venv')).fsPath, '3.13.15');
            const secondVenv = makeVenv(Uri.file(path.join(secondUri.fsPath, '.venv')).fsPath, '3.13.15');
            process.env.VIRTUAL_ENV = Uri.file(path.join(firstUri.fsPath, '.venv')).fsPath;
            const firstProject = { name: 'first', uri: firstUri } as PythonProject;
            const secondProject = { name: 'second', uri: secondUri } as PythonProject;
            const api = {
                getPythonProject: (uri: Uri) => {
                    const p = normalizePath(uri.fsPath);
                    if (p === normalizePath(firstUri.fsPath) || p.startsWith(`${normalizePath(firstUri.fsPath)}/`)) {
                        return firstProject;
                    }
                    if (
                        p === normalizePath(secondUri.fsPath) ||
                        p.startsWith(`${normalizePath(secondUri.fsPath)}/`)
                    ) {
                        return secondProject;
                    }
                    return undefined;
                },
                getPythonProjects: () => [firstProject, secondProject],
            } as unknown as PythonEnvironmentApi;
            const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
            const manager = new BuiltInEnvironmentManager(
                {} as NativePythonFinder,
                api,
                { getEnvironments: sinon.stub().resolves([]) } as unknown as EnvironmentManager,
                log,
                new VenvEnvironmentManager(),
                new UvEnvironmentManager(),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake(async (fsPath: string) => {
                if (normalizePath(fsPath) === normalizePath(secondUri.fsPath)) {
                    return { path: secondVenv.environmentPath.fsPath, explicit: true };
                }
                return undefined;
            });
            const setWorkspace = sinon.stub(venvUtils, 'setVenvForWorkspace').resolves();
            const setWorkspaces = sinon.stub(venvUtils, 'setVenvForWorkspaces').resolves();
            const setWorkspacesIfUnchanged = sinon
                .stub(venvUtils, 'setVenvForWorkspacesIfUnchanged')
                .resolves([firstUri.fsPath]);

            await manager.set([firstUri, secondUri], firstVenv, undefined, { explicit: false });

            sinon.assert.calledOnce(setWorkspacesIfUnchanged);
            const args = setWorkspacesIfUnchanged.firstCall.args;
            assert.deepStrictEqual(args[0], [firstUri.fsPath]);
            assert.strictEqual(args[1].size, 1);
            assert.strictEqual(args[1].get(firstUri.fsPath), undefined);
            assert.strictEqual(args[2], firstVenv.environmentPath.fsPath);
            assert.strictEqual(args[3], false);
            sinon.assert.notCalled(setWorkspaces);
            sinon.assert.notCalled(setWorkspace);
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            } else {
                delete process.env.VIRTUAL_ENV;
            }
        }
    });

    test('does not let an automatic batch set overwrite an explicit selection saved while its guard was reading', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const firstUri = Uri.file(path.resolve('workspace', 'first'));
            const secondUri = Uri.file(path.resolve('workspace', 'second'));
            const savedVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, 'tools', '.venv')).fsPath, '3.13.15');
            const pickedVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, 'other')).fsPath, '3.13.15');
            const newVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, '.venv')).fsPath, '3.14.8');
            const firstProject = { name: 'first', uri: firstUri } as PythonProject;
            const secondProject = { name: 'second', uri: secondUri } as PythonProject;
            const api = {
                getPythonProject: (uri: Uri) => {
                    const p = normalizePath(uri.fsPath);
                    if (p === normalizePath(firstUri.fsPath) || p.startsWith(`${normalizePath(firstUri.fsPath)}/`)) {
                        return firstProject;
                    }
                    if (
                        p === normalizePath(secondUri.fsPath) ||
                        p.startsWith(`${normalizePath(secondUri.fsPath)}/`)
                    ) {
                        return secondProject;
                    }
                    return undefined;
                },
                getPythonProjects: () => [firstProject, secondProject],
            } as unknown as PythonEnvironmentApi;
            const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
            const manager = new BuiltInEnvironmentManager(
                {} as NativePythonFinder,
                api,
                { getEnvironments: sinon.stub().resolves([]) } as unknown as EnvironmentManager,
                log,
                new VenvEnvironmentManager(),
                new UvEnvironmentManager(),
            );
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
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
            await fse.ensureFile(savedVenv.environmentPath.fsPath);
            await fse.ensureFile(pickedVenv.environmentPath.fsPath);
            await fse.ensureFile(newVenv.environmentPath.fsPath);

            // Seed the automatic pick for the first project.
            await venvUtils.setVenvForWorkspace(firstUri.fsPath, savedVenv.environmentPath.fsPath, false);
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
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake(async (fsPath: string) => {
                guardCalls++;
                if (guardCalls === 1) {
                    guardReachedResolve();
                    await guardGate;
                    return { path: savedVenv.environmentPath.fsPath, explicit: false };
                }
                return realGetPersistedVenvSelectionForWorkspace(fsPath);
            });
            const setting = manager.set([firstUri, secondUri], newVenv, undefined, { explicit: false });
            await guardReached;

            // The user explicitly selects another environment for the first project.
            await manager.set(firstUri, pickedVenv, undefined, { explicit: true });
            releaseGuard();
            await setting;

            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(firstUri.fsPath), {
                path: pickedVenv.environmentPath.fsPath,
                explicit: true,
            });
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(secondUri.fsPath), {
                path: newVenv.environmentPath.fsPath,
                explicit: false,
            });
            // The explicit selection stays the active one for the first project; only the
            // second project's selection changes.
            assert.deepStrictEqual(
                events.map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
                [
                    { uri: firstUri, old: undefined, new: pickedVenv },
                    { uri: secondUri, old: undefined, new: newVenv },
                ],
            );
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not let an automatic batch set displace an explicit selection saved while its write was in flight', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const firstUri = Uri.file(path.resolve('workspace', 'first'));
            const secondUri = Uri.file(path.resolve('workspace', 'second'));
            const savedVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, 'tools', '.venv')).fsPath, '3.13.15');
            const pickedVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, 'other')).fsPath, '3.13.15');
            const newVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, '.venv')).fsPath, '3.14.8');
            const firstProject = { name: 'first', uri: firstUri } as PythonProject;
            const secondProject = { name: 'second', uri: secondUri } as PythonProject;
            const api = {
                getPythonProject: (uri: Uri) => {
                    const p = normalizePath(uri.fsPath);
                    if (p === normalizePath(firstUri.fsPath) || p.startsWith(`${normalizePath(firstUri.fsPath)}/`)) {
                        return firstProject;
                    }
                    if (
                        p === normalizePath(secondUri.fsPath) ||
                        p.startsWith(`${normalizePath(secondUri.fsPath)}/`)
                    ) {
                        return secondProject;
                    }
                    return undefined;
                },
                getPythonProjects: () => [firstProject, secondProject],
            } as unknown as PythonEnvironmentApi;
            const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
            const manager = new BuiltInEnvironmentManager(
                {} as NativePythonFinder,
                api,
                { getEnvironments: sinon.stub().resolves([]) } as unknown as EnvironmentManager,
                log,
                new VenvEnvironmentManager(),
                new UvEnvironmentManager(),
            );
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(savedVenv.environmentPath.fsPath);
            await fse.ensureFile(pickedVenv.environmentPath.fsPath);
            await fse.ensureFile(newVenv.environmentPath.fsPath);

            // Seed the automatic pick for the first project.
            await venvUtils.setVenvForWorkspace(firstUri.fsPath, savedVenv.environmentPath.fsPath, false);
            const events: DidChangeEnvironmentEventArgs[] = [];
            manager.onDidChangeEnvironment((e) => events.push(e));

            // Pause the automatic batch set inside its persistence write, after the check.
            pauseNextSet = true;
            const setting = manager.set([firstUri, secondUri], newVenv, undefined, { explicit: false });
            await setPaused;

            // The user explicitly selects another environment for the first project.
            // Its storage write queues behind the automatic batch write, so it is started
            // but not awaited here: awaiting it would wait for the paused write to finish.
            const explicitSetting = manager.set(firstUri, pickedVenv, undefined, { explicit: true });
            releaseSet();
            await setting;
            await explicitSetting;

            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(firstUri.fsPath), {
                path: pickedVenv.environmentPath.fsPath,
                explicit: true,
            });
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(secondUri.fsPath), {
                path: newVenv.environmentPath.fsPath,
                explicit: false,
            });
            // The explicit selection stays the active one for the first project; only the
            // second project's selection changes. The two events can arrive in either
            // order: the explicit selection's storage write queues behind the batch write,
            // so the batch finishes its per-project updates while the explicit write is
            // still running.
            assert.deepStrictEqual(
                events
                    .filter((e) => e.uri?.fsPath === firstUri.fsPath)
                    .map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
                [{ uri: firstUri, old: undefined, new: pickedVenv }],
            );
            assert.deepStrictEqual(
                events
                    .filter((e) => e.uri?.fsPath === secondUri.fsPath)
                    .map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
                [{ uri: secondUri, old: undefined, new: newVenv }],
            );
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('does not let an automatic batch set displace an explicit selection saved while a later project was validating', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const firstUri = Uri.file(path.resolve('workspace', 'first'));
            const secondUri = Uri.file(path.resolve('workspace', 'second'));
            const savedVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, 'tools', '.venv')).fsPath, '3.13.15');
            const pickedVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, 'other')).fsPath, '3.13.15');
            const newVenv = makeVenv(Uri.file(path.join(firstUri.fsPath, '.venv')).fsPath, '3.14.8');
            const firstProject = { name: 'first', uri: firstUri } as PythonProject;
            const secondProject = { name: 'second', uri: secondUri } as PythonProject;
            const api = {
                getPythonProject: (uri: Uri) => {
                    const p = normalizePath(uri.fsPath);
                    if (p === normalizePath(firstUri.fsPath) || p.startsWith(`${normalizePath(firstUri.fsPath)}/`)) {
                        return firstProject;
                    }
                    if (
                        p === normalizePath(secondUri.fsPath) ||
                        p.startsWith(`${normalizePath(secondUri.fsPath)}/`)
                    ) {
                        return secondProject;
                    }
                    return undefined;
                },
                getPythonProjects: () => [firstProject, secondProject],
            } as unknown as PythonEnvironmentApi;
            const log = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() } as unknown as LogOutputChannel;
            const manager = new BuiltInEnvironmentManager(
                {} as NativePythonFinder,
                api,
                { getEnvironments: sinon.stub().resolves([]) } as unknown as EnvironmentManager,
                log,
                new VenvEnvironmentManager(),
                new UvEnvironmentManager(),
            );
            // Run the real storage functions against an in-memory persistent state.
            (venvUtils.getVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvSelectionForWorkspace(fsPath),
            );
            (venvUtils.getVenvForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetVenvForWorkspace(fsPath),
            );
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake((fsPath: string) =>
                realGetPersistedVenvSelectionForWorkspace(fsPath),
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
            await fse.ensureFile(savedVenv.environmentPath.fsPath);
            await fse.ensureFile(pickedVenv.environmentPath.fsPath);
            await fse.ensureFile(newVenv.environmentPath.fsPath);

            // Seed the automatic pick for the first project.
            await venvUtils.setVenvForWorkspace(firstUri.fsPath, savedVenv.environmentPath.fsPath, false);
            const events: DidChangeEnvironmentEventArgs[] = [];
            manager.onDidChangeEnvironment((e) => events.push(e));

            // Pause the automatic batch set inside the second project's post-write read.
            // The first project is already validated and updated by then, so its
            // selection-change event fires before the user's selection; what must hold
            // is the final state: the last event for the first project is the user's
            // explicit selection, not the automatic one.
            let releaseRead!: () => void;
            const readGate = new Promise<void>((resolve) => {
                releaseRead = resolve;
            });
            let readReachedResolve!: () => void;
            const readReached = new Promise<void>((resolve) => {
                readReachedResolve = resolve;
            });
            let readCalls = 0;
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub).callsFake(async (fsPath: string) => {
                readCalls++;
                if (readCalls === 4) {
                    readReachedResolve();
                    await readGate;
                }
                return realGetPersistedVenvSelectionForWorkspace(fsPath);
            });
            const setting = manager.set([firstUri, secondUri], newVenv, undefined, { explicit: false });
            await readReached;

            // The user explicitly selects another environment for the first project.
            await manager.set(firstUri, pickedVenv, undefined, { explicit: true });
            releaseRead();
            await setting;

            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(firstUri.fsPath), {
                path: pickedVenv.environmentPath.fsPath,
                explicit: true,
            });
            assert.deepStrictEqual(await venvUtils.getVenvSelectionForWorkspace(secondUri.fsPath), {
                path: newVenv.environmentPath.fsPath,
                explicit: false,
            });
            // The explicit selection stays the active one for the first project: the last
            // event for it is the user's selection, not the automatic one. Only the
            // second project's selection changes to the automatic pick.
            const firstEvents = events.filter((e) => e.uri?.fsPath === firstUri.fsPath);
            assert.strictEqual(firstEvents.at(-1)?.new, pickedVenv);
            assert.deepStrictEqual(
                events
                    .filter((e) => e.uri?.fsPath === secondUri.fsPath)
                    .map((e) => ({ uri: e.uri, old: e.old, new: e.new })),
                [{ uri: secondUri, old: undefined, new: newVenv }],
            );
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
            await fse.remove(path.resolve('workspace'));
        }
    });

    test('persists an automatic selection as non-explicit', async () => {
        const originalVirtualEnv = process.env.VIRTUAL_ENV;
        delete process.env.VIRTUAL_ENV;
        try {
            const rootVenv = makeVenv(venvIn(), '3.14.8');
            sinon.stub(venvUtils, 'findVirtualEnvironments').resolves([rootVenv]);
            const setWorkspace = sinon.stub(venvUtils, 'setVenvForWorkspace').resolves();
            const setWorkspaceIfUnchanged = sinon
                .stub(venvUtils, 'setVenvForWorkspaceIfUnchanged')
                .resolves(true);
            // The guard reads nothing saved; the re-read after the write sees the new pick.
            (venvUtils.getPersistedVenvSelectionForWorkspace as sinon.SinonStub)
                .onFirstCall()
                .resolves(undefined)
                .onSecondCall()
                .resolves({ path: rootVenv.environmentPath.fsPath, explicit: false });
            const manager = await createManager();

            await manager.set(projectUri, rootVenv, undefined, { explicit: false });

            sinon.assert.calledOnceWithExactly(
                setWorkspaceIfUnchanged,
                projectUri.fsPath,
                undefined,
                rootVenv.environmentPath.fsPath,
                false,
            );
            sinon.assert.notCalled(setWorkspace);
            assert.strictEqual((await manager.get(projectUri))?.envId.id, rootVenv.envId.id);
        } finally {
            if (originalVirtualEnv !== undefined) {
                process.env.VIRTUAL_ENV = originalVirtualEnv;
            }
        }
    });
});
