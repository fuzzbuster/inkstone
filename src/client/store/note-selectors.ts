import { useMemo } from 'react';
import { LIMITS } from '@shared/constants';
import { normalizeLinkKey } from '@shared/markdown-utils';
import type { Folder, NoteSummary } from '@shared/types';
import { folderDescendantIds } from '../lib/folders';
import { useLocale } from '../lib/i18n';
import { compare, compareTrash, matchesView } from './note-views';
import { useNotes } from './notes';
import { useUi, type WorkspacePane } from './ui';

export interface NavigationCounts {
    all: number;
    starred: number;
    unfiled: number;
    archived: number;
    trash: number;
}
interface NavigationProjection {
    counts: NavigationCounts;
    folderCounts: ReadonlyMap<string, number>;
}
let navigationProjectionNotes: Record<string, NoteSummary> | null = null;
let navigationProjectionCache: NavigationProjection = {
    counts: { all: 0, starred: 0, unfiled: 0, archived: 0, trash: 0 },
    folderCounts: new Map(),
};
function selectNavigationProjection(notes: Record<string, NoteSummary>): NavigationProjection {
    if (notes === navigationProjectionNotes)
        return navigationProjectionCache;
    navigationProjectionNotes = notes;
    const counts: NavigationCounts = { all: 0, starred: 0, unfiled: 0, archived: 0, trash: 0 };
    const folderCounts = new Map<string, number>();
    for (const note of Object.values(notes)) {
        if (note.deletedAt) {
            counts.trash++;
            continue;
        }
        if (note.isArchived) {
            counts.archived++;
            continue;
        }
        counts.all++;
        if (note.isStarred)
            counts.starred++;
        if (!note.folderId) {
            counts.unfiled++;
        }
        else {
            folderCounts.set(note.folderId, (folderCounts.get(note.folderId) ?? 0) + 1);
        }
    }
    const stableCounts = navigationCountsEqual(navigationProjectionCache.counts, counts)
        ? navigationProjectionCache.counts
        : counts;
    const stableFolderCounts = numberMapEqual(navigationProjectionCache.folderCounts, folderCounts)
        ? navigationProjectionCache.folderCounts
        : folderCounts;
    if (stableCounts === navigationProjectionCache.counts &&
        stableFolderCounts === navigationProjectionCache.folderCounts) {
        return navigationProjectionCache;
    }
    navigationProjectionCache = { counts: stableCounts, folderCounts: stableFolderCounts };
    return navigationProjectionCache;
}
function navigationCountsEqual(a: NavigationCounts, b: NavigationCounts): boolean {
    return a.all === b.all &&
        a.starred === b.starred &&
        a.unfiled === b.unfiled &&
        a.archived === b.archived &&
        a.trash === b.trash;
}
function numberMapEqual(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
    if (a.size !== b.size)
        return false;
    for (const [key, value] of a) {
        if (b.get(key) !== value)
            return false;
    }
    return true;
}
export function useNavigationCounts(): NavigationCounts {
    return useNotes((state) => selectNavigationProjection(state.notes).counts);
}
export function useVisibleNotes(): NoteSummary[] {
    const locale = useLocale();
    const notes = useNotes((s) => s.notes);
    const folders = useNotes((s) => s.folders);
    const view = useUi((s) => s.view);
    const folderId = useUi((s) => s.folderId);
    const tag = useUi((s) => s.tag);
    const sort = useUi((s) => s.sort);
    const order = useUi((s) => s.order);
    return useMemo(() => {
        const folderScope = view === 'folder' && folderId ? folderDescendantIds(folders, folderId) : undefined;
        const list = Object.values(notes).filter((n) => matchesView(n, view, folderId, tag, folderScope));
        if (view === 'recent') {
            return list
                .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
                .slice(0, 60);
        }
        if (view === 'trash')
            return list.sort(compareTrash);
        return list.sort((a, b) => compare(a, b, sort, order, locale));
    }, [notes, folders, view, folderId, tag, sort, order, locale]);
}
export interface FolderNode extends Folder {
    children: FolderNode[];
    depth: number;
    directNotes: number;
    totalNotes: number;
}
export function useFolderTree(): FolderNode[] {
    const folders = useNotes((s) => s.folders);
    const direct = useNotes((state) => selectNavigationProjection(state.notes).folderCounts);
    return useMemo(() => buildFolderTree(folders, direct), [folders, direct]);
}
function buildFolderTree(folders: Folder[], direct: ReadonlyMap<string, number>): FolderNode[] {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const byParent = new Map<string, Folder[]>();
    const compare = (a: Folder, b: Folder) => a.position - b.position || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    for (const folder of folders) {
        const key = folder.parentId ?? '';
        const list = byParent.get(key) ?? [];
        list.push(folder);
        byParent.set(key, list);
    }
    for (const list of byParent.values())
        list.sort(compare);
    const visited = new Set<string>();
    const build = (folder: Folder, depth: number, parentId: string | null): FolderNode | null => {
        if (visited.has(folder.id))
            return null;
        visited.add(folder.id);
        const children = depth + 1 < LIMITS.folderDepthMax
            ? (byParent.get(folder.id) ?? []).flatMap((child) => {
                const node = build(child, depth + 1, folder.id);
                return node ? [node] : [];
            })
            : [];
        const directNotes = direct.get(folder.id) ?? 0;
        const totalNotes = directNotes + children.reduce((sum, child) => sum + child.totalNotes, 0);
        return { ...folder, parentId, children, depth, directNotes, totalNotes };
    };
    const roots = folders
        .filter((folder) => folder.parentId === null || !byId.has(folder.parentId))
        .sort(compare)
        .flatMap((folder) => {
        const node = build(folder, 0, null);
        return node ? [node] : [];
    });
    for (const folder of [...folders].sort(compare)) {
        if (visited.has(folder.id))
            continue;
        const node = build(folder, 0, null);
        if (node)
            roots.push(node);
    }
    return roots.sort(compare);
}
export function useActiveNote(pane: WorkspacePane | 'active' = 'active'): {
    note: NoteSummary | null;
    content: string;
    loaded: boolean;
} {
    const activeId = useUi((state) => {
        if (pane === 'active')
            return state.activeNoteId;
        if (!state.workspaceSecondaryNoteId)
            return pane === 'primary' ? state.activeNoteId : null;
        return pane === 'primary' ? state.workspacePrimaryNoteId : state.workspaceSecondaryNoteId;
    });
    const note = useNotes((s) => (activeId ? (s.notes[activeId] ?? null) : null));
    const storedContent = useNotes((s) => (activeId ? s.contents[activeId] : undefined));
    return {
        note,
        content: storedContent ?? '',
        loaded: !activeId || storedContent !== undefined,
    };
}
export function findNoteByTitle(title: string): NoteSummary | undefined {
    const key = normalizeLinkKey(title);
    return Object.values(useNotes.getState().notes).find((n) => !n.deletedAt && normalizeLinkKey(n.title) === key);
}
