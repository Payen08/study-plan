// ================= 试卷库 · PDF 阅读与 iPad 画笔批改 =================
(function () {
    'use strict';

    const DB_NAME = 'study_exam_papers_v1';
    const DB_VERSION = 1;
    const PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    const PDFJS_WORKER_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const MAMMOTH_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js';

    const INK_COLORS = [
        { id: 'red', hex: '#ef4444', label: '批改红' },
        { id: 'ink', hex: '#18181b', label: '钢笔黑' },
        { id: 'blue', hex: '#006fee', label: '笔记蓝' },
        { id: 'green', hex: '#16a34a', label: '订正绿' },
        { id: 'yellow', hex: '#facc15', label: '荧光黄' }
    ];

    const STROKE_WIDTHS = [
        { id: 'thin', label: '细', factor: 0.0024 },
        { id: 'mid', label: '中', factor: 0.0045 },
        { id: 'thick', label: '粗', factor: 0.0085 }
    ];

    const HISTORY_LIMIT = 60;
    const PAPER_STYLES = [
        { id: 'dot', label: '点阵' },
        { id: 'lined', label: '横线' },
        { id: 'grid', label: '方格' },
        { id: 'blank', label: '空白' }
    ];

    const state = {
        dbPromise: null,
        pdfJsPromise: null,
        mammothPromise: null,
        open: false,
        step: 'library', // 'library' | 'viewer'
        papers: [],
        subjectFilter: 'all',
        searchQuery: '',
        activePaper: null,
        pdfDoc: null,
        docxHtml: '',
        currentPage: 1,
        viewMode: 'single', // 'single' | 'double'
        zoom: 1.0,
        tool: 'browse', // 'browse' | 'pen' | 'highlighter' | 'eraser'
        color: '#ef4444',
        widthFactor: 0.0045,
        pencilOnly: false,
        userDisabledPencilOnly: false,
        activePenIds: new Set(),
        lastPenUpAt: 0,
        baseSpreadW: 0,
        baseSpreadH: 0,
        crispRefreshTimer: null,
        crispRefreshToken: 0,
        fullscreen: true,
        immersive: false,
        zoomHudTimer: null,
        relinkTargetKey: null,
        activeBlobUrl: null,
        strokesByPage: new Map(),     // pageNum -> Stroke[]
        undoStackByPage: new Map(),   // pageNum -> Stroke[][]
        redoStackByPage: new Map(),   // pageNum -> Stroke[][]
        redoByPage: new Map(),        // legacy compat
        renderToken: 0,
        cloudSyncTimer: null
    };

    function normalizePaperKey(title) {
        return String(title || '')
            .replace(/\.(pdf|docx)$/i, '')
            .trim()
            .toLowerCase()
            .replace(/\s+/g, ' ');
    }

    function ensureMammothJs() {
        if (window.mammoth) return Promise.resolve(window.mammoth);
        if (state.mammothPromise) return state.mammothPromise;
        state.mammothPromise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = MAMMOTH_CDN;
            script.async = true;
            script.onload = () => window.mammoth ? resolve(window.mammoth) : reject(new Error('Word 解析库加载失败'));
            script.onerror = () => {
                state.mammothPromise = null;
                reject(new Error('无法加载 Word (.docx) 解析引擎，请检查网络'));
            };
            document.head.appendChild(script);
        });
        return state.mammothPromise;
    }

    // Exam papers and ink strokes are stored 100% locally in IndexedDB.

    // ---------- IndexedDB ----------
    function openDb() {
        if (state.dbPromise) return state.dbPromise;
        state.dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('papers')) {
                    db.createObjectStore('papers', { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains('strokes')) {
                    const s = db.createObjectStore('strokes', { keyPath: 'id' });
                    s.createIndex('paperId', 'paperId', { unique: false });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return state.dbPromise;
    }

    async function dbGetAll(storeName) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
    }

    async function dbGet(storeName, key) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        });
    }

    async function dbPut(storeName, value) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).put(value);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbDeletePaperAndStrokes(paperId) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(['papers', 'strokes'], 'readwrite');
            tx.objectStore('papers').delete(paperId);
            const idx = tx.objectStore('strokes').index('paperId');
            const req = idx.openCursor(IDBKeyRange.only(paperId));
            req.onsuccess = () => {
                const cur = req.result;
                if (cur) {
                    cur.delete();
                    cur.continue();
                }
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbGetPaperStrokes(paperId) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('strokes', 'readonly');
            const idx = tx.objectStore('strokes').index('paperId');
            const req = idx.getAll(IDBKeyRange.only(paperId));
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
    }

    // ---------- PDF.js Lazy Loader ----------
    function ensurePdfJs() {
        if (window.pdfjsLib) {
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_CDN;
            return Promise.resolve(window.pdfjsLib);
        }
        if (state.pdfJsPromise) return state.pdfJsPromise;
        state.pdfJsPromise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = PDFJS_CDN;
            script.async = true;
            script.onload = () => {
                if (window.pdfjsLib) {
                    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_CDN;
                    resolve(window.pdfjsLib);
                } else {
                    reject(new Error('PDF.js 加载失败'));
                }
            };
            script.onerror = () => {
                state.pdfJsPromise = null;
                reject(new Error('无法加载 PDF 渲染引擎，请检查网络连接'));
            };
            document.head.appendChild(script);
        });
        return state.pdfJsPromise;
    }

    // ---------- Helpers ----------
    function esc(text) {
        return String(text || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function toast(msg) {
        if (typeof window.showToast === 'function') window.showToast(msg);
    }

    function getSubjects() {
        try {
            if (typeof window.getCategories === 'function') return window.getCategories();
        } catch (_) {}
        return [
            { type: 'cat-1', name: '政治' },
            { type: 'cat-2', name: '英语' },
            { type: 'cat-3', name: '337' },
            { type: 'cat-0', name: '手绘' },
            { type: 'cat-4', name: '学习' }
        ];
    }

    function subjectName(type) {
        const hit = getSubjects().find(c => c.type === type);
        return hit ? hit.name : (type || '未分类');
    }

    function formatFileSize(bytes) {
        const n = Number(bytes) || 0;
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    }

    // ---------- Modal Injection ----------
    function ensureStylesAndDom() {
        if (document.getElementById('exam-paper-modal')) return;

        const style = document.createElement('style');
        style.id = 'exam-paper-styles';
        style.textContent = `
            #exam-paper-modal {
                z-index: 120;
                overscroll-behavior: none;
            }
            #exam-paper-modal [hidden] {
                display: none !important;
            }
            #exam-paper-modal.ep-fullscreen {
                padding: 0 !important;
                align-items: stretch !important;
                justify-content: stretch !important;
                background: var(--surface, #ffffff) !important;
            }
            #exam-paper-modal.ep-fullscreen .ep-dialog {
                width: 100vw !important;
                height: 100dvh !important;
                border-radius: 0 !important;
                border: none !important;
                box-shadow: none !important;
                transform: none !important;
            }
            #exam-paper-modal.ep-fullscreen .ep-header {
                padding: calc(12px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) 12px calc(16px + env(safe-area-inset-left, 0px)) !important;
            }
            #exam-paper-modal.ep-fullscreen .ep-footer {
                padding: 8px calc(16px + env(safe-area-inset-right, 0px)) calc(10px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px)) !important;
            }
            #exam-paper-modal.ep-fullscreen .ep-library {
                padding: 16px calc(18px + env(safe-area-inset-right, 0px)) calc(24px + env(safe-area-inset-bottom, 0px)) calc(18px + env(safe-area-inset-left, 0px)) !important;
            }
            .ep-cloud-card {
                border-style: dashed !important;
                background: color-mix(in srgb, var(--accent, #006fee) 4%, var(--surface, #ffffff)) !important;
            }
            #exam-paper-modal .ep-dialog {
                position: relative;
                width: min(1320px, calc(100vw - 28px));
                height: min(92vh, 920px);
                max-width: none !important;
                max-height: none !important;
                padding: 0 !important;
                border-radius: 24px !important;
                overflow: hidden;
                overscroll-behavior: none;
                display: flex;
                flex-direction: column;
                background: var(--surface, #ffffff) !important;
                border: 1px solid var(--border, rgba(15, 23, 42, 0.08)) !important;
            }
            .ep-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 12px 18px;
                border-bottom: 1px solid var(--border, #e4e4e7);
                background: var(--surface, #ffffff);
                flex-shrink: 0;
                transition: transform 0.22s ease, opacity 0.2s ease;
            }
            .ep-head-left {
                display: flex;
                align-items: center;
                gap: 10px;
                min-width: 0;
                flex: 1;
            }
            .ep-title {
                font-size: 16px;
                font-weight: 700;
                color: var(--foreground, #11181c);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .ep-badge {
                font-size: 11px;
                font-weight: 600;
                padding: 3px 9px;
                border-radius: 999px;
                background: var(--surface-secondary, #f4f4f5);
                color: var(--muted, #71717a);
                white-space: nowrap;
            }
            .ep-head-right {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-shrink: 0;
            }
            .ep-icon-btn {
                height: 36px !important;
                min-height: 36px !important;
                min-width: 36px !important;
                padding: 0 11px !important;
                border-radius: 12px !important;
                border: none !important;
                background: var(--surface-secondary, #f4f4f5) !important;
                color: var(--foreground, #3f3f46) !important;
                font-size: 13px !important;
                font-weight: 600 !important;
                line-height: 1 !important;
                box-sizing: border-box !important;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
                gap: 6px;
                white-space: nowrap;
                flex: 0 0 auto;
                cursor: pointer;
                transition: background 0.15s ease, color 0.15s ease;
            }
            .ep-icon-btn:hover {
                background: color-mix(in srgb, var(--foreground, #18181b) 10%, transparent) !important;
            }
            .ep-icon-btn.primary {
                background: var(--accent, #006fee) !important;
                color: #ffffff !important;
            }
            .ep-icon-btn.active {
                background: var(--accent-soft, #e6f1fe) !important;
                color: var(--accent, #006fee) !important;
            }
            .ep-icon-btn.danger {
                background: rgba(243, 18, 96, 0.10) !important;
                color: #f31260 !important;
            }
            .ep-icon-btn:disabled {
                opacity: 0.4;
                cursor: not-allowed;
            }
            .ep-segment {
                display: inline-flex;
                align-items: center;
                padding: 3px;
                border-radius: 12px;
                background: var(--surface-secondary, #f4f4f5);
                gap: 2px;
                flex: 0 0 auto;
            }
            .ep-seg-btn {
                height: 30px !important;
                min-height: 30px !important;
                padding: 0 11px !important;
                border: none !important;
                border-radius: 9px !important;
                background: transparent !important;
                color: var(--muted, #71717a) !important;
                font-size: 12px !important;
                font-weight: 600 !important;
                line-height: 1 !important;
                box-sizing: border-box !important;
                white-space: nowrap;
                cursor: pointer;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
                gap: 5px;
                transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
            }
            .ep-seg-btn.active {
                background: var(--surface, #ffffff) !important;
                color: var(--foreground, #11181c) !important;
                box-shadow: 0 1px 3px rgba(15, 23, 42, 0.10);
            }

            /* Library view */
            .ep-library {
                flex: 1;
                min-height: 0;
                overflow-y: auto;
                padding: 18px 20px 24px;
                display: flex;
                flex-direction: column;
                gap: 14px;
            }
            .ep-library.ep-drop-active {
                outline: 2px dashed var(--accent, #006fee);
                outline-offset: -8px;
                background: color-mix(in srgb, var(--accent, #006fee) 4%, transparent);
            }
            .ep-filter-row {
                display: flex;
                flex-wrap: wrap;
                gap: 8px;
                align-items: center;
            }
            .ep-chip {
                height: 32px !important;
                min-height: 32px !important;
                padding: 0 13px !important;
                border-radius: 999px !important;
                border: 1px solid var(--border, #e4e4e7) !important;
                background: var(--surface, #ffffff) !important;
                color: var(--muted, #52525b) !important;
                font-size: 12.5px !important;
                font-weight: 600 !important;
                line-height: 1 !important;
                box-sizing: border-box !important;
                white-space: nowrap;
                cursor: pointer;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
            }
            .ep-chip.active {
                background: var(--accent-soft, #e6f1fe) !important;
                border-color: color-mix(in srgb, var(--accent, #006fee) 35%, transparent) !important;
                color: var(--accent, #006fee) !important;
            }
            .ep-toolbar {
                display: flex;
                gap: 10px;
                align-items: center;
            }
            .ep-search {
                flex: 1;
                height: 40px !important;
                border-radius: 13px !important;
                border: 1.5px solid transparent !important;
                background: var(--surface-secondary, #f4f4f5) !important;
                color: var(--foreground, #11181c) !important;
                padding: 0 14px !important;
                font-size: 13.5px !important;
                outline: none !important;
            }
            .ep-search:focus {
                background: var(--surface, #ffffff) !important;
                border-color: var(--accent, #006fee) !important;
            }
            .ep-grid {
                display: grid;
                grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
                gap: 14px;
            }
            .ep-card {
                border-radius: 18px;
                border: 1px solid var(--border, #e4e4e7);
                background: var(--surface, #ffffff);
                padding: 14px;
                display: flex;
                flex-direction: column;
                gap: 10px;
                cursor: pointer;
                transition: transform 0.14s ease, border-color 0.15s ease, box-shadow 0.15s ease;
            }
            .ep-card:hover {
                transform: translateY(-2px);
                border-color: color-mix(in srgb, var(--accent, #006fee) 45%, transparent);
                box-shadow: 0 10px 24px rgba(15, 23, 42, 0.07);
            }
            .ep-card-top {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 8px;
            }
            .ep-pdf-icon {
                width: 40px;
                height: 40px;
                border-radius: 12px;
                background: rgba(239, 68, 68, 0.10);
                color: #ef4444;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                font-size: 18px;
                flex: 0 0 40px;
            }
            .ep-card-title {
                font-size: 14px;
                font-weight: 700;
                color: var(--foreground, #11181c);
                line-height: 1.4;
                display: -webkit-box;
                -webkit-line-clamp: 2;
                -webkit-box-orient: vertical;
                overflow: hidden;
            }
            .ep-card-meta {
                display: flex;
                align-items: center;
                justify-content: space-between;
                font-size: 11.5px;
                color: var(--muted, #71717a);
                margin-top: auto;
            }
            .ep-empty {
                width: 100%;
                box-sizing: border-box;
                min-height: 280px;
                border: 1.5px dashed var(--border, #d4d4d8);
                border-radius: 20px;
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: 10px;
                padding: 32px;
                text-align: center;
                color: var(--muted, #71717a);
            }

            /* Viewer view */
            .ep-viewer {
                flex: 1;
                min-height: 0;
                display: flex;
                flex-direction: column;
                background: #eef1f6;
                position: relative;
            }
            body.dark-mode .ep-viewer {
                background: #0c0c0f;
            }
            .ep-ink-bar {
                display: flex;
                align-items: center;
                justify-content: flex-start;
                flex-wrap: nowrap;
                overflow-x: auto;
                -webkit-overflow-scrolling: touch;
                scrollbar-width: none;
                gap: 8px;
                padding: 8px calc(14px + env(safe-area-inset-right, 0px)) 8px calc(14px + env(safe-area-inset-left, 0px));
                background: var(--surface, #ffffff);
                border-bottom: 1px solid var(--border, #e4e4e7);
                flex-shrink: 0;
            }
            .ep-ink-bar::-webkit-scrollbar {
                display: none;
            }
            @media (min-width: 1080px) {
                .ep-ink-bar {
                    justify-content: center;
                }
            }
            .ep-color-dot {
                width: 24px !important;
                height: 24px !important;
                min-width: 24px !important;
                min-height: 24px !important;
                padding: 0 !important;
                border-radius: 999px !important;
                border: 2px solid transparent !important;
                box-shadow: inset 0 0 0 1px rgba(15, 23, 42, 0.16);
                cursor: pointer;
                transition: transform 0.12s ease, box-shadow 0.14s ease;
            }
            body.dark-mode .ep-color-dot {
                box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.28);
            }
            .ep-color-dot.active {
                transform: scale(1.12);
                box-shadow: 0 0 0 2px var(--surface, #fff), 0 0 0 4px var(--accent, #006fee);
            }
            body.dark-mode .ep-color-dot.active {
                box-shadow: 0 0 0 2px #18181b, 0 0 0 4px var(--accent, #006fee);
            }
            .ep-divider {
                width: 1px;
                height: 20px;
                background: var(--border, #e4e4e7);
                margin: 0 2px;
            }
            .ep-stage {
                flex: 1;
                min-height: 0;
                overflow: auto;
                overscroll-behavior: none;
                -webkit-overflow-scrolling: touch;
                touch-action: pan-x pan-y;
                padding: 18px 16px 28px;
                display: block;
                text-align: center;
            }
            .ep-stage.ep-dragging,
            .ep-stage.ep-dragging .ep-ink-canvas {
                cursor: grabbing !important;
            }
            .ep-zoom-spacer {
                position: relative;
                display: inline-block;
                margin: 0 auto;
                text-align: left;
                vertical-align: top;
            }
            .ep-spread {
                display: inline-flex;
                gap: 16px;
                align-items: flex-start;
                justify-content: center;
                text-align: left;
                transform-origin: 0 0;
                will-change: transform;
            }
            .ep-page-wrap {
                position: relative;
                background: #ffffff;
                border-radius: 10px;
                box-shadow: 0 10px 30px rgba(15, 23, 42, 0.12);
                overflow: hidden;
                flex-shrink: 0;
            }
            .ep-pdf-canvas {
                display: block;
                user-select: none;
                -webkit-user-select: none;
            }
            .ep-board-sheet {
                width: 100%;
                height: 100%;
                background-color: #ffffff;
                background-image: radial-gradient(rgba(15, 23, 42, 0.13) 1px, transparent 1px);
                background-size: 24px 24px;
                user-select: none;
                -webkit-user-select: none;
            }
            .ep-board-sheet.style-lined {
                background-image: repeating-linear-gradient(to bottom, transparent 0, transparent 31px, rgba(15, 23, 42, 0.09) 31px, rgba(15, 23, 42, 0.09) 32px);
                background-size: 100% 32px;
            }
            .ep-board-sheet.style-grid {
                background-image:
                    linear-gradient(to right, rgba(15, 23, 42, 0.07) 1px, transparent 1px),
                    linear-gradient(to bottom, rgba(15, 23, 42, 0.07) 1px, transparent 1px);
                background-size: 24px 24px;
            }
            .ep-board-sheet.style-blank {
                background-image: none;
            }
            .ep-docx-sheet {
                background: #ffffff;
                color: #11181c;
                padding: 44px 48px;
                box-sizing: border-box;
                font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif;
                font-size: 15px;
                line-height: 1.8;
                user-select: none;
                -webkit-user-select: none;
            }
            .ep-docx-sheet h1 { font-size: 1.55em; font-weight: 800; margin: 0 0 14px; }
            .ep-docx-sheet h2 { font-size: 1.3em; font-weight: 700; margin: 18px 0 10px; }
            .ep-docx-sheet h3 { font-size: 1.12em; font-weight: 700; margin: 14px 0 8px; }
            .ep-docx-sheet p { margin: 0 0 10px; }
            .ep-docx-sheet ul, .ep-docx-sheet ol { padding-left: 22px; margin: 0 0 12px; }
            .ep-docx-sheet table { width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 13.5px; }
            .ep-docx-sheet th, .ep-docx-sheet td { border: 1px solid #d4d4d8; padding: 6px 10px; text-align: left; }
            .ep-docx-sheet img { max-width: 100%; height: auto; border-radius: 6px; }
            .ep-ink-canvas {
                position: absolute;
                inset: 0;
                width: 100%;
                height: 100%;
                touch-action: pan-x pan-y;
                cursor: grab;
            }
            .ep-viewer.drawing-active:not(.pencil-only) .ep-ink-canvas {
                touch-action: none;
                cursor: crosshair;
            }
            .ep-viewer.eraser-active:not(.pencil-only) .ep-ink-canvas {
                touch-action: none;
                cursor: cell;
            }
            .ep-page-num-pill {
                position: absolute;
                right: 10px;
                bottom: 10px;
                padding: 2px 8px;
                border-radius: 999px;
                background: rgba(15, 23, 42, 0.55);
                color: #ffffff;
                font-size: 11px;
                font-weight: 600;
                pointer-events: none;
            }
            .ep-footer {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 8px 16px;
                background: var(--surface, #ffffff);
                border-top: 1px solid var(--border, #e4e4e7);
                flex-shrink: 0;
                transition: transform 0.22s ease, opacity 0.2s ease;
            }
            #exam-paper-modal.ep-immersive .ep-header {
                position: absolute;
                top: 0;
                left: 0;
                right: 0;
                z-index: 20;
                transform: translateY(-105%);
                opacity: 0;
                pointer-events: none;
            }
            #exam-paper-modal.ep-immersive .ep-footer {
                position: absolute;
                bottom: 0;
                left: 0;
                right: 0;
                z-index: 20;
                transform: translateY(105%);
                opacity: 0;
                pointer-events: none;
            }
            #exam-paper-modal.ep-immersive .ep-stage {
                padding-top: calc(14px + env(safe-area-inset-top, 0px));
                padding-bottom: calc(18px + env(safe-area-inset-bottom, 0px));
            }
            .ep-spread.ep-zooming {
                transform-origin: center top;
                will-change: transform;
            }
            .ep-zoom-hud {
                position: absolute;
                left: 50%;
                top: 50%;
                transform: translate(-50%, -50%) scale(0.94);
                z-index: 30;
                padding: 8px 16px;
                border-radius: 999px;
                background: rgba(15, 23, 42, 0.78);
                color: #ffffff;
                font-size: 14px;
                font-weight: 700;
                letter-spacing: 0.02em;
                pointer-events: none;
                opacity: 0;
                transition: opacity 0.16s ease, transform 0.16s ease;
                backdrop-filter: blur(8px);
                -webkit-backdrop-filter: blur(8px);
            }
            .ep-zoom-hud.show {
                opacity: 1;
                transform: translate(-50%, -50%) scale(1);
            }
            #ep-zoom-label {
                cursor: pointer;
                user-select: none;
                -webkit-user-select: none;
            }
            .ep-dock-center {
                flex: 1;
                min-width: 0;
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 8px;
                overflow-x: auto;
                -webkit-overflow-scrolling: touch;
                scrollbar-width: none;
                padding: 2px 4px;
            }
            .ep-dock-center::-webkit-scrollbar {
                display: none;
            }
            @media (max-width: 1120px) {
                .ep-dock-center {
                    justify-content: flex-start;
                }
            }
            .ep-page-nav {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-shrink: 0;
            }
            .ep-page-indicator {
                font-size: 13px;
                font-weight: 700;
                color: var(--foreground, #11181c);
                min-width: 68px;
                text-align: center;
            }
            .ep-loading {
                padding: 48px 20px;
                font-size: 14px;
                font-weight: 600;
                color: var(--muted, #71717a);
            }

            body.dark-mode #exam-paper-modal .ep-dialog,
            body.dark-mode .ep-header,
            body.dark-mode .ep-ink-bar,
            body.dark-mode .ep-footer,
            body.dark-mode .ep-card {
                background: #18181b !important;
                border-color: #27272a !important;
            }
            body.dark-mode .ep-seg-btn.active {
                background: #27272a !important;
                color: #fafafa !important;
            }
            @media (max-width: 768px) {
                #exam-paper-modal {
                    padding: 0 !important;
                    align-items: stretch !important;
                }
                #exam-paper-modal .ep-dialog {
                    width: 100vw !important;
                    height: 100dvh !important;
                    border-radius: 0 !important;
                    border: none !important;
                }
                .ep-header {
                    padding-top: calc(10px + env(safe-area-inset-top, 0px));
                }
                .ep-footer {
                    padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
                }
                .ep-hide-sm {
                    display: none !important;
                }
            }
        `;
        document.head.appendChild(style);

        const modal = document.createElement('div');
        modal.id = 'exam-paper-modal';
        modal.className = 'modal-overlay';
        modal.innerHTML = `
            <div class="modal-content ep-dialog">
                <div class="ep-header">
                    <div class="ep-head-left">
                        <button type="button" id="ep-back-btn" class="ep-icon-btn" hidden aria-label="返回试卷列表">
                            <i class="fas fa-chevron-left"></i>
                        </button>
                        <div id="ep-header-title" class="ep-title">试卷库 · PDF 批改</div>
                        <span id="ep-header-badge" class="ep-badge">0 份试卷</span>
                    </div>
                    <div class="ep-head-right">
                        <div id="ep-view-mode-seg" class="ep-segment" hidden role="group" aria-label="单双页切换">
                            <button type="button" class="ep-seg-btn active" data-mode="single">单页</button>
                            <button type="button" class="ep-seg-btn" data-mode="double">双页</button>
                        </div>
                        <button type="button" id="ep-paper-style-btn" class="ep-icon-btn" hidden title="切换白板纸张样式（点阵 / 横线 / 方格 / 空白）">
                            <i class="fas fa-border-all"></i><span>点阵</span>
                        </button>
                        <button type="button" id="ep-relink-btn" class="ep-icon-btn ep-hide-sm" hidden title="从 iCloud / 本地重新选择新版 PDF，保留全部笔迹">
                            <i class="fas fa-sync-alt"></i><span>更新 PDF</span>
                        </button>
                        <button type="button" id="ep-export-btn" class="ep-icon-btn ep-hide-sm" hidden title="导出当前页批注图">
                            <i class="fas fa-download"></i><span>导出</span>
                        </button>
                        <button type="button" id="ep-fullscreen-btn" class="ep-icon-btn" title="切换全屏 / 窗口模式" aria-label="切换全屏或窗口模式">
                            <i class="fas fa-compress"></i>
                        </button>
                        <button type="button" id="ep-close-btn" class="ep-icon-btn" aria-label="关闭">&times;</button>
                    </div>
                </div>

                <!-- Library View -->
                <div id="ep-library-view" class="ep-library">
                    <div class="ep-toolbar">
                        <input type="text" id="ep-search-input" class="ep-search" placeholder="搜索试卷或白板名称…">
                        <input type="file" id="ep-file-input" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" multiple hidden>
                        <button type="button" id="ep-new-board-btn" class="ep-icon-btn" title="新建空白手写白板">
                            <i class="fas fa-chalkboard"></i><span>新建白板</span>
                        </button>
                        <button type="button" id="ep-upload-btn" class="ep-icon-btn primary">
                            <i class="fas fa-cloud-upload-alt"></i><span>上传 PDF / Word</span>
                        </button>
                    </div>
                    <div id="ep-paper-grid" class="ep-grid"></div>
                </div>

                <!-- Viewer View -->
                <div id="ep-viewer-view" class="ep-viewer" hidden style="position:relative;">
                    <div id="ep-stage" class="ep-stage">
                        <div id="ep-zoom-spacer" class="ep-zoom-spacer">
                            <div id="ep-spread" class="ep-spread"></div>
                        </div>
                    </div>
                    <div id="ep-zoom-hud" class="ep-zoom-hud" aria-live="polite">100%</div>
                    <div class="ep-footer">
                        <div class="ep-page-nav">
                            <button type="button" id="ep-prev-btn" class="ep-icon-btn" title="上一页"><i class="fas fa-chevron-left"></i></button>
                            <span id="ep-page-indicator" class="ep-page-indicator">1 / 1</span>
                            <button type="button" id="ep-next-btn" class="ep-icon-btn" title="下一页"><i class="fas fa-chevron-right"></i></button>
                            <button type="button" id="ep-add-board-page-btn" class="ep-icon-btn" hidden title="新增一页空白白板"><i class="fas fa-plus"></i></button>
                        </div>
                        <div class="ep-dock-center">
                            <div class="ep-segment" id="ep-tool-seg" role="group" aria-label="批注工具">
                                <button type="button" class="ep-seg-btn active" data-tool="browse" title="浏览滚动"><i class="fas fa-hand-paper"></i><span>浏览</span></button>
                                <button type="button" class="ep-seg-btn" data-tool="pen" title="画笔批改"><i class="fas fa-pen"></i><span>画笔</span></button>
                                <button type="button" class="ep-seg-btn" data-tool="highlighter" title="荧光笔"><i class="fas fa-highlighter"></i><span>荧光</span></button>
                                <button type="button" class="ep-seg-btn" data-tool="eraser" title="橡皮擦"><i class="fas fa-eraser"></i><span>擦除</span></button>
                            </div>
                            <span class="ep-divider"></span>
                            <div id="ep-color-row" style="display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;">
                                ${INK_COLORS.map((c, i) => `<button type="button" class="ep-color-dot${i === 0 ? ' active' : ''}" data-color="${c.hex}" title="${c.label}" style="background:${c.hex} !important;"></button>`).join('')}
                            </div>
                            <span class="ep-divider"></span>
                            <div class="ep-segment" id="ep-width-seg" role="group" aria-label="笔触粗细">
                                ${STROKE_WIDTHS.map((w, i) => `<button type="button" class="ep-seg-btn${i === 1 ? ' active' : ''}" data-width="${w.factor}">${w.label}</button>`).join('')}
                            </div>
                            <span class="ep-divider"></span>
                            <button type="button" id="ep-pencil-only-btn" class="ep-icon-btn" title="开启后仅响应 Apple Pencil 书写，手指始终用于滚动">
                                <i class="fas fa-pencil-alt"></i><span class="ep-hide-sm">仅 Pencil</span>
                            </button>
                            <button type="button" id="ep-undo-btn" class="ep-icon-btn" title="撤销一笔"><i class="fas fa-undo"></i></button>
                            <button type="button" id="ep-redo-btn" class="ep-icon-btn" title="重做一笔"><i class="fas fa-redo"></i></button>
                            <button type="button" id="ep-clear-page-btn" class="ep-icon-btn danger" title="清空当前页笔迹"><i class="fas fa-trash-alt"></i></button>
                        </div>
                        <div class="ep-page-nav">
                            <button type="button" id="ep-zoom-out-btn" class="ep-icon-btn" title="缩小"><i class="fas fa-minus"></i></button>
                            <span id="ep-zoom-label" class="ep-badge" title="点击重置为 100%">100%</span>
                            <button type="button" id="ep-zoom-in-btn" class="ep-icon-btn" title="放大"><i class="fas fa-plus"></i></button>
                        </div>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
        bindEvents();
    }

    function bindEvents() {
        document.getElementById('ep-close-btn').addEventListener('click', close);
        document.getElementById('ep-back-btn').addEventListener('click', showLibrary);
        document.getElementById('ep-fullscreen-btn').addEventListener('click', toggleFullscreen);
        document.getElementById('ep-paper-style-btn').addEventListener('click', cycleWhiteboardPaperStyle);
        document.getElementById('ep-relink-btn').addEventListener('click', () => {
            if (!state.activePaper) return;
            state.relinkTargetKey = state.activePaper.paperKey || normalizePaperKey(state.activePaper.title);
            const inp = document.getElementById('ep-file-input');
            inp.value = '';
            inp.click();
        });
        document.getElementById('ep-new-board-btn').addEventListener('click', createWhiteboard);
        document.getElementById('ep-add-board-page-btn').addEventListener('click', addWhiteboardPage);
        document.getElementById('ep-upload-btn').addEventListener('click', () => {
            state.relinkTargetKey = null;
            const inp = document.getElementById('ep-file-input');
            inp.value = '';
            inp.click();
        });
        document.getElementById('ep-file-input').addEventListener('change', (e) => {
            const files = Array.from(e.target.files || []);
            e.target.value = '';
            if (files.length) importPdfFiles(files);
        });
        document.getElementById('ep-search-input').addEventListener('input', (e) => {
            state.searchQuery = e.target.value.trim();
            renderLibraryGrid();
        });

        // Drag and drop PDFs into library
        const lib = document.getElementById('ep-library-view');
        let dragDepth = 0;
        lib.addEventListener('dragenter', (e) => {
            if (!e.dataTransfer?.types?.includes('Files')) return;
            e.preventDefault();
            dragDepth++;
            lib.classList.add('ep-drop-active');
        });
        lib.addEventListener('dragover', (e) => {
            if (!e.dataTransfer?.types?.includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
        });
        lib.addEventListener('dragleave', () => {
            dragDepth = Math.max(0, dragDepth - 1);
            if (dragDepth === 0) lib.classList.remove('ep-drop-active');
        });
        lib.addEventListener('drop', (e) => {
            dragDepth = 0;
            lib.classList.remove('ep-drop-active');
            const files = Array.from(e.dataTransfer?.files || []);
            if (files.length) {
                e.preventDefault();
                importPdfFiles(files);
            }
        });

        // Single / double page toggle
        document.getElementById('ep-view-mode-seg').addEventListener('click', (e) => {
            const btn = e.target.closest('.ep-seg-btn');
            if (!btn) return;
            setViewMode(btn.dataset.mode);
        });

        // Tool toggle
        document.getElementById('ep-tool-seg').addEventListener('click', (e) => {
            const btn = e.target.closest('.ep-seg-btn');
            if (!btn) return;
            setTool(btn.dataset.tool);
        });

        // Color picker
        document.getElementById('ep-color-row').addEventListener('click', (e) => {
            const dot = e.target.closest('.ep-color-dot');
            if (!dot) return;
            state.color = dot.dataset.color;
            document.querySelectorAll('#ep-color-row .ep-color-dot').forEach(el => {
                el.classList.toggle('active', el === dot);
            });
            if (state.tool === 'browse' || state.tool === 'eraser') setTool('pen');
        });

        // Width picker
        document.getElementById('ep-width-seg').addEventListener('click', (e) => {
            const btn = e.target.closest('.ep-seg-btn');
            if (!btn) return;
            state.widthFactor = Number(btn.dataset.width) || 0.0045;
            document.querySelectorAll('#ep-width-seg .ep-seg-btn').forEach(el => {
                el.classList.toggle('active', el === btn);
            });
        });

        // Apple Pencil only toggle
        document.getElementById('ep-pencil-only-btn').addEventListener('click', () => {
            state.pencilOnly = !state.pencilOnly;
            state.userDisabledPencilOnly = !state.pencilOnly;
            document.getElementById('ep-pencil-only-btn').classList.toggle('active', state.pencilOnly);
            document.getElementById('ep-viewer-view')?.classList.toggle('pencil-only', state.pencilOnly);
            toast(state.pencilOnly ? '已开启仅 Apple Pencil 书写（手指/鼠标用于拖动画板）' : '已关闭仅 Pencil 限制（触控/鼠标均可画）');
        });

        // Undo / Redo / Clear
        document.getElementById('ep-undo-btn').addEventListener('click', undoCurrentPage);
        document.getElementById('ep-redo-btn').addEventListener('click', redoCurrentPage);
        document.getElementById('ep-clear-page-btn').addEventListener('click', clearCurrentPageStrokes);
        document.getElementById('ep-export-btn').addEventListener('click', exportCurrentSpreadPng);

        // Navigation & zoom
        document.getElementById('ep-prev-btn').addEventListener('click', () => stepPage(-1));
        document.getElementById('ep-next-btn').addEventListener('click', () => stepPage(1));
        document.getElementById('ep-zoom-out-btn').addEventListener('click', () => adjustZoom(-0.15));
        document.getElementById('ep-zoom-in-btn').addEventListener('click', () => adjustZoom(0.15));
        document.getElementById('ep-zoom-label').addEventListener('click', () => setZoom(1.0));

        // Immersive tap-to-toggle toolbars, double-tap zoom, mouse drag-pan,
        // touch pinch-to-zoom, Safari gesturestart/change (iOS & macOS Safari) & Ctrl/Cmd+wheel zoom
        const stageEl = document.getElementById('ep-stage');
        const spreadEl = document.getElementById('ep-spread');
        let tapStart = null;
        let lastTap = null;
        let singleTapTimer = null;
        let dragPanState = null;
        let pinchState = null;
        let gestureState = null;
        let lastPinchEndAt = 0;
        let wheelTargetZoom = null;
        let wheelCommitTimer = null;

        const getTouchDistance = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

        stageEl.addEventListener('pointerdown', (e) => {
            if (!state.open || state.step !== 'viewer') return;
            if (e.button && e.button !== 0) return;
            if (e.target?.closest?.('button, a, input, textarea, select')) return;
            if (pinchState || gestureState) {
                tapStart = null;
                dragPanState = null;
                return;
            }
            tapStart = {
                pointerId: e.pointerId,
                pointerType: e.pointerType,
                onCanvas: !!e.target.closest('.ep-ink-canvas'),
                x: e.clientX,
                y: e.clientY,
                scrollLeft: stageEl.scrollLeft,
                scrollTop: stageEl.scrollTop,
                time: Date.now()
            };
            // Mouse drag-to-pan in browse mode or when Pencil-only is enabled
            if (e.pointerType === 'mouse' && (state.tool === 'browse' || state.pencilOnly)) {
                dragPanState = {
                    pointerId: e.pointerId,
                    startX: e.clientX,
                    startY: e.clientY,
                    startScrollLeft: stageEl.scrollLeft,
                    startScrollTop: stageEl.scrollTop,
                    moved: false
                };
            }
        });

        stageEl.addEventListener('pointermove', (e) => {
            if (!dragPanState || dragPanState.pointerId !== e.pointerId) return;
            const dx = e.clientX - dragPanState.startX;
            const dy = e.clientY - dragPanState.startY;
            if (!dragPanState.moved && Math.hypot(dx, dy) > 5) {
                dragPanState.moved = true;
                stageEl.classList.add('ep-dragging');
            }
            if (dragPanState.moved) {
                stageEl.scrollLeft = dragPanState.startScrollLeft - dx;
                stageEl.scrollTop = dragPanState.startScrollTop - dy;
            }
        });

        const endMouseDrag = (e) => {
            if (dragPanState && (!e || e.pointerId === undefined || dragPanState.pointerId === e.pointerId)) {
                dragPanState = null;
                stageEl.classList.remove('ep-dragging');
            }
        };
        window.addEventListener('pointerup', (e) => {
            if (e.pointerType === 'pen') {
                state.activePenIds.delete(e.pointerId);
                state.lastPenUpAt = Date.now();
            }
            endMouseDrag(e);
        });
        window.addEventListener('pointercancel', (e) => {
            if (e.pointerType === 'pen') {
                state.activePenIds.delete(e.pointerId);
                state.lastPenUpAt = Date.now();
            }
            endMouseDrag(e);
        });
        window.addEventListener('blur', () => {
            state.activePenIds.clear();
            endMouseDrag();
        });

        stageEl.addEventListener('pointerup', (e) => {
            endMouseDrag(e);
            if (!tapStart || tapStart.pointerId !== e.pointerId) return;
            const start = tapStart;
            tapStart = null;
            if (!state.open || state.step !== 'viewer') return;
            if (pinchState || gestureState || Date.now() - lastPinchEndAt < 350) return;
            // Apple Pencil always writes; single-tap fullscreen toggle & double-tap zoom work via finger/mouse
            // in browse mode, in Pencil-only mode, or when tapping the stage margin outside the ink canvas.
            if (start.pointerType === 'pen') return;
            const canTapToggle = state.tool === 'browse' || state.pencilOnly || !start.onCanvas;
            if (!canTapToggle) return;
            if (e.pointerType === 'touch' && ((e.width || 0) > 72 || (e.height || 0) > 72)) return;
            if (state.activePenIds.size > 0 || Date.now() - state.lastPenUpAt < 300) return;
            if (Date.now() - start.time > 380) return;
            if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 14) return;
            if (Math.abs(stageEl.scrollLeft - start.scrollLeft) > 8 || Math.abs(stageEl.scrollTop - start.scrollTop) > 8) return;

            const now = Date.now();
            if (lastTap && (now - lastTap.time) < 260 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 28) {
                clearTimeout(singleTapTimer);
                singleTapTimer = null;
                lastTap = null;
                setZoom(state.zoom > 1.15 ? 1.0 : 1.6, { clientX: e.clientX, clientY: e.clientY });
                return;
            }
            lastTap = { x: e.clientX, y: e.clientY, time: now };
            clearTimeout(singleTapTimer);
            singleTapTimer = setTimeout(() => {
                singleTapTimer = null;
                if (state.open && state.step === 'viewer') {
                    setImmersive(!state.immersive);
                }
            }, 250);
        });

        stageEl.addEventListener('pointercancel', (e) => {
            endMouseDrag(e);
            tapStart = null;
        });

        const getTouchMidpoint = (t1, t2) => ({
            x: (t1.clientX + t2.clientX) / 2,
            y: (t1.clientY + t2.clientY) / 2
        });

        let multiTapState = null; // 2-finger tap = Undo, 3-finger tap = Redo
        let multiTapBlocked = false; // blocked if stylus/palm/4+ fingers appear in this touch sequence
        let swipeState = null;    // horizontal swipe to turn page
        let twoFingerSwipe = null; // 2-finger horizontal swipe to turn page (works even in drawing mode!)
        const isPalmTouch = (t) => (t?.radiusX || 0) > 38 || (t?.radiusY || 0) > 38;
        const isPenBusy = () => state.activePenIds.size > 0 || (Date.now() - state.lastPenUpAt) < 350;
        const isTouchCapable = () => ('ontouchstart' in window) && (navigator.maxTouchPoints || 0) > 0;

        stageEl.addEventListener('touchstart', (e) => {
            if (!state.open || state.step !== 'viewer') return;
            const touchesArr = Array.from(e.touches);
            const hasStylus = touchesArr.some(t => t?.touchType === 'stylus');
            // Self-heal any leaked pen pointerId: if Safari reports touches with no stylus, no pen is currently down
            if (!hasStylus && state.activePenIds.size > 0) {
                state.activePenIds.clear();
            }
            const hasPalm = touchesArr.some(isPalmTouch);
            const penBusy = isPenBusy();
            if (hasStylus || hasPalm || penBusy || e.touches.length > 3) {
                multiTapState = null;
                multiTapBlocked = true;
            }
            // Track 1-finger swipe-to-turn-page in browse or Pencil-only mode
            if (e.touches.length === 1) {
                const t = e.touches[0];
                if (!hasStylus && !hasPalm && !penBusy && (state.tool === 'browse' || state.pencilOnly)) {
                    swipeState = {
                        startX: t.clientX,
                        startY: t.clientY,
                        startScrollLeft: stageEl.scrollLeft,
                        maxScrollLeft: Math.max(0, stageEl.scrollWidth - stageEl.clientWidth),
                        time: Date.now(),
                        cancelled: false
                    };
                } else {
                    swipeState = null;
                }
            } else {
                swipeState = null;
            }
            // Track genuine 2-finger / 3-finger fingertip tap (Undo / Redo)
            if (!multiTapBlocked && (e.touches.length === 2 || e.touches.length === 3)) {
                const pts = touchesArr.map(t => ({ x: t.clientX, y: t.clientY }));
                multiTapState = {
                    count: Math.max(multiTapState?.count || 0, e.touches.length),
                    startTime: multiTapState?.startTime || Date.now(),
                    startPts: pts,
                    moved: multiTapState?.moved || false
                };
            }
            if (e.touches.length === 2) {
                e.preventDefault();
                clearTimeout(singleTapTimer);
                singleTapTimer = null;
                tapStart = null;
                lastTap = null;
                endMouseDrag();
                // Block only stylus touches from triggering 2-finger pinch/swipe;
                // never block two fingers based on touch radius (thumbs on iPad often report large radiusX/Y).
                if (hasStylus) {
                    pinchState = null;
                    twoFingerSwipe = null;
                    return;
                }
                const dist = getTouchDistance(e.touches[0], e.touches[1]);
                const mid = getTouchMidpoint(e.touches[0], e.touches[1]);
                twoFingerSwipe = {
                    startMidX: mid.x,
                    startMidY: mid.y,
                    lastMidX: mid.x,
                    lastMidY: mid.y,
                    startDist: dist,
                    maxDistDelta: 0,
                    time: Date.now()
                };
                // Allow 2-finger pan + pinch-zoom in all tools with two clean fingertips
                if (dist > 16) {
                    const spacer = document.getElementById('ep-zoom-spacer');
                    const spacerRect = spacer ? spacer.getBoundingClientRect() : stageEl.getBoundingClientRect();
                    const startZoom = state.zoom || 1;
                    pinchState = {
                        startDist: dist,
                        startZoom,
                        currentZoom: startZoom,
                        lastMidX: mid.x,
                        lastMidY: mid.y,
                        engaged: false,
                        panned: false,
                        raf: 0,
                        pendingDist: dist,
                        pendingMid: mid,
                        // Logical 1.0x content point pinned under the two-finger midpoint
                        contentX: (mid.x - spacerRect.left) / startZoom,
                        contentY: (mid.y - spacerRect.top) / startZoom,
                        stageRect: stageEl.getBoundingClientRect(),
                        spacerOffsetLeft: spacer ? spacer.offsetLeft : 0,
                        spacerOffsetTop: spacer ? spacer.offsetTop : 0
                    };
                } else {
                    pinchState = null;
                }
            } else {
                twoFingerSwipe = null;
            }
        }, { passive: false });

        stageEl.addEventListener('touchmove', (e) => {
            if (multiTapState && e.touches.length >= 2) {
                const movedDist = Math.max(...Array.from(e.touches).map((t, i) => {
                    const sp = multiTapState.startPts[i] || multiTapState.startPts[0];
                    return sp ? Math.hypot(t.clientX - sp.x, t.clientY - sp.y) : 0;
                }));
                if (movedDist > 14) multiTapState.moved = true;
            }
            if (e.touches.length !== 2) return;
            const touchesArr = Array.from(e.touches);
            if (touchesArr.some(t => t?.touchType === 'stylus')) {
                pinchState = null;
                twoFingerSwipe = null;
                return;
            }
            const dist = getTouchDistance(e.touches[0], e.touches[1]);
            const mid = getTouchMidpoint(e.touches[0], e.touches[1]);
            if (twoFingerSwipe) {
                twoFingerSwipe.lastMidX = mid.x;
                twoFingerSwipe.lastMidY = mid.y;
                twoFingerSwipe.maxDistDelta = Math.max(twoFingerSwipe.maxDistDelta, Math.abs(dist - twoFingerSwipe.startDist));
            }
            if (!pinchState) return;
            e.preventDefault();
            pinchState.pendingDist = dist;
            pinchState.pendingMid = mid;
            if (pinchState.raf) return;
            pinchState.raf = requestAnimationFrame(() => {
                if (!pinchState) return;
                pinchState.raf = 0;
                const curDist = pinchState.pendingDist;
                const curMid = pinchState.pendingMid;
                const dxMid = curMid.x - pinchState.lastMidX;
                const dyMid = curMid.y - pinchState.lastMidY;
                pinchState.lastMidX = curMid.x;
                pinchState.lastMidY = curMid.y;

                if (!pinchState.engaged && Math.abs(curDist - pinchState.startDist) >= 6) {
                    pinchState.engaged = true;
                    twoFingerSwipe = null;
                }

                if (pinchState.engaged) {
                    const nextZoom = clampZoom(pinchState.startZoom * (curDist / pinchState.startDist));
                    pinchState.currentZoom = nextZoom;
                    state.zoom = nextZoom;
                    applyZoomTransform(nextZoom);
                    const spacer = document.getElementById('ep-zoom-spacer');
                    const offsetLeft = spacer ? spacer.offsetLeft : pinchState.spacerOffsetLeft;
                    const offsetTop = spacer ? spacer.offsetTop : pinchState.spacerOffsetTop;
                    const stageRect = pinchState.stageRect;
                    stageEl.scrollLeft = Math.max(0, Math.round(offsetLeft + pinchState.contentX * nextZoom - (curMid.x - stageRect.left)));
                    stageEl.scrollTop = Math.max(0, Math.round(offsetTop + pinchState.contentY * nextZoom - (curMid.y - stageRect.top)));
                    const zoomLabel = document.getElementById('ep-zoom-label');
                    if (zoomLabel) zoomLabel.textContent = `${Math.round(nextZoom * 100)}%`;
                    showZoomHud(nextZoom);
                } else if (Math.abs(dxMid) > 0.5 || Math.abs(dyMid) > 0.5) {
                    // Smooth 2-finger pan even when zoom is unchanged (works in pen/highlighter/eraser!)
                    stageEl.scrollLeft = Math.max(0, stageEl.scrollLeft - dxMid);
                    stageEl.scrollTop = Math.max(0, stageEl.scrollTop - dyMid);
                    pinchState.panned = true;
                }
            });
        }, { passive: false });

        const finishPinch = (e) => {
            const isCancel = e.type === 'touchcancel';
            if (isCancel) {
                multiTapState = null;
                swipeState = null;
                twoFingerSwipe = null;
                if (e.touches.length === 0) multiTapBlocked = false;
            } else if (e.touches.length === 0) {
                const blocked = multiTapBlocked;
                multiTapBlocked = false;
                // Evaluate 2-finger tap (Undo) / 3-finger tap (Redo) once all fingers lift cleanly
                if (multiTapState) {
                    const elapsed = Date.now() - multiTapState.startTime;
                    const count = multiTapState.count;
                    const moved = multiTapState.moved;
                    multiTapState = null;
                    if (!blocked && !moved && elapsed < 240 && !isPenBusy()) {
                        if (count === 2) {
                            if (undoCurrentPage()) showZoomHud('已撤销');
                        } else if (count === 3) {
                            if (redoCurrentPage()) showZoomHud('已重做');
                        }
                    }
                }
                // Evaluate 2-finger horizontal swipe to turn page (works in drawing mode too!)
                if (twoFingerSwipe) {
                    const sw = twoFingerSwipe;
                    twoFingerSwipe = null;
                    const dx = sw.lastMidX - sw.startMidX;
                    const dy = sw.lastMidY - sw.startMidY;
                    const dt = Date.now() - sw.time;
                    if (!blocked && dt < 520 && sw.maxDistDelta < 28 && Math.abs(dx) > 68 && Math.abs(dx) > Math.abs(dy) * 1.5) {
                        const total = getTotalPages();
                        const visible = getVisiblePages();
                        if (dx < 0) {
                            if (visible[visible.length - 1] < total) stepPage(1);
                            else if (state.activePaper?.fileKind === 'board') addWhiteboardPage();
                        } else if (dx > 0 && visible[0] > 1) {
                            stepPage(-1);
                        }
                    }
                }
                // Evaluate 1-finger horizontal swipe to turn page
                if (swipeState && e.changedTouches?.[0]) {
                    const t = e.changedTouches[0];
                    const dx = t.clientX - swipeState.startX;
                    const dy = t.clientY - swipeState.startY;
                    const dt = Date.now() - swipeState.time;
                    const atLeftEdge = swipeState.startScrollLeft <= 4;
                    const atRightEdge = swipeState.startScrollLeft >= swipeState.maxScrollLeft - 4;
                    swipeState = null;
                    if (!blocked && dt < 460 && Math.abs(dx) > 72 && Math.abs(dx) > Math.abs(dy) * 1.6) {
                        const total = getTotalPages();
                        const visible = getVisiblePages();
                        if (dx < 0 && (state.zoom <= 1.05 || atRightEdge)) {
                            if (visible[visible.length - 1] < total) {
                                stepPage(1);
                            } else if (state.activePaper?.fileKind === 'board') {
                                addWhiteboardPage();
                            }
                        } else if (dx > 0 && (state.zoom <= 1.05 || atLeftEdge) && visible[0] > 1) {
                            stepPage(-1);
                        }
                    }
                }
            }
            if (!pinchState || e.touches.length >= 2) return;
            if (pinchState.raf) cancelAnimationFrame(pinchState.raf);
            const wasEngaged = pinchState.engaged;
            pinchState = null;
            if (wasEngaged) {
                lastPinchEndAt = Date.now();
                scheduleCrispPdfRefresh();
            }
        };
        stageEl.addEventListener('touchend', finishPinch, { passive: true });
        stageEl.addEventListener('touchcancel', finishPinch, { passive: true });

        // Safari native gesture events:
        // Always preventDefault() to stop Safari from zooming the whole page,
        // but ONLY drive exam zoom from gesturechange on non-touch Mac trackpads (touchscreens use palm-filtered touchstart/touchmove).
        stageEl.addEventListener('gesturestart', (e) => {
            if (!state.open || state.step !== 'viewer') return;
            e.preventDefault();
            if (isTouchCapable() || isPenBusy()) return;
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            tapStart = null;
            lastTap = null;
            if (!pinchState) {
                gestureState = {
                    startZoom: state.zoom || 1,
                    clientX: Number.isFinite(e.clientX) ? e.clientX : undefined,
                    clientY: Number.isFinite(e.clientY) ? e.clientY : undefined
                };
            }
        }, { passive: false });

        stageEl.addEventListener('gesturechange', (e) => {
            if (!state.open || state.step !== 'viewer') return;
            e.preventDefault();
            if (isTouchCapable() || pinchState || !gestureState) return;
            const nextZoom = clampZoom(gestureState.startZoom * (e.scale || 1));
            setZoom(nextZoom, {
                clientX: Number.isFinite(e.clientX) ? e.clientX : gestureState.clientX,
                clientY: Number.isFinite(e.clientY) ? e.clientY : gestureState.clientY,
                deferCrisp: true
            });
        }, { passive: false });

        stageEl.addEventListener('gestureend', (e) => {
            if (!state.open || state.step !== 'viewer') return;
            e.preventDefault();
            if (!gestureState) return;
            gestureState = null;
            lastPinchEndAt = Date.now();
            scheduleCrispPdfRefresh();
        }, { passive: false });

        stageEl.addEventListener('wheel', (e) => {
            if (!state.open || state.step !== 'viewer') return;
            if (!e.ctrlKey && !e.metaKey) return;
            e.preventDefault();
            const factor = Math.exp(-e.deltaY * 0.004);
            const nextZoom = clampZoom(state.zoom * factor);
            setZoom(nextZoom, { clientX: e.clientX, clientY: e.clientY, deferCrisp: true });
            clearTimeout(wheelCommitTimer);
            wheelCommitTimer = setTimeout(() => {
                scheduleCrispPdfRefresh();
            }, 180);
        }, { passive: false });

        let resizeTimer = null;
        const handleResize = () => {
            if (!state.open || state.step !== 'viewer') return;
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                if (state.open && state.step === 'viewer') renderCurrentSpread();
            }, 180);
        };
        window.addEventListener('resize', handleResize);
        window.addEventListener('orientationchange', handleResize);

        document.addEventListener('keydown', (e) => {
            if (!state.open || state.step !== 'viewer') return;
            if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
            if (e.key === 'Escape' && state.immersive) {
                e.preventDefault();
                setImmersive(false);
            } else if (e.key === 'ArrowLeft') stepPage(-1);
            else if (e.key === 'ArrowRight') stepPage(1);
            else if (e.key === '+' || e.key === '=') {
                e.preventDefault();
                adjustZoom(0.15);
            } else if (e.key === '-' || e.key === '_') {
                e.preventDefault();
                adjustZoom(-0.15);
            } else if (e.key === '0') {
                e.preventDefault();
                setZoom(1.0);
            } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
                e.preventDefault();
                if (e.shiftKey) redoCurrentPage();
                else undoCurrentPage();
            }
        });
    }

    // ---------- Library Actions ----------
    async function loadPapers() {
        const all = await dbGetAll('papers');
        state.papers = all.sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));
    }

    function renderSubjectFilters() {
        const box = document.getElementById('ep-subject-filters');
        if (!box) return;
        const subjects = getSubjects();
        const chips = [{ type: 'all', name: '全部试卷' }, ...subjects];
        box.innerHTML = chips.map(c => `
            <button type="button" class="ep-chip${state.subjectFilter === c.type ? ' active' : ''}" data-sub="${esc(c.type)}">${esc(c.name)}</button>
        `).join('');
        box.querySelectorAll('.ep-chip').forEach(btn => {
            btn.addEventListener('click', () => {
                state.subjectFilter = btn.dataset.sub;
                renderSubjectFilters();
                renderLibraryGrid();
            });
        });
    }

    function renderLibraryGrid() {
        const grid = document.getElementById('ep-paper-grid');
        const badge = document.getElementById('ep-header-badge');
        if (!grid) return;
        const q = state.searchQuery.toLowerCase();
        const list = state.papers.filter(p => {
            if (state.subjectFilter !== 'all' && p.subjectType !== state.subjectFilter) return false;
            if (q && !`${p.title} ${subjectName(p.subjectType)}`.toLowerCase().includes(q)) return false;
            return true;
        });
        if (badge && state.step === 'library') {
            const totalBytes = list.reduce((s, p) => s + (Number(p.size) || 0), 0);
            badge.textContent = list.length
                ? `${list.length} 份本地试卷 (${formatFileSize(totalBytes)})`
                : '仅存本机 · 不占云端流量';
        }
        if (!list.length) {
            grid.innerHTML = '';
            const empty = document.createElement('div');
            empty.className = 'ep-empty';
            empty.style.gridColumn = '1 / -1';
            empty.innerHTML = `
                <i class="fas fa-chalkboard" style="font-size:32px;color:var(--accent,#006fee);opacity:0.75;"></i>
                <div style="font-size:15px;font-weight:700;color:var(--foreground,#11181c);">还没有试卷或白板</div>
                <div style="font-size:12.5px;">可上传 PDF / Word 试卷，或点击上方「新建白板」直接手写草稿与笔记（仅存本机，离线可用）</div>
            `;
            grid.appendChild(empty);
            return;
        }
        const localHtml = list.map(p => {
            const isDocx = p.fileKind === 'docx';
            const isBoard = p.fileKind === 'board';
            const iconStyle = isBoard
                ? 'background:rgba(16,185,129,0.12);color:#059669;'
                : (isDocx ? 'background:rgba(37,99,235,0.12);color:#2563eb;' : '');
            const iconCls = isBoard ? 'fa-chalkboard' : (isDocx ? 'fa-file-word' : 'fa-file-pdf');
            const metaText = isBoard
                ? `白板 · ${Math.max(1, Number(p.pageCount) || 1)} 页`
                : `${isDocx ? 'Word · ' : (p.pageCount ? `${p.pageCount} 页 · ` : '')}${formatFileSize(p.size)}`;
            return `
            <div class="ep-card" data-paper-id="${esc(p.id)}">
                <div class="ep-card-top">
                    <span class="ep-pdf-icon" style="${iconStyle}"><i class="fas ${iconCls}"></i></span>
                    <button type="button" class="ep-icon-btn danger" data-del-id="${esc(p.id)}" title="删除" style="height:28px !important;min-height:28px !important;min-width:28px !important;padding:0 !important;">
                        <i class="fas fa-trash-alt" style="font-size:12px;"></i>
                    </button>
                </div>
                <div class="ep-card-title">${esc(p.title)}</div>
                <div class="ep-card-meta">
                    <span class="ep-badge">${esc(isBoard ? '自由白板' : subjectName(p.subjectType))}</span>
                    <span>${metaText}</span>
                </div>
            </div>`;
        }).join('');
        grid.innerHTML = localHtml;
        grid.querySelectorAll('.ep-card').forEach(card => {
            card.addEventListener('click', (e) => {
                const delBtn = e.target.closest('[data-del-id]');
                if (delBtn) {
                    e.stopPropagation();
                    deletePaper(delBtn.dataset.delId);
                    return;
                }
                openPaper(card.dataset.paperId);
            });
        });
    }

    async function importPdfFiles(files) {
        const raw = Array.from(files || []).filter(Boolean);
        if (raw.some(f => /\.doc$/i.test(f.name || '')) && !raw.some(f => /\.(pdf|docx)$/i.test(f.name || ''))) {
            toast('旧版 .doc 暂不支持直接解析，请先另存为 .docx 或导出 .pdf');
            return;
        }
        const docs = raw.filter(f =>
            /\.(pdf|docx)$/i.test(f.name || '')
            || f.type === 'application/pdf'
            || (f.type || '').includes('wordprocessingml.document')
        );
        if (!docs.length) {
            toast('请选择 PDF 或 Word (.docx) 试卷文件');
            return;
        }
        const subjectType = state.subjectFilter !== 'all' ? state.subjectFilter : (getSubjects()[0]?.type || 'cat-4');
        const relinkKey = state.relinkTargetKey;
        state.relinkTargetKey = null;
        let lastId = null;
        let updatedExisting = false;
        for (const file of docs) {
            try {
                const isDocx = /\.docx$/i.test(file.name || '') || (file.type || '').includes('wordprocessingml.document');
                const fileKind = isDocx ? 'docx' : 'pdf';
                const blob = new Blob([file], {
                    type: isDocx
                        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                        : 'application/pdf'
                });
                const now = new Date().toISOString();
                const fileTitle = (file.name || '未命名试卷').replace(/\.(pdf|docx)$/i, '');
                const paperKey = relinkKey || normalizePaperKey(fileTitle);
                const existing = state.papers.find(p => (p.paperKey || normalizePaperKey(p.title)) === paperKey);
                let pageCount = isDocx ? 1 : 0;
                if (!isDocx) {
                    const probeUrl = URL.createObjectURL(blob);
                    try {
                        const pdfjs = await ensurePdfJs();
                        const doc = await pdfjs.getDocument({ url: probeUrl }).promise;
                        pageCount = doc.numPages || 0;
                        doc.destroy();
                    } catch (_) {} finally {
                        URL.revokeObjectURL(probeUrl);
                    }
                }
                if (existing) {
                    await dbPut('papers', {
                        ...existing,
                        paperKey,
                        fileKind,
                        size: file.size || blob.size,
                        pageCount: pageCount || existing.pageCount || 1,
                        blob,
                        data: undefined,
                        updatedAt: now
                    });
                    lastId = existing.id;
                    updatedExisting = true;
                } else {
                    const id = `paper-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                    await dbPut('papers', {
                        id,
                        paperKey,
                        fileKind,
                        title: fileTitle,
                        subjectType,
                        size: file.size || blob.size,
                        pageCount,
                        lastPage: 1,
                        viewMode: 'single',
                        blob,
                        createdAt: now,
                        updatedAt: now
                    });
                    lastId = id;
                }
            } catch (err) {
                console.warn('导入试卷失败:', err);
            }
        }
        await loadPapers();
        renderLibraryGrid();
        if (docs.length === 1 && lastId) {
            toast(updatedExisting ? '✅ 已更新源文件，原有笔迹已保留' : '✅ 试卷已导入，正在打开…');
            openPaper(lastId);
        } else if (lastId) {
            toast(`✅ 已导入 ${docs.length} 份试卷`);
        }
    }

    async function deletePaper(paperId) {
        if (!confirm('确定删除这份试卷及所有手写批注吗？')) return;
        await dbDeletePaperAndStrokes(paperId);
        await loadPapers();
        renderLibraryGrid();
        toast('已删除试卷');
    }

    // ---------- Viewer & Rendering ----------
    function revokeActiveBlobUrl() {
        if (state.activeBlobUrl) {
            try { URL.revokeObjectURL(state.activeBlobUrl); } catch (_) {}
            state.activeBlobUrl = null;
        }
    }

    function showLibrary() {
        state.step = 'library';
        setImmersive(false);
        if (state.pdfDoc) {
            try { state.pdfDoc.destroy(); } catch (_) {}
            state.pdfDoc = null;
        }
        revokeActiveBlobUrl();
        state.activePaper = null;
        state.strokesByPage.clear();
        state.undoStackByPage.clear();
        state.redoStackByPage.clear();
        state.redoByPage.clear();
        releaseSpreadCanvases(document.getElementById('ep-spread'));
        document.getElementById('ep-library-view').hidden = false;
        document.getElementById('ep-viewer-view').hidden = true;
        document.getElementById('ep-back-btn').hidden = true;
        document.getElementById('ep-view-mode-seg').hidden = true;
        document.getElementById('ep-relink-btn').hidden = true;
        document.getElementById('ep-export-btn').hidden = true;
        document.getElementById('ep-paper-style-btn').hidden = true;
        document.getElementById('ep-add-board-page-btn').hidden = true;
        document.getElementById('ep-header-title').textContent = '试卷库 · PDF 批改';
        renderSubjectFilters();
        renderLibraryGrid();
    }

    async function createWhiteboard() {
        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const label = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
        const id = `board-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const iso = now.toISOString();
        const subjectType = state.subjectFilter !== 'all' ? state.subjectFilter : (getSubjects()[0]?.type || 'cat-4');
        const board = {
            id,
            paperKey: id,
            title: `白板草稿 ${label}`,
            fileKind: 'board',
            subjectType,
            size: 0,
            pageCount: 1,
            lastPage: 1,
            viewMode: 'single',
            createdAt: iso,
            updatedAt: iso
        };
        await dbPut('papers', board);
        await loadPapers();
        state.tool = 'pen';
        await openPaper(id);
        toast('已新建空白白板，可以直接书写');
    }

    async function addWhiteboardPage() {
        if (!state.activePaper || state.activePaper.fileKind !== 'board') return;
        const nextTotal = Math.max(1, Number(state.activePaper.pageCount) || 1) + 1;
        state.activePaper.pageCount = nextTotal;
        state.currentPage = state.viewMode === 'double'
            ? (nextTotal % 2 === 0 ? Math.max(1, nextTotal - 1) : nextTotal)
            : nextTotal;
        persistActivePaperMeta();
        await renderCurrentSpread();
        toast(`已新增第 ${nextTotal} 页白板`);
    }

    async function openPaper(paperId) {
        const paper = await dbGet('papers', paperId);
        const isBoard = paper?.fileKind === 'board';
        if (!paper || (!isBoard && !paper.blob && !paper.data)) {
            toast('找不到该试卷数据');
            return;
        }
        revokeActiveBlobUrl();
        state.step = 'viewer';
        setImmersive(false);
        state.activePaper = paper;
        const paperKey = paper.paperKey || normalizePaperKey(paper.title);
        paper.paperKey = paperKey;
        state.currentPage = Math.max(1, Number(paper.lastPage) || 1);
        state.viewMode = paper.viewMode === 'double' ? 'double' : 'single';
        state.zoom = 1.0;
        state.strokesByPage.clear();
        state.undoStackByPage.clear();
        state.redoStackByPage.clear();
        state.redoByPage.clear();

        const isDocx = paper.fileKind === 'docx';
        state.docxHtml = '';
        document.getElementById('ep-library-view').hidden = true;
        document.getElementById('ep-viewer-view').hidden = false;
        document.getElementById('ep-back-btn').hidden = false;
        document.getElementById('ep-view-mode-seg').hidden = isDocx;
        document.getElementById('ep-relink-btn').hidden = isBoard;
        document.getElementById('ep-export-btn').hidden = isDocx;
        document.getElementById('ep-paper-style-btn').hidden = !isBoard;
        syncWhiteboardPaperStyleUI();
        document.getElementById('ep-add-board-page-btn').hidden = !isBoard;
        document.getElementById('ep-header-title').textContent = paper.title || (isBoard ? '自由白板' : (isDocx ? 'Word 试卷' : 'PDF 试卷'));
        document.getElementById('ep-header-badge').textContent = isBoard ? '自由白板' : `${subjectName(paper.subjectType)}${isDocx ? ' · Word' : ''}`;
        syncViewModeUI();
        setTool(state.tool);

        const spread = document.getElementById('ep-spread');
        spread.innerHTML = `<div class="ep-loading">正在加载${isBoard ? '白板' : (isDocx ? ' Word 试卷' : ' PDF 试卷')}…</div>`;

        try {
            const strokeRows = await dbGetPaperStrokes(paper.id);
            strokeRows.forEach(row => {
                if (Array.isArray(row.strokes) && row.strokes.length) {
                    state.strokesByPage.set(row.pageNum, row.strokes);
                }
            });
            if (isBoard) {
                state.pdfDoc = null;
                const total = Math.max(1, Number(paper.pageCount) || 1);
                if (state.currentPage > total) state.currentPage = total;
                await renderCurrentSpread();
                return;
            }
            if (isDocx) {
                const mammoth = await ensureMammothJs();
                const buf = paper.blob ? await paper.blob.arrayBuffer() : paper.data;
                const res = await mammoth.convertToHtml({ arrayBuffer: buf });
                const rawHtml = res?.value || '<p>文档内容为空</p>';
                state.docxHtml = typeof window.sanitizeRichHtml === 'function' ? window.sanitizeRichHtml(rawHtml) : rawHtml;
                state.pdfDoc = null;
                state.currentPage = 1;
                await renderCurrentSpread();
                return;
            }
            const pdfjs = await ensurePdfJs();
            let doc;
            if (paper.blob) {
                state.activeBlobUrl = URL.createObjectURL(paper.blob);
                doc = await pdfjs.getDocument({ url: state.activeBlobUrl }).promise;
            } else {
                doc = await pdfjs.getDocument({ data: paper.data.slice(0) }).promise;
            }
            state.pdfDoc = doc;
            if (!paper.pageCount || paper.pageCount !== doc.numPages) {
                paper.pageCount = doc.numPages;
                dbPut('papers', paper).catch(() => {});
            }
            if (state.currentPage > doc.numPages) state.currentPage = 1;
            await renderCurrentSpread();
        } catch (err) {
            console.error('打开 PDF 失败:', err);
            spread.innerHTML = `<div class="ep-loading">加载失败：${esc(err?.message || err)}</div>`;
        }
    }

    function syncViewModeUI() {
        document.querySelectorAll('#ep-view-mode-seg .ep-seg-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.mode === state.viewMode);
        });
    }

    function setViewMode(mode) {
        const next = mode === 'double' ? 'double' : 'single';
        if (state.viewMode === next) return;
        state.viewMode = next;
        if (next === 'double' && state.currentPage % 2 === 0 && state.currentPage > 1) {
            state.currentPage -= 1;
        }
        syncViewModeUI();
        persistActivePaperMeta();
        renderCurrentSpread();
    }

    function setTool(tool) {
        state.tool = ['browse', 'pen', 'highlighter', 'eraser'].includes(tool) ? tool : 'browse';
        document.querySelectorAll('#ep-tool-seg .ep-seg-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tool === state.tool);
        });
        const viewer = document.getElementById('ep-viewer-view');
        if (viewer) {
            viewer.classList.toggle('drawing-active', state.tool === 'pen' || state.tool === 'highlighter');
            viewer.classList.toggle('eraser-active', state.tool === 'eraser');
            viewer.classList.toggle('pencil-only', !!state.pencilOnly);
        }
    }

    function getTotalPages() {
        if (state.activePaper?.fileKind === 'board') {
            return Math.max(1, Number(state.activePaper.pageCount) || 1);
        }
        if (state.activePaper?.fileKind === 'docx') return 1;
        return state.pdfDoc ? state.pdfDoc.numPages : 0;
    }

    function getVisiblePages() {
        if (state.activePaper?.fileKind === 'docx') return [1];
        const total = getTotalPages();
        if (!total) return [];
        if (state.viewMode === 'double') {
            const p1 = Math.max(1, Math.min(total, state.currentPage));
            return p1 + 1 <= total ? [p1, p1 + 1] : [p1];
        }
        return [Math.max(1, Math.min(total, state.currentPage))];
    }

    function stepPage(delta) {
        const total = getTotalPages();
        if (!total) return;
        const step = state.viewMode === 'double' ? 2 : 1;
        let next = state.currentPage + delta * step;
        if (state.viewMode === 'double') {
            if (next < 1) next = 1;
            if (next > total) next = total % 2 === 0 ? Math.max(1, total - 1) : total;
        } else {
            next = Math.max(1, Math.min(total, next));
        }
        if (next === state.currentPage) return;
        state.currentPage = next;
        persistActivePaperMeta();
        renderCurrentSpread();
    }

    const ZOOM_MIN = 0.5;
    const ZOOM_MAX = 3.0;

    function clampZoom(value) {
        return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value)) * 100) / 100;
    }

    function setImmersive(enabled) {
        const next = state.step === 'viewer' ? !!enabled : false;
        state.immersive = next;
        const modal = document.getElementById('exam-paper-modal');
        if (modal) modal.classList.toggle('ep-immersive', next);
    }

    function showZoomHud(zoomValueOrText) {
        const hud = document.getElementById('ep-zoom-hud');
        if (!hud) return;
        hud.textContent = typeof zoomValueOrText === 'string'
            ? zoomValueOrText
            : `${Math.round(zoomValueOrText * 100)}%`;
        hud.classList.add('show');
        clearTimeout(state.zoomHudTimer);
        state.zoomHudTimer = setTimeout(() => {
            hud.classList.remove('show');
        }, 900);
    }

    function syncWhiteboardPaperStyleUI() {
        const btn = document.getElementById('ep-paper-style-btn');
        if (!btn) return;
        const cur = state.activePaper?.paperStyle || 'dot';
        const info = PAPER_STYLES.find(s => s.id === cur) || PAPER_STYLES[0];
        const span = btn.querySelector('span');
        if (span) span.textContent = info.label;
    }

    function cycleWhiteboardPaperStyle() {
        if (!state.activePaper || state.activePaper.fileKind !== 'board') return;
        const cur = state.activePaper.paperStyle || 'dot';
        const idx = PAPER_STYLES.findIndex(s => s.id === cur);
        const next = PAPER_STYLES[(idx + 1) % PAPER_STYLES.length];
        state.activePaper.paperStyle = next.id;
        persistActivePaperMeta();
        syncWhiteboardPaperStyleUI();
        document.querySelectorAll('#ep-spread .ep-board-sheet').forEach(el => {
            el.className = `ep-board-sheet style-${next.id}`;
        });
        showZoomHud(`纸张：${next.label}`);
    }

    function applyZoomTransform(zoomValue) {
        const spacer = document.getElementById('ep-zoom-spacer');
        const spread = document.getElementById('ep-spread');
        if (!spread) return;
        const z = clampZoom(zoomValue);
        spread.style.transform = Math.abs(z - 1) < 0.001 ? '' : `scale(${z.toFixed(4)})`;
        if (spacer && state.baseSpreadW > 0 && state.baseSpreadH > 0) {
            spacer.style.width = `${Math.round(state.baseSpreadW * z)}px`;
            spacer.style.height = `${Math.round(state.baseSpreadH * z)}px`;
        }
    }

    function syncSpreadBaseMetrics() {
        const spread = document.getElementById('ep-spread');
        if (!spread) return;
        const prevTransform = spread.style.transform;
        spread.style.transform = '';
        state.baseSpreadW = spread.offsetWidth || 0;
        state.baseSpreadH = spread.offsetHeight || 0;
        spread.style.transform = prevTransform;
        applyZoomTransform(state.zoom);
        syncHistoryButtons();
    }

    function scheduleCrispPdfRefresh() {
        clearTimeout(state.crispRefreshTimer);
        if (!state.pdfDoc || state.activePaper?.fileKind === 'board' || state.activePaper?.fileKind === 'docx') return;
        const targetZoom = state.zoom || 1;
        state.crispRefreshTimer = setTimeout(async () => {
            if (!state.open || state.step !== 'viewer' || !state.pdfDoc) return;
            const refreshToken = ++state.crispRefreshToken;
            const renderToken = state.renderToken;
            const dpr = Math.min(2.0, window.devicePixelRatio || 1);
            const canvases = Array.from(document.querySelectorAll('#ep-spread .ep-pdf-canvas'));
            for (const pdfCanvas of canvases) {
                if (refreshToken !== state.crispRefreshToken || renderToken !== state.renderToken) return;
                const pageNum = Number(pdfCanvas.dataset.pageNum || 0);
                const baseScale = Number(pdfCanvas.dataset.baseScale || 0);
                const cssW = Number(pdfCanvas.dataset.cssW || 0);
                const cssH = Number(pdfCanvas.dataset.cssH || 0);
                const renderedScale = Number(pdfCanvas.dataset.renderedScale || 0);
                if (!pageNum || !baseScale || !cssW || !cssH) continue;
                const safeEffDpr = getSafeCanvasDpr(cssW, cssH, Math.min(2.4, dpr * Math.max(1.15, targetZoom)));
                const desiredScale = baseScale * safeEffDpr;
                // Only re-rasterize when sharpness gain is meaningful (>28%) to avoid iPad GPU stalls
                if (renderedScale > 0 && Math.abs(desiredScale - renderedScale) / renderedScale < 0.28) continue;
                try {
                    const page = await state.pdfDoc.getPage(pageNum);
                    if (refreshToken !== state.crispRefreshToken || renderToken !== state.renderToken) return;
                    const vp = page.getViewport({ scale: desiredScale });
                    const offscreen = document.createElement('canvas');
                    offscreen.width = Math.round(vp.width);
                    offscreen.height = Math.round(vp.height);
                    await page.render({ canvasContext: offscreen.getContext('2d'), viewport: vp }).promise;
                    if (refreshToken !== state.crispRefreshToken || renderToken !== state.renderToken) return;
                    // Atomic swap: zero white flash
                    pdfCanvas.width = offscreen.width;
                    pdfCanvas.height = offscreen.height;
                    pdfCanvas.getContext('2d').drawImage(offscreen, 0, 0);
                    pdfCanvas.dataset.renderedScale = String(desiredScale);
                    offscreen.width = 0;
                    offscreen.height = 0;
                } catch (_) {}
            }
        }, 450);
    }

    function setZoom(targetZoom, options = {}) {
        const next = clampZoom(targetZoom);
        const zoomLabel = document.getElementById('ep-zoom-label');
        if (zoomLabel) zoomLabel.textContent = `${Math.round(next * 100)}%`;
        showZoomHud(next);
        if (Math.abs(next - state.zoom) < 0.001) return;
        const stage = document.getElementById('ep-stage');
        const spacer = document.getElementById('ep-zoom-spacer');
        const prevZoom = state.zoom || 1;
        let focalContentX = null;
        let focalContentY = null;
        let focalRelX = 0;
        let focalRelY = 0;
        if (stage && spacer && !options.skipScrollRestore) {
            const stageRect = stage.getBoundingClientRect();
            const spacerRect = spacer.getBoundingClientRect();
            const clientX = Number.isFinite(options.clientX) ? options.clientX : (stageRect.left + stageRect.width / 2);
            const clientY = Number.isFinite(options.clientY) ? options.clientY : (stageRect.top + stageRect.height / 2);
            focalRelX = clientX - stageRect.left;
            focalRelY = clientY - stageRect.top;
            focalContentX = (clientX - spacerRect.left) / prevZoom;
            focalContentY = (clientY - spacerRect.top) / prevZoom;
        }
        state.zoom = next;
        applyZoomTransform(next);
        if (stage && spacer && focalContentX !== null && focalContentY !== null) {
            stage.scrollLeft = Math.max(0, Math.round(spacer.offsetLeft + focalContentX * next - focalRelX));
            stage.scrollTop = Math.max(0, Math.round(spacer.offsetTop + focalContentY * next - focalRelY));
        }
        if (!options.deferCrisp) {
            scheduleCrispPdfRefresh();
        }
    }

    function adjustZoom(delta) {
        setZoom(state.zoom + delta);
    }

    function persistActivePaperMeta() {
        if (!state.activePaper) return;
        state.activePaper.lastPage = state.currentPage;
        state.activePaper.viewMode = state.viewMode;
        state.activePaper.updatedAt = new Date().toISOString();
        dbPut('papers', state.activePaper).catch(() => {});
    }

    function releaseSpreadCanvases(container) {
        if (!container) return;
        container.querySelectorAll('canvas').forEach(c => {
            try {
                c.width = 0;
                c.height = 0;
            } catch (_) {}
        });
    }

    function getSafeCanvasDpr(cssW, cssH, preferredDpr) {
        const w = Math.max(1, cssW);
        const h = Math.max(1, cssH);
        const maxPixels = 4500000; // ~18MB per canvas, safe under iOS/iPadOS Safari GPU limits
        const maxSide = 4096;
        const byPixels = Math.sqrt(maxPixels / (w * h));
        const bySide = Math.min(maxSide / w, maxSide / h);
        return Math.max(0.5, Math.min(preferredDpr, byPixels, bySide));
    }

    function syncPageNavUI(label, prevDisabled, nextDisabled) {
        const indicator = document.getElementById('ep-page-indicator');
        if (indicator) indicator.textContent = label;
        const prevBtn = document.getElementById('ep-prev-btn');
        const nextBtn = document.getElementById('ep-next-btn');
        if (prevBtn) prevBtn.disabled = prevDisabled;
        if (nextBtn) nextBtn.disabled = nextDisabled;
    }

    async function renderCurrentSpread() {
        const stage = document.getElementById('ep-stage');
        const spread = document.getElementById('ep-spread');
        const zoomLabel = document.getElementById('ep-zoom-label');
        if (zoomLabel) zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;

        // Freehand whiteboard sheet rendering
        if (state.activePaper?.fileKind === 'board') {
            const pages = getVisiblePages();
            const total = getTotalPages();
            const label = pages.length === 2 ? `${pages[0]}-${pages[1]} / ${total}` : `${pages[0]} / ${total}`;
            syncPageNavUI(label, pages[0] <= 1, pages[pages.length - 1] >= total, false);

            const availW = Math.max(300, (stage.clientWidth || 900) - 44);
            const targetPageW = pages.length === 2 ? Math.floor((availW - 18) / 2) : Math.min(920, availW);
            const cssW = Math.round(targetPageW);
            const cssH = Math.round(cssW * 1.414);
            const dpr = getSafeCanvasDpr(cssW, cssH, Math.min(2.4, Math.max(2.0, window.devicePixelRatio || 1)));

            releaseSpreadCanvases(spread);
            spread.innerHTML = '';
            for (const pageNum of pages) {
                const wrap = document.createElement('div');
                wrap.className = 'ep-page-wrap';
                wrap.dataset.pageNum = String(pageNum);
                wrap.style.width = `${cssW}px`;
                wrap.style.height = `${cssH}px`;

                const sheet = document.createElement('div');
                sheet.className = `ep-board-sheet style-${state.activePaper.paperStyle || 'dot'}`;

                const inkCanvas = document.createElement('canvas');
                inkCanvas.className = 'ep-ink-canvas';
                inkCanvas.width = Math.round(cssW * dpr);
                inkCanvas.height = Math.round(cssH * dpr);
                inkCanvas.dataset.pageNum = String(pageNum);

                const numPill = document.createElement('span');
                numPill.className = 'ep-page-num-pill';
                numPill.textContent = `${pageNum}`;

                wrap.appendChild(sheet);
                wrap.appendChild(inkCanvas);
                wrap.appendChild(numPill);
                spread.appendChild(wrap);

                attachInkCanvasEvents(inkCanvas, pageNum);
                redrawInkCanvas(inkCanvas, pageNum);
            }
            syncSpreadBaseMetrics();
            return;
        }

        // Word (.docx) sheet rendering with full Apple Pencil ink canvas overlay
        if (state.activePaper?.fileKind === 'docx') {
            syncPageNavUI('Word', true, true, true);

            const availW = Math.max(320, (stage.clientWidth || 900) - 44);
            const cssW = Math.round(Math.min(860, availW));
            const minH = Math.round(cssW * 1.414);

            releaseSpreadCanvases(spread);
            spread.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = 'ep-page-wrap';
            wrap.dataset.pageNum = '1';
            wrap.style.width = `${cssW}px`;

            const sheet = document.createElement('div');
            sheet.className = 'ep-docx-sheet';
            sheet.style.width = `${cssW}px`;
            sheet.style.minHeight = `${minH}px`;
            sheet.innerHTML = state.docxHtml || '<p>文档内容为空</p>';

            const inkCanvas = document.createElement('canvas');
            inkCanvas.className = 'ep-ink-canvas';
            inkCanvas.dataset.pageNum = '1';

            wrap.appendChild(sheet);
            wrap.appendChild(inkCanvas);
            spread.appendChild(wrap);

            // Size ink canvas to exact rendered sheet height (capped for iOS Safari GPU memory)
            const realH = Math.max(minH, sheet.scrollHeight || sheet.offsetHeight || minH);
            const dpr = getSafeCanvasDpr(cssW, realH, Math.min(2.0, window.devicePixelRatio || 1));
            wrap.style.height = `${realH}px`;
            inkCanvas.width = Math.round(cssW * dpr);
            inkCanvas.height = Math.round(realH * dpr);
            attachInkCanvasEvents(inkCanvas, 1);
            redrawInkCanvas(inkCanvas, 1);
            syncSpreadBaseMetrics();
            return;
        }

        if (!state.pdfDoc) return;
        const token = ++state.renderToken;
        clearTimeout(state.crispRefreshTimer);
        const pages = getVisiblePages();
        const total = state.pdfDoc.numPages;
        const label = pages.length === 2 ? `${pages[0]}-${pages[1]} / ${total}` : `${pages[0]} / ${total}`;
        syncPageNavUI(label, pages[0] <= 1, pages[pages.length - 1] >= total);

        const availW = Math.max(300, (stage.clientWidth || 900) - 44);
        const targetPageW = pages.length === 2 ? Math.floor((availW - 18) / 2) : Math.min(920, availW);
        const preferredDpr = Math.min(2.4, Math.max(2.0, (window.devicePixelRatio || 1) * 1.25));

        releaseSpreadCanvases(spread);
        spread.innerHTML = '';
        for (const pageNum of pages) {
            if (token !== state.renderToken) return;
            const page = await state.pdfDoc.getPage(pageNum);
            if (token !== state.renderToken) return;
            const baseVp = page.getViewport({ scale: 1 });
            const baseScale = targetPageW / baseVp.width;
            const cssW = Math.round(baseVp.width * baseScale);
            const cssH = Math.round(baseVp.height * baseScale);
            const dpr = getSafeCanvasDpr(cssW, cssH, preferredDpr);
            const renderScale = baseScale * dpr;
            const renderVp = page.getViewport({ scale: renderScale });

            const wrap = document.createElement('div');
            wrap.className = 'ep-page-wrap';
            wrap.dataset.pageNum = String(pageNum);
            wrap.style.width = `${cssW}px`;
            wrap.style.height = `${cssH}px`;

            const pdfCanvas = document.createElement('canvas');
            pdfCanvas.className = 'ep-pdf-canvas';
            pdfCanvas.width = Math.round(renderVp.width);
            pdfCanvas.height = Math.round(renderVp.height);
            pdfCanvas.style.width = `${cssW}px`;
            pdfCanvas.style.height = `${cssH}px`;
            pdfCanvas.dataset.pageNum = String(pageNum);
            pdfCanvas.dataset.baseScale = String(baseScale);
            pdfCanvas.dataset.cssW = String(cssW);
            pdfCanvas.dataset.cssH = String(cssH);
            pdfCanvas.dataset.renderedScale = String(renderScale);

            const inkCanvas = document.createElement('canvas');
            inkCanvas.className = 'ep-ink-canvas';
            inkCanvas.width = Math.round(cssW * dpr);
            inkCanvas.height = Math.round(cssH * dpr);
            inkCanvas.dataset.pageNum = String(pageNum);

            const numPill = document.createElement('span');
            numPill.className = 'ep-page-num-pill';
            numPill.textContent = `${pageNum}`;

            wrap.appendChild(pdfCanvas);
            wrap.appendChild(inkCanvas);
            wrap.appendChild(numPill);
            spread.appendChild(wrap);

            await page.render({ canvasContext: pdfCanvas.getContext('2d'), viewport: renderVp }).promise;
            if (token !== state.renderToken) return;

            attachInkCanvasEvents(inkCanvas, pageNum);
            redrawInkCanvas(inkCanvas, pageNum);
        }
        syncSpreadBaseMetrics();
        if (state.zoom > 1.5) scheduleCrispPdfRefresh();
    }

    // ---------- Ink Engine (Normalized 0..1 Coordinates + Apple Pencil Smoothing) ----------
    function getPageStrokes(pageNum) {
        if (!state.strokesByPage.has(pageNum)) state.strokesByPage.set(pageNum, []);
        return state.strokesByPage.get(pageNum);
    }

    function savePageStrokes(pageNum) {
        if (!state.activePaper) return;
        const strokes = getPageStrokes(pageNum);
        dbPut('strokes', {
            id: `${state.activePaper.id}:${pageNum}`,
            paperId: state.activePaper.id,
            pageNum,
            strokes,
            updatedAt: new Date().toISOString()
        }).catch(() => {});
    }

    function drawSingleStroke(ctx, stroke, w, h) {
        const pts = stroke?.points || [];
        if (!pts.length) return;
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = stroke.color || '#ef4444';
        ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.34 : 1;
        const baseWidth = Math.max(1.5, (stroke.widthFactor || 0.0045) * w * (stroke.tool === 'highlighter' ? 3.4 : 1));
        ctx.lineWidth = baseWidth;

        ctx.beginPath();
        if (pts.length === 1) {
            ctx.arc(pts[0].x * w, pts[0].y * h, baseWidth / 2, 0, Math.PI * 2);
            ctx.fillStyle = stroke.color || '#ef4444';
            ctx.fill();
            ctx.restore();
            return;
        }
        ctx.moveTo(pts[0].x * w, pts[0].y * h);
        for (let i = 1; i < pts.length - 1; i++) {
            const midX = ((pts[i].x + pts[i + 1].x) / 2) * w;
            const midY = ((pts[i].y + pts[i + 1].y) / 2) * h;
            ctx.quadraticCurveTo(pts[i].x * w, pts[i].y * h, midX, midY);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x * w, last.y * h);
        ctx.stroke();
        ctx.restore();
    }

    function redrawInkCanvas(canvas, pageNum) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const strokes = getPageStrokes(pageNum);
        for (const s of strokes) {
            drawSingleStroke(ctx, s, canvas.width, canvas.height);
        }
    }

    function hitTestStroke(stroke, nx, ny, radiusNorm) {
        const pts = stroke?.points || [];
        const r2 = radiusNorm * radiusNorm;
        for (const p of pts) {
            const dx = p.x - nx;
            const dy = p.y - ny;
            if (dx * dx + dy * dy <= r2) return true;
        }
        return false;
    }

    function attachInkCanvasEvents(canvas, pageNum) {
        let activePointerId = null;
        let currentStroke = null;
        let erasing = false;
        let eraserSnapTaken = false;
        let redrawRaf = 0;

        const scheduleRedraw = () => {
            if (redrawRaf) return;
            redrawRaf = requestAnimationFrame(() => {
                redrawRaf = 0;
                redrawInkCanvas(canvas, pageNum);
            });
        };

        const getNormPoint = (e) => {
            const rect = canvas.getBoundingClientRect();
            return {
                x: Math.max(0, Math.min(1, (e.clientX - rect.left) / (rect.width || 1))),
                y: Math.max(0, Math.min(1, (e.clientY - rect.top) / (rect.height || 1))),
                p: e.pressure || 0.5
            };
        };

        // Prevent Apple Pencil from scrolling when touch-action allows finger pan,
        // and cancel accidental stray dot when a second finger lands for pinch-to-zoom.
        canvas.addEventListener('touchstart', (e) => {
            if (e.touches.length === 1 && e.touches[0]?.touchType === 'stylus') {
                e.preventDefault();
                return;
            }
            if (e.touches.length >= 2 && activePointerId !== null) {
                try { canvas.releasePointerCapture(activePointerId); } catch (_) {}
                if (currentStroke && currentStroke.points.length <= 4) {
                    const strokes = getPageStrokes(pageNum);
                    const idx = strokes.lastIndexOf(currentStroke);
                    if (idx !== -1) strokes.splice(idx, 1);
                    const undoStack = state.undoStackByPage.get(pageNum);
                    if (undoStack && undoStack.length) undoStack.pop();
                    syncHistoryButtons();
                    redrawInkCanvas(canvas, pageNum);
                }
                activePointerId = null;
                currentStroke = null;
                erasing = false;
                eraserSnapTaken = false;
            }
        }, { passive: false });

        canvas.addEventListener('touchmove', (e) => {
            if (e.touches.length !== 1) return;
            const isStylusTouch = e.touches[0]?.touchType === 'stylus';
            // In Pencil-only mode, fingers NEVER draw — never preventDefault on finger touchmove so native pan/scroll always works!
            if (isStylusTouch || (!state.pencilOnly && activePointerId !== null)) {
                e.preventDefault();
            }
        }, { passive: false });

        canvas.addEventListener('touchend', (e) => {
            if (e.touches.length === 0 && activePointerId !== null && !currentStroke && !erasing) {
                activePointerId = null;
            }
        }, { passive: true });

        canvas.addEventListener('pointerdown', (e) => {
            // In browse mode, still allow direct Apple Pencil writing!
            const isPen = e.pointerType === 'pen';
            if (isPen) {
                state.activePenIds.add(e.pointerId);
                // Auto-enable Pencil-only palm rejection on first Apple Pencil contact unless user explicitly turned it off
                if (!state.pencilOnly && !state.userDisabledPencilOnly) {
                    state.pencilOnly = true;
                    document.getElementById('ep-pencil-only-btn')?.classList.add('active');
                    document.getElementById('ep-viewer-view')?.classList.add('pencil-only');
                    toast('已检测到 Apple Pencil，自动开启防误触（手指用于拖动/缩放）');
                }
            } else if (e.pointerType === 'touch') {
                // Palm rejection: ignore finger/palm touches while Pencil is active, right after Pencil lift,
                // or when contact patch is palm-sized (>36px)
                if (state.pencilOnly) return;
                if (state.activePenIds.size > 0 || Date.now() - state.lastPenUpAt < 350) return;
                if ((e.width || 0) > 36 || (e.height || 0) > 36) return;
            } else if (state.pencilOnly) {
                return;
            }
            const effectiveTool = (state.tool === 'browse' && isPen) ? 'pen' : state.tool;
            if (effectiveTool === 'browse') return;
            if (e.button && e.button !== 0) return;

            e.preventDefault();
            activePointerId = e.pointerId;
            try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
            const pt = getNormPoint(e);

            if (effectiveTool === 'eraser') {
                erasing = true;
                eraserSnapTaken = false;
                eraseAt(canvas, pageNum, pt.x, pt.y, () => {
                    if (!eraserSnapTaken) {
                        eraserSnapTaken = true;
                        pushUndoSnapshot(pageNum);
                    }
                });
                return;
            }
            pushUndoSnapshot(pageNum);
            currentStroke = {
                tool: effectiveTool,
                color: state.color,
                widthFactor: state.widthFactor,
                points: [pt]
            };
            const strokes = getPageStrokes(pageNum);
            strokes.push(currentStroke);
            redrawInkCanvas(canvas, pageNum);
        });

        canvas.addEventListener('pointermove', (e) => {
            if (e.pointerId !== activePointerId) return;
            e.preventDefault();
            const pt = getNormPoint(e);
            if (erasing) {
                eraseAt(canvas, pageNum, pt.x, pt.y, () => {
                    if (!eraserSnapTaken) {
                        eraserSnapTaken = true;
                        pushUndoSnapshot(pageNum);
                    }
                });
                return;
            }
            if (!currentStroke) return;
            const pts = currentStroke.points;
            const last = pts[pts.length - 1];
            const dist = Math.hypot(pt.x - last.x, pt.y - last.y);
            if (dist < 0.0018) return;
            pts.push(pt);
            if (currentStroke.tool === 'pen') {
                // Fast incremental segment draw (O(1) per move) so iPad writing stays 60-120fps even with 100+ strokes!
                const ctx = canvas.getContext('2d');
                const w = canvas.width;
                const h = canvas.height;
                ctx.save();
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.strokeStyle = currentStroke.color || '#ef4444';
                ctx.lineWidth = Math.max(1.5, (currentStroke.widthFactor || 0.0045) * w);
                ctx.beginPath();
                if (pts.length >= 3) {
                    const prev = pts[pts.length - 3];
                    const mid1X = ((prev.x + last.x) / 2) * w;
                    const mid1Y = ((prev.y + last.y) / 2) * h;
                    const mid2X = ((last.x + pt.x) / 2) * w;
                    const mid2Y = ((last.y + pt.y) / 2) * h;
                    ctx.moveTo(mid1X, mid1Y);
                    ctx.quadraticCurveTo(last.x * w, last.y * h, mid2X, mid2Y);
                } else {
                    ctx.moveTo(last.x * w, last.y * h);
                    ctx.lineTo(pt.x * w, pt.y * h);
                }
                ctx.stroke();
                ctx.restore();
            } else {
                scheduleRedraw();
            }
        });

        const finishPointer = (e) => {
            if (e.pointerType === 'pen') {
                state.activePenIds.delete(e.pointerId);
                state.lastPenUpAt = Date.now();
            }
            if (e.pointerId !== activePointerId) return;
            try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
            if (redrawRaf) {
                cancelAnimationFrame(redrawRaf);
                redrawRaf = 0;
                redrawInkCanvas(canvas, pageNum);
            }
            activePointerId = null;
            if (currentStroke || erasing) {
                savePageStrokes(pageNum);
            }
            currentStroke = null;
            erasing = false;
            eraserSnapTaken = false;
        };
        canvas.addEventListener('pointerup', finishPointer);
        canvas.addEventListener('pointercancel', finishPointer);
        canvas.addEventListener('lostpointercapture', finishPointer);
    }

    function pushUndoSnapshot(pageNum) {
        const current = getPageStrokes(pageNum).slice();
        const stack = state.undoStackByPage.get(pageNum) || [];
        stack.push(current);
        if (stack.length > HISTORY_LIMIT) stack.shift();
        state.undoStackByPage.set(pageNum, stack);
        state.redoStackByPage.set(pageNum, []);
        syncHistoryButtons();
    }

    function syncHistoryButtons() {
        const pages = getVisiblePages();
        const canUndo = pages.some(p => (state.undoStackByPage.get(p)?.length || 0) > 0);
        const canRedo = pages.some(p => (state.redoStackByPage.get(p)?.length || 0) > 0);
        const undoBtn = document.getElementById('ep-undo-btn');
        const redoBtn = document.getElementById('ep-redo-btn');
        if (undoBtn) undoBtn.disabled = !canUndo;
        if (redoBtn) redoBtn.disabled = !canRedo;
    }

    function eraseAt(canvas, pageNum, nx, ny, onFirstChange = null) {
        const strokes = getPageStrokes(pageNum);
        const before = strokes.length;
        const remaining = strokes.filter(s => !hitTestStroke(s, nx, ny, 0.025));
        if (remaining.length !== before) {
            if (typeof onFirstChange === 'function') onFirstChange();
            state.strokesByPage.set(pageNum, remaining);
            redrawInkCanvas(canvas, pageNum);
            return true;
        }
        return false;
    }

    function undoCurrentPage() {
        const pages = getVisiblePages();
        for (let i = pages.length - 1; i >= 0; i--) {
            const p = pages[i];
            const stack = state.undoStackByPage.get(p) || [];
            if (stack.length) {
                const prev = stack.pop();
                const redo = state.redoStackByPage.get(p) || [];
                redo.push(getPageStrokes(p).slice());
                if (redo.length > HISTORY_LIMIT) redo.shift();
                state.redoStackByPage.set(p, redo);
                state.strokesByPage.set(p, prev);
                const canvas = document.querySelector(`.ep-ink-canvas[data-page-num="${p}"]`);
                if (canvas) redrawInkCanvas(canvas, p);
                savePageStrokes(p);
                syncHistoryButtons();
                return true;
            }
        }
        return false;
    }

    function redoCurrentPage() {
        const pages = getVisiblePages();
        for (let i = pages.length - 1; i >= 0; i--) {
            const p = pages[i];
            const redo = state.redoStackByPage.get(p) || [];
            if (redo.length) {
                const next = redo.pop();
                const undo = state.undoStackByPage.get(p) || [];
                undo.push(getPageStrokes(p).slice());
                if (undo.length > HISTORY_LIMIT) undo.shift();
                state.undoStackByPage.set(p, undo);
                state.strokesByPage.set(p, next);
                const canvas = document.querySelector(`.ep-ink-canvas[data-page-num="${p}"]`);
                if (canvas) redrawInkCanvas(canvas, p);
                savePageStrokes(p);
                syncHistoryButtons();
                return true;
            }
        }
        return false;
    }

    function clearCurrentPageStrokes() {
        const pages = getVisiblePages();
        if (!pages.length) return;
        const hasAny = pages.some(p => getPageStrokes(p).length > 0);
        if (!hasAny) return;
        if (!confirm(`确定清空当前显示页面（第 ${pages.join('、')} 页）的所有笔迹吗？`)) return;
        pages.forEach(p => {
            if (getPageStrokes(p).length) pushUndoSnapshot(p);
            state.strokesByPage.set(p, []);
            const canvas = document.querySelector(`.ep-ink-canvas[data-page-num="${p}"]`);
            if (canvas) redrawInkCanvas(canvas, p);
            savePageStrokes(p);
        });
        syncHistoryButtons();
        toast('已清空当前页笔迹（可撤销恢复）');
    }

    function exportCurrentSpreadPng() {
        const wraps = Array.from(document.querySelectorAll('#ep-spread .ep-page-wrap'));
        if (!wraps.length) return;
        const firstWrap = wraps[0];
        const pdfCanvas = firstWrap.querySelector('.ep-pdf-canvas');
        const inkCanvas = firstWrap.querySelector('.ep-ink-canvas');
        if (!inkCanvas) return;
        const merged = document.createElement('canvas');
        merged.width = pdfCanvas ? pdfCanvas.width : inkCanvas.width;
        merged.height = pdfCanvas ? pdfCanvas.height : inkCanvas.height;
        const ctx = merged.getContext('2d');
        if (pdfCanvas) {
            ctx.drawImage(pdfCanvas, 0, 0);
        } else {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, merged.width, merged.height);
        }
        ctx.drawImage(inkCanvas, 0, 0, merged.width, merged.height);
        const link = document.createElement('a');
        link.download = `${state.activePaper?.title || '试卷'}-p${firstWrap.dataset.pageNum || 1}.png`;
        link.href = merged.toDataURL('image/png');
        link.click();
        toast(pdfCanvas ? '已导出当前页批注图片' : '已导出白板图片');
    }

    function syncFullscreenUI() {
        const modal = document.getElementById('exam-paper-modal');
        const btn = document.getElementById('ep-fullscreen-btn');
        if (modal) modal.classList.toggle('ep-fullscreen', !!state.fullscreen);
        if (btn) {
            btn.innerHTML = `<i class="fas ${state.fullscreen ? 'fa-compress' : 'fa-expand'}"></i>`;
            btn.title = state.fullscreen ? '切换为窗口模式' : '切换为全屏模式';
        }
    }

    function toggleFullscreen() {
        state.fullscreen = !state.fullscreen;
        syncFullscreenUI();
        if (state.step === 'viewer' && (state.pdfDoc || state.activePaper)) {
            renderCurrentSpread();
        }
    }

    // ---------- Public API ----------
    async function open() {
        ensureStylesAndDom();
        state.open = true;
        document.body.classList.add('modal-scroll-lock');
        syncFullscreenUI();
        document.getElementById('exam-paper-modal').classList.add('open');
        await loadPapers();
        showLibrary();
    }

    function close() {
        state.open = false;
        setImmersive(false);
        releaseSpreadCanvases(document.getElementById('ep-spread'));
        revokeActiveBlobUrl();
        document.getElementById('exam-paper-modal')?.classList.remove('open');
        document.body.classList.remove('modal-scroll-lock');
    }

    window.StudyExamPapers = { open, close };
})();
