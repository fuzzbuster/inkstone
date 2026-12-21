import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderMarkdownBlocks } from '../lib/markdown/renderer';
import { mergeSettings, mergeSettingsPatch } from '@shared/constants';
import { livePreview } from './live-preview';

describe('live preview Markdown compatibility', () => {
    it('defaults to live rendering and preserves an explicit opt-out across settings updates', () => {
        expect(mergeSettings({}).editor.livePreview).toBe(true);
        expect(mergeSettings({ editor: { livePreview: 'false' } }).editor.livePreview).toBe(true);
        const settings = mergeSettings({ editor: { livePreview: false } });
        expect(settings.editor.livePreview).toBe(false);
        expect(mergeSettingsPatch(settings, { editor: { fontSize: 18 }, preview: { layout: 'split' } }).editor.livePreview).toBe(false);
    });
    it('migrates old layouts while preserving split and unrelated settings', () => {
        for (const layout of ['edit', 'live']) {
            const settings = mergeSettings({ preview: { layout, math: false }, editor: { tabSize: 4 } });
            expect(settings.preview.layout).toBe('live');
            expect(settings.preview.math).toBe(false);
            expect(settings.editor.tabSize).toBe(4);
        }
        for (const layout of ['split', 'preview']) expect(mergeSettings({ preview: { layout } }).preview.layout).toBe(layout);
    });
    it('retains document-wide references and source lines across nested blocks', () => {
        const source = '# Heading\n\n[Reference][ref]\n\n- [ ] one\n  - [x] two\n\n| A | B |\n| - | - |\n| C | D |\n\n[ref]: https://example.com';
        const { blocks, headings } = renderMarkdownBlocks(source);
        expect(blocks.map((block) => [block.startLine, block.endLine])).toEqual([[0, 1], [2, 3], [4, 7], [7, 10]]);
        expect(blocks[1]!.html).toContain('href="https://example.com"');
        expect(blocks[2]!.html).toContain('data-task-line="4"');
        expect(blocks[2]!.html).toContain('data-task-line="5"');
        expect(blocks[3]!.html).toContain('<table');
        expect(headings[0]?.line).toBe(0);
    });
    it('keeps sanitization and comments source mapping intact', () => {
        const { blocks } = renderMarkdownBlocks('%% SECRET_COMMENT %%\n\n# Visible\n\n<img src="x" onerror="alert(1)">\n\n<script>alert(1)</script>');
        const html = blocks.map((block) => block.html).join('');
        expect(html).not.toContain('onerror');
        expect(html).not.toContain('<script');
        expect(html).not.toContain('SECRET_COMMENT');
        expect(blocks.find((block) => block.html.includes('Visible'))?.startLine).toBe(2);
    });
});


describe('editing rendered blocks', () => {
    let view: EditorView;
    beforeEach(() => {
        vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    });
    afterEach(() => {
        view?.destroy();
        vi.unstubAllGlobals();
    });
    function editor(doc: string, anchor = 0) {
        view = new EditorView({
            parent: document.body,
            state: EditorState.create({
                doc,
                selection: { anchor },
                extensions: [markdown({ base: markdownLanguage }), livePreview(() => {})],
            }),
        });
        return view;
    }

    it('retains a code frame on the editable source lines', () => {
        const source = '```bash\necho one\n```';
        editor(source, source.indexOf('one'));
        expect(view.dom.querySelector('.cm-live-block pre')).not.toBeNull();
        view.focus();
        expect(view.dom.querySelector('.cm-live-block pre')).toBeNull();
        const framed = Array.from(view.dom.querySelectorAll('.cm-line.cm-md-codeblock-line'));
        expect(framed.map((line) => line.textContent)).toEqual(['```bash', 'echo one', '```']);
        const position = source.indexOf('one');
        view.dispatch({ changes: { from: position, to: position + 3, insert: 'two' }, userEvent: 'input.type' });
        expect(view.dom.querySelector('.cm-md-codeblock-line:not(.cm-md-codeblock-open, .cm-md-codeblock-close)')?.textContent).toBe('echo two');
    });

    it('edits only the selected Markdown table cell and keeps its neighbors rendered', async () => {
        const source = '| Head | Next |\n|---|---|\n| **Old** | a\\|b |';
        editor(source);
        view.dom.querySelector<HTMLTableCellElement>('tbody td')!.click();
        const input = view.dom.querySelector<HTMLInputElement>('td input')!;
        expect(input.value).toBe('**Old**');
        expect(view.dom.querySelector('td + td')?.textContent).toBe('a|b');
        input.value = '**New** | value';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(view.state.doc.toString()).toBe('| Head | Next |\n|---|---|\n| **New** \\| value | a\\|b |');
        expect(view.dom.querySelector('td input')).toBe(input);

        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        const next = view.dom.querySelector<HTMLInputElement>('td + td input')!;
        expect(next.value).toBe('a\\|b');
        next.value = 'discarded';
        next.dispatchEvent(new Event('input', { bubbles: true }));
        next.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(view.dom.querySelector('td strong')?.textContent).toBe('New'));
        expect(view.dom.querySelector('td + td')?.textContent).toBe('a|b');
    });

    it('uses source editing when hidden Markdown can shift the rendered cells', () => {
        const source = '| A | B |\n|---|---|\n| %% hidden | %% Visible | Other |';
        editor(source);
        const table = view.dom.querySelector('table')!;
        expect(table.rows[1]?.cells[0]?.textContent).toBe('Visible');
        expect(table.rows[0]?.cells[0]?.tabIndex).toBe(-1);
    });

    it('can clear a heading cell without breaking an unpadded table', async () => {
        editor('First | Second\n--- | ---\nBody | Value');
        view.dom.querySelector<HTMLTableCellElement>('th')!.click();
        const input = view.dom.querySelector<HTMLInputElement>('th input')!;
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(view.state.doc.toString()).toContain('|  | Second\n');
        input.blur();
        await vi.waitFor(() => expect(view.dom.querySelector('th + th')?.textContent).toBe('Second'));
        expect(view.dom.querySelector('th')?.textContent).toBe('');
    });
});
