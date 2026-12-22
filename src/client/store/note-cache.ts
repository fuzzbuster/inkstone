import { localDb } from '../lib/db';
import type { GetNotesState } from './notes-state';

export function hasOwnContent(contents: Record<string, string>, id: string): boolean {
    return Object.prototype.hasOwnProperty.call(contents, id);
}

export function scheduleShellSave(get: GetNotesState): void {
    const state = get();
    localDb.scheduleShellSave({
        notes: Object.values(state.notes),
        folders: state.folders,
        tags: state.tags,
        cursor: state.cursor,
    });
}
