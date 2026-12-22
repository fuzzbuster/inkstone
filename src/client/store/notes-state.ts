import type { Folder, NoteSummary, SyncResponse, Tag } from '@shared/types';
import type { WorkspacePane } from './ui';

export type SaveStatus = 'idle' | 'dirty' | 'saving' | 'synced' | 'offline';
export interface NotesState {
    notes: Record<string, NoteSummary>;
    contents: Record<string, string>;
    noteLoadErrors: Record<string, string>;
    folders: Folder[];
    tags: Tag[];
    cursor: number;
    hydrated: boolean;
    loading: boolean;
    saveStatus: SaveStatus;
    lastSavedAt: number;
    pendingCount: number;
    online: boolean;
    bootstrap: () => Promise<void>;
    pull: (options?: {
        force?: boolean;
    }) => Promise<void>;
    openNote: (id: string, options?: {
        pane?: WorkspacePane;
        activate?: boolean;
        revealOnMobile?: boolean;
    }) => Promise<void>;
    editTitle: (id: string, title: string) => void;
    editContent: (id: string, content: string) => void;
    flush: (options?: {
        immediate?: boolean;
    }) => Promise<void>;
    createNote: (input?: {
        id?: string;
        title?: string;
        content?: string;
        folderId?: string | null;
        isStarred?: boolean;
        open?: boolean;
    }) => Promise<string | null>;
    patchNote: (id: string, patch: Partial<Pick<NoteSummary, 'isPinned' | 'isStarred' | 'isArchived'>> & {
        folderId?: string | null;
    }) => Promise<void>;
    deleteNote: (id: string) => Promise<void>;
    restoreNote: (id: string) => Promise<void>;
    restoreVersion: (id: string, versionId: string, content: string, title?: string) => Promise<boolean>;
    purgeNote: (id: string) => Promise<void>;
    emptyTrash: () => Promise<number | null>;
    duplicateNote: (id: string) => Promise<void>;
    createFolder: (input?: {
        name?: string;
        parentId?: string | null;
        icon?: string | null;
        color?: string | null;
    }) => string | null;
    patchFolder: (id: string, patch: {
        name?: string;
        parentId?: string | null;
        beforeId?: string | null;
        icon?: string | null;
        color?: string | null;
    }) => boolean;
    deleteFolder: (id: string) => boolean;
    refreshFolders: () => Promise<void>;
    refreshTags: () => Promise<void>;
    replayPending: () => Promise<void>;
    setOnline: (online: boolean) => void;
    applySync: (payload: SyncResponse) => void;
}
export type GetNotesState = () => NotesState;
export type SetNotesState = (next: Partial<NotesState> | ((state: NotesState) => Partial<NotesState>)) => void;

export type OptimisticNotePatch = Partial<Pick<NoteSummary, 'folderId' | 'isPinned' | 'isStarred' | 'isArchived' | 'deletedAt' | 'updatedAt'>>;
export interface PendingNoteMutation {
    patch: OptimisticNotePatch;
    before: NoteSummary;
}
