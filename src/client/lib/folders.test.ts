import { expect, it } from 'vitest';
import type { Folder } from '@shared/types';
import { folderDescendantIds, folderPath, folderPathLabel } from './folders';

const ids = ['a', 'b', 'c', 'd'];
const parents = [null, ...ids, 'missing'];

function makeFolder(id: string, parentId: string | null): Folder {
    return { id, parentId, name: id.toUpperCase(), icon: null, color: null, position: 0, createdAt: 0, updatedAt: 0 };
}

it('matches a linear reference on every four-folder topology, including cycles and missing parents', () => {
    for (let encoding = 0; encoding < parents.length ** ids.length; encoding++) {
        const folders = ids.map((id, index) => makeFolder(id, parents[Math.floor(encoding / parents.length ** index) % parents.length]!));
        for (const id of ids) {
            const ancestors: Folder[] = [];
            let cursor: string | null = id;
            while (cursor) {
                const current = folders.find((folder) => folder.id === cursor);
                if (!current || ancestors.includes(current)) break;
                ancestors.push(current);
                cursor = current.parentId;
            }
            ancestors.reverse();
            expect(folderPath(folders, id), `topology ${encoding}, path to ${id}`).toEqual(ancestors);
            expect(folderPathLabel(folders, id)).toBe(ancestors.map(folder => folder.name).join(' / '));
            expect(folderDescendantIds(folders, id)).toEqual(
                new Set(ids.filter(candidate => folderPath(folders, candidate).some(folder => folder.id === id))),
            );
        }
    }
});

it('updates cached paths when a new folder snapshot changes a name, moves a folder, or removes an ancestor', () => {
    const first = [makeFolder('a', null), makeFolder('b', 'a')];
    const renamed = [{ ...first[0]!, name: 'New A' }, first[1]!];
    const moved = [renamed[0]!, { ...first[1]!, parentId: null }];
    const deleted = [first[1]!];
    expect([first, renamed, moved, deleted, first].map(folders => folderPathLabel(folders, 'b')))
        .toEqual(['A / B', 'New A / B', 'B', 'B', 'A / B']);
});
