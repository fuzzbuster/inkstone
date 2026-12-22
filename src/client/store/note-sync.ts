import type { SyncResponse } from '@shared/types';
import { api, ApiError } from '../lib/api';
import { t } from '../lib/i18n';
import type { GetNotesState, SetNotesState } from './notes-state';

export function createNotePull(get: GetNotesState, set: SetNotesState) {
    let pullPromise: Promise<void> | null = null;
    let forcePullQueued = false;

    return function pull(options?: { force?: boolean }): Promise<void> {
        if (options?.force)
            forcePullQueued = true;
        if (pullPromise)
            return pullPromise;
        const run = async () => {
            do {
                const force = forcePullQueued;
                forcePullQueued = false;
                const since = force ? 0 : get().cursor;
                try {
                    let payload: SyncResponse | null = await api.sync(since);
                    let fullRounds = 0;
                    while (payload?.full) {
                        if (fullRounds++ >= 2)
                            throw new Error(t("notes.data_kept_changing_during_the_full_sync_try_again_later"));
                        const snapshot = await collectFullSync(payload);


                        let catchup = snapshot.cursor > 0 ? await api.sync(snapshot.cursor) : null;
                        const increments: SyncResponse[] = [];
                        const catchupCursors = new Set<number>();
                        while (catchup && !catchup.full) {
                            increments.push(catchup);
                            if (!catchup.hasMore)
                                break;
                            if (catchupCursors.has(catchup.cursor))
                                throw new Error(t("notes.sync_pagination_data_is_incomplete"));
                            catchupCursors.add(catchup.cursor);
                            catchup = await api.sync(catchup.cursor);
                        }
                        if (catchup?.full) {
                            payload = catchup;
                            continue;
                        }
                        const consolidated = consolidateFullSync(snapshot, increments);
                        get().applySync(consolidated);
                        payload = catchup?.hasMore ? await api.sync(consolidated.cursor) : null;
                    }
                    if (!payload) {
                        set({ online: true });
                        continue;
                    }
                    get().applySync(payload);

                    const incrementalCursors = new Set<number>();
                    while (payload.hasMore) {
                        if (incrementalCursors.has(payload.cursor))
                            throw new Error(t("notes.sync_pagination_data_is_incomplete"));
                        incrementalCursors.add(payload.cursor);
                        const next = await api.sync(payload.cursor);
                        if (next.full) {
                            forcePullQueued = true;
                            break;
                        }
                        payload = next;
                        get().applySync(payload);
                    }
                    set({ online: true });
                }
                catch (err) {
                    if (err instanceof ApiError && err.isOffline)
                        set({ online: false });
                    else if (err instanceof ApiError && err.isAuth)
                        location.reload();
                    else
                        throw err;
                }
            } while (forcePullQueued);
        };
        const tracked = run().finally(() => {
            if (pullPromise === tracked)
                pullPromise = null;
        });
        pullPromise = tracked;
        return tracked;
    };
}

async function collectFullSync(first: SyncResponse): Promise<SyncResponse> {
    const notes = new Map(first.notes.map((note) => [note.id, note]));
    let page = first;
    const requestedKeys = new Set<string>();
    while (page.hasMore) {
        if (page.nextKey === null)
            throw new Error(t("notes.full_sync_pagination_data_is_incomplete"));
        if (requestedKeys.has(page.nextKey))
            throw new Error(t("notes.full_sync_pagination_data_is_incomplete"));
        requestedKeys.add(page.nextKey);
        page = await api.sync(0, {
            after: page.nextKey,
            snapshot: first.cursor,
        });
        if (!page.full || page.cursor !== first.cursor) {
            throw new Error(t("notes.the_full_sync_snapshot_expired_try_again"));
        }
        for (const note of page.notes)
            notes.set(note.id, note);
    }
    return {
        ...first,
        notes: [...notes.values()],
        hasMore: false,
        nextKey: null,
        serverTime: page.serverTime,
    };
}
function consolidateFullSync(snapshot: SyncResponse, increments: SyncResponse[]): SyncResponse {
    const notes = new Map(snapshot.notes.map((note) => [note.id, note]));
    let folders = new Map(snapshot.folders.map((folder) => [folder.id, folder]));
    let tags = new Map(snapshot.tags.map((tag) => [tag.id, tag]));
    let cursor = snapshot.cursor;
    let serverTime = snapshot.serverTime;
    let settingsChanged = snapshot.settingsChanged;
    let profileChanged = snapshot.profileChanged;
    let siteChanged = snapshot.siteChanged;
    for (const update of increments) {
        settingsChanged ||= update.settingsChanged;
        profileChanged ||= update.profileChanged;
        siteChanged ||= update.siteChanged;
        for (const note of update.notes)
            notes.set(note.id, note);
        if (update.facetsFull) {
            folders = new Map(update.folders.map((folder) => [folder.id, folder]));
            tags = new Map(update.tags.map((tag) => [tag.id, tag]));
        }
        else {
            for (const folder of update.folders)
                folders.set(folder.id, folder);
            for (const tag of update.tags)
                tags.set(tag.id, tag);
        }
        for (const deletion of update.deletions) {
            if (deletion.entity === 'note')
                notes.delete(deletion.id);
            else if (deletion.entity === 'folder')
                folders.delete(deletion.id);
            else if (deletion.entity === 'tag')
                tags.delete(deletion.id);
        }
        cursor = update.cursor;
        serverTime = update.serverTime;
    }
    return {
        ...snapshot,
        cursor,
        hasMore: false,
        nextKey: null,
        facetsFull: true,
        settingsChanged,
        profileChanged,
        siteChanged,
        notes: [...notes.values()],
        folders: [...folders.values()],
        tags: [...tags.values()],
        deletions: [],
        serverTime,
    };
}

export function reconcileList<T extends {
    id: string;
}>(current: T[], incoming: T[], equal: (a: T, b: T) => boolean): T[] {
    const byId = new Map(current.map((item) => [item.id, item]));
    const next = incoming.map((item) => {
        const existing = byId.get(item.id);
        return existing && equal(existing, item) ? existing : item;
    });
    return next.length === current.length && next.every((item, index) => item === current[index])
        ? current
        : next;
}
export function mergeById<T extends {
    id: string;
}>(current: T[], incoming: T[], deletions: {
    entity: string;
    id: string;
}[], entity: string, equal: (a: T, b: T) => boolean): T[] {
    const currentMap = new Map(current.map((item) => [item.id, item]));
    let map: Map<string, T> | null = null;
    for (const item of incoming) {
        const existing = currentMap.get(item.id);
        if (existing && equal(existing, item))
            continue;
        if (!map)
            map = new Map(currentMap);
        map.set(item.id, item);
    }
    for (const deletion of deletions) {
        if (deletion.entity !== entity || !currentMap.has(deletion.id))
            continue;
        if (!map)
            map = new Map(currentMap);
        map.delete(deletion.id);
    }
    return map ? [...map.values()] : current;
}
