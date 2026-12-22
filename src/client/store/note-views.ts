import type { AppLocale, Folder, NoteSummary, SortKey, SortOrder, ViewKind } from '@shared/types';
import { folderDescendantIds } from '../lib/folders';
import { getLocale } from '../lib/i18n';
import { useUi } from './ui';

export function matchesView(note: NoteSummary, view: ViewKind, folderId: string | null, tag: string | null, folderScope?: ReadonlySet<string>): boolean {
    if (view === 'trash')
        return Boolean(note.deletedAt);
    if (note.deletedAt)
        return false;
    if (view === 'archived')
        return note.isArchived;
    if (note.isArchived)
        return false;
    switch (view) {
        case 'starred':
            return note.isStarred;
        case 'unfiled':
            return !note.folderId;
        case 'folder':
            return Boolean(note.folderId && (folderScope?.has(note.folderId) ?? note.folderId === folderId));
        case 'tag':
            return Boolean(tag && note.tags.includes(tag));
        case 'recent':
        case 'all':
        default:
            return true;
    }
}
export function compare(a: NoteSummary, b: NoteSummary, sort: SortKey, order: SortOrder, locale: AppLocale): number {
    if (a.isPinned !== b.isPinned)
        return a.isPinned ? -1 : 1;
    const dir = order === 'asc' ? 1 : -1;
    let result: number;
    switch (sort) {
        case 'created':
            result = (a.createdAt - b.createdAt) * dir;
            break;
        case 'title':
            result = a.title.localeCompare(b.title, locale, { numeric: true, sensitivity: 'base' }) * dir;
            break;
        case 'updated':
        default:
            result = (a.updatedAt - b.updatedAt) * dir;
            break;
    }
    return result || a.id.localeCompare(b.id);
}
export function compareTrash(a: NoteSummary, b: NoteSummary): number {
    return (b.deletedAt ?? b.updatedAt) - (a.deletedAt ?? a.updatedAt) || a.id.localeCompare(b.id);
}
export function pickInitialNoteId(notes: Record<string, NoteSummary>, folders: Folder[]): string | null {
    const ui = useUi.getState();
    const folderScope = ui.view === 'folder' && ui.folderId ? folderDescendantIds(folders, ui.folderId) : undefined;
    const active = ui.activeNoteId ? notes[ui.activeNoteId] : undefined;
    if (active && matchesView(active, ui.view, ui.folderId, ui.tag, folderScope))
        return active.id;
    const visible = Object.values(notes).filter((note) => matchesView(note, ui.view, ui.folderId, ui.tag, folderScope));
    if (ui.view === 'recent') {
        visible.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    }
    else if (ui.view === 'trash') {
        visible.sort(compareTrash);
    }
    else {
        visible.sort((a, b) => compare(a, b, ui.sort, ui.order, getLocale()));
    }
    return visible[0]?.id ?? null;
}
