import type { Folder } from '@shared/types';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { scheduleShellSave } from './note-cache';
import { newLocalEntityId } from './note-id';
import { reconcileList } from './note-sync';
import type { GetNotesState, NotesState, OptimisticNotePatch, PendingNoteMutation, SetNotesState } from './notes-state';
import { useUi } from './ui';

interface FolderActionsOptions {
    get: GetNotesState;
    set: SetNotesState;
    beginNoteMutation: (id: string, patch: OptimisticNotePatch) => PendingNoteMutation | null;
    finishNoteMutation: (id: string, mutation: PendingNoteMutation) => void;
    rollbackNoteMutation: (id: string, mutation: PendingNoteMutation) => void;
    reportError: (error: unknown, fallback: string) => void;
}

export function createFolderActions(options: FolderActionsOptions) {
    const { get, set, beginNoteMutation, finishNoteMutation, rollbackNoteMutation, reportError } = options;
    let folderStateGeneration = 0;
    let folderRefreshSequence = 0;
    interface PendingFolderMutation {
        entityId: string;
        restoreMissingEntity: boolean;
        before: Folder[];
        apply: (folders: Folder[]) => Folder[];
    }
    const pendingFolderMutations: PendingFolderMutation[] = [];
    const folderWriteTails = new Map<string, Promise<void>>();

    function beginFolderMutation(entityId: string, restoreMissingEntity: boolean, apply: (folders: Folder[]) => Folder[]): PendingFolderMutation {
        const mutation: PendingFolderMutation = { entityId, restoreMissingEntity, before: get().folders, apply };
        pendingFolderMutations.push(mutation);
        folderStateGeneration++;
        set((state) => ({ folders: apply(state.folders) }));
        scheduleShellSave(get);
        return mutation;
    }
    function enqueueFolderWrite<T>(id: string, operation: () => Promise<T>): Promise<T> {
        const previous = folderWriteTails.get(id);
        const result = previous ? previous.then(operation) : operation();
        const tail = result.then(() => undefined, () => undefined);
        folderWriteTails.set(id, tail);
        void tail.then(() => {
            if (folderWriteTails.get(id) === tail)
                folderWriteTails.delete(id);
        });
        return result;
    }
    function finishFolderMutation(mutation: PendingFolderMutation): PendingFolderMutation[] {
        const index = pendingFolderMutations.indexOf(mutation);
        if (index < 0)
            return [];
        const later = pendingFolderMutations.slice(index + 1);
        pendingFolderMutations.splice(index, 1);
        return later;
    }
    function commitFolderMutation(mutation: PendingFolderMutation, saved: Folder): void {
        const later = finishFolderMutation(mutation);
        for (const pending of later)
            pending.before = replaceFolder(pending.before, saved);
        folderStateGeneration++;
        set((state) => {
            const base = replaceFolder(state.folders, saved);
            return { folders: later.reduce((folders, pending) => pending.apply(folders), base) };
        });
        scheduleShellSave(get);
    }
    function rollbackFolderMutation(mutation: PendingFolderMutation): void {
        const index = pendingFolderMutations.indexOf(mutation);
        if (index < 0)
            return;
        const later = pendingFolderMutations.slice(index + 1);
        pendingFolderMutations.splice(index, 1);
        folderStateGeneration++;
        const currentHasEntity = get().folders.some((folder) => folder.id === mutation.entityId);
        const before = !mutation.restoreMissingEntity && !currentHasEntity
            ? mutation.before.filter((folder) => folder.id !== mutation.entityId)
            : mutation.before;
        let next = before;
        for (const pending of later) {
            pending.before = next;
            next = pending.apply(next);
        }
        set({ folders: next });
        scheduleShellSave(get);
        reconcileFolderUi(get().folders);
    }
    function replaceFolder(folders: Folder[], saved: Folder): Folder[] {
        const index = folders.findIndex((folder) => folder.id === saved.id);
        if (index < 0)
            return [...folders, saved];
        const next = [...folders];
        next[index] = saved;
        return next;
    }
    function applyPendingFolderMutations(folders: Folder[]): Folder[] {
        return pendingFolderMutations.reduce((current, mutation) => mutation.apply(current), folders);
    }
    type FolderMutationPatch = {
        name?: string;
        parentId?: string | null;
        beforeId?: string | null;
        icon?: string | null;
        color?: string | null;
    };
    function applyOptimisticFolderPatch(folders: Folder[], id: string, patch: FolderMutationPatch): Folder[] {
        const current = folders.find((folder) => folder.id === id);
        if (!current)
            return folders;
        const parentId = patch.parentId === undefined ? current.parentId : patch.parentId;
        const shouldPlace = patch.beforeId !== undefined || parentId !== current.parentId;
        const updated: Folder = {
            ...current,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
            ...(patch.color !== undefined ? { color: patch.color } : {}),
            ...(patch.parentId !== undefined ? { parentId } : {}),
            ...(shouldPlace ? { position: insertionPositionForFolders(folders, id, parentId, patch.beforeId ?? null) } : {}),
            updatedAt: Math.max(Date.now(), current.updatedAt + 1),
        };
        return folders.map((folder) => folder.id === id ? updated : folder);
    }
    function insertionPositionForFolders(folders: Folder[], id: string, parentId: string | null, beforeId: string | null): number {
        const siblings = folders
            .filter((folder) => folder.id !== id && folder.parentId === parentId)
            .sort(compareFolders);
        const index = beforeId === null ? siblings.length : siblings.findIndex((folder) => folder.id === beforeId);
        const target = index < 0 ? siblings.length : index;
        const previous = siblings[target - 1]?.position;
        const next = siblings[target]?.position;
        if (previous === undefined && next === undefined)
            return 1000;
        if (previous === undefined)
            return next! - 1000;
        if (next === undefined)
            return previous + 1000;
        return previous + (next - previous) / 2;
    }
    function removeFolderAndPromoteChildren(folders: Folder[], id: string): Folder[] {
        const removed = folders.find((folder) => folder.id === id);
        if (!removed)
            return folders;
        const siblings = folders.filter((folder) => folder.parentId === removed.parentId).sort(compareFolders);
        const children = folders.filter((folder) => folder.parentId === id).sort(compareFolders);
        const removedIndex = siblings.findIndex((folder) => folder.id === id);
        const previous = siblings[removedIndex - 1]?.position;
        const next = siblings[removedIndex + 1]?.position;
        const positions = positionsForPromotedFolders(previous, next, children.length);
        if (positions) {
            const promoted = new Map(children.map((child, index) => [child.id, positions[index]!]));
            return folders.flatMap((folder) => {
                if (folder.id === id)
                    return [];
                const position = promoted.get(folder.id);
                return position === undefined ? [folder] : [{ ...folder, parentId: removed.parentId, position, updatedAt: Date.now() }];
            });
        }
        const desired = [...siblings];
        desired.splice(removedIndex, 1, ...children);
        const normalized = new Map(desired.map((folder, index) => [folder.id, (index + 1) * 1000]));
        return folders.flatMap((folder) => {
            if (folder.id === id)
                return [];
            const position = normalized.get(folder.id);
            if (position === undefined)
                return [folder];
            return [{
                    ...folder,
                    ...(folder.parentId === id ? { parentId: removed.parentId, updatedAt: Date.now() } : {}),
                    position,
                }];
        });
    }
    function positionsForPromotedFolders(previous: number | undefined, next: number | undefined, count: number): number[] | null {
        if (!count)
            return [];
        if (previous === undefined && next === undefined)
            return Array.from({ length: count }, (_, index) => (index + 1) * 1000);
        if (previous === undefined)
            return Array.from({ length: count }, (_, index) => next! - (count - index) * 1000);
        if (next === undefined)
            return Array.from({ length: count }, (_, index) => previous + (index + 1) * 1000);
        const step = (next - previous) / (count + 1);
        return Number.isFinite(step) && step > 0
            ? Array.from({ length: count }, (_, index) => previous + step * (index + 1))
            : null;
    }
    function compareFolders(left: Folder, right: Folder): number {
        return left.position - right.position || left.createdAt - right.createdAt || left.id.localeCompare(right.id);
    }
    function availableLocalFolderName(folders: Folder[], parentId: string | null, base: string): string {
        const names = new Set(folders
            .filter((folder) => folder.parentId === parentId)
            .map((folder) => folder.name.toLocaleLowerCase()));
        if (!names.has(base.toLocaleLowerCase()))
            return base;
        let suffix = 2;
        while (names.has(`${base} ${suffix}`.toLocaleLowerCase()))
            suffix++;
        return `${base} ${suffix}`;
    }

    const actions: Pick<NotesState, 'createFolder' | 'patchFolder' | 'deleteFolder' | 'refreshFolders'> = {
        createFolder(input) {
            if (!get().hydrated || get().loading)
                return null;
            const parentId = input?.parentId ?? null;
            const current = get().folders;
            if (parentId && !current.some((folder) => folder.id === parentId))
                return null;
            const id = newLocalEntityId();
            const now = Date.now();
            const name = availableLocalFolderName(current, parentId, input?.name?.trim() || t("common.new_folder"));
            const folder: Folder = {
                id,
                parentId,
                name,
                icon: input?.icon ?? null,
                color: input?.color ?? null,
                position: insertionPositionForFolders(current, id, parentId, null),
                createdAt: now,
                updatedAt: now,
                noteCount: 0,
            };
            const mutation = beginFolderMutation(id, false, (folders) => folders.some((item) => item.id === id) ? folders : [...folders, folder]);
            void enqueueFolderWrite(id, () => api.folders.create({
                id,
                name,
                parentId,
                icon: folder.icon,
                ...(folder.color ? { color: folder.color } : {}),
            })).then((saved) => {
                commitFolderMutation(mutation, saved);
            }).catch((err) => {
                rollbackFolderMutation(mutation);
                reportError(err, t("sidebar.failed_to_create_folder"));
            });
            return id;
        },
        patchFolder(id, patch) {
            const current = get().folders.find((folder) => folder.id === id);
            if (!current)
                return false;
            const normalized = {
                ...patch,
                ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
            };
            if (normalized.name === '' || normalized.parentId === id)
                return false;
            const mutation = beginFolderMutation(id, false, (folders) => applyOptimisticFolderPatch(folders, id, normalized));
            void enqueueFolderWrite(id, () => api.folders.patch(id, normalized)).then((saved) => {
                commitFolderMutation(mutation, saved);
            }).catch((err) => {
                rollbackFolderMutation(mutation);
                reportError(err, normalized.name !== undefined ? t("sidebar.rename_failed") : t("sidebar.move_failed"));
            });
            return true;
        },
        deleteFolder(id) {
            const folder = get().folders.find((item) => item.id === id);
            if (!folder)
                return false;
            const noteMutations: Array<[string, PendingNoteMutation]> = [];
            const movedAt = Date.now();
            for (const note of Object.values(get().notes)) {
                if (note.folderId !== id)
                    continue;
                const mutation = beginNoteMutation(note.id, { folderId: folder.parentId, updatedAt: movedAt });
                if (mutation)
                    noteMutations.push([note.id, mutation]);
            }
            const mutation = beginFolderMutation(id, true, (folders) => removeFolderAndPromoteChildren(folders, id));
            reconcileFolderUi(get().folders);
            void enqueueFolderWrite(id, () => api.folders.remove(id, 'move-up')).then(() => {
                finishFolderMutation(mutation);
                for (const [noteId, noteMutation] of noteMutations)
                    finishNoteMutation(noteId, noteMutation);
                scheduleShellSave(get);
                void get().pull().catch(() => { });
            }).catch((err) => {
                rollbackFolderMutation(mutation);
                for (const [noteId, noteMutation] of noteMutations) {
                    finishNoteMutation(noteId, noteMutation);
                    rollbackNoteMutation(noteId, noteMutation);
                }
                reportError(err, t("common.delete_failed"));
            });
            return true;
        },
        async refreshFolders() {
            const sequence = ++folderRefreshSequence;
            const generation = folderStateGeneration;
            try {
                const { folders } = await api.folders.list();
                let changed = false;
                set((state) => {
                    if (sequence !== folderRefreshSequence || generation !== folderStateGeneration)
                        return state;
                    const next = applyPendingFolderMutations(reconcileList(state.folders, folders, folderEqual));
                    if (next === state.folders)
                        return state;
                    folderStateGeneration++;
                    changed = true;
                    return { folders: next };
                });
                if (changed)
                    scheduleShellSave(get);
                reconcileFolderUi(get().folders);
            }
            catch {
            }
        },
    };

    return {
        actions,
        applyPendingFolderMutations,
        markChanged() {
            folderStateGeneration++;
        },
    };
}

export function folderEqual(a: Folder, b: Folder): boolean {
    return (a.id === b.id &&
        a.parentId === b.parentId &&
        a.name === b.name &&
        a.icon === b.icon &&
        a.color === b.color &&
        a.position === b.position &&
        a.createdAt === b.createdAt &&
        a.updatedAt === b.updatedAt &&
        a.noteCount === b.noteCount);
}
export function normalizeFolder(folder: Folder): Folder {
    return folder.color === undefined ? { ...folder, color: null } : folder;
}
export function reconcileFolderUi(folders: Folder[]): void {
    const validIds = new Set(folders.map((folder) => folder.id));
    const ui = useUi.getState();
    const expandedFolders = ui.expandedFolders.filter((id) => validIds.has(id));
    if (expandedFolders.length !== ui.expandedFolders.length)
        useUi.setState({ expandedFolders });
    if (ui.view === 'folder' && (!ui.folderId || !validIds.has(ui.folderId)))
        ui.openView('all');
}
