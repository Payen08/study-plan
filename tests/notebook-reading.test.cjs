const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const html = fs.readFileSync(path.join(__dirname, '../studyplan-github.html'), 'utf8');

function source(marker) {
    const start = html.indexOf(marker);
    assert.notEqual(start, -1, `Missing ${marker}`);
    const open = html.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < html.length; i++) {
        if (html[i] === '{') depth++;
        if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
    }
    throw new Error(`Unclosed ${marker}`);
}

function node() {
    const classes = new Set();
    return {
        value: '', innerHTML: '', textContent: '', attributes: {}, listeners: {}, focusCount: 0,
        classList: {
            contains: name => classes.has(name),
            add: (...names) => names.forEach(name => classes.add(name)),
            remove: (...names) => names.forEach(name => classes.delete(name)),
            toggle(name, value) { if (value) classes.add(name); else classes.delete(name); }
        },
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); },
        focus() { this.focusCount++; },
        contains() { return false; }
    };
}

function harness() {
    const ids = Object.fromEntries([
        'notebook-modal', 'notebook-mode-btn', 'notebook-read-title', 'notebook-title-input',
        'notebook-current-filter', 'notebook-current-date', 'nb-history-panel', 'note-modal',
        'zoomed-img', 'img-zoom-modal', 'notebook-markdown-pane', 'notebook-preview-pane', 'notebook-markdown-live',
        'notebook-markdown-hint', 'notebook-format-select', 'notebook-markdown-source'
    ].map(id => [id, node()]));
    const notebookEditor = node();
    notebookEditor.innerHTML = '<p>编辑后的内容 <b>仍保留格式</b></p>';
    ids['notebook-title-input'].value = '设计创新';
    const first = { id: 'a', title: '旧标题', html: '<p>旧内容</p>', subjectType: 'design', folderId: 'folder', dateKey: '2026-11-1' };
    const second = { ...first, id: 'b', title: '另一篇笔记', html: '<p>另一篇正文</p>' };
    const timers = [], cleared = [], opened = [], noteLinks = [];
    const c = vm.createContext({
        notebookEditor, notebookTitleInput: ids['notebook-title-input'], editor: node(),
        notebookEditMode: true, notebookEditorDirty: true, notebookAutosaveTimer: 99,
        notebookFormat: 'html', notebookPreviewTimer: null, notebookInlineEditor: null,
        StudyMarkdownEditor: { create(element, options) {
            let value = options.value;
            return { getValue: () => value, setValue(next) { value = next; }, setTheme() {}, focus() { ids['notebook-markdown-source'].focusCount++; } };
        } },
        StudyMarkdown: { render: text => text ? '<p>' + text + '</p>' : '', toMarkdown: text => text.replace(/<[^>]+>/g, '') },
        notebookComposeSubject: 'design', notebookCurrentEntryId: 'a', notebookCurrentFolderId: 'folder',
        notebookCurrentDateKey: '2026-11-1', notebookMobileStep: 'editor', curNoteKey: null,
        currentState: { notebookEntries: { a: first, b: second }, notebookFolders: { folder: { name: '论述题' } } },
        saves: 0, hiddenSuggestions: 0, markdownCommands: 0,
        document: { body: node(), getElementById: id => ids[id], addEventListener() {}, execCommand() { c.markdownCommands++; } },
        setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
        clearTimeout(id) { cleared.push(id); },
        getCategories: () => [{ type: 'design', name: '337' }],
        getAutoNotebookDateKey: () => '2026-11-1', getDefaultNotebookFolderId: () => 'folder',
        ensureNotebookFolders() {}, renderNotebookFolders() {}, renderNotebookEntries() {},
        renderNotebookFolderMoveSelect() {}, renderSubjectChips() {}, refresh() {}, showToast() {},
        setNotebookMobileStep(step) { c.notebookMobileStep = step; },
        sanitizeRichHtml: value => value, textFromHtml: value => value.replace(/<[^>]+>/g, ''),
        upsertNotebookEntry(entry) { c.currentState.notebookEntries[entry.id] = entry; return entry; },
        save() { c.saves++; }, hideNoteLinkSuggest() { c.hiddenSuggestions++; },
        subjectMenu: node(), noteLinkMenu: node(), noteLinkSuggestState: { open: false },
        updateWordCount() {}, handleNoteLinkKeydown() {}, handleMarkdownTrigger() {},
        openNoteByKey(key) { noteLinks.push(key); },
        addEventListener() {}, open(...args) { opened.push(args); }
    });
    c.window = c;
    for (const marker of [
        'function updateNotebookEditorMode(', 'function setNotebookEditMode(',
        'function renderNotebookList(', 'function commitNotebookDraft(',
        'function renderNotebookMarkdownPreview(', 'window.handleNotebookMarkdownInput =', 'window.setNotebookFormat =',
        'function ensureNotebookInlineEditor(',
        'window.toggleNotebookEditMode =', 'window.handleNotebookComposeInput =',
        'window.selectNotebookEntry =', 'window.createNotebookNote =',
        'function updateNoteLinkSuggest(', 'function initEditorEvents('
    ]) vm.runInContext(source(marker), c);
    return { c, ids, notebookEditor, timers, cleared, opened, noteLinks };
}

test('Entering reading mode saves the pending draft before locking it without replacing the DOM', () => {
    const { c, ids, notebookEditor, cleared } = harness();
    const draft = notebookEditor.innerHTML;
    c.setNotebookEditMode(false);
    assert.equal(c.currentState.notebookEntries.a.html, draft);
    assert.equal(c.currentState.notebookEntries.a.title, '设计创新');
    assert.equal(c.saves, 1);
    assert.equal(cleared[0], 99);
    assert.equal(c.notebookEditorDirty, false);
    assert.equal(notebookEditor.innerHTML, draft);
    assert.equal(notebookEditor.contentEditable, 'false');
    assert.equal(notebookEditor.attributes['aria-readonly'], 'true');
    assert.equal(ids['notebook-title-input'].readOnly, true);
    assert.equal(ids['notebook-read-title'].textContent, '设计创新');
    assert.equal(ids['notebook-read-title'].hidden, false);
});

test('Switching modes keeps content and enables editing only after an explicit action', () => {
    const { c, ids, notebookEditor } = harness();
    c.notebookEditorDirty = false;
    c.setNotebookEditMode(false);
    c.toggleNotebookEditMode();
    assert.equal(notebookEditor.contentEditable, 'true');
    assert.equal(ids['notebook-read-title'].hidden, true);
    assert.equal(ids['notebook-mode-btn'].attributes['aria-label'], '切换到阅读模式');
    assert.equal(notebookEditor.focusCount, 1);
    c.toggleNotebookEditMode();
    assert.equal(notebookEditor.contentEditable, 'false');
    assert.equal(c.saves, 0);
});

test('Read-only input cannot mark a draft dirty, enqueue autosave, or write a note', () => {
    const { c, timers } = harness();
    c.notebookEditMode = false;
    c.notebookEditorDirty = false;
    c.handleNotebookComposeInput();
    c.commitNotebookDraft();
    assert.equal(c.notebookEditorDirty, false);
    assert.equal(timers.length, 0);
    assert.equal(c.saves, 0);
});

test('Refreshing a saved note keeps reading mode and opens its full title as plain text', () => {
    const { c, ids, notebookEditor } = harness();
    c.notebookEditMode = false;
    c.currentState.notebookEntries.a.title = '<b>只作为标题文字</b>';
    c.renderNotebookList();
    assert.equal(notebookEditor.contentEditable, 'false');
    assert.equal(ids['notebook-read-title'].textContent, '<b>只作为标题文字</b>');
});

test('Opening another note preserves the outgoing draft; new notes start in editing mode', () => {
    const { c, ids, notebookEditor } = harness();
    const draft = notebookEditor.innerHTML;
    c.selectNotebookEntry('b');
    assert.equal(c.currentState.notebookEntries.a.html, draft);
    assert.equal(notebookEditor.innerHTML, '<p>另一篇正文</p>');
    assert.equal(notebookEditor.contentEditable, 'false');
    c.createNotebookNote();
    assert.equal(c.notebookFormat, 'markdown');
    assert.equal(notebookEditor.contentEditable, 'false');
    assert.equal(ids['notebook-markdown-pane'].hidden, false);
    assert.equal(notebookEditor.innerHTML, '');
    assert.equal(ids['notebook-title-input'].readOnly, false);
    assert.equal(ids['notebook-title-input'].value, '');
});

test('Markdown source survives autosave and a reading/editing round trip without becoming rendered HTML', () => {
    const { c, ids, notebookEditor } = harness();
    const markdown = '# 标题\n\n**加粗** 和 `代码`\n\n- [ ] 复习';
    c.notebookFormat = 'markdown';
    ids['notebook-markdown-source'].value = markdown;
    c.handleNotebookMarkdownInput();
    c.setNotebookEditMode(false);
    assert.equal(c.currentState.notebookEntries.a.markdown, markdown);
    assert.equal(c.currentState.notebookEntries.a.format, 'markdown');
    assert.equal(c.currentState.notebookEntries.a.html, '<p>' + markdown + '</p>');
    c.toggleNotebookEditMode();
    assert.equal(ids['notebook-markdown-source'].value, markdown);
    assert.equal(ids['notebook-markdown-pane'].hidden, false);
    assert.equal(notebookEditor.contentEditable, 'false');
    assert.equal(ids['notebook-markdown-source'].focusCount, 1);
});

test('Opening a Markdown note reloads its source while old HTML notes stay in rich-text mode', () => {
    const { c, ids, notebookEditor } = harness();
    c.currentState.notebookEntries.b.format = 'markdown';
    c.currentState.notebookEntries.b.markdown = '**原文**';
    c.selectNotebookEntry('b');
    assert.equal(c.notebookFormat, 'markdown');
    assert.equal(ids['notebook-markdown-source'].value, '**原文**');
    assert.equal(notebookEditor.innerHTML, '<p>**原文**</p>');
    c.selectNotebookEntry('a');
    assert.equal(c.notebookFormat, 'html');
    assert.equal(ids['notebook-markdown-source'].value, '');
});

test('An image-only Markdown note is not treated as an empty draft', () => {
    const { c, ids } = harness();
    c.notebookFormat = 'markdown';
    c.StudyMarkdown.render = () => '<p><img src="image.png" alt=""></p>';
    ids['notebook-title-input'].value = '';
    ids['notebook-markdown-source'].value = '![](image.png)';
    c.commitNotebookDraft();
    assert.equal(c.currentState.notebookEntries.a.markdown, '![](image.png)');
    assert.equal(c.saves, 1);
});

test('Reading blocks checkbox edits and Markdown shortcuts while keeping images and links usable', () => {
    const { c, ids, notebookEditor, opened, noteLinks } = harness();
    c.notebookEditMode = false;
    c.initEditorEvents();
    let prevented = 0;
    notebookEditor.listeners.beforeinput[0]({ preventDefault() { prevented++; } });
    const click = notebookEditor.listeners.click[0];
    click({ target: { closest: selector => selector.startsWith('input') ? {} : null }, preventDefault() { prevented++; } });
    assert.equal(prevented, 2);
    click({ target: { tagName: 'IMG', src: 'diagram.svg', closest: () => null } });
    assert.equal(ids['zoomed-img'].src, 'diagram.svg');
    assert.equal(ids['img-zoom-modal'].classList.contains('open'), true);
    click({ target: { closest: selector => selector === 'a[data-note-key]' ? { dataset: { noteKey: '2026-11-1' } } : null }, preventDefault() {} });
    assert.deepEqual(noteLinks, ['2026-11-1']);
    click({ target: { closest: selector => selector === 'a[href]' ? { href: 'https://example.com/' } : null }, preventDefault() {} });
    assert.deepEqual(opened, [['https://example.com/', '_blank', 'noopener,noreferrer']]);
    const markdown = notebookEditor.listeners.keyup.at(-1);
    markdown({ key: ' ', currentTarget: { isContentEditable: false } });
    assert.equal(c.markdownCommands, 0);
    c.updateNoteLinkSuggest({ isContentEditable: false });
    assert.ok(c.hiddenSuggestions > 0);
});

test('Notebook modal does not close on backdrop click', () => {
    assert.match(html, /if \(overlay\.id === 'notebook-modal'\) return;/);
    assert.doesNotMatch(html, /else if \(id === 'notebook-modal'\) window\.closeNotebookModal\(\);/);
});

test('All-notes view shows all multidimensional notes across subjects and supports search and back navigation', () => {
    const ids = Object.fromEntries([
        'notebook-modal', 'notebook-modal-title', 'notebook-mobile-back', 'notebook-star-btn',
        'notebook-folder-move-select', 'notebook-entry-list', 'notebook-note-section-label',
        'notebook-search-input', 'notebook-search-clear', 'notebook-subject-tabs',
        'notebook-view-grid-btn', 'notebook-view-list-btn',
        'notebook-mode-btn', 'notebook-read-title', 'notebook-title-input',
        'notebook-current-filter', 'notebook-current-date', 'nb-history-panel',
        'notebook-markdown-pane', 'notebook-preview-pane', 'notebook-markdown-live',
        'notebook-markdown-hint', 'notebook-format-select', 'notebook-markdown-source'
    ].map(id => [id, node()]));
    ids['notebook-entry-list'].dataset = {};
    ids['notebook-mobile-back'].style = {};
    ids['notebook-subject-tabs'].children = [];
    ids['notebook-subject-tabs'].appendChild = ch => ids['notebook-subject-tabs'].children.push(ch);

    const entryA = {
        id: 'n1', title: '英语阅读技巧', content: '主旨题定位首尾段', html: '<p>主旨题定位首尾段</p>',
        subjectType: 'english', folderId: 'f-eng', dateKey: '2026-11-1',
        updatedAt: '2026-11-01T10:00:00.000Z', pinned: false
    };
    const entryB = {
        id: 'n2', title: '设计史论述', content: '包豪斯现代主义', html: '<p>包豪斯现代主义</p>',
        subjectType: 'design', folderId: 'f-337', dateKey: '2026-11-2',
        updatedAt: '2026-11-02T10:00:00.000Z', pinned: true
    };
    const c = vm.createContext({
        notebookEditor: node(), notebookTitleInput: ids['notebook-title-input'],
        notebookComposeSubject: 'english', notebookCurrentFolderId: 'f-eng', notebookCurrentEntryId: null,
        notebookCurrentDateKey: '2026-11-2', notebookMobileStep: 'all', notebookReturnStep: 'all',
        notebookSearchQuery: '', notebookListView: 'grid', notebookEditMode: false, notebookEditorDirty: false,
        notebookFormat: 'html', notebookPreviewTimer: null, notebookInlineEditor: null,
        currentState: {
            notebookEntries: { n1: entryA, n2: entryB },
            notebookFolders: {
                'f-eng': { id: 'f-eng', subjectType: 'english', name: '阅读笔记' },
                'f-337': { id: 'f-337', subjectType: 'design', name: '论述题' }
            }
        },
        document: {
            body: node(),
            getElementById: id => ids[id],
            createElement: () => ({ className: '', textContent: '', children: [], appendChild(ch) { this.children.push(ch); }, addEventListener() {} })
        },
        setTimeout() {}, clearTimeout() {},
        getCategories: () => [{ type: 'english', name: '英语' }, { type: 'design', name: '337' }],
        getNotebookEntries: state => Object.values(state.notebookEntries || {}),
        getNotebookEntryTitle: entry => entry.title || '无标题笔记',
        getNotebookSubjectName: () => '337',
        getNotebookFolderName: () => '论述题',
        getAutoNotebookDateKey: () => '2026-11-2',
        getDefaultNotebookFolderId: sub => `f-${sub}`,
        ensureNotebookFolders() {}, renderNotebookFolders() {}, renderNotebookFolderMoveSelect() {},
        renderNotebookList() { c.renderNotebookEntries(); },
        commitNotebookDraft() {}, closeNotebookModal() { c.closed = true; },
        escapeHtml: s => String(s), textFromHtml: s => String(s).replace(/<[^>]+>/g, ''),
        sanitizeRichHtml: s => s
    });
    c.window = c;
    for (const marker of [
        'function renderSubjectChips(', 'function sortNotebookEntries(', 'function getAllNotebookEntries(',
        'function getNotebookEntriesByFolder(', 'function getNotebookEntryContextLabel(',
        'function matchesNotebookSearch(', 'function getVisibleNotebookEntries(',
        'function syncNotebookSearchUI(', 'function applyNotebookListView(', 'window.setNotebookListView =',
        'window.handleNotebookSearchInput =', 'window.clearNotebookSearch =',
        'function setNotebookMobileStep(', 'window.notebookMobileBack =', 'function renderNotebookEntries(',
        'window.selectNotebookEntry ='
    ]) vm.runInContext(source(marker), c);

    // 1. All view shows both notes across subjects (pinned first)
    c.setNotebookMobileStep('all');
    c.renderNotebookEntries();
    assert.equal(ids['notebook-note-section-label'].textContent, '全部笔记 (2)');
    assert.ok(ids['notebook-entry-list'].innerHTML.indexOf('设计史论述') < ids['notebook-entry-list'].innerHTML.indexOf('英语阅读技巧'));
    assert.match(ids['notebook-entry-list'].innerHTML, /337 · 论述题/);
    assert.match(ids['notebook-entry-list'].innerHTML, /英语 · 阅读笔记/);

    // 2. Search filters across title, body, subject, and folder
    c.handleNotebookSearchInput('包豪斯');
    assert.equal(ids['notebook-modal'].classList.contains('nb-searching'), true);
    assert.equal(ids['notebook-search-clear'].classList.contains('visible'), true);
    assert.equal(ids['notebook-note-section-label'].textContent, '搜索结果 (1)');
    assert.match(ids['notebook-entry-list'].innerHTML, /设计史论述/);
    assert.doesNotMatch(ids['notebook-entry-list'].innerHTML, /英语阅读技巧/);

    // 3. Clearing search restores all notes
    c.clearNotebookSearch();
    assert.equal(ids['notebook-modal'].classList.contains('nb-searching'), false);
    assert.equal(ids['notebook-note-section-label'].textContent, '全部笔记 (2)');

    // 4. Opening a note from 'all' and pressing back returns to 'all'
    c.selectNotebookEntry('n2');
    assert.equal(c.notebookMobileStep, 'editor');
    assert.equal(c.notebookReturnStep, 'all');
    c.notebookMobileBack();
    assert.equal(c.notebookMobileStep, 'all');

    // 5. Switching between card grid view and horizontal list view updates classes and button states
    c.setNotebookListView('list');
    assert.equal(ids['notebook-entry-list'].classList.contains('nb-view-list'), true);
    assert.equal(ids['notebook-view-list-btn'].classList.contains('active'), true);
    assert.equal(ids['notebook-view-grid-btn'].classList.contains('active'), false);
    c.setNotebookListView('grid');
    assert.equal(ids['notebook-entry-list'].classList.contains('nb-view-list'), false);
    assert.equal(ids['notebook-view-grid-btn'].classList.contains('active'), true);
});

test('Calendar day note preview extracts first line from daily notes or projected multidimensional notes', () => {
    const c = vm.createContext({
        currentState: {
            notes: {
                '2026-11-1': '<p>  </p><p>今天复盘了设计史现代主义脉络</p><p>第二段内容</p>',
                '2026-11-2': '<p><img src="a.png"></p>'
            }
        },
        textFromHtml: s => String(s || '').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ''),
        getNotebookEntriesByDate: key => {
            if (key === '2026-11-8') return [{ title: '芝加哥学派', content: '现代建筑先驱' }];
            if (key === '2026-11-9') return [{ title: '洛可可', content: '' }, { title: '拉斯金', content: '' }];
            return [];
        }
    });
    for (const marker of ['function extractFirstNoteLine(', 'function getDayNotePreviewText(']) {
        vm.runInContext(source(marker), c);
    }
    assert.equal(c.getDayNotePreviewText('2026-11-1'), '今天复盘了设计史现代主义脉络');
    assert.equal(c.getDayNotePreviewText('2026-11-2'), '图片笔记');
    assert.equal(c.getDayNotePreviewText('2026-11-8'), '芝加哥学派');
    assert.equal(c.getDayNotePreviewText('2026-11-9'), '洛可可 · 共2篇');
    assert.equal(c.getDayNotePreviewText('2026-11-11'), '');
});

test('ensureNotebookFolders repairs mismatched default folder subjectType and outline toggles cleanly', () => {
    const ids = Object.fromEntries([
        'notebook-outline-panel', 'notebook-outline-list', 'notebook-outline-btn', 'notebook-markdown-live'
    ].map(id => [id, node()]));
    let scrolledTo = null;
    const headings = [
        { tagName: 'H1', textContent: '34. 马原', scrollIntoView() { scrolledTo = 'h1'; } },
        { tagName: 'H2', textContent: '一、辩证法', scrollIntoView() { scrolledTo = 'h2'; } }
    ];
    const notebookEditor = node();
    notebookEditor.querySelectorAll = () => headings;

    const c = vm.createContext({
        notebookEditor,
        notebookEditMode: false,
        notebookFormat: 'markdown',
        notebookMobileStep: 'editor',
        notebookOutlineOpen: true,
        notebookOutlineTargets: [],
        currentState: {
            notebookFolders: {
                'folder-default-t-life': { id: 'folder-default-t-life', subjectType: 'cat-4', name: '默认笔记' }
            },
            notebookEntries: {
                e1: { id: 'e1', subjectType: 't-life', folderId: 'folder-default-t-life', title: '政治分析题' }
            }
        },
        document: { getElementById: id => ids[id] },
        getCategories: () => [{ type: 't-life', name: '生活' }, { type: 'cat-4', name: '政治' }],
        getAutoNotebookDateKey: () => '2026-11-29',
        isNotebookMobile: () => false,
        escapeHtml: s => String(s)
    });
    c.window = c;
    for (const marker of [
        'function getDefaultNotebookFolderId(', 'function ensureNotebookFolders(',
        'function getNotebookFoldersBySubject(', 'function getNotebookOutlineRoot(',
        'function renderNotebookOutline(', 'window.toggleNotebookOutline =', 'window.scrollToNotebookHeading ='
    ]) vm.runInContext(source(marker), c);

    // 1. Corrupted default folder subjectType is repaired so 生活 finds its folder
    c.ensureNotebookFolders();
    assert.equal(c.currentState.notebookFolders['folder-default-t-life'].subjectType, 't-life');
    const lifeFolders = c.getNotebookFoldersBySubject('t-life');
    assert.equal(lifeFolders.some(f => f.id === 'folder-default-t-life'), true);

    // 2. Outline renders headings, toggles collapse/expand, and scrolls on click
    c.renderNotebookOutline();
    assert.equal(ids['notebook-outline-btn'].hidden, false);
    assert.equal(ids['notebook-outline-panel'].hidden, false);
    assert.match(ids['notebook-outline-list'].innerHTML, /34\. 马原/);
    assert.match(ids['notebook-outline-list'].innerHTML, /一、辩证法/);
    c.scrollToNotebookHeading(1);
    assert.equal(scrolledTo, 'h2');
    c.toggleNotebookOutline(false);
    assert.equal(ids['notebook-outline-panel'].hidden, true);
    c.toggleNotebookOutline(true);
    assert.equal(ids['notebook-outline-panel'].hidden, false);

    // 3. No headings hides outline automatically
    notebookEditor.querySelectorAll = () => [];
    c.renderNotebookOutline();
    assert.equal(ids['notebook-outline-btn'].hidden, true);
    assert.equal(ids['notebook-outline-panel'].hidden, true);
});

test('Markdown TTS extracts clean spoken segments and prioritizes Microsoft Neural voices', () => {
    const c = vm.createContext({
        notebookEditor: node(),
        textFromHtml: s => String(s || '').replace(/<[^>]+>/g, ''),
        window: {
            speechSynthesis: {
                getVoices: () => [
                    { name: 'Tingting', lang: 'zh-CN' },
                    { name: 'Google 普通话（中国大陆）', lang: 'zh-CN' },
                    { name: 'Microsoft Yunxi Online (Natural) - Chinese (Mainland)', lang: 'zh-CN' },
                    { name: 'Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)', lang: 'zh-CN' },
                    { name: 'Microsoft Neerja Online (Natural) - English (India)', lang: 'en-IN' },
                    { name: 'Rishi', lang: 'en-IN' },
                    { name: 'Samantha', lang: 'en-US' },
                    { name: 'Microsoft Ava Online (Natural) - English (United States)', lang: 'en-US' },
                    { name: 'Microsoft Sonia Online (Natural) - English (United Kingdom)', lang: 'en-GB' }
                ]
            }
        }
    });
    for (const marker of [
        'const MALE_TTS_VOICE_IDS =', 'function resolveNotebookTtsVoice(',
        'function stripSpokenDecorations(', 'function markdownToSpokenText(', 'function splitSpokenSegments(',
        'function extractNotebookReadableSegments(', 'function pickMicrosoftNeuralVoice(',
        'function findNotebookTtsSegmentIndex('
    ]) vm.runInContext(source(marker), c);

    const entry = {
        title: '⭐ 马原必背',
        format: 'markdown',
        markdown: '# 34. 马原\n\n- ⭐⭐⭐ **触发词**：[矛盾](https://example.com)与`发展` ★★★\n\n```js\nconsole.log(1)\n```\n\n![](img.png)\n\n> 💡 方法论：坚持系统观念。'
    };
    const segments = Array.from(c.extractNotebookReadableSegments(entry));
    assert.deepEqual(segments, ['马原必背', '34. 马原', '触发词：矛盾与发展', '方法论：坚持系统观念。']);
    assert.equal(c.findNotebookTtsSegmentIndex(segments, '💡 坚持系统观念'), 3);
    assert.equal(c.findNotebookTtsSegmentIndex(segments, '⭐⭐⭐ 触发词：矛盾与发展'), 2);

    // Repeated text in a lower paragraph must anchor to the exact DOM block, never jump back to an earlier match
    const p1 = { tagName: 'P', closest: () => p1, contains: n => n === p1 };
    const p2 = { tagName: 'P', closest: () => p2, contains: n => n === p2 };
    const repeatedSegs = ['方法论：坚持联系的观点。', '方法论：坚持发展的观点。'];
    repeatedSegs._els = [p1, p2];
    assert.equal(c.findNotebookTtsSegmentIndex(repeatedSegs, '方法论', { startEl: p2 }), 1);
    assert.equal(c.findNotebookTtsSegmentIndex(repeatedSegs, '方法论', { prefix: '', suffix: '：坚持发展的观点' }), 1);

    const xiaoxiao = c.pickMicrosoftNeuralVoice('zh-CN-XiaoxiaoNeural');
    assert.match(xiaoxiao.name, /Microsoft Xiaoxiao Online \(Natural\)/);
    const yunxi = c.pickMicrosoftNeuralVoice('zh-CN-YunxiNeural');
    assert.match(yunxi.name, /Microsoft Yunxi Online \(Natural\)/);

    // Pure English notes auto-switch from zh-CN to native US voice; mixed CN+EN stays single consistent zh-CN voice
    assert.equal(
        c.resolveNotebookTtsVoice('The chart illustrates the rapid growth of renewable energy.', 'zh-CN-XiaoxiaoNeural'),
        'en-US-AvaMultilingualNeural'
    );
    assert.equal(
        c.resolveNotebookTtsVoice('The chart illustrates the rapid growth of renewable energy.', 'zh-CN-YunxiNeural'),
        'en-US-AndrewMultilingualNeural'
    );
    assert.equal(
        c.resolveNotebookTtsVoice(['第一段：图表描述。', 'The chart illustrates the trend.'], 'zh-CN-XiaoxiaoNeural'),
        'zh-CN-XiaoxiaoNeural'
    );
    assert.equal(
        c.resolveNotebookTtsVoice('坚持系统观念与辩证思维。', 'zh-CN-XiaoxiaoNeural'),
        'zh-CN-XiaoxiaoNeural'
    );
    assert.equal(
        c.resolveNotebookTtsVoice('The chart illustrates the trend.', 'en-GB-SoniaNeural'),
        'en-GB-SoniaNeural'
    );

    // Browser fallback must strongly prefer en-US / en-GB over en-IN
    const enUs = c.pickMicrosoftNeuralVoice('en-US-AvaMultilingualNeural');
    assert.equal(enUs.lang, 'en-US');
    const enGb = c.pickMicrosoftNeuralVoice('en-GB-SoniaNeural');
    assert.equal(enGb.lang, 'en-GB');
});

test('pruneNotebookAnnotations removes orphaned quotes and clears all on full-text replace', () => {
    const c = vm.createContext({});
    vm.runInContext(source('function pruneNotebookAnnotations('), c);
    const anns = [
        { id: 'a1', quote: '客观性、普遍性、多样性、条件性' },
        { id: 'a2', quote: '已删除的旧句子' }
    ];
    // Partial edit: keeps matching quote, drops deleted quote
    const kept = Array.from(c.pruneNotebookAnnotations(anns, '联系具有客观性、普遍性、多样性、条件性。', false));
    assert.deepEqual(kept.map(a => a.id), ['a1']);

    // Full-text clear/replace: clears all old annotations even if same phrase reappears
    const cleared = Array.from(c.pruneNotebookAnnotations(anns, '联系具有客观性、普遍性、多样性、条件性。', true));
    assert.deepEqual(cleared, []);
});

test('parseImportedMarkdownFile extracts title from frontmatter, filename, or H1 and strips BOM', () => {
    const c = vm.createContext({});
    vm.runInContext(source('function parseImportedMarkdownFile('), c);

    const fromFile = c.parseImportedMarkdownFile('337关键词速记.md', '\uFEFF# 模块一\r\n内容');
    assert.equal(fromFile.title, '337关键词速记');
    assert.equal(fromFile.markdown, '# 模块一\n内容');

    const fromFm = c.parseImportedMarkdownFile('notes.md', '---\ntitle: "政治分析题"\ntags: [马原]\n---\n\n正文内容');
    assert.equal(fromFm.title, '政治分析题');
    assert.equal(fromFm.markdown, '正文内容');

    const fromH1 = c.parseImportedMarkdownFile('Untitled.md', '# 英语图表作文模板\n第一段');
    assert.equal(fromH1.title, '英语图表作文模板');
    assert.equal(fromH1.markdown, '# 英语图表作文模板\n第一段');
});

test('AI API error parser unpacks object errors and local LLM endpoints resolve to /v1/chat/completions', () => {
    const c = vm.createContext({ URL });
    for (const marker of [
        'function isLocalAiEndpoint(',
        'function resolveAiRequestEndpoint(',
        'function extractAiApiErrorDetail('
    ]) vm.runInContext(source(marker), c);

    assert.equal(
        c.extractAiApiErrorDetail({ error: { message: 'Model Not Exist', type: 'invalid_request_error' } }),
        'Model Not Exist'
    );
    assert.equal(c.isLocalAiEndpoint('http://127.0.0.1:11434/v1'), true);
    assert.equal(c.isLocalAiEndpoint('http://localhost:1234'), true);
    assert.equal(c.isLocalAiEndpoint('https://api.deepseek.com'), false);
    assert.equal(c.resolveAiRequestEndpoint('http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(c.resolveAiRequestEndpoint('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(c.resolveAiRequestEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/chat/completions');
});
