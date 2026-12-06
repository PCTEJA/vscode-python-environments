import { ENVS_EXTENSION_ID } from '../../common/constants';
import { traceError } from '../../common/logging';
import { getGlobalPersistentState, getWorkspacePersistentState } from '../../common/persistentState';
import { normalizePath } from '../../common/utils/pathUtils';

export const SYSTEM_WORKSPACE_KEY = `${ENVS_EXTENSION_ID}:system:WORKSPACE_SELECTED`;
export const SYSTEM_GLOBAL_KEY = `${ENVS_EXTENSION_ID}:system:GLOBAL_SELECTED`;

export async function clearSystemEnvCache(): Promise<void> {
    const [workspaceClear, globalClear] = await Promise.allSettled([
        getWorkspacePersistentState().then((state) => state.clear([SYSTEM_WORKSPACE_KEY, SYSTEM_GLOBAL_KEY])),
        getGlobalPersistentState().then((state) => state.clear([SYSTEM_GLOBAL_KEY])),
    ]);
    if (workspaceClear.status === 'rejected') {
        throw workspaceClear.reason;
    }
    if (globalClear.status === 'rejected') {
        throw globalClear.reason;
    }
}

/**
 * A saved per-workspace system Python pick, recording whether it was explicitly chosen by the user.
 * Automatic picks are saved too, so the fast startup path can still use them, but they must not
 * pin the selection: later discovery re-runs automatic selection and replaces them when it finds
 * a better match. Entries written before this flag existed are plain strings and count as explicit,
 * so existing user selections keep working.
 */
export interface SystemWorkspaceSelection {
    /** The saved environment path. */
    path: string;
    /** Whether the pick was explicitly chosen by the user. */
    explicit: boolean;
}

type PersistedSystemWorkspaceSelection = string | { path: string; explicit?: boolean };

function toSystemWorkspaceSelection(
    entry: PersistedSystemWorkspaceSelection | undefined,
): SystemWorkspaceSelection | undefined {
    if (typeof entry === 'string') {
        return entry ? { path: entry, explicit: true } : undefined;
    }
    if (entry && typeof entry.path === 'string' && entry.path) {
        return { path: entry.path, explicit: entry.explicit ?? true };
    }
    return undefined;
}

function systemSelectionsEqual(
    current: SystemWorkspaceSelection | undefined,
    expected: SystemWorkspaceSelection | undefined,
): boolean {
    if (current === undefined || expected === undefined) {
        return current === expected;
    }
    return normalizePath(current.path) === normalizePath(expected.path) && current.explicit === expected.explicit;
}

export async function getSystemEnvSelectionForWorkspace(
    fsPath: string,
): Promise<SystemWorkspaceSelection | undefined> {
    const state = await getWorkspacePersistentState();
    const data: { [key: string]: PersistedSystemWorkspaceSelection } | undefined = await state.get(
        SYSTEM_WORKSPACE_KEY,
    );
    if (data) {
        try {
            return toSystemWorkspaceSelection(data[fsPath]);
        } catch {
            return undefined;
        }
    }
    return undefined;
}

export async function getSystemEnvForWorkspace(fsPath: string): Promise<string | undefined> {
    return (await getSystemEnvSelectionForWorkspace(fsPath))?.path;
}

/**
 * Runs workspace-selection writes to one storage key one at a time. Every writer reads the
 * stored object, compares or mutates it, and writes it back, so two writers starting from an
 * absent key would each allocate their own object and the last write would silently drop the
 * other's entries. Serializing the whole read and write per key makes a concurrent write
 * either land before this one, so the comparison sees it, or after it, so it wins.
 */
const workspaceWriteQueues = new Map<string, Promise<void>>();

function runSerializedWorkspaceWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = workspaceWriteQueues.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    workspaceWriteQueues.set(
        key,
        result.then(
            () => undefined,
            () => undefined,
        ),
    );
    return result;
}

export async function setSystemEnvForWorkspace(
    fsPath: string,
    envPath: string | undefined,
    explicit = true,
): Promise<void> {
    return runSerializedWorkspaceWrite(SYSTEM_WORKSPACE_KEY, async () => {
        const state = await getWorkspacePersistentState();
        const data: { [key: string]: PersistedSystemWorkspaceSelection } =
            (await state.get(SYSTEM_WORKSPACE_KEY)) ?? {};
        if (envPath) {
            // Never downgrade a saved explicit selection: startup re-saves the environment it
            // recovered from the manager, and that environment may be an explicit user choice.
            if (!explicit) {
                const saved = toSystemWorkspaceSelection(data[fsPath]);
                if (saved?.explicit && normalizePath(saved.path) === normalizePath(envPath)) {
                    explicit = true;
                }
            }
            data[fsPath] = { path: envPath, explicit };
        } else {
            delete data[fsPath];
        }
        await state.set(SYSTEM_WORKSPACE_KEY, data);
    });
}

export async function setSystemEnvForWorkspaces(
    fsPath: string[],
    envPath: string | undefined,
    explicit = true,
): Promise<void> {
    return runSerializedWorkspaceWrite(SYSTEM_WORKSPACE_KEY, async () => {
        const state = await getWorkspacePersistentState();
        const data: { [key: string]: PersistedSystemWorkspaceSelection } =
            (await state.get(SYSTEM_WORKSPACE_KEY)) ?? {};
        fsPath.forEach((s) => {
            if (envPath) {
                let flag = explicit;
                if (!flag) {
                    const saved = toSystemWorkspaceSelection(data[s]);
                    if (saved?.explicit && normalizePath(saved.path) === normalizePath(envPath)) {
                        flag = true;
                    }
                }
                data[s] = { path: envPath, explicit: flag };
            } else {
                delete data[s];
            }
        });
        await state.set(SYSTEM_WORKSPACE_KEY, data);
    });
}

/**
 * Writes the saved selection only when the stored entry still matches the expected one.
 * Writes to the key are serialized, and the comparison and the mutation happen in the same
 * synchronous block after the state read, so a selection saved concurrently is never silently
 * overwritten or deleted: a concurrent write either lands before this one, and the check
 * fails, or after this write, and it wins. Returns true when the write happened.
 */
export async function setSystemEnvForWorkspaceIfUnchanged(
    fsPath: string,
    expected: SystemWorkspaceSelection | undefined,
    envPath: string | undefined,
    explicit = true,
): Promise<boolean> {
    return runSerializedWorkspaceWrite(SYSTEM_WORKSPACE_KEY, async () => {
        const state = await getWorkspacePersistentState();
        const data: { [key: string]: PersistedSystemWorkspaceSelection } =
            (await state.get(SYSTEM_WORKSPACE_KEY)) ?? {};
        const current = toSystemWorkspaceSelection(data[fsPath]);
        if (!systemSelectionsEqual(current, expected)) {
            return false;
        }
        if (envPath) {
            data[fsPath] = { path: envPath, explicit };
        } else {
            delete data[fsPath];
        }
        await state.set(SYSTEM_WORKSPACE_KEY, data);
        return true;
    });
}

/**
 * Writes the saved selections for several workspaces, but only for the workspaces whose stored
 * entry still matches the expected one. Writes to the key are serialized, and the comparisons
 * and the mutations happen in the same synchronous block after the state read, so a selection
 * saved concurrently is never silently overwritten or deleted. Returns the fsPaths that were
 * actually written, so callers only apply the change in memory for those workspaces.
 */
export async function setSystemEnvForWorkspacesIfUnchanged(
    fsPaths: string[],
    expected: ReadonlyMap<string, SystemWorkspaceSelection | undefined>,
    envPath: string | undefined,
    explicit = true,
): Promise<string[]> {
    return runSerializedWorkspaceWrite(SYSTEM_WORKSPACE_KEY, async () => {
        const state = await getWorkspacePersistentState();
        const data: { [key: string]: PersistedSystemWorkspaceSelection } =
            (await state.get(SYSTEM_WORKSPACE_KEY)) ?? {};
        const written: string[] = [];
        for (const fsPath of fsPaths) {
            if (!systemSelectionsEqual(toSystemWorkspaceSelection(data[fsPath]), expected.get(fsPath))) {
                continue;
            }
            if (envPath) {
                data[fsPath] = { path: envPath, explicit };
            } else {
                delete data[fsPath];
            }
            written.push(fsPath);
        }
        if (written.length > 0) {
            await state.set(SYSTEM_WORKSPACE_KEY, data);
        }
        return written;
    });
}

/**
 * Returns the cached path of the discovered global system Python.
 *
 * Reads from `globalState` first and falls back to the `workspaceState`
 * mirror when the global value is absent. In remote scenarios (SSH / WSL /
 * dev containers / codespaces), `context.globalState` is scoped to the remote
 * machine and starts empty on every fresh remote. The workspaceState mirror
 * survives across sessions of the same workspace folder on the same remote,
 * so the foreground env-selection fast path can hit the cache without waiting
 * on a full PET refresh. See PR #1455 and the cross-session cache acceptance
 * criteria.
 */
export async function getSystemEnvForGlobal(): Promise<string | undefined> {
    const globalState = await getGlobalPersistentState();
    const globalValue = await globalState.get<string>(SYSTEM_GLOBAL_KEY);
    if (globalValue) {
        return globalValue;
    }
    const workspaceState = await getWorkspacePersistentState();
    const workspaceValue = await workspaceState.get<string>(SYSTEM_GLOBAL_KEY);
    return workspaceValue || undefined;
}

/**
 * Persists the cached path of the discovered global system Python.
 *
 * Writes to BOTH `workspaceState` and `globalState` so the cache survives a
 * cold `globalState` on remotes (see `getSystemEnvForGlobal` for context).
 * Passing `undefined` invalidates both layers, keeping stale-path cleanup
 * consistent.
 */
export async function setSystemEnvForGlobal(envPath: string | undefined): Promise<void> {
    const [workspaceWrite, globalWrite] = await Promise.allSettled([
        getWorkspacePersistentState().then((state) => state.set(SYSTEM_GLOBAL_KEY, envPath)),
        getGlobalPersistentState().then((state) => state.set(SYSTEM_GLOBAL_KEY, envPath)),
    ]);
    if (workspaceWrite.status === 'rejected') {
        traceError('Failed to update workspace system Python cache:', workspaceWrite.reason);
    }
    if (globalWrite.status === 'rejected') {
        traceError('Failed to update global system Python cache:', globalWrite.reason);
    }
}
