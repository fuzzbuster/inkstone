import { create } from 'zustand';
import { countText, deriveExcerpt, extractTags, sortTagNames } from '@shared/markdown-utils';
import { duplicateNoteTitle } from '@shared/text-utils';
import { LIMITS } from '@shared/constants';
import type { Note, NoteSummary, Tag } from '@shared/types';
import { api, ApiError } from '../lib/api';
import { localDb } from '../lib/db';
import { EMPTY_DRAWING_NOTE } from '../lib/excalidraw/drawing-note';
import { useSession } from './session';
import { hasOwnContent, scheduleShellSave } from './note-cache';
import { newLocalEntityId } from './note-id';
import { createFolderActions, folderEqual, normalizeFolder, reconcileFolderUi } from './note-folders';
import { createNoteOutbox } from './note-outbox';
import { createNotePull, mergeById, reconcileList } from './note-sync';
import { pickInitialNoteId } from './note-views';
import type { NotesState, OptimisticNotePatch, PendingNoteMutation, SetNotesState } from './notes-state';
import { useUi, type WorkspacePane } from './ui';
import { t } from '../lib/i18n';
const SUMMARY_DERIVE_DELAY_MS = 70;
const NOTE_SWITCH_FEEDBACK_DELAY_MS = 180;
interface PendingSummaryDerivation {
    content: string;
    updatedAt: number;
    timer: number;
    set: SetNotesState;
    get: () => NotesState;
}
const pendingSummaryDerivations = new Map<string, PendingSummaryDerivation>();
let bootstrapPromise: Promise<void> | null = null;
let tagStateGeneration = 0;
let tagRefreshSequence = 0;
const openSequences: Record<WorkspacePane, number> = { primary: 0, secondary: 0 };
const latestRequestedNoteIds: Record<WorkspacePane, string | null> = { primary: null, secondary: null };

const noteWriteTails = new Map<string, Promise<void>>();
const pendingNoteMutations = new Map<string, PendingNoteMutation[]>();
const pendingNoteCreates = new Map<string, Promise<Note>>();

const noteRequests = new Map<string, Promise<Note>>();

const validatedRevisions = new Map<string, number>();

const purgedNoteIds = new Map<string, number | null>();
const noteRequestEpochs = new Map<string, number>();
const STALE_NOTE_REQUEST = Symbol('stale-note-request');
const getNotesState = (): NotesState => useNotes.getState();
const setNotesState: SetNotesState = (next) => useNotes.setState(next);

const noteOutbox = createNoteOutbox({
    get: getNotesState,
    set: setNotesState,
    adoptNote: (note) => adoptNote(note, setNotesState, getNotesState),
    discardNoteRuntimeState,
    invalidateRevision: (id) => { validatedRevisions.delete(id); },
    getPendingCreate: (id) => pendingNoteCreates.get(id),
    deriveSummary: (id, content, updatedAt) => scheduleSummaryDerivation(id, content, updatedAt, setNotesState, getNotesState),
    flushSummaries: commitAllPendingSummaryDerivations,
});

const folderActions = createFolderActions({
    get: getNotesState,
    set: setNotesState,
    beginNoteMutation: (id, patch) => beginNoteMutation(id, patch, setNotesState, getNotesState),
    finishNoteMutation,
    rollbackNoteMutation: (id, mutation) => rollbackNoteMutation(id, mutation, setNotesState, getNotesState),
    reportError: toastError,
});

export const { acknowledgeOutboxBaseAdvanced, acknowledgeOutboxResult } = noteOutbox;

export const useNotes = create<NotesState>((set, get) => ({
    notes: {},
    contents: {},
    noteLoadErrors: {},
    folders: [],
    tags: [],
    cursor: 0,
    hydrated: false,
    loading: false,
    saveStatus: 'idle',
    lastSavedAt: 0,
    pendingCount: 0,
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    bootstrap() {

        if (bootstrapPromise)
            return bootstrapPromise;
        const run = async () => {
            set({ loading: true });
            try {
                const userId = useSession.getState().user?.id;
                if (!userId)
                    return;
                await localDb.bindUser(userId);

                const cached = await localDb.loadShell();
                if (cached) {
                    set({
                        notes: Object.fromEntries(cached.notes.map((note) => {
                            const normalized = normalizeNoteSummaryTags(note);
                            return [normalized.id, normalized];
                        })),
                        folders: cached.folders.map(normalizeFolder),
                        tags: cached.tags,
                        cursor: cached.cursor,
                        hydrated: true,
                    });
                    const initialId = pickInitialNoteId(get().notes, get().folders);
                    if (initialId)
                        await get().openNote(initialId, { revealOnMobile: false });
                }
                let pullError: unknown;
                try {
                    await get().pull({ force: !cached });
                }
                catch (err) {
                    pullError = err;
                }

                await noteOutbox.replayOutbox();
                if (pullError)
                    throw pullError;

                const state = get();
                const notes = state.notes;
                let workspace = useUi.getState();
                for (const openId of [workspace.workspacePrimaryNoteId, workspace.workspaceSecondaryNoteId]) {
                    if (openId && !notes[openId])
                        workspace.removeWorkspaceNote(openId);
                }
                workspace = useUi.getState();
                const activePane = workspace.workspaceSecondaryNoteId
                    ? workspace.activeWorkspacePane
                    : 'primary';
                const activeId = workspace.activeNoteId;
                const latestRequestedNoteId = latestRequestedNoteIds[activePane];
                const targetId = (latestRequestedNoteId && notes[latestRequestedNoteId]
                    ? latestRequestedNoteId
                    : null) ??
                    (activeId && notes[activeId] ? activeId : pickInitialNoteId(notes, state.folders));
                if (targetId) {
                    if (activeId !== targetId || !hasOwnContent(state.contents, targetId)) {
                        await get().openNote(targetId, { pane: activePane, revealOnMobile: false });
                    }
                    else {
                        revalidateNote(targetId, notes[targetId]!.rev, set, get);
                    }
                }
                else if (activeId) {
                    useUi.getState().setActiveNote(null);
                }
                workspace = useUi.getState();
                if (workspace.workspaceSecondaryNoteId) {
                    const backgroundPane: WorkspacePane = workspace.activeWorkspacePane === 'primary'
                        ? 'secondary'
                        : 'primary';
                    const backgroundId = backgroundPane === 'primary'
                        ? workspace.workspacePrimaryNoteId
                        : workspace.workspaceSecondaryNoteId;
                    if (backgroundId && notes[backgroundId] && !hasOwnContent(get().contents, backgroundId)) {
                        await get().openNote(backgroundId, { pane: backgroundPane, activate: false });
                    }
                }
            }
            finally {
                set({ loading: false, hydrated: true });
            }
        };
        bootstrapPromise = run().catch((err) => {

            bootstrapPromise = null;
            throw err;
        });
        return bootstrapPromise;
    },
    pull: createNotePull(get, set),
    applySync(payload) {
        if (payload.settingsChanged)
            void useSession.getState().refreshSettings().catch(() => { });
        if (payload.profileChanged || payload.siteChanged)
            void useSession.getState().refresh().catch(() => { });
        const deletionIds = payload.deletions
            .filter((item) => item.entity === 'note')
            .map((item) => item.id);
        const deletedByPayload = new Set(deletionIds);
        const incomingIds = payload.full ? new Set(payload.notes.map((note) => note.id)) : null;
        for (const [id, cursor] of purgedNoteIds) {


            if (cursor !== null && payload.cursor > cursor) {
                purgedNoteIds.delete(id);
            }
            else if (cursor === null &&
                (deletedByPayload.has(id) || (incomingIds && !incomingIds.has(id)))) {


                purgedNoteIds.set(id, payload.cursor);
            }
        }
        const previousNoteIds = payload.full ? Object.keys(get().notes) : [];
        set((state) => {
            const notes = reconcileNotes(state.notes, payload.notes, payload.deletions, payload.full);
            const replaceFacets = payload.full || payload.facetsFull;
            const remoteFolders = replaceFacets
                ? reconcileList(state.folders, payload.folders, folderEqual)
                : mergeById(state.folders, payload.folders, payload.deletions, 'folder', folderEqual);
            const folders = folderActions.applyPendingFolderMutations(remoteFolders);
            const tags = replaceFacets
                ? reconcileList(state.tags, payload.tags, tagEqual)
                : mergeById(state.tags, payload.tags, payload.deletions, 'tag', tagEqual);
            if (notes === state.notes &&
                folders === state.folders &&
                tags === state.tags &&
                payload.cursor === state.cursor) {
                return state;
            }
            if (folders !== state.folders)
                folderActions.markChanged();
            if (tags !== state.tags)
                tagStateGeneration++;
            localDb.scheduleShellSave({
                notes: Object.values(notes),
                folders,
                tags,
                cursor: payload.cursor,
            });
            return { notes, folders, tags, cursor: payload.cursor };
        });
        reconcileFolderUi(get().folders);
        for (const remote of payload.notes) {
            if (hasOwnContent(get().contents, remote.id) && !noteOutbox.hasPending(remote.id))
                revalidateNote(remote.id, remote.rev, set, get);
        }
        const candidates = payload.full ? [...previousNoteIds, ...deletionIds] : deletionIds;
        for (const id of new Set(candidates)) {
            if (get().notes[id])
                continue;
            discardNoteRuntimeState(id);
            useUi.getState().removeWorkspaceNote(id);
            void localDb.dropContent(id);
        }
    },
    async openNote(id, options) {
        const uiAtRequest = useUi.getState();
        const targetPane = options?.pane ?? (uiAtRequest.workspaceSecondaryNoteId
            ? uiAtRequest.activeWorkspacePane
            : 'primary');
        const activate = options?.activate !== false;
        latestRequestedNoteIds[targetPane] = id;
        const requestSequence = ++openSequences[targetPane];
        const requestEpoch = noteRequestEpochs.get(id) ?? 0;
        const state = get();
        const summary = state.notes[id];
        if (!summary)
            return;
        if (hasOwnContent(state.contents, id)) {
            useUi.getState().setWorkspaceNote(targetPane, id, activate, options?.revealOnMobile);
            revalidateNote(id, summary.rev, set, get);
            return;
        }
        set((s) => {
            const noteLoadErrors = { ...s.noteLoadErrors };
            delete noteLoadErrors[id];
            return { noteLoadErrors };
        });
        let selected = false;
        let navigationChanged = false;
        const paneNoteId = (ui: ReturnType<typeof useUi.getState>) => targetPane === 'secondary'
            ? ui.workspaceSecondaryNoteId
            : ui.workspaceSecondaryNoteId ? ui.workspacePrimaryNoteId : ui.activeNoteId;
        const stopWatchingNavigation = useUi.subscribe((ui, previous) => {
            if (!selected && (paneNoteId(ui) !== paneNoteId(previous) ||
                ui.mobilePane !== previous.mobilePane || ui.view !== previous.view ||
                ui.folderId !== previous.folderId || ui.tag !== previous.tag ||
                (activate && ui.activeWorkspacePane !== previous.activeWorkspacePane)))
                navigationChanged = true;
        });
        const selectTarget = () => {
            if (selected || navigationChanged || requestSequence !== openSequences[targetPane] ||
                (noteRequestEpochs.get(id) ?? 0) !== requestEpoch || !get().notes[id])
                return;
            selected = true;
            useUi.getState().setWorkspaceNote(targetPane, id, activate, options?.revealOnMobile);
        };
        const feedbackTimer = window.setTimeout(selectTarget, NOTE_SWITCH_FEEDBACK_DELAY_MS);
        try {
            const cached = await localDb.getContent(id);
            let currentSummary = get().notes[id];
            if (requestSequence !== openSequences[targetPane] ||
                (noteRequestEpochs.get(id) ?? 0) !== requestEpoch ||
                !currentSummary)
                return;
            if (cached) {
                let restoredPending = false;
                let foreignPending = false;
                let visibleContent = cached.content;
                let visibleTitle: string | undefined;
                let visibleRev = cached.rev;
                if (cached.writeId) {
                    const outbox = await localDb.getOutbox();
                    currentSummary = get().notes[id];
                    if (requestSequence !== openSequences[targetPane] ||
                        (noteRequestEpochs.get(id) ?? 0) !== requestEpoch ||
                        !currentSummary)
                        return;
                    const restored = noteOutbox.restoreCachedDraft(id, cached, cached.writeId, outbox);
                    restoredPending = true;
                    foreignPending = restored.foreign;
                    visibleContent = restored.content;
                    visibleRev = restored.rev;
                    visibleTitle = restored.title;
                }
                set((s) => ({
                    notes: s.notes[id] && (s.notes[id]!.rev !== visibleRev ||
                        (visibleTitle !== undefined && s.notes[id]!.title !== visibleTitle))
                        ? { ...s.notes, [id]: { ...s.notes[id]!, rev: visibleRev,
                            ...(visibleTitle !== undefined ? { title: visibleTitle } : {}) } }
                        : s.notes,
                    contents: { ...s.contents, [id]: visibleContent },
                    ...(restoredPending
                        ? { saveStatus: s.online ? 'dirty' as const : 'offline' as const }
                        : {}),
                }));
                if (visibleTitle !== undefined)
                    scheduleShellSave(get);
                if (restoredPending) {
                    if (foreignPending && get().online)
                        void noteOutbox.replayOutbox();
                    return;
                }
                if (cached.rev === currentSummary.rev)
                    validatedRevisions.set(id, currentSummary.rev);
                else
                    revalidateNote(id, currentSummary.rev, set, get);
                return;
            }
            const note = await requestNote(id);
            adoptNote(note, set, get);
            validatedRevisions.set(id, note.rev);
        }
        catch (err) {
            if (err === STALE_NOTE_REQUEST || requestSequence !== openSequences[targetPane] ||
                (noteRequestEpochs.get(id) ?? 0) !== requestEpoch || !get().notes[id])
                return;
            const message = err instanceof ApiError && err.isOffline
                ? t("notes.this_note_cannot_be_opened_offline")
                : t("notes.failed_to_open_note");
            set((s) => ({ noteLoadErrors: { ...s.noteLoadErrors, [id]: message } }));
            if (err instanceof ApiError && err.isOffline) {
                useUi.getState().toast({ title: t("notes.this_note_cannot_be_opened_offline"), tone: 'warning' });
                return;
            }
            if (err instanceof ApiError && err.status === 404) {
                useUi.getState().toast({ title: t("notes.this_note_no_longer_exists"), tone: 'danger' });
                if (latestRequestedNoteIds[targetPane] === id)
                    latestRequestedNoteIds[targetPane] = null;
                useUi.getState().removeWorkspaceNote(id);
                set((s) => {
                    const notes = { ...s.notes };
                    delete notes[id];
                    return { notes };
                });
                return;
            }
            toastError(err, t("notes.failed_to_open_note"));
        }
        finally {
            window.clearTimeout(feedbackTimer);
            stopWatchingNavigation();
            selectTarget();
        }
    },
    editTitle(id, title) {
        const state = get();
        const summary = state.notes[id];
        const content = state.contents[id];
        if (!summary || content === undefined)
            return;
        const nextTitle = title.slice(0, LIMITS.titleMaxLength);
        if (summary.title === nextTitle)
            return;
        noteOutbox.stageNoteTextWrite(id, content, nextTitle);
    },
    editContent(id, content) {
        const state = get();
        const summary = state.notes[id];
        if (!summary || !hasOwnContent(state.contents, id) || state.contents[id] === content)
            return;
        noteOutbox.stageNoteTextWrite(id, content, noteOutbox.pending(id)?.title);
    },
    flush: noteOutbox.flush,
    async createNote(input) {
        const id = input?.id ?? newLocalEntityId();
        const existing = get().notes[id];
        const content = input?.content ?? '';
        const title = (input?.title ?? '').trim().slice(0, LIMITS.titleMaxLength);
        const folderId = input?.folderId ?? currentFolderId();
        const isStarred = input?.isStarred ?? false;
        if (existing) {
            const request = api.notes.create({ id, title, content, folderId, ...(isStarred ? { isStarred: true } : {}) });
            pendingNoteCreates.set(id, request);
            try {
                const note = await request;
                adoptNote(note, set, get);
                if (isStarred && !note.isStarred)
                    await get().patchNote(note.id, { isStarred: true });
                return note.id;
            }
            catch (err) {
                toastError(err, t("notes.could_not_create_note"));
                return null;
            }
            finally {
                if (pendingNoteCreates.get(id) === request)
                    pendingNoteCreates.delete(id);
            }
        }
        const now = Date.now();
        const { words, chars } = countText(content);
        const optimistic: Note = {
            id,
            title,
            excerpt: deriveExcerpt(content),
            content,
            folderId,
            tags: extractTags(content),
            isPinned: false,
            isStarred,
            isArchived: false,
            wordCount: words,
            charCount: chars,
            rev: 1,
            position: now,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
        };
        const previousWorkspace = captureWorkspaceState();
        adoptNote(optimistic, set, get);
        if (input?.open !== false) {
            useUi.getState().setActiveNote(id);
            useUi.getState().setMobilePane('editor');
        }
        const request = api.notes.create({ id, title, content, folderId, ...(isStarred ? { isStarred: true } : {}) });
        pendingNoteCreates.set(id, request);
        try {
            const note = await request;
            adoptNote(note, set, get);
            if (isStarred && !note.isStarred)
                await get().patchNote(note.id, { isStarred: true });
            return note.id;
        }
        catch (err) {
            if (!noteOutbox.hasPending(id)) {
                set((state) => {
                    const notes = { ...state.notes };
                    const contents = { ...state.contents };
                    delete notes[id];
                    delete contents[id];
                    return { notes, contents };
                });
                void localDb.dropContent(id);
                if (workspaceContainsNote(id))
                    restoreWorkspaceState(previousWorkspace);
                scheduleShellSave(get);
            }
            toastError(err, t("notes.could_not_create_note"));
            return null;
        }
        finally {
            if (pendingNoteCreates.get(id) === request)
                pendingNoteCreates.delete(id);
        }
    },
    async patchNote(id, patch) {
        commitPendingSummaryDerivation(id);
        const mutation = beginNoteMutation(id, compactOptimisticPatch(patch), set, get);
        if (!mutation)
            return;
        await enqueueNoteWrite(id, async () => {
            const summary = get().notes[id];
            if (!summary) {
                finishNoteMutation(id, mutation);
                return;
            }
            let rev = noteOutbox.pending(id)?.rev ?? summary.rev;
            for (let attempt = 0; attempt < 4; attempt++) {
                try {
                    const saved = await api.notes.patch(id, { rev, ...patch });
                    finishNoteMutation(id, mutation);
                    noteOutbox.advanceDirtyRevision(id, rev, saved.rev);
                    adoptNote(saved, set, get);
                    return;
                }
                catch (err) {
                    const server = err instanceof ApiError && err.isConflict
                        ? (err.details as { server?: Note } | undefined)?.server
                        : undefined;
                    if (server?.id === id && server.rev > rev && attempt < 3) {
                        adoptNote(server, set, get);
                        rev = server.rev;
                        continue;
                    }
                    await recoverNoteMutation(id, mutation, err, set, get);
                    toastError(err, t("common.action_failed"));
                    return;
                }
            }
        });
    },
    async deleteNote(id) {
        commitPendingSummaryDerivation(id);
        const before = get().notes[id];
        if (!before)
            return;
        const workspaceBefore = captureWorkspaceState();
        const wasOpen = workspaceContainsNote(id);
        const deletedAt = Date.now();
        const mutation = beginNoteMutation(id, { deletedAt, updatedAt: deletedAt }, set, get);
        if (!mutation)
            return;
        if (wasOpen)
            useUi.getState().removeWorkspaceNote(id);
        await enqueueNoteWrite(id, async () => {
            if (!(await noteOutbox.saveDirtyBeforeDestructiveMutation(id))) {
                finishNoteMutation(id, mutation);
                rollbackNoteMutation(id, mutation, set, get);
                if (wasOpen && get().notes[id])
                    restoreWorkspaceState(workspaceBefore);
                useUi.getState().toast({
                    title: t("notes.deletion_was_canceled_because_the_note_body_is_not_safely_synced"),
                    tone: 'warning',
                });
                return;
            }
            try {
                const removed = await api.notes.remove(id);
                finishNoteMutation(id, mutation);
                adoptNote(removed, set, get);
                useUi.getState().toast({
                    title: t("notes.moved_to_trash"),
                    action: {
                        label: t("common.undo"),
                        run: () => void get().restoreNote(id),
                    },
                });
            }
            catch (err) {
                await recoverNoteMutation(id, mutation, err, set, get);
                if (wasOpen && get().notes[id]?.deletedAt === null)
                    restoreWorkspaceState(workspaceBefore);
                toastError(err, t("common.delete_failed"));
            }
        });
    },
    async restoreNote(id) {
        const mutation = beginNoteMutation(id, { deletedAt: null }, set, get);
        if (!mutation)
            return;
        await enqueueNoteWrite(id, async () => {
            try {
                const note = await api.notes.restore(id);
                finishNoteMutation(id, mutation);
                adoptNote(note, set, get);
                useUi.getState().toast({ title: t("notes.restored"), tone: 'success' });
            }
            catch (err) {
                await recoverNoteMutation(id, mutation, err, set, get);
                toastError(err, t("common.restore_failed"));
            }
        });
    },
    async restoreVersion(id, versionId, content, title) {
        commitPendingSummaryDerivation(id);
        const before = get().notes[id];
        if (!before || !hasOwnContent(get().contents, id))
            return false;
        const beforeContent = get().contents[id]!;
        const updatedAt = Math.max(Date.now(), before.updatedAt + 1);
        const { words, chars } = countText(content);
        const optimistic: NoteSummary = {
            ...before,
            ...(title !== undefined ? { title: title.slice(0, LIMITS.titleMaxLength) } : {}),
            excerpt: deriveExcerpt(content),
            tags: extractTags(content),
            wordCount: words,
            charCount: chars,
            updatedAt,
        };
        set((state) => ({
            notes: { ...state.notes, [id]: optimistic },
            contents: { ...state.contents, [id]: content },
        }));
        scheduleShellSave(get);
        void localDb.setContent(id, { content, rev: before.rev, updatedAt });
        return enqueueNoteWrite(id, async () => {
            if (!(await noteOutbox.saveDirtyBeforeDestructiveMutation(id))) {
                restoreVersionSnapshot(id, optimistic, before, content, beforeContent, set, get);
                return false;
            }
            try {
                const saved = await api.notes.restoreVersion(id, versionId);
                adoptNote(saved, set, get);
                useUi.getState().toast({ title: t("workspace.restored_to_selected_version"), tone: 'success' });
                return true;
            }
            catch (err) {
                restoreVersionSnapshot(id, optimistic, before, content, beforeContent, set, get);
                toastError(err, t("common.restore_failed"));
                return false;
            }
        });
    },
    async purgeNote(id) {
        const before = get().notes[id];
        if (!before)
            return;
        const hadContent = hasOwnContent(get().contents, id);
        const beforeContent = get().contents[id];
        const workspaceBefore = captureWorkspaceState();
        const wasOpen = workspaceContainsNote(id);
        markNotesOptimisticallyPurged([id], set, get);
        await enqueueNoteWrite(id, async () => {
            if (!(await noteOutbox.saveDirtyBeforeDestructiveMutation(id))) {
                restoreOptimisticallyPurgedNotes([{ note: before, content: beforeContent, hadContent }], set, get);
                if (wasOpen)
                    restoreWorkspaceState(workspaceBefore);
                useUi.getState().toast({
                    title: t("notes.permanent_deletion_was_canceled_because_the_note_body_is_not_safely_sync"),
                    tone: 'warning',
                });
                return;
            }
            try {
                const result = await api.notes.purge(id);
                discardNoteRuntimeState(id, result.cursor);
                set((s) => {
                    const notes = { ...s.notes };
                    const contents = { ...s.contents };
                    delete notes[id];
                    delete contents[id];
                    return { notes, contents };
                });
                scheduleShellSave(get);
                void localDb.dropContent(id);
            }
            catch (err) {
                restoreOptimisticallyPurgedNotes([{ note: before, content: beforeContent, hadContent }], set, get);
                if (wasOpen)
                    restoreWorkspaceState(workspaceBefore);
                toastError(err, t("notes.permanent_deletion_failed"));
            }
        });
    },
    async emptyTrash() {
        const snapshots = Object.values(get().notes)
            .filter((note) => note.deletedAt !== null)
            .map((note) => ({
            note,
            content: get().contents[note.id],
            hadContent: hasOwnContent(get().contents, note.id),
        }));
        if (!snapshots.length)
            return 0;
        const workspaceBefore = captureWorkspaceState();
        const ids = snapshots.map((snapshot) => snapshot.note.id);
        markNotesOptimisticallyPurged(ids, set, get);
        for (const id of ids) {
            if (!(await noteOutbox.saveDirtyBeforeDestructiveMutation(id))) {
                restoreOptimisticallyPurgedNotes(snapshots, set, get);
                restoreWorkspaceState(workspaceBefore);
                useUi.getState().toast({
                    title: t("notes.permanent_deletion_was_canceled_because_the_note_body_is_not_safely_sync"),
                    tone: 'warning',
                });
                return null;
            }
        }
        try {
            const result = await api.notes.emptyTrash();
            for (const id of ids) {
                discardNoteRuntimeState(id);
                void localDb.dropContent(id);
            }
            void get().pull().catch(() => { });
            return result.purged;
        }
        catch (err) {
            restoreOptimisticallyPurgedNotes(snapshots, set, get);
            restoreWorkspaceState(workspaceBefore);
            toastError(err, t("notes.clearing_failed"));
            return null;
        }
    },
    async duplicateNote(id) {
        const source = get().notes[id];
        if (!source)
            return;
        const copyId = newLocalEntityId();
        const now = Date.now();
        const hasContent = hasOwnContent(get().contents, id);
        const optimistic: NoteSummary = {
            ...source,
            id: copyId,
            title: duplicateNoteTitle(source.title, LIMITS.titleMaxLength),
            isPinned: false,
            isStarred: false,
            rev: 1,
            position: now,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
        };
        set((state) => ({
            notes: { ...state.notes, [copyId]: optimistic },
            contents: hasContent ? { ...state.contents, [copyId]: state.contents[id]! } : state.contents,
        }));
        scheduleShellSave(get);
        if (hasContent) {
            void localDb.setContent(copyId, {
                content: get().contents[id]!,
                rev: 1,
                updatedAt: now,
            });
            useUi.getState().setActiveNote(copyId);
        }
        const request = enqueueNoteWrite(id, async () => {
            if (!(await noteOutbox.saveDirtyBeforeDestructiveMutation(id))) {
                throw new Error(t("notes.the_note_body_is_not_safely_synced_so_a_complete_copy_cannot_be_created"));
            }
            return api.notes.duplicate(id, { id: copyId });
        });
        pendingNoteCreates.set(copyId, request);
        try {
            const note = await request;
            adoptNote(note, set, get);
            useUi.getState().setActiveNote(note.id);
        }
        catch (err) {
            if (!noteOutbox.hasPending(copyId)) {
                set((state) => {
                    const notes = { ...state.notes };
                    const contents = { ...state.contents };
                    delete notes[copyId];
                    delete contents[copyId];
                    return { notes, contents };
                });
                void localDb.dropContent(copyId);
                if (useUi.getState().activeNoteId === copyId)
                    useUi.getState().setActiveNote(id);
                scheduleShellSave(get);
            }
            toastError(err, t("notes.failed_to_create_copy"));
        }
        finally {
            if (pendingNoteCreates.get(copyId) === request)
                pendingNoteCreates.delete(copyId);
        }
    },
    ...folderActions.actions,
    async refreshTags() {
        const sequence = ++tagRefreshSequence;
        const generation = tagStateGeneration;
        try {
            const { tags } = await api.tags.list();
            let changed = false;
            set((state) => {
                if (sequence !== tagRefreshSequence || generation !== tagStateGeneration)
                    return state;
                const next = reconcileList(state.tags, tags, tagEqual);
                if (next === state.tags)
                    return state;
                tagStateGeneration++;
                changed = true;
                return { tags: next };
            });
            if (changed)
                scheduleShellSave(get);
        }
        catch (error) {
            throw error;
        }
    },
    replayPending() {
        return noteOutbox.replayOutbox();
    },
    setOnline(online) {
        set({ online });
        if (online) {
            void get()
                .pull()
                .catch(() => { })
                .then(() => noteOutbox.replayOutbox())
                .catch(() => { });
        }
    },
}));

type TagCacheState = Pick<NotesState, 'notes' | 'tags'>;

export function setOptimisticTagCache(update: (state: NotesState) => Partial<TagCacheState>) {
    tagStateGeneration++;
    useNotes.setState((state) => update(state));
}

function scheduleSummaryDerivation(id: string, content: string, updatedAt: number, set: SetNotesState, get: () => NotesState): void {
    const existing = pendingSummaryDerivations.get(id);
    if (existing)
        window.clearTimeout(existing.timer);
    const pending: PendingSummaryDerivation = {
        content,
        updatedAt,
        set,
        get,
        timer: 0,
    };
    pending.timer = window.setTimeout(() => commitPendingSummaryDerivation(id), SUMMARY_DERIVE_DELAY_MS);
    pendingSummaryDerivations.set(id, pending);
}
function commitAllPendingSummaryDerivations(): void {
    for (const id of [...pendingSummaryDerivations.keys()])
        commitPendingSummaryDerivation(id);
}
function commitPendingSummaryDerivation(id: string): void {
    const pending = pendingSummaryDerivations.get(id);
    if (!pending)
        return;
    window.clearTimeout(pending.timer);
    pendingSummaryDerivations.delete(id);
    let shellChanged = false;
    pending.set((state) => {
        const summary = state.notes[id];
        if (!summary || state.contents[id] !== pending.content)
            return state;
        const excerpt = deriveExcerpt(pending.content);
        const { words, chars } = countText(pending.content);
        const extractedTags = extractTags(pending.content);
        const tags = equalStringArrays(summary.tags, extractedTags) ? summary.tags : extractedTags;
        if (summary.excerpt === excerpt &&
            summary.wordCount === words &&
            summary.charCount === chars &&
            summary.tags === tags &&
            summary.updatedAt === pending.updatedAt) {
            return state;
        }
        shellChanged = true;
        return {
            notes: {
                ...state.notes,
                [id]: {
                    ...summary,
                    excerpt,
                    wordCount: words,
                    charCount: chars,
                    tags,
                    updatedAt: pending.updatedAt,
                },
            },
        };
    });
    if (shellChanged)
        scheduleShellSave(pending.get);
}
function equalStringArrays(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}
function normalizeNoteSummaryTags(note: NoteSummary): NoteSummary {
    const tags = sortTagNames(note.tags);
    return equalStringArrays(note.tags, tags) ? note : { ...note, tags };
}
function enqueueNoteWrite<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = noteWriteTails.get(id) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(() => undefined, () => undefined);
    noteWriteTails.set(id, tail);
    void tail.then(() => {
        if (noteWriteTails.get(id) === tail)
            noteWriteTails.delete(id);
    });
    return result;
}
function compactOptimisticPatch(patch: OptimisticNotePatch): OptimisticNotePatch {
    const compact: OptimisticNotePatch = {};
    for (const key of ['folderId', 'isPinned', 'isStarred', 'isArchived', 'deletedAt', 'updatedAt'] as const) {
        if (patch[key] !== undefined)
            Object.assign(compact, { [key]: patch[key] });
    }
    return compact;
}
function beginNoteMutation(id: string, patch: OptimisticNotePatch, set: SetNotesState, get: () => NotesState): PendingNoteMutation | null {
    const before = get().notes[id];
    if (!before || !Object.keys(patch).length)
        return null;
    const mutation: PendingNoteMutation = { patch, before };
    const pending = pendingNoteMutations.get(id);
    if (pending)
        pending.push(mutation);
    else
        pendingNoteMutations.set(id, [mutation]);
    set((state) => {
        const current = state.notes[id];
        return current
            ? { notes: { ...state.notes, [id]: { ...current, ...patch } } }
            : state;
    });
    scheduleShellSave(get);
    return mutation;
}
function finishNoteMutation(id: string, mutation: PendingNoteMutation): void {
    const pending = pendingNoteMutations.get(id);
    if (!pending)
        return;
    const index = pending.indexOf(mutation);
    if (index >= 0)
        pending.splice(index, 1);
    if (!pending.length)
        pendingNoteMutations.delete(id);
}
function applyPendingNoteMutations(id: string, summary: NoteSummary): NoteSummary {
    const pending = pendingNoteMutations.get(id);
    if (!pending?.length)
        return summary;
    return pending.reduce<NoteSummary>((current, mutation) => ({ ...current, ...mutation.patch }), summary);
}
function rollbackNoteMutation(id: string, mutation: PendingNoteMutation, set: SetNotesState, get: () => NotesState): void {
    let changed = false;
    set((state) => {
        const current = state.notes[id];
        if (!current)
            return state;
        const reverted: NoteSummary = { ...current };
        for (const key of Object.keys(mutation.patch) as (keyof OptimisticNotePatch)[]) {
            Object.assign(reverted, { [key]: mutation.before[key] });
        }
        const next = applyPendingNoteMutations(id, reverted);
        if (noteSummaryEqual(current, next))
            return state;
        changed = true;
        return { notes: { ...state.notes, [id]: next } };
    });
    if (changed)
        scheduleShellSave(get);
}
async function recoverNoteMutation(id: string, mutation: PendingNoteMutation, err: unknown, set: SetNotesState, get: () => NotesState): Promise<void> {
    finishNoteMutation(id, mutation);
    const server = err instanceof ApiError && err.isConflict
        ? (err.details as { server?: Note } | undefined)?.server
        : undefined;
    if (server) {
        adoptNote(server, set, get);
        return;
    }
    if (err instanceof ApiError && err.isAuth) {
        rollbackNoteMutation(id, mutation, set, get);
        location.reload();
        return;
    }
    if (!(err instanceof ApiError && err.isOffline)) {
        try {
            adoptNote(await api.notes.get(id), set, get);
            return;
        }
        catch {
        }
    }
    else {
        set({ online: false });
    }
    rollbackNoteMutation(id, mutation, set, get);
}
function markNotesOptimisticallyPurged(ids: string[], set: SetNotesState, get: () => NotesState): void {
    const idSet = new Set(ids);
    for (const id of ids) {
        purgedNoteIds.set(id, null);
        noteRequestEpochs.set(id, (noteRequestEpochs.get(id) ?? 0) + 1);
    }
    set((state) => {
        const notes = { ...state.notes };
        const contents = { ...state.contents };
        for (const id of ids) {
            delete notes[id];
            delete contents[id];
        }
        return { notes, contents };
    });
    for (const id of idSet)
        useUi.getState().removeWorkspaceNote(id);
    scheduleShellSave(get);
}
function restoreOptimisticallyPurgedNotes(snapshots: Array<{
    note: NoteSummary;
    content: string | undefined;
    hadContent: boolean;
}>, set: SetNotesState, get: () => NotesState): void {
    for (const snapshot of snapshots)
        purgedNoteIds.delete(snapshot.note.id);
    set((state) => {
        const notes = { ...state.notes };
        const contents = { ...state.contents };
        for (const snapshot of snapshots) {
            notes[snapshot.note.id] = applyPendingNoteMutations(snapshot.note.id, snapshot.note);
            if (snapshot.hadContent)
                contents[snapshot.note.id] = snapshot.content!;
        }
        return { notes, contents };
    });
    scheduleShellSave(get);
}
function restoreVersionSnapshot(id: string, optimistic: NoteSummary, before: NoteSummary, optimisticContent: string, beforeContent: string, set: SetNotesState, get: () => NotesState): void {
    let restored = false;
    set((state) => {
        const current = state.notes[id];
        if (!current || !noteSummaryEqual(current, optimistic) || state.contents[id] !== optimisticContent)
            return state;
        restored = true;
        return {
            notes: { ...state.notes, [id]: applyPendingNoteMutations(id, before) },
            contents: { ...state.contents, [id]: beforeContent },
        };
    });
    if (!restored)
        return;
    scheduleShellSave(get);
    void localDb.setContent(id, { content: beforeContent, rev: before.rev, updatedAt: before.updatedAt });
}
function discardNoteRuntimeState(id: string, tombstoneCursor?: number | null): void {
    noteRequestEpochs.set(id, (noteRequestEpochs.get(id) ?? 0) + 1);
    if (tombstoneCursor !== undefined)
        purgedNoteIds.set(id, tombstoneCursor);
    if (purgedNoteIds.size > 1000) {
        const oldest = purgedNoteIds.keys().next().value as string | undefined;
        if (oldest)
            purgedNoteIds.delete(oldest);
    }
    noteOutbox.discardDraft(id);
    validatedRevisions.delete(id);
    noteRequests.delete(id);
    pendingNoteMutations.delete(id);
    const pendingDerivation = pendingSummaryDerivations.get(id);
    if (pendingDerivation)
        window.clearTimeout(pendingDerivation.timer);
    pendingSummaryDerivations.delete(id);
    for (const pane of ['primary', 'secondary'] as const) {
        if (latestRequestedNoteIds[pane] === id)
            latestRequestedNoteIds[pane] = null;
    }
}
function adoptNote(note: Note | NoteSummary, set: SetNotesState, get: () => NotesState): void {
    if (purgedNoteIds.has(note.id))
        return;
    if ((get().notes[note.id]?.rev ?? 0) > note.rev)
        return;
    const hasContent = 'content' in note;
    const incomingSummary = stripContent(note);
    const acceptContent = hasContent && !noteOutbox.hasPending(note.id);
    let shellChanged = false;
    set((state) => {
        const currentSummary = state.notes[note.id];
        const reconciled = applyPendingNoteMutations(note.id, mergeDirtySummary(currentSummary, incomingSummary));
        const nextSummary = currentSummary && noteSummaryEqual(currentSummary, reconciled)
            ? currentSummary
            : reconciled;
        const nextContent = acceptContent ? (note as Note).content : state.contents[note.id];
        const summaryChanged = currentSummary !== nextSummary;
        const contentChanged = acceptContent && state.contents[note.id] !== nextContent;
        const nextSaveStatus = noteOutbox.hasPendingWrites() ? state.saveStatus : 'synced';
        const statusChanged = state.saveStatus !== nextSaveStatus;
        shellChanged = summaryChanged;
        if (!summaryChanged && !contentChanged && !statusChanged)
            return state;
        return {
            notes: summaryChanged ? { ...state.notes, [note.id]: nextSummary } : state.notes,
            contents: contentChanged ? { ...state.contents, [note.id]: nextContent! } : state.contents,
            saveStatus: nextSaveStatus,
        };
    });
    if (acceptContent) {
        void localDb.setContent(note.id, {
            content: (note as Note).content,
            rev: note.rev,
            updatedAt: note.updatedAt,
        });
    }
    if (shellChanged)
        scheduleShellSave(get);
}
function stripContent(note: Note | NoteSummary): NoteSummary {
    const { content: _content, ...summary } = note as Note;
    return summary;
}
function requestNote(id: string): Promise<Note> {
    const pending = noteRequests.get(id);
    if (pending)
        return pending;
    const epoch = noteRequestEpochs.get(id) ?? 0;
    const request = api.notes.get(id).then((note) => {
        if ((noteRequestEpochs.get(id) ?? 0) !== epoch)
            throw STALE_NOTE_REQUEST;
        return note;
    }).finally(() => {
        if (noteRequests.get(id) === request)
            noteRequests.delete(id);
    });
    noteRequests.set(id, request);
    return request;
}
function revalidateNote(id: string, rev: number, set: SetNotesState, get: () => NotesState): void {
    if (noteOutbox.hasPending(id) || validatedRevisions.get(id) === rev)
        return;
    validatedRevisions.set(id, rev);
    void requestNote(id)
        .then((note) => {
        validatedRevisions.set(id, note.rev);
        adoptNote(note, set, get);
    })
        .catch(() => {
        if (validatedRevisions.get(id) === rev)
            validatedRevisions.delete(id);
    });
}
function noteSummaryEqual(a: NoteSummary, b: NoteSummary): boolean {
    return (a.id === b.id &&
        a.title === b.title &&
        a.excerpt === b.excerpt &&
        a.folderId === b.folderId &&
        a.isPinned === b.isPinned &&
        a.isStarred === b.isStarred &&
        a.isArchived === b.isArchived &&
        a.wordCount === b.wordCount &&
        a.charCount === b.charCount &&
        a.rev === b.rev &&
        a.position === b.position &&
        a.createdAt === b.createdAt &&
        a.updatedAt === b.updatedAt &&
        a.deletedAt === b.deletedAt &&
        a.tags.length === b.tags.length &&
        a.tags.every((tag, index) => tag === b.tags[index]));
}
function reconcileNotes(current: Record<string, NoteSummary>, incoming: NoteSummary[], deletions: {
    entity: string;
    id: string;
}[], full: boolean): Record<string, NoteSummary> {
    if (full) {
        const next: Record<string, NoteSummary> = {};
        let unchanged = Object.keys(current).length === incoming.length;
        for (const remote of incoming) {
            if (purgedNoteIds.has(remote.id)) {
                unchanged = false;
                continue;
            }
            const candidate = reconcileRemoteSummary(current[remote.id], remote);
            const existing = current[remote.id];
            const note = existing && noteSummaryEqual(existing, candidate) ? existing : candidate;
            next[note.id] = note;
            if (existing !== note)
                unchanged = false;
        }
        for (const [id, note] of Object.entries(current)) {
            if ((noteOutbox.hasPending(id) || pendingNoteMutations.has(id) || pendingNoteCreates.has(id)) && !next[id])
                next[id] = note;
        }
        return unchanged ? current : next;
    }
    let next = current;
    const ensureCopy = () => {
        if (next === current)
            next = { ...current };
    };
    for (const remote of incoming) {
        if (purgedNoteIds.has(remote.id))
            continue;
        const candidate = reconcileRemoteSummary(current[remote.id], remote);
        const existing = current[remote.id];
        if (existing && noteSummaryEqual(existing, candidate))
            continue;
        ensureCopy();
        next[remote.id] = candidate;
    }
    for (const deletion of deletions) {
        if (deletion.entity !== 'note' || !next[deletion.id] || noteOutbox.hasPending(deletion.id) || pendingNoteMutations.has(deletion.id) || pendingNoteCreates.has(deletion.id))
            continue;
        ensureCopy();
        delete next[deletion.id];
    }
    return next;
}
function reconcileRemoteSummary(current: NoteSummary | undefined, incoming: NoteSummary): NoteSummary {
    if (current && incoming.rev > current.rev && !noteOutbox.hasPending(incoming.id) &&
        hasOwnContent(useNotes.getState().contents, incoming.id))
        return applyPendingNoteMutations(incoming.id, current);
    const base = current && current.rev > incoming.rev
        ? current
        : mergeDirtySummary(current, incoming);
    return applyPendingNoteMutations(incoming.id, base);
}
function mergeDirtySummary(current: NoteSummary | undefined, incoming: NoteSummary): NoteSummary {
    const pending = noteOutbox.pending(incoming.id);
    if (!current || !pending)
        return incoming;
    return {
        ...incoming,
        title: current.title,
        excerpt: current.excerpt,
        tags: current.tags,
        wordCount: current.wordCount,
        charCount: current.charCount,
        rev: pending.rev,
        updatedAt: current.updatedAt,
    };
}
function tagEqual(a: Tag, b: Tag): boolean {
    return (a.id === b.id &&
        a.name === b.name &&
        a.color === b.color &&
        a.count === b.count &&
        a.createdAt === b.createdAt);
}
function currentFolderId(): string | null {
    const ui = useUi.getState();
    return ui.view === 'folder' ? ui.folderId : null;
}
export function createContextualNote(input?: {
    title?: string;
    content?: string;
    open?: boolean;
}): Promise<string | null> {
    const ui = useUi.getState();
    if (ui.view === 'trash' || ui.view === 'archived') {
        ui.openView('all');
        return useNotes.getState().createNote(input);
    }
    return useNotes.getState().createNote({
        ...input,
        ...(ui.view === 'folder' ? { folderId: ui.folderId } : {}),
        ...(ui.view === 'tag' && ui.tag && input?.content === undefined ? { content: `#${ui.tag}\n\n` } : {}),
        ...(ui.view === 'starred' ? { isStarred: true } : {}),
    });
}
export function createContextualDrawing(): Promise<string | null> {
    const { view, tag } = useUi.getState();
    const metadata = view === 'tag' && tag ? `---\ntags: [${JSON.stringify(tag)}]\n---\n\n` : '';
    return createContextualNote({ title: t('drawing.untitled_note'), content: `${metadata}${EMPTY_DRAWING_NOTE}` });
}
function toastError(err: unknown, fallback: string): void {
    useUi.getState().toast({
        title: fallback,
        description: err instanceof ApiError ? err.message : String(err),
        tone: 'danger',
    });
}
function captureWorkspaceState() {
    const ui = useUi.getState();
    return {
        activeNoteId: ui.activeNoteId,
        workspacePrimaryNoteId: ui.workspacePrimaryNoteId,
        workspaceSecondaryNoteId: ui.workspaceSecondaryNoteId,
        activeWorkspacePane: ui.activeWorkspacePane,
        selectedIds: ui.selectedIds,
        recentNoteIds: ui.recentNoteIds,
        mobilePane: ui.mobilePane,
    };
}

function workspaceContainsNote(id: string): boolean {
    const ui = useUi.getState();
    return ui.activeNoteId === id ||
        ui.workspacePrimaryNoteId === id ||
        ui.workspaceSecondaryNoteId === id;
}

function restoreWorkspaceState(snapshot: ReturnType<typeof captureWorkspaceState>): void {
    useUi.setState(snapshot);
}
