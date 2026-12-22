import { LIMITS } from '@shared/constants';
import { duplicateNoteTitle } from '@shared/text-utils';
import type { Note } from '@shared/types';
import { api, ApiError, CLIENT_ID } from '../lib/api';
import { localDb, publishBroadcast, type BroadcastPayload, type CachedNoteContent, type OutboxItem } from '../lib/db';
import { t } from '../lib/i18n';
import { hasOwnContent, scheduleShellSave } from './note-cache';
import { newLocalEntityId } from './note-id';
import type { GetNotesState, SetNotesState } from './notes-state';
import { useSession } from './session';
import { useUi, type WorkspacePane } from './ui';

interface NoteOutboxOptions {
    get: GetNotesState;
    set: SetNotesState;
    adoptNote: (note: Note) => void;
    discardNoteRuntimeState: (id: string, cursor: number | null) => void;
    invalidateRevision: (id: string) => void;
    getPendingCreate: (id: string) => Promise<Note> | undefined;
    deriveSummary: (id: string, content: string, updatedAt: number) => void;
    flushSummaries: () => void;
}

export function createNoteOutbox(options: NoteOutboxOptions) {
    const { get, set, adoptNote, discardNoteRuntimeState, invalidateRevision, getPendingCreate, deriveSummary, flushSummaries } = options;
    let saveTimer: number | undefined;

    let outboxReplayPromise: Promise<void> | null = null;

    interface DirtyNoteWrite {
        title?: string;
        content: string;
        contentDirty: boolean;
        rev: number;
        writeId: string;
        queueId: string;
        dependsOnWriteId?: string;
        updatedAt: number;
        persisted: Promise<boolean>;
    }
    const dirty = new Map<string, DirtyNoteWrite>();
    const uncommittedNoteWrites = new Map<string, Promise<boolean>>();

    const inheritedOutboxWrites = new Map<string, string>();
    type RecoveryResult = Pick<
        Extract<BroadcastPayload, { type: 'outbox-result' }>,
        'outcome' | 'recoveryReason' | 'rev' | 'updatedAt' | 'copyId'
    >;

    const recoveredOutboxWrites = new Map<string, RecoveryResult>();

    function restoreCachedDraft(id: string, cached: CachedNoteContent, writeId: string, outbox: OutboxItem[]) {
        let visibleContent = cached.content;
        let visibleTitle: string | undefined;
        let visibleRev = cached.rev;
        let foreignPending = false;
        const existing = outbox.find((item) => item.writeId === writeId && item.noteId === id);
        const currentId = outboxId(id);
        const existingContent = existing?.payload.content;
        const existingTitle = existing?.payload.title;
        const existingRev = existing?.payload.rev;
        const validExisting = existing &&
            typeof existingContent === 'string' &&
            Number.isInteger(existingRev) &&
            (existingRev as number) >= 1;
        if (validExisting) {
            visibleContent = existingContent as string;
            visibleRev = existingRev as number;
            visibleTitle = typeof existingTitle === 'string' ? existingTitle : undefined;
            if (existing.clientId === CLIENT_ID) {
                inheritedOutboxWrites.delete(id);
                dirty.set(id, {
                    ...(typeof existingTitle === 'string' ? { title: existingTitle } : {}),
                    content: visibleContent,
                    contentDirty: existing.payload.contentDirty !== false,
                    rev: existingRev as number,
                    writeId: existing.writeId,
                    queueId: existing.id,
                    dependsOnWriteId: existing.dependsOnWriteId,
                    updatedAt: cached.updatedAt,
                    persisted: Promise.resolve(true),
                });
            }
            else {
                inheritedOutboxWrites.set(id, existing.writeId);
                foreignPending = true;
            }
        }
        else {
            inheritedOutboxWrites.delete(id);
            const recoveredTitle = cached.pendingTitle;
            const recoveredContentDirty = cached.contentDirty !== false;
            visibleTitle = recoveredTitle;
            const queueId = outbox.some((item) => item.id === currentId)
                ? `patch-recovery:${CLIENT_ID}:${id}:${writeId}`
                : currentId;
            const persisted = localDb.enqueueOutbox({
                id: queueId,
                clientId: CLIENT_ID,
                writeId,
                noteId: id,
                payload: {
                    content: cached.content,
                    contentDirty: recoveredContentDirty,
                    rev: cached.rev,
                    ...(recoveredTitle !== undefined ? { title: recoveredTitle } : {}),
                },
                attempts: 0,
                createdAt: cached.updatedAt,
            }).then(async () => {
                if (existing)
                    await localDb.completeOutboxItem(existing.id, existing.writeId).catch(() => { });
                return true;
            }, () => false);
            dirty.set(id, {
                ...(recoveredTitle !== undefined ? { title: recoveredTitle } : {}),
                content: cached.content,
                contentDirty: recoveredContentDirty,
                rev: cached.rev,
                writeId,
                queueId,
                updatedAt: cached.updatedAt,
                persisted,
            });
            void persisted.then((durable) => {
                if (!durable) {
                    useUi.getState().toast({
                        title: t("notes.the_browser_could_not_save_your_offline_changes"),
                        description: t("notes.keep_this_page_open_and_reconnect_as_soon_as_possible_closing_it_may_mak"),
                        tone: 'danger',
                        duration: 12_000,
                    });
                }
            });
        }
        set({ pendingCount: pendingNoteCount(outbox) });
        return { content: visibleContent, title: visibleTitle, rev: visibleRev, foreign: foreignPending };
    }

    async function flush(options?: { immediate?: boolean }): Promise<void> {
        flushSummaries();
        if (options?.immediate)
            window.clearTimeout(saveTimer);
        if (dirty.size)
            set((state) => ({ saveStatus: state.online ? 'saving' : 'offline' }));
        await replayOutbox();
        flushSummaries();
        const remaining = await localDb.getOutbox();
        const pendingCount = pendingNoteCount(remaining);
        set((state) => ({
            saveStatus: pendingCount ? (state.online ? 'dirty' : 'offline') : 'synced',
            pendingCount,
        }));
    }

    function warnAboutUncommittedNotes(event: BeforeUnloadEvent): void {
        if (useSession.getState().status === 'anonymous')
            return;
        event.preventDefault();
        event.returnValue = true;
    }
    function clearUncommittedNoteWrite(id: string): void {
        if (uncommittedNoteWrites.delete(id) && !uncommittedNoteWrites.size)
            window.removeEventListener('beforeunload', warnAboutUncommittedNotes);
    }
    function trackUncommittedNoteWrite(id: string, persisted: Promise<boolean>): void {
        if (!uncommittedNoteWrites.size)
            window.addEventListener('beforeunload', warnAboutUncommittedNotes);
        uncommittedNoteWrites.set(id, persisted);
        void persisted.then((durable) => {
            if (durable && uncommittedNoteWrites.get(id) === persisted)
                clearUncommittedNoteWrite(id);
        });
    }
    function dropDirtyNoteWrite(id: string): void {
        dirty.delete(id);
        clearUncommittedNoteWrite(id);
    }
    function cachedDirtyContent(pending: Omit<DirtyNoteWrite, 'persisted'>): CachedNoteContent {
        return {
            content: pending.content,
            contentDirty: pending.contentDirty,
            ...(pending.title !== undefined ? { pendingTitle: pending.title } : {}),
            rev: pending.rev,
            updatedAt: pending.updatedAt,
            writeId: pending.writeId,
        };
    }
    function stageNoteTextWrite(id: string, content: string, title: string | undefined): void {
        const state = get();
        const summary = state.notes[id];
        if (!summary || !hasOwnContent(state.contents, id))
            return;
        const previousDirty = dirty.get(id);
        const writeId = newLocalWriteId();
        const queueId = previousDirty?.queueId ?? outboxId(id);
        const dependsOnWriteId = previousDirty?.dependsOnWriteId ?? inheritedOutboxWrites.get(id);
        const updatedAt = previousDirty?.updatedAt ?? Math.max(Date.now(), summary.updatedAt + 1);
        const contentChanged = state.contents[id] !== content;
        const contentDirty = previousDirty?.contentDirty === true || contentChanged;
        const pending = {
            content,
            contentDirty,
            rev: previousDirty?.rev ?? summary.rev,
            ...(title !== undefined ? { title } : {}),
            writeId,
            queueId,
            dependsOnWriteId,
            updatedAt,
        };
        const persisted = localDb.enqueueOutbox(
            dirtyOutboxItem(id, pending, Date.now()),
            cachedDirtyContent(pending),
        ).then(() => true, () => false);
        dirty.set(id, { ...pending, persisted });
        trackUncommittedNoteWrite(id, persisted);
        const titleChanged = title !== undefined && summary.title !== title;
        set((current) => ({
            notes: titleChanged
                ? { ...current.notes, [id]: { ...current.notes[id]!, title, updatedAt } }
                : current.notes,
            contents: contentChanged ? { ...current.contents, [id]: content } : current.contents,
            saveStatus: 'dirty',
            pendingCount: Math.max(current.pendingCount, dirty.size),
        }));
        if (contentChanged)
            deriveSummary(id, content, updatedAt);
        if (titleChanged)
            scheduleShellSave(get);
        const delay = Math.max(100, useSession.getState().settings.editor.autoSaveDelay);
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => void get().flush(), delay);
    }

    function advanceDirtyRevision(id: string, expectedRev: number, nextRev: number): void {
        const pending = dirty.get(id);
        if (!pending || pending.rev !== expectedRev)
            return;
        const persisted = pending.persisted.then(async (durable) => {
            if (!durable)
                return false;
            try {
                await localDb.updateOutboxRevision(pending.queueId, pending.writeId, nextRev);
                return true;
            }
            catch {
                return false;
            }
        });
        dirty.set(id, { ...pending, rev: nextRev, dependsOnWriteId: undefined, persisted });
        const summary = get().notes[id];
        void localDb.setContent(id, {
            content: pending.content,
            contentDirty: pending.contentDirty,
            ...(pending.title !== undefined ? { pendingTitle: pending.title } : {}),
            rev: nextRev,
            updatedAt: summary?.updatedAt ?? Date.now(),
            writeId: pending.writeId,
        });
    }
    async function advanceDependentOutboxWrites(
        id: string,
        sourceWriteId: string,
        expectedRev: number,
        nextRev: number,
        notifyTabs: boolean,
        visibleBatch?: OutboxItem[],
    ): Promise<void> {
        if (!Number.isInteger(expectedRev) || !Number.isInteger(nextRev) || nextRev <= expectedRev)
            return;
        if (inheritedOutboxWrites.get(id) === sourceWriteId)
            inheritedOutboxWrites.delete(id);
        await localDb.advanceOutboxDependents(id, sourceWriteId, expectedRev, nextRev).catch(() => { });
        if (visibleBatch) {
            for (const item of visibleBatch) {
                if (item.noteId !== id ||
                    item.dependsOnWriteId !== sourceWriteId ||
                    item.payload.rev !== expectedRev)
                    continue;
                item.dependsOnWriteId = undefined;
                item.payload = { ...item.payload, rev: nextRev };
            }
        }
        const pending = dirty.get(id);
        if (pending?.dependsOnWriteId === sourceWriteId && pending.rev === expectedRev)
            advanceDirtyRevision(id, expectedRev, nextRev);
        if (notifyTabs) {
            publishBroadcast({
                type: 'outbox-base-advanced',
                clientId: CLIENT_ID,
                noteId: id,
                writeId: sourceWriteId,
                expectedRev,
                nextRev,
            });
        }
    }
    async function saveDirtyBeforeDestructiveMutation(id: string): Promise<boolean> {
        await get().flush({ immediate: true });
        if (dirty.has(id)) {
            set((state) => ({ saveStatus: state.online ? 'dirty' : 'offline' }));
            return false;
        }
        const remaining = await localDb.getOutbox();
        return !remaining.some((item) => item.noteId === id);
    }

    async function settleSavedPatch(id: string, writeId: string, saved: Note): Promise<void> {
        const latest = dirty.get(id);
        if (latest && latest.writeId !== writeId) {
            advanceDirtyRevision(id, latest.rev, saved.rev);
            await dirty.get(id)?.persisted;
            adoptNote(saved);
            return;
        }
        dropDirtyNoteWrite(id);
        adoptNote(saved);
    }

    function workspacePaneForNote(id: string): WorkspacePane | null {
        const ui = useUi.getState();
        if (ui.workspaceSecondaryNoteId) {
            if (ui.workspacePrimaryNoteId === id && ui.workspaceSecondaryNoteId === id)
                return ui.activeWorkspacePane;
            if (ui.workspacePrimaryNoteId === id)
                return 'primary';
            if (ui.workspaceSecondaryNoteId === id)
                return 'secondary';
        }
        return ui.activeNoteId === id ? 'primary' : null;
    }

    function deletionCursorFrom(err: ApiError): number | null {
        const value = (err.details as { deletionCursor?: unknown } | undefined)?.deletionCursor;
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
    }
    function outboxId(noteId: string): string {
        return `patch:${CLIENT_ID}:${noteId}`;
    }
    function newLocalWriteId(): string {
        return typeof crypto !== 'undefined' && 'randomUUID' in crypto
            ? crypto.randomUUID()
            : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    }
    function outboxAttemptKey(item: OutboxItem): string {
        return `${item.id}\u0000${item.writeId}`;
    }
    function replayAttemptKey(item: OutboxItem): string {
        return `${outboxAttemptKey(item)}\u0000${String(item.payload.rev)}`;
    }
    function dirtyOutboxItem(noteId: string, pending: Omit<DirtyNoteWrite, 'persisted'>, createdAt = pending.updatedAt): OutboxItem {
        return {
            id: pending.queueId,
            clientId: CLIENT_ID,
            writeId: pending.writeId,
            dependsOnWriteId: pending.dependsOnWriteId,
            noteId,
            payload: {
                content: pending.content,
                contentDirty: pending.contentDirty,
                rev: pending.rev,
                ...(pending.title !== undefined ? { title: pending.title } : {}),
            },
            attempts: 0,
            createdAt,
        };
    }
    async function loadReplayOutbox(): Promise<OutboxItem[]> {
        for (let round = 0; round < 4; round++) {
            const snapshot = [...dirty.entries()];
            const durable = await Promise.all(snapshot.map(([, pending]) => pending.persisted));
            let retried = false;
            snapshot.forEach(([noteId, pending], index) => {
                if (durable[index] || dirty.get(noteId)?.writeId !== pending.writeId)
                    return;
                const needsCache = uncommittedNoteWrites.has(noteId);
                const persisted = localDb.enqueueOutbox(
                    dirtyOutboxItem(noteId, pending),
                    needsCache ? cachedDirtyContent(pending) : undefined,
                ).then(() => true, () => false);
                dirty.set(noteId, { ...pending, persisted });
                if (needsCache)
                    trackUncommittedNoteWrite(noteId, persisted);
                retried = true;
            });
            if (!retried)
                break;
        }
        const outbox = await localDb.getOutbox();
        const latestSlots = new Map([...dirty.values()].map((pending) => [pending.queueId, pending.writeId]));
        return sortOutboxForReplay(outbox.filter((item) => {
            const latestWriteId = latestSlots.get(item.id);
            return !latestWriteId || latestWriteId === item.writeId;
        }));
    }
    function sortOutboxForReplay(items: OutboxItem[]): OutboxItem[] {
        const stable = items
            .slice()
            .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
        const byWriteId = new Map(stable.map((item) => [item.writeId, item]));
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const result: OutboxItem[] = [];
        const visit = (item: OutboxItem): void => {
            if (visited.has(item.writeId))
                return;
            if (visiting.has(item.writeId)) {
                return;
            }
            visiting.add(item.writeId);
            const dependency = item.dependsOnWriteId ? byWriteId.get(item.dependsOnWriteId) : undefined;
            if (dependency)
                visit(dependency);
            visiting.delete(item.writeId);
            if (!visited.has(item.writeId)) {
                visited.add(item.writeId);
                result.push(item);
            }
        };
        for (const item of stable)
            visit(item);
        return result;
    }
    async function completeOutboxQuietly(id: string, writeId: string): Promise<boolean> {
        try {
            await localDb.completeOutboxItem(id, writeId);
            return true;
        }
        catch {
            useUi.getState().toast({
                title: t("notes.could_not_update_the_offline_queue_state"),
                description: t("notes.the_server_received_your_content_but_the_browser_could_not_update_its_lo"),
                tone: 'warning',
                duration: 12_000,
            });
            return false;
        }
    }
    function rememberRecoveredOutbox(id: string, writeId: string, result: RecoveryResult): void {
        const key = `${id}\u0000${writeId}`;
        recoveredOutboxWrites.set(key, result);
        if (recoveredOutboxWrites.size > 200) {
            const oldest = recoveredOutboxWrites.keys().next().value as string | undefined;
            if (oldest)
                recoveredOutboxWrites.delete(oldest);
        }
    }
    async function settleRecoveredOutbox(id: string, writeId: string, result: RecoveryResult): Promise<boolean> {
        rememberRecoveredOutbox(id, writeId, result);
        const completed = await completeOutboxQuietly(id, writeId);
        if (completed)
            recoveredOutboxWrites.delete(`${id}\u0000${writeId}`);
        return completed;
    }
    async function retryRecoveredOutbox(item: OutboxItem): Promise<boolean> {
        const key = outboxAttemptKey(item);
        const result = recoveredOutboxWrites.get(key);
        if (!result)
            return false;
        try {
            await localDb.completeOutboxItem(item.id, item.writeId);
            recoveredOutboxWrites.delete(key);
            publishOutboxResult(item, result);
        }
        catch {
        }
        return true;
    }
    type OutboxResult = Extract<BroadcastPayload, { type: 'outbox-result' }>;
    function publishOutboxResult(item: OutboxItem, result: Pick<OutboxResult, 'outcome' | 'recoveryReason' | 'rev' | 'updatedAt' | 'savedTitle' | 'savedNote' | 'copyId'>): void {
        if (!item.clientId || item.clientId === CLIENT_ID)
            return;
        publishBroadcast({
            type: 'outbox-result',
            clientId: CLIENT_ID,
            targetClientId: item.clientId,
            noteId: item.noteId,
            writeId: item.writeId,
            ...result,
        });
    }
    function showOfflineRecoveryToast(copyId: string, conflict: boolean): void {
        useUi.getState().toast({
            title: conflict
                ? t("notes.offline_changes_conflict_with_the_remote_version")
                : t("notes.the_original_note_has_been_deleted"),
            description: conflict
                ? t("notes.your_offline_changes_were_saved_as_a_copy_the_original_note_keeps_the_re")
                : t("notes.offline_modifications_have_been_restored_as_a_new_note"),
            tone: 'warning',
            duration: 9000,
            action: {
                label: conflict ? t("notes.open_a_copy") : t("common.open"),
                run: () => void get().openNote(copyId),
            },
        });
    }
    function replayOutbox(): Promise<void> {
        if (outboxReplayPromise)
            return outboxReplayPromise;
        outboxReplayPromise = localDb.withOutboxReplayLock(CLIENT_ID, async () => {
            await replayOutboxNow();
        }).then(async (acquired) => {
            if (acquired)
                return;
            const pending = await localDb.getOutbox();
            set({ pendingCount: pendingNoteCount(pending) });
        }).finally(() => {
            outboxReplayPromise = null;
        });
        return outboxReplayPromise;
    }
    async function replayOutboxNow(): Promise<void> {
        const attempted = new Set<string>();
        let stoppedOffline = false;
        for (let round = 0; round < 20 && !stoppedOffline; round++) {
            const outbox = await loadReplayOutbox();
            const batch = outbox.filter((item) => !attempted.has(replayAttemptKey(item)));
            if (!batch.length)
                break;
            for (const item of batch) {
                attempted.add(replayAttemptKey(item));
                const pendingCreate = getPendingCreate(item.noteId);
                if (pendingCreate) {
                    try {
                        await pendingCreate;
                    }
                    catch {
                        continue;
                    }
                }
                if (await retryRecoveredOutbox(item))
                    continue;
                const currentLocal = item.clientId === CLIENT_ID ? dirty.get(item.noteId) : undefined;
                if (currentLocal?.queueId === item.id && currentLocal.writeId !== item.writeId) {
                    await currentLocal.persisted;
                    continue;
                }
                let latestLocal = item.clientId === CLIENT_ID && dirty.get(item.noteId)?.writeId === item.writeId
                    ? dirty.get(item.noteId)
                    : undefined;
                if (latestLocal)
                    await latestLocal.persisted;
                const durableRev = item.payload.rev;
                if (latestLocal && Number.isInteger(durableRev) && (durableRev as number) > latestLocal.rev) {
                    advanceDirtyRevision(item.noteId, latestLocal.rev, durableRev as number);
                    latestLocal = dirty.get(item.noteId);
                }
                const content = latestLocal?.content ?? item.payload.content;
                const contentDirty = latestLocal?.contentDirty ?? item.payload.contentDirty !== false;
                const queuedTitle = latestLocal?.title ?? item.payload.title;
                const title = typeof queuedTitle === 'string' ? queuedTitle : undefined;
                const rev = latestLocal?.rev ?? item.payload.rev;
                if (typeof content !== 'string' || !Number.isInteger(rev) || (rev as number) < 1) {
                    await localDb.markOutboxFailure(item.id, item.writeId, 'invalid offline journal payload').catch(() => { });
                    continue;
                }
                try {
                    const saved = await api.notes.patch(item.noteId, {
                        rev: rev as number,
                        ...(contentDirty ? { content } : {}),
                        ...(typeof title === 'string' ? { title } : {}),
                        ...(item.payload.preserveVersion === true ? { preserveVersion: true } : {}),
                    });
                    if (item.clientId === CLIENT_ID)
                        await settleSavedPatch(item.noteId, item.writeId, saved);
                    else
                        adoptNote(saved);
                    if (typeof title === 'string')
                        void get().pull({ force: true });
                    await advanceDependentOutboxWrites(
                        item.noteId,
                        item.writeId,
                        rev as number,
                        saved.rev,
                        true,
                        batch,
                    );
                    const completed = await completeOutboxQuietly(item.id, item.writeId);
                    if (completed) {
                        publishOutboxResult(item, {
                            outcome: 'saved',
                            rev: saved.rev,
                            updatedAt: saved.updatedAt,
                            savedTitle: saved.title,
                            ...(!contentDirty && saved.content !== content ? { savedNote: saved } : {}),
                        });
                        set({ lastSavedAt: Date.now(), online: true });
                    }
                }
                catch (err) {
                    if (err instanceof ApiError && err.isConflict) {
                        const localPending = item.clientId === CLIENT_ID ? dirty.get(item.noteId) : undefined;
                        const localContent = localPending?.content ?? content;
                        const localContentDirty = localPending?.contentDirty ?? contentDirty;
                        const localTitle = localPending?.title ?? title;
                        const server = (err.details as { server?: Note } | undefined)?.server;
                        const acknowledged = server && (!localContentDirty || server.content === localContent) &&
                            (typeof localTitle !== 'string' || server.title === localTitle)
                            ? (localPending ?? { content, writeId: item.writeId })
                            : server && (!contentDirty || server.content === content) &&
                                (typeof title !== 'string' || server.title === title)
                                ? { content, writeId: item.writeId }
                                : null;
                        if (server && acknowledged) {
                            if (item.clientId === CLIENT_ID)
                                await settleSavedPatch(item.noteId, acknowledged.writeId, server);
                            else
                                adoptNote(server);
                            await advanceDependentOutboxWrites(
                                item.noteId,
                                item.writeId,
                                rev as number,
                                server.rev,
                                true,
                                batch,
                            );
                            const completed = await completeOutboxQuietly(item.id, acknowledged.writeId);
                            if (completed) {
                                publishOutboxResult(item, {
                                    outcome: 'saved',
                                    rev: server.rev,
                                    updatedAt: server.updatedAt,
                                    savedTitle: server.title,
                                    ...(!localContentDirty && server.content !== localContent ? { savedNote: server } : {}),
                                });
                                set({ lastSavedAt: Date.now(), online: true });
                            }
                            continue;
                        }
                        if (!server) {
                            await localDb.markOutboxFailure(item.id, item.writeId, 'conflict response did not include the server note').catch(() => { });
                            continue;
                        }
                    }
                    if (err instanceof ApiError && (err.status === 404 || err.isConflict)) {
                        const server = err.isConflict
                            ? (err.details as { server: Note }).server
                            : undefined;
                        const localPending = item.clientId === CLIENT_ID ? dirty.get(item.noteId) : undefined;
                        const localContent = server && !(localPending?.contentDirty ?? contentDirty)
                            ? server.content : localPending?.content ?? content;
                        const localTitle = localPending?.title ?? title ?? server?.title ?? get().notes[item.noteId]?.title ?? '';
                        const recoveredWriteId = localPending?.writeId ?? item.writeId;
                        if (localPending)
                            await localPending.persisted;
                        let recoveryId = typeof item.payload.recoveryId === 'string'
                            ? item.payload.recoveryId
                            : '';
                        if (!recoveryId) {
                            recoveryId = newLocalEntityId();
                            try {
                                await localDb.setOutboxRecoveryId(item.id, recoveredWriteId, recoveryId);
                                item.payload = { ...item.payload, recoveryId };
                            }
                            catch {
                                await localDb.markOutboxFailure(item.id, recoveredWriteId, 'could not persist the recovery note id').catch(() => { });
                                continue;
                            }
                        }
                        const copyId = await get().createNote({
                            id: recoveryId,
                            title: server ? duplicateNoteTitle(localTitle, LIMITS.titleMaxLength) : localTitle,
                            content: localContent,
                            folderId: server?.folderId ?? get().notes[item.noteId]?.folderId ?? null,
                            open: false,
                        });
                        if (!copyId)
                            continue;
                        const recoveredLatest = !localPending || dirty.get(item.noteId)?.writeId === localPending.writeId;
                        if (localPending && recoveredLatest)
                            dropDirtyNoteWrite(item.noteId);
                        const recoveryResult = { outcome: 'recovered' as const,
                            recoveryReason: server ? 'conflict' as const : 'deleted' as const, copyId };
                        const completed = await settleRecoveredOutbox(item.id, recoveredWriteId, recoveryResult);
                        if (completed)
                            publishOutboxResult(item, recoveryResult);
                        if (item.clientId === CLIENT_ID) {
                            if (recoveredLatest && !server) {
                                const openPane = workspacePaneForNote(item.noteId);
                                const wasActive = useUi.getState().activeNoteId === item.noteId;
                                const deletionCursor = deletionCursorFrom(err);
                                discardNoteRuntimeState(item.noteId, deletionCursor);
                                set((state) => {
                                    const notes = { ...state.notes };
                                    const contents = { ...state.contents };
                                    delete notes[item.noteId];
                                    delete contents[item.noteId];
                                    return { notes, contents, saveStatus: dirty.size ? 'dirty' : 'synced' };
                                });
                                scheduleShellSave(get);
                                void localDb.dropContent(item.noteId);
                                if (openPane)
                                    useUi.getState().setWorkspaceNote(openPane, copyId, wasActive);
                                if (deletionCursor === null)
                                    void get().pull({ force: true }).catch(() => { });
                            }
                            showOfflineRecoveryToast(copyId, Boolean(server));
                        }
                        if (server) {
                            adoptNote(server);
                            set({ online: true });
                        }
                        continue;
                    }
                    if (err instanceof ApiError && err.isOffline) {
                        stoppedOffline = true;
                        set({ online: false, saveStatus: 'offline' });
                        break;
                    }
                    if (err instanceof ApiError && err.isAuth) {
                        location.reload();
                        return;
                    }
                    await localDb.markOutboxFailure(
                        item.id,
                        item.writeId,
                        err instanceof Error ? err.message : String(err),
                    ).catch(() => {});
                }
            }
        }
        const remaining = await localDb.getOutbox();
        set({ pendingCount: pendingNoteCount(remaining) });
    }
    function pendingNoteCount(outbox: OutboxItem[]): number {
        const ids = new Set(outbox.map((item) => item.noteId));
        for (const id of dirty.keys())
            ids.add(id);
        return ids.size;
    }
    function refreshPendingCount(): void {
        void localDb.getOutbox()
            .then((outbox) => set({ pendingCount: pendingNoteCount(outbox) }))
            .catch(() => { });
    }
    function acknowledgeOutboxBaseAdvanced(
        result: Extract<BroadcastPayload, { type: 'outbox-base-advanced' }>,
    ): Promise<void> {
        return advanceDependentOutboxWrites(
            result.noteId,
            result.writeId,
            result.expectedRev,
            result.nextRev,
            false,
        );
    }
    function acknowledgeOutboxResult(result: OutboxResult): void {
        if (result.targetClientId !== CLIENT_ID)
            return;
        const pending = dirty.get(result.noteId);
        if (!pending)
            return;
        const state = get();
        if (result.outcome === 'saved') {
            if (pending.writeId !== result.writeId) {
                if (result.rev !== undefined && result.rev > pending.rev) {
                    advanceDirtyRevision(result.noteId, pending.rev, result.rev);
                    void get().flush({ immediate: true });
                }
                return;
            }
            dropDirtyNoteWrite(result.noteId);
            if (result.savedNote?.id === result.noteId) {
                adoptNote(result.savedNote);
                set({ lastSavedAt: Date.now() });
                refreshPendingCount();
                return;
            }
            set((current) => {
                const note = current.notes[result.noteId];
                const nextRev = note && result.rev !== undefined && result.rev > note.rev
                    ? result.rev
                    : note?.rev;
                const nextTitle = note && typeof result.savedTitle === 'string'
                    ? result.savedTitle
                    : note?.title;
                const notes = note && (nextRev !== note.rev || nextTitle !== note.title)
                    ? {
                        ...current.notes,
                        [result.noteId]: {
                            ...note,
                            title: nextTitle!,
                            rev: nextRev!,
                            updatedAt: result.updatedAt ?? note.updatedAt,
                        },
                    }
                    : current.notes;
                return {
                    notes,
                    saveStatus: dirty.size ? current.saveStatus : 'synced',
                    lastSavedAt: Date.now(),
                };
            });
            const content = state.contents[result.noteId];
            if (content !== undefined && result.rev !== undefined) {
                void localDb.setContent(result.noteId, {
                    content,
                    rev: result.rev,
                    updatedAt: result.updatedAt ?? Date.now(),
                });
            }
            scheduleShellSave(get);
            refreshPendingCount();
            return;
        }
        if (pending.writeId !== result.writeId)
            return;
        dropDirtyNoteWrite(result.noteId);
        invalidateRevision(result.noteId);
        const openPane = workspacePaneForNote(result.noteId);
        const wasActive = useUi.getState().activeNoteId === result.noteId;
        set((current) => {
            const contents = { ...current.contents };
            delete contents[result.noteId];
            return {
                contents,
                saveStatus: dirty.size ? current.saveStatus : 'synced',
            };
        });
        void localDb.dropContent(result.noteId);
        refreshPendingCount();
        void get().pull().then(() => {
            if (openPane && get().notes[result.noteId])
                return get().openNote(result.noteId, { pane: openPane, activate: wasActive });
        });
        if (result.copyId)
            showOfflineRecoveryToast(result.copyId, result.recoveryReason !== 'deleted');
    }

    return {
        pending: (id: string): { rev: number; title?: string } | undefined => dirty.get(id),
        hasPending: (id: string) => dirty.has(id),
        hasPendingWrites: () => dirty.size > 0,
        discardDraft(id: string) {
            dropDirtyNoteWrite(id);
            inheritedOutboxWrites.delete(id);
        },
        restoreCachedDraft,
        stageNoteTextWrite,
        flush,
        replayOutbox,
        advanceDirtyRevision,
        saveDirtyBeforeDestructiveMutation,
        acknowledgeOutboxBaseAdvanced,
        acknowledgeOutboxResult,
    };
}
