(() => {
    'use strict';

    const TAG_LABELS = {
        ky: { label: '考研', primary: true },
        cet4: { label: '四级' },
        cet6: { label: '六级' },
        ielts: { label: '雅思' },
        toefl: { label: '托福' },
        gre: { label: 'GRE' },
        gk: { label: '高考' },
        zk: { label: '中考' }
    };

    const EXCHANGE_LABELS = {
        p: '过去式',
        d: '过去分词',
        i: '现在分词',
        '3': '三单',
        r: '比较级',
        t: '最高级',
        s: '复数',
        '0': '原形'
    };

    const shardCache = new Map();       // letter -> Promise<Record<string, EntryTuple>>
    const wordAudioCache = new Map();   // word -> objectUrl
    const lastEntryMap = new Map();     // lowerWord -> parsed entry
    let activeAudio = null;
    let activeSeq = 0;

    function esc(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normalizeQuery(raw) {
        const w = String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
        return (/^[a-z][a-z' -]{0,46}$/.test(w)) ? w : '';
    }

    function loadShard(letter) {
        if (!letter || !/^[a-z]$/.test(letter)) return Promise.resolve({});
        if (shardCache.has(letter)) return shardCache.get(letter);
        const promise = fetch(`./dict/${letter}.json`)
            .then(res => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
            })
            .catch(() => {
                shardCache.delete(letter);
                return {};
            });
        shardCache.set(letter, promise);
        return promise;
    }

    function parseTuple(word, tuple) {
        if (!Array.isArray(tuple)) return null;
        return {
            word,
            phonetic: tuple[0] || '',
            translation: tuple[1] || '',
            tag: tuple[2] || '',
            collins: Number(tuple[3]) || 0,
            oxford: Number(tuple[4]) || 0,
            exchange: tuple[5] || '',
            definition: tuple[6] || ''
        };
    }

    function parseExchange(exchangeStr) {
        if (!exchangeStr) return [];
        const items = [];
        for (const part of String(exchangeStr).split('/')) {
            const idx = part.indexOf(':');
            if (idx <= 0) continue;
            const code = part.slice(0, idx);
            const val = part.slice(idx + 1).trim();
            if (!val || code === '1') continue;
            const label = EXCHANGE_LABELS[code];
            if (label) items.push({ code, label, value: val });
        }
        return items;
    }

    function getLemmaCandidates(word) {
        const cands = [];
        if (word.endsWith('ies') && word.length > 4) cands.push(word.slice(0, -3) + 'y');
        if (word.endsWith('ied') && word.length > 4) cands.push(word.slice(0, -3) + 'y');
        if (word.endsWith('es') && word.length > 3) cands.push(word.slice(0, -2), word.slice(0, -1));
        if (word.endsWith('s') && !word.endsWith('ss') && word.length > 2) cands.push(word.slice(0, -1));
        if (word.endsWith('ed') && word.length > 3) {
            cands.push(word.slice(0, -2), word.slice(0, -1));
            if (word.length > 4 && word[word.length - 3] === word[word.length - 4]) {
                cands.push(word.slice(0, -3));
            }
        }
        if (word.endsWith('ing') && word.length > 4) {
            const stem = word.slice(0, -3);
            cands.push(stem, stem + 'e');
            if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
                cands.push(stem.slice(0, -1));
            }
        }
        if (word.endsWith('er') && word.length > 3) cands.push(word.slice(0, -2), word.slice(0, -1));
        if (word.endsWith('est') && word.length > 4) cands.push(word.slice(0, -3), word.slice(0, -2));
        if (word.endsWith('ly') && word.length > 4) cands.push(word.slice(0, -2));
        return [...new Set(cands)];
    }

    function scoreSuggestion(word, tuple, prefix) {
        let score = 0;
        const tag = tuple[2] || '';
        const collins = Number(tuple[3]) || 0;
        const oxford = Number(tuple[4]) || 0;
        if (tag.includes('ky')) score += 40;
        if (tag.includes('cet4') || tag.includes('cet6')) score += 25;
        if (tag.includes('ielts') || tag.includes('toefl')) score += 18;
        if (oxford) score += 20;
        score += collins * 6;
        score -= Math.min(20, word.length - prefix.length);
        return score;
    }

    async function lookup(rawQuery) {
        const q = normalizeQuery(rawQuery);
        if (!q) return null;
        const shard = await loadShard(q[0]);
        const keys = Object.keys(shard);
        if (!keys.length) return { query: q, exact: null, lemmaOf: null, suggestions: [] };

        let exact = shard[q] ? parseTuple(q, shard[q]) : null;
        let lemmaOf = null;

        // If exact entry has a 0:lemma pointer and very short translation, or if not found directly, check lemma
        if (!exact) {
            for (const cand of getLemmaCandidates(q)) {
                if (shard[cand]) {
                    exact = parseTuple(cand, shard[cand]);
                    lemmaOf = q;
                    break;
                }
            }
        }

        // Prefix suggestions (for autocomplete / related words)
        const sugCandidates = [];
        if (q.length >= 2) {
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                if (k === q || (exact && k === exact.word)) continue;
                if (k.startsWith(q)) {
                    sugCandidates.push({ word: k, tuple: shard[k], score: scoreSuggestion(k, shard[k], q) });
                }
            }
            sugCandidates.sort((a, b) => b.score - a.score || a.word.localeCompare(b.word));
        }

        const suggestions = sugCandidates.slice(0, 6).map(item => ({
            word: item.word,
            translation: (item.tuple[1] || '').split('\n')[0] || ''
        }));

        if (exact) {
            lastEntryMap.set(exact.word, exact);
            lastEntryMap.set(q, exact);
        }
        return { query: q, exact, lemmaOf, suggestions };
    }

    function injectStyles() {
        if (document.getElementById('study-dict-styles')) return;
        const style = document.createElement('style');
        style.id = 'study-dict-styles';
        style.textContent = `
            .ecdict-shell {
                margin-bottom: 12px;
            }
            .ecdict-card {
                background: var(--surface, #ffffff);
                border: 1px solid var(--border, #e4e4e7);
                border-radius: 16px;
                padding: 14px 16px;
                color: var(--foreground, #11181c);
                box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
            }
            body.dark-mode .ecdict-card {
                background: #18181b !important;
                border-color: #27272a !important;
                color: #f4f4f5 !important;
            }
            .ecdict-head {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 10px;
                margin-bottom: 8px;
            }
            .ecdict-word-row {
                display: flex;
                align-items: baseline;
                flex-wrap: wrap;
                gap: 8px;
            }
            .ecdict-word {
                font-size: 20px;
                font-weight: 800;
                letter-spacing: -0.02em;
                color: var(--foreground, #11181c);
            }
            body.dark-mode .ecdict-word { color: #fafafa; }
            .ecdict-phonetic {
                font-size: 13px;
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                color: var(--muted, #71717a);
            }
            .ecdict-speak-btn {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 28px;
                height: 28px;
                border-radius: 999px;
                border: 1px solid var(--border, #e4e4e7);
                background: var(--surface-secondary, #f4f4f5);
                color: var(--accent, #006fee);
                cursor: pointer;
                transition: transform 0.12s ease, background 0.15s ease;
                flex-shrink: 0;
            }
            .ecdict-speak-btn:hover {
                background: rgba(0, 111, 238, 0.12);
                transform: scale(1.05);
            }
            body.dark-mode .ecdict-speak-btn {
                background: #27272a;
                border-color: #3f3f46;
                color: #60a5fa;
            }
            .ecdict-source-badge {
                font-size: 11px;
                font-weight: 700;
                padding: 3px 8px;
                border-radius: 999px;
                background: rgba(0, 111, 238, 0.10);
                color: #006fee;
                white-space: nowrap;
                flex-shrink: 0;
            }
            body.dark-mode .ecdict-source-badge {
                background: rgba(59, 130, 246, 0.18);
                color: #93c5fd;
            }
            .ecdict-lemma-hint {
                font-size: 12px;
                color: var(--muted, #71717a);
                margin-bottom: 6px;
            }
            .ecdict-tags {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin-bottom: 10px;
            }
            .ecdict-tag {
                font-size: 11px;
                font-weight: 700;
                padding: 2px 8px;
                border-radius: 999px;
                background: var(--surface-secondary, #f4f4f5);
                color: var(--color-text-secondary, #52525b);
            }
            .ecdict-tag.primary {
                background: rgba(0, 111, 238, 0.12);
                color: #006fee;
            }
            .ecdict-tag.star {
                background: rgba(245, 158, 11, 0.14);
                color: #b45309;
            }
            body.dark-mode .ecdict-tag {
                background: #27272a;
                color: #d4d4d8;
            }
            body.dark-mode .ecdict-tag.primary {
                background: rgba(59, 130, 246, 0.2);
                color: #93c5fd;
            }
            body.dark-mode .ecdict-tag.star {
                background: rgba(245, 158, 11, 0.18);
                color: #fcd34d;
            }
            .ecdict-trans-list {
                display: flex;
                flex-direction: column;
                gap: 5px;
                margin-bottom: 10px;
                font-size: 14px;
                line-height: 1.55;
            }
            .ecdict-pos {
                display: inline-block;
                font-size: 11.5px;
                font-weight: 700;
                color: #006fee;
                background: rgba(0, 111, 238, 0.08);
                border-radius: 6px;
                padding: 1px 6px;
                margin-right: 6px;
            }
            body.dark-mode .ecdict-pos {
                color: #93c5fd;
                background: rgba(59, 130, 246, 0.16);
            }
            .ecdict-def {
                font-size: 12.5px;
                line-height: 1.5;
                color: var(--muted, #71717a);
                padding: 8px 10px;
                border-radius: 10px;
                background: var(--surface-secondary, #f4f4f5);
                margin-bottom: 10px;
            }
            body.dark-mode .ecdict-def {
                background: #27272a;
                color: #a1a1aa;
            }
            .ecdict-exchange {
                display: flex;
                flex-wrap: wrap;
                gap: 6px 10px;
                font-size: 12px;
                color: var(--muted, #71717a);
                margin-bottom: 10px;
            }
            .ecdict-exchange strong {
                color: var(--foreground, #18181b);
                font-weight: 600;
            }
            body.dark-mode .ecdict-exchange strong { color: #e4e4e7; }
            .ecdict-sugs {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin-top: 8px;
                padding-top: 8px;
                border-top: 1px dashed var(--border, #e4e4e7);
            }
            body.dark-mode .ecdict-sugs { border-top-color: #27272a; }
            .ecdict-sug-chip {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                max-width: 100%;
                padding: 4px 10px;
                border-radius: 999px;
                border: 1px solid var(--border, #e4e4e7);
                background: var(--surface-secondary, #f4f4f5);
                color: var(--foreground, #18181b);
                font-size: 12px;
                cursor: pointer;
                transition: background 0.15s ease, border-color 0.15s ease;
            }
            .ecdict-sug-chip:hover {
                border-color: #006fee;
                background: rgba(0, 111, 238, 0.08);
            }
            .ecdict-sug-chip .ecdict-sug-trans {
                color: var(--muted, #71717a);
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                max-width: 150px;
            }
            body.dark-mode .ecdict-sug-chip {
                background: #27272a;
                border-color: #3f3f46;
                color: #f4f4f5;
            }
        `;
        document.head.appendChild(style);
    }

    function formatTranslationLine(line) {
        const m = line.match(/^([a-z]{1,6}\.)\s*(.*)$/i);
        if (m) {
            return `<div><span class="ecdict-pos">${esc(m[1])}</span><span>${esc(m[2])}</span></div>`;
        }
        return `<div>${esc(line)}</div>`;
    }

    async function speakWord(word) {
        const w = normalizeQuery(word);
        if (!w) return;
        try {
            if (activeAudio) {
                activeAudio.pause();
                activeAudio = null;
            }
        } catch (_) {}

        if (wordAudioCache.has(w)) {
            const audio = new Audio(wordAudioCache.get(w));
            activeAudio = audio;
            audio.play().catch(() => {});
            return;
        }

        // Prefer our Edge Neural US English TTS endpoint when online
        const endpoint = typeof window.STUDY_TTS_ENDPOINT === 'string'
            ? window.STUDY_TTS_ENDPOINT
            : (typeof window.SUPABASE_URL === 'string' ? `${window.SUPABASE_URL}/functions/v1/study-tts` : '');
        const key = typeof window.SUPABASE_KEY === 'string' ? window.SUPABASE_KEY : '';
        if (endpoint && key && navigator.onLine !== false) {
            try {
                const res = await fetch(endpoint, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        apikey: key,
                        Authorization: `Bearer ${key}`
                    },
                    body: JSON.stringify({
                        text: w,
                        voice: 'en-US-AvaMultilingualNeural',
                        rate: 1.0,
                        withTimings: false
                    })
                });
                if (res.ok) {
                    const blob = await res.blob();
                    const url = URL.createObjectURL(blob);
                    wordAudioCache.set(w, url);
                    const audio = new Audio(url);
                    activeAudio = audio;
                    await audio.play();
                    return;
                }
            } catch (_) {}
        }

        // Offline fallback: browser Web Speech API (en-US)
        try {
            if (window.speechSynthesis) {
                window.speechSynthesis.cancel();
                const u = new SpeechSynthesisUtterance(w);
                u.lang = 'en-US';
                const voices = window.speechSynthesis.getVoices?.() || [];
                const usVoice = voices.find(v => /^en[-_]US$/i.test(v.lang)) || voices.find(v => /^en/i.test(v.lang) && !/en[-_]IN/i.test(v.lang));
                if (usVoice) u.voice = usVoice;
                window.speechSynthesis.speak(u);
            }
        } catch (_) {}
    }

    function jumpToWord(word) {
        const inp = document.getElementById('search-input');
        if (!inp) return;
        inp.value = word;
        if (typeof window.handleSearch === 'function') {
            window.handleSearch(word);
        }
        inp.focus();
    }

    function renderIntoShell(shell, result) {
        if (!result || (!result.exact && (!result.suggestions || !result.suggestions.length))) {
            shell.remove();
            return;
        }
        const entry = result.exact;
        const sugsHtml = result.suggestions && result.suggestions.length
            ? `<div class="ecdict-sugs">${result.suggestions.map(s =>
                `<button type="button" class="ecdict-sug-chip" data-ecdict-jump="${esc(s.word)}"><strong>${esc(s.word)}</strong>${s.translation ? `<span class="ecdict-sug-trans">${esc(s.translation)}</span>` : ''}</button>`
            ).join('')}</div>`
            : '';

        if (!entry) {
            shell.innerHTML = `<div class="ecdict-card">
                <div class="ecdict-head" style="margin-bottom:4px;">
                    <div class="ecdict-word-row">
                        <span style="font-size:13px;font-weight:700;color:var(--muted,#71717a);">词典联想</span>
                    </div>
                    <span class="ecdict-source-badge">ECDICT 离线词典</span>
                </div>
                ${sugsHtml}
            </div>`;
        } else {
            const tags = [];
            const rawTags = entry.tag ? entry.tag.split(/\s+/).filter(Boolean) : [];
            // Show 考研 first if present
            rawTags.sort((a, b) => (a === 'ky' ? -1 : b === 'ky' ? 1 : 0));
            for (const t of rawTags) {
                const info = TAG_LABELS[t];
                if (info) tags.push(`<span class="ecdict-tag${info.primary ? ' primary' : ''}">${esc(info.label)}</span>`);
            }
            if (entry.oxford) tags.push('<span class="ecdict-tag">牛津3000</span>');
            if (entry.collins > 0) tags.push(`<span class="ecdict-tag star">柯林斯 ${'★'.repeat(Math.min(5, entry.collins))}</span>`);

            const transLines = (entry.translation || '').split('\n').map(s => s.trim()).filter(Boolean);
            const transHtml = transLines.length
                ? `<div class="ecdict-trans-list">${transLines.map(formatTranslationLine).join('')}</div>`
                : '';

            const defLines = (entry.definition || '').split('\n').map(s => s.trim()).filter(Boolean);
            const defHtml = defLines.length
                ? `<div class="ecdict-def">${defLines.map(l => `<div>${esc(l)}</div>`).join('')}</div>`
                : '';

            const exItems = parseExchange(entry.exchange);
            const exHtml = exItems.length
                ? `<div class="ecdict-exchange">${exItems.map(it => `<span>${esc(it.label)}：<strong>${esc(it.value)}</strong></span>`).join('')}</div>`
                : '';

            const lemmaHtml = result.lemmaOf
                ? `<div class="ecdict-lemma-hint">已自动还原原形：<strong>${esc(result.lemmaOf)}</strong> → <strong>${esc(entry.word)}</strong></div>`
                : '';

            shell.innerHTML = `<div class="ecdict-card">
                <div class="ecdict-head">
                    <div class="ecdict-word-row">
                        <span class="ecdict-word">${esc(entry.word)}</span>
                        ${entry.phonetic ? `<span class="ecdict-phonetic">/${esc(entry.phonetic)}/</span>` : ''}
                        <button type="button" class="ecdict-speak-btn" data-ecdict-speak="${esc(entry.word)}" title="美音朗读" aria-label="朗读 ${esc(entry.word)}">
                            <i class="fas fa-volume-up"></i>
                        </button>
                    </div>
                    <span class="ecdict-source-badge">ECDICT</span>
                </div>
                ${lemmaHtml}
                ${tags.length ? `<div class="ecdict-tags">${tags.join('')}</div>` : ''}
                ${transHtml}
                ${exHtml}
                ${defHtml}
                <div class="maimemo-actions">
                    <button type="button" class="maimemo-action-btn" data-ecdict-save="${esc(entry.word)}"><i class="fas fa-book"></i> 保存到英语笔记</button>
                    <button type="button" class="maimemo-action-btn secondary" data-ecdict-ai="${esc(entry.word)}"><i class="fas fa-wand-magic-sparkles"></i> AI 详解</button>
                </div>
                ${sugsHtml}
            </div>`;
        }

        shell.querySelectorAll('[data-ecdict-speak]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                speakWord(btn.dataset.ecdictSpeak);
            });
        });
        shell.querySelectorAll('[data-ecdict-jump]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                jumpToWord(btn.dataset.ecdictJump);
            });
        });
        shell.querySelectorAll('[data-ecdict-save]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const entry = lastEntryMap.get(btn.dataset.ecdictSave);
                if (entry && typeof window.saveEcdictWordToNotebook === 'function') {
                    window.saveEcdictWordToNotebook(entry);
                }
            });
        });
        shell.querySelectorAll('[data-ecdict-ai]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (typeof window.askAiAboutMaimemoWord === 'function') {
                    window.askAiAboutMaimemoWord(btn.dataset.ecdictAi);
                }
            });
        });
    }

    function searchInContainer(resultsEl, rawQuery) {
        injectStyles();
        const seq = ++activeSeq;
        const existing = document.getElementById('ecdict-search-result');
        if (existing) existing.remove();
        const q = normalizeQuery(rawQuery);
        if (!q || !resultsEl) return false;

        const shell = document.createElement('section');
        shell.id = 'ecdict-search-result';
        shell.className = 'ecdict-shell';
        shell.dataset.word = q;
        resultsEl.insertBefore(shell, resultsEl.firstChild);

        lookup(q).then(result => {
            if (seq !== activeSeq || !shell.isConnected || shell.dataset.word !== q) return;
            renderIntoShell(shell, result);
        }).catch(() => {
            if (shell.isConnected) shell.remove();
        });
        return true;
    }

    function cancel() {
        activeSeq++;
    }

    window.StudyDict = {
        normalizeQuery,
        lookup,
        speakWord,
        searchInContainer,
        cancel
    };
})();
